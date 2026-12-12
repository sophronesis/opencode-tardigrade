/**
 * claude.ai web source: the official data export (Settings -> Privacy -> Export
 * data), unpacked into one directory per export under the web dir:
 *
 *   <webDir>/<export-date>/conversations.json   [{uuid, name, summary, created_at, chat_messages: [...]}]
 *
 * (memories/*.json of the same exports are source "web-memory", see memory.ts)
 *
 * The unpacked export is the immutable log; this indexes it as source "web".
 * Exports are full snapshots, so a newer one repeats everything: messages are
 * deduped by their uuid, only new ones get appended. A conversations.json is
 * re-read only when its size or mtime changes.
 *
 * Indexed: human text + attachment text, assistant text/thinking/tool_use
 * (tool_result output appended to its call), the conversation summary.
 * Skipped: injected_prompt_block (date notes), token_budget.
 * Edited/retried branches are all kept, in created_at order.
 */

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Database } from "bun:sqlite"
import { fileChanged, json, textOf, type Writer } from "../store.js"

const DIRECTORY = "claude.ai"

function ms(iso: unknown, fallback: number): number {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : fallback
}

export function exportDirs(webDir: string): string[] {
  try {
    return readdirSync(webDir)
      .sort() // date-named: oldest export first, newer ones only add
      .map((n) => join(webDir, n))
      .filter((p) => {
        try {
          return statSync(p).isDirectory()
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

export function syncWeb(idx: Database, w: Writer, webDirs: readonly string[]): { sessions: number } {
  const seen = idx.query("SELECT 1 FROM turns WHERE session_id = ? AND msg_id = ? LIMIT 1")
  let sessions = 0
  for (const webDir of webDirs) {
    for (const dir of exportDirs(webDir)) {
      const convPath = join(dir, "conversations.json")
      if (fileChanged(idx, "web_file", convPath)) sessions += indexConversations(w, convPath, seen)
    }
  }
  return { sessions }
}

function indexConversations(w: Writer, path: string, seen: ReturnType<Database["query"]>): number {
  let convs: any[]
  try {
    convs = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return 0
  }
  if (!Array.isArray(convs)) return 0
  let sessions = 0
  for (const c of convs) {
    if (!c || typeof c.uuid !== "string") continue
    const created = ms(c.created_at, 0)
    const updated = ms(c.updated_at, created)
    const sess = w.session({
      id: c.uuid, source: "web", ts: created, updatedTs: updated,
      title: typeof c.name === "string" && c.name ? c.name : null, directory: DIRECTORY, agent: null, parentId: null,
    })
    const msgs = (Array.isArray(c.chat_messages) ? c.chat_messages : [])
      .filter((m: any) => m && typeof m.uuid === "string")
      .sort((a: any, b: any) => ms(a.created_at, 0) - ms(b.created_at, 0))
    // older exports have tool_use/tool_result without ids: give the call a synthetic id, pair results in order
    const unpaired: { id: string; name: string }[] = []
    for (const m of msgs) {
      if (seen.get(c.uuid, m.uuid)) continue
      const ts = ms(m.created_at, created)
      const base = { pos: 0, msgId: m.uuid, ts }
      const blocks: any[] = Array.isArray(m.content) ? m.content : []
      if (m.sender === "human") {
        const parts: string[] = []
        const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("\n") || (typeof m.text === "string" ? m.text : "")
        if (text) parts.push(text)
        for (const b of blocks) if (b?.type === "image" || b?.type === "document") parts.push(`[${b.type}]`)
        for (const a of Array.isArray(m.attachments) ? m.attachments : []) {
          parts.push(`[attached: ${a?.file_name ?? "file"}]${typeof a?.extracted_content === "string" ? `\n${a.extracted_content}` : ""}`)
        }
        const files = (Array.isArray(m.files) ? m.files : []).map((f: any) => f?.file_name).filter(Boolean)
        if (files.length) parts.push(`[files: ${files.join(", ")}]`)
        const content = parts.join("\n")
        if (content.trim()) sess.add({ ...base, role: "user", kind: "text", tool: null, content })
        continue
      }
      for (const [i, b] of blocks.entries()) {
        if (!b || typeof b !== "object") continue
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          sess.add({ ...base, role: "assistant", kind: "text", tool: null, content: b.text })
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          sess.add({ ...base, role: "assistant", kind: "reasoning", tool: null, content: b.thinking })
        } else if (b.type === "tool_use") {
          const name = typeof b.name === "string" ? b.name : "tool"
          let callId = typeof b.id === "string" && b.id ? b.id : null
          if (!callId) unpaired.push({ id: (callId = `${m.uuid}:${i}`), name })
          sess.add({ ...base, role: "assistant", kind: "tool", tool: name, callId, content: `[${name}] ${json(b.input)}` })
        } else if (b.type === "tool_result") {
          const out = (b.is_error ? "error: " : "") + (typeof b.content === "string" ? b.content : textOf(b.content) || json(b.content))
          let callId = typeof b.tool_use_id === "string" && b.tool_use_id ? b.tool_use_id : null
          if (!callId) {
            const k = unpaired.findIndex((u) => u.name === b.name)
            if (k >= 0) callId = unpaired.splice(k, 1)[0]!.id
          }
          if (!(callId && sess.mergeToolOutput(callId, out))) {
            sess.add({ ...base, role: "tool", kind: "tool", tool: b.name ?? null, callId, content: `[result]\n${out}` })
          }
        }
        // injected_prompt_block (date notes), token_budget: not conversation
      }
    }
    // claude.ai's own conversation summary as one extra turn; a changed summary in a later export is appended, never replaced
    if (typeof c.summary === "string" && c.summary.trim()) {
      const msgId = `summary:${Bun.hash(c.summary).toString(16)}`
      if (!seen.get(c.uuid, msgId)) sess.add({ pos: 0, msgId, ts: updated, role: "system", kind: "summary", tool: null, content: c.summary })
    }
    if (sess.save()) sessions++
  }
  return sessions
}
