/**
 * opencode source: tails ~/.local/share/opencode/opencode.db (read-only) past
 * per-session message-seq watermarks.
 *
 * opencode stores assistant content in two shapes: inline in
 * session_message.data.content (older rows) and in session_part rows (since
 * late 2026-11). Both are read.
 */

import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { json, fillMissingModels, parse, textOf, type Turn, type Writer } from "../store.js"

// an unfinished assistant message in a session touched this recently is still streaming
const STREAMING_GRACE_MS = 10 * 60_000

type Item = Omit<Turn, "pos" | "msgId" | "ts">

function renderTool(part: any): string {
  const name = typeof part.name === "string" ? part.name : "tool"
  const state = part.state ?? {}
  const lines = [`[${name}] ${json(state.input)}`]
  if (state.status && state.status !== "completed") lines.push(`status: ${state.status}`)
  if (state.error) lines.push(`error: ${typeof state.error === "string" ? state.error : (state.error.message ?? json(state.error))}`)
  const out = textOf(state.content)
  if (out) lines.push("--- output ---", out)
  return lines.join("\n")
}

function assistantItem(item: any): Item | null {
  if (!item || typeof item !== "object") return null
  if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
    return { role: "assistant", kind: "text", tool: null, content: item.text }
  }
  if (item.type === "reasoning" && typeof item.text === "string" && item.text.trim()) {
    return { role: "assistant", kind: "reasoning", tool: null, content: item.text }
  }
  if (item.type === "tool") {
    return { role: "assistant", kind: "tool", tool: typeof item.name === "string" ? item.name : null, content: renderTool(item) }
  }
  return null
}

function fileNames(files: unknown): string {
  if (!Array.isArray(files) || files.length === 0) return ""
  const names = files
    .map((f: any) => f?.name ?? f?.filename ?? f?.path ?? f?.uri ?? f?.url)
    .filter((n: unknown) => typeof n === "string")
  return names.length ? `\n[attached: ${names.join(", ")}]` : ""
}

/** opencode model ref as "providerID/id" (or bare id when providerID is missing) */
export function ocModelName(m: any): string | null {
  if (!m || typeof m !== "object" || typeof m.id !== "string" || !m.id) return null
  return typeof m.providerID === "string" && m.providerID ? `${m.providerID}/${m.id}` : m.id
}

/**
 * Last-resort fill for opencode turns still without a model after neighbor fill
 * (a session whose assistant turns never recorded a model): opencode's
 * model-switched history, else session_v2.model (exact only when never switched).
 */
export function fillFromOpencodeSelection(idx: Database, src: Database, sessionId: string): number {
  const nullTurns = idx
    .query("SELECT id, ts FROM turns WHERE session_id = ? AND model IS NULL ORDER BY seq")
    .all(sessionId) as { id: number; ts: number }[]
  if (!nullTurns.length) return 0
  const events = (
    src
      .query("SELECT time_created, data FROM session_message WHERE session_id = ? AND type = 'model-switched' ORDER BY seq")
      .all(sessionId) as { time_created: number; data: string }[]
  )
    .map((r) => {
      const d = parse(r.data) ?? {}
      return { ts: typeof d.time?.created === "number" ? d.time.created : r.time_created, model: ocModelName(d.model), prev: ocModelName(d.previous) }
    })
    .filter((e) => e.model !== null)
  let fallback: string | null = null
  if (!events.length) {
    try {
      const row = src.query("SELECT * FROM session_v2 WHERE id = ?").get(sessionId) as { model?: unknown } | null
      fallback = typeof row?.model === "string" ? ocModelName(parse(row.model)) : null
    } catch {}
  }
  const upd = idx.query("UPDATE turns SET model = ? WHERE id = ? AND model IS NULL")
  let n = 0
  for (const t of nullTurns) {
    let m: string | null = fallback
    if (events.length) {
      m = null
      for (const e of events) {
        if (e.ts <= t.ts) m = e.model
        else break
      }
      if (!m) m = events[0]!.prev
    }
    if (m) {
      upd.run(m, t.id)
      n++
    }
  }
  return n
}

/** session_message row (+ its parts) -> turn items; null while the message is still streaming */
function messageItems(type: string, data: any, parts: () => { data: string }[], maybeStreaming: boolean): Item[] | null {
  const out: Item[] = []
  switch (type) {
    case "user": {
      const text = (typeof data.text === "string" ? data.text : "") + fileNames(data.files)
      if (text.trim()) out.push({ role: "user", kind: "text", tool: null, content: text })
      break
    }
    case "assistant": {
      // unfinished: still streaming, unless the session moved on long ago (aborted/crashed turn)
      if (!data.time?.completed && maybeStreaming) return null
      let items: any[] = Array.isArray(data.content) ? data.content : []
      if (items.length === 0) items = parts().map((p) => parse(p.data)).filter(Boolean)
      for (const item of items) {
        const t = assistantItem(item)
        if (t) out.push({ ...t, model: ocModelName(data.model) })
      }
      if (data.error) {
        const e = data.error
        out.push({ role: "assistant", kind: "error", tool: null, model: ocModelName(data.model), content: typeof e === "string" ? e : (e.message ?? json(e)) })
      }
      break
    }
    case "synthetic": {
      // subagent / background results delivered into the session
      const text = typeof data.text === "string" ? data.text : ""
      if (text.trim()) out.push({ role: "system", kind: "synthetic", tool: null, content: text })
      break
    }
    case "compaction": {
      const text = typeof data.summary === "string" ? data.summary : ""
      if (text.trim()) out.push({ role: "system", kind: "compaction", tool: null, content: text })
      break
    }
    // system (tool-catalog notices), idle, agent-switched, model-switched: bookkeeping, not conversation
  }
  return out
}

/** returns how much of the budget was used */
export function syncOpencode(
  idx: Database,
  w: Writer,
  sourceDb: string,
  excludeAgentPrefixes: readonly string[],
  budget: number,
  now: number,
): { sessions: number; used: number; done: boolean } {
  if (!existsSync(sourceDb)) return { sessions: 0, used: 0, done: true }
  const src = new Database(sourceDb, { readonly: true })
  let used = 0
  let done = true
  let sessions = 0
  try {
    src.exec("PRAGMA busy_timeout = 5000")
    // every session with the last message seq opencode holds for it (index-only scan on
    // session_message(session_id, seq)); anything past our watermark gets copied
    const candidates = src
      .query(
        `SELECT s.id, s.parent_id, s.directory, s.title, s.agent, s.time_created, s.time_updated,
           (SELECT MAX(seq) FROM session_message m WHERE m.session_id = s.id) AS max_seq
         FROM session_v2 s ORDER BY s.time_created`,
      )
      .all() as {
      id: string
      parent_id: string | null
      directory: string
      title: string | null
      agent: string | null
      time_created: number
      time_updated: number
      max_seq: number | null
    }[]

    const getWm = idx.query("SELECT msg_seq FROM watermarks WHERE session_id = ?")
    const setWm = idx.query(
      "INSERT INTO watermarks (session_id, msg_seq) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET msg_seq = excluded.msg_seq",
    )
    const msgsAfter = src.query(
      "SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq",
    )
    const partsOf = src.query("SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal")

    for (const s of candidates) {
      if (used >= budget) {
        done = false
        break
      }
      if (s.agent && excludeAgentPrefixes.some((p) => s.agent!.startsWith(p))) continue
      if (s.max_seq === null) continue
      const wm = (getWm.get(s.id) as { msg_seq: number } | null)?.msg_seq ?? -1
      if (s.max_seq <= wm) continue
      const msgs = msgsAfter.all(s.id, wm, s.max_seq) as { id: string; type: string; seq: number; time_created: number; data: string }[]
      const recent = now - s.time_updated < STREAMING_GRACE_MS
      const sess = w.session({
        id: s.id, source: "opencode", ts: s.time_created, updatedTs: s.time_updated,
        title: s.title, directory: s.directory, agent: s.agent, parentId: s.parent_id,
      })
      let newWm = wm
      let advanced = false
      for (const m of msgs) {
        if (used++ >= budget) {
          done = false
          break
        }
        const data = parse(m.data) ?? {}
        const items = messageItems(m.type, data, () => partsOf.all(m.id) as any[], m.seq === s.max_seq || recent)
        if (items === null) break // still streaming: pick it up next sync
        const ts = data.time?.created ?? m.time_created
        for (const it of items) sess.add({ ...it, pos: m.seq, msgId: m.id, ts })
        newWm = m.seq
        advanced = true
      }
      if (newWm === wm && !advanced) continue
      // user/compaction turns indexed in this slice get their model once the assistant reply lands;
      // fill right away from models already known in this session (and selection history if none yet)
      fillMissingModels(idx, s.id)
      fillFromOpencodeSelection(idx, src, s.id)
      sess.save()
      setWm.run(s.id, newWm)
      sessions++
    }
  } finally {
    src.close()
  }
  return { sessions, used, done }
}
