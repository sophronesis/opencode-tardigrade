/**
 * Claude Code source: tails the JSONL transcripts in ~/.claude/projects (plus
 * archive copies from backups/snapshots) past per-session byte-offset
 * watermarks. The files are append-only, so every copy of a session is a
 * prefix of the newest one: the largest copy wins and an offset carries over
 * between copies.
 *
 *   <project>/<session-uuid>.jsonl                       main session
 *   <project>/<session-uuid>/subagents/agent-<id>.jsonl  subagent -> child session
 *   <project>/<session-uuid>/subagents/agent-<id>.meta.json  {agentType, description}
 *
 * Indexed: user text, assistant text/thinking/tool_use (tool_result output is
 * appended to its tool_use turn, same shape as opencode tool turns), compact
 * summaries. Skipped: isMeta lines, attachments, api-request*, titles and
 * the other bookkeeping record types (titles go to sessions.title).
 *
 * ~/.claude/history.jsonl (every prompt typed, kept far longer than the
 * transcripts) fills in sessions whose transcript is gone: they become
 * user-turns-only sessions with agent "prompt-history", replaced by the real
 * transcript if one ever turns up.
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Database } from "bun:sqlite"
import { fillMissingModels, json, parse, textOf, type Source, type Writer } from "../store.js"

// read transcripts in pieces; a single api-request-blob line can be many MB
const CHUNK = 8 * 1024 * 1024
// per sync call, so a first backfill never holds the server for long
const SLICE_BYTES = 32 * 1024 * 1024

interface TranscriptFile {
  readonly path: string
  readonly sessionId: string
  readonly parentId: string | null
  readonly metaPath: string | null
  readonly size: number
  readonly mtime: number
}

/** every session's largest transcript copy across the roots */
export function listTranscripts(roots: readonly string[]): TranscriptFile[] {
  const best = new Map<string, TranscriptFile>()
  for (const root of roots) {
    for (const f of listRoot(root)) {
      let st
      try {
        st = statSync(f.path)
      } catch {
        continue
      }
      const prev = best.get(f.sessionId)
      if (!prev || st.size > prev.size) best.set(f.sessionId, { ...f, size: st.size, mtime: st.mtimeMs })
    }
  }
  return [...best.values()]
}

function listRoot(projectsDir: string): Omit<TranscriptFile, "size" | "mtime">[] {
  const out: Omit<TranscriptFile, "size" | "mtime">[] = []
  let projects: string[]
  try {
    projects = readdirSync(projectsDir)
  } catch {
    return out
  }
  for (const p of projects) {
    const dir = join(projectsDir, p)
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const n of names) {
      if (n.endsWith(".jsonl")) {
        out.push({ path: join(dir, n), sessionId: n.slice(0, -6), parentId: null, metaPath: null })
        continue
      }
      const sub = join(dir, n, "subagents")
      if (existsSync(sub)) collectAgents(sub, n, out)
    }
  }
  return out
}

/** agent-*.jsonl anywhere below subagents/ (Task agents directly, Workflow agents in workflows/wf_<id>/) */
function collectAgents(dir: string, parentId: string, out: Omit<TranscriptFile, "size" | "mtime">[], depth = 0) {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const a of names) {
    if (a.startsWith("agent-") && a.endsWith(".jsonl")) {
      const id = a.slice(0, -6)
      const meta = join(dir, `${id}.meta.json`)
      out.push({ path: join(dir, a), sessionId: id, parentId, metaPath: existsSync(meta) ? meta : null })
    } else if (depth < 3 && !a.includes(".")) {
      collectAgents(join(dir, a), parentId, out, depth + 1)
    }
  }
}

/** newline-terminated lines from offset, at most ~maxBytes (always at least one whole line) */
export function readLines(path: string, offset: number, size: number, maxBytes: number): { lines: { pos: number; text: string }[]; end: number } {
  const fd = openSync(path, "r")
  try {
    let want = Math.min(size - offset, Math.max(CHUNK, maxBytes))
    for (;;) {
      const buf = Buffer.allocUnsafe(want)
      const n = readSync(fd, buf, 0, want, offset)
      const last = buf.subarray(0, n).lastIndexOf(10)
      if (last < 0) {
        // no complete line yet: a partial write at EOF, or one huge line
        if (offset + n >= size) return { lines: [], end: offset }
        want = Math.min(size - offset, want * 2)
        continue
      }
      const lines: { pos: number; text: string }[] = []
      let start = 0
      while (start <= last) {
        const nl = buf.indexOf(10, start)
        if (nl > start) lines.push({ pos: offset + start, text: buf.toString("utf8", start, nl) })
        start = nl + 1
      }
      return { lines, end: offset + last + 1 }
    }
  } finally {
    closeSync(fd)
  }
}

// cheap pre-filter before JSON.parse; the real check is on the parsed top-level type
const INTERESTING = /"type":"(user|assistant|custom-title|ai-title)"/

export function syncClaude(
  idx: Database,
  w: Writer,
  roots: readonly string[],
  budget: number,
  source: Source,
): { sessions: number; used: number; done: boolean } {
  const getWm = idx.query("SELECT offset FROM file_watermarks WHERE session_id = ?")
  const setWm = idx.query(
    "INSERT INTO file_watermarks (session_id, path, offset) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET path = excluded.path, offset = excluded.offset",
  )
  const isHistoryOnly = idx.query("SELECT 1 FROM history_sessions WHERE session_id = ?")
  const unmarkHistory = idx.query("DELETE FROM history_sessions WHERE session_id = ?")
  let used = 0
  let bytes = 0
  let sessions = 0
  let done = true

  for (const f of listTranscripts(roots)) {
    if (used >= budget || bytes >= SLICE_BYTES) {
      done = false
      break
    }
    const { size, mtime } = f
    const offset = (getWm.get(f.sessionId) as { offset: number } | null)?.offset ?? 0
    // equal: caught up. smaller: an older copy of an indexed session (live one deleted, archive left)
    if (size <= offset) continue
    if (offset === 0 && isHistoryOnly.get(f.sessionId)) {
      // the real transcript beats the prompts-only stand-in
      w.dropSession(f.sessionId)
      unmarkHistory.run(f.sessionId)
    }

    let agent: string | null = null
    let title: string | null = null
    if (f.metaPath) {
      const m = parse(readFileSync(f.metaPath, "utf8"))
      agent = typeof m?.agentType === "string" ? m.agentType : null
      title = typeof m?.description === "string" ? m.description : null
    }

    const { lines, end } = readLines(f.path, offset, size, SLICE_BYTES - bytes)
    if (end === offset) continue
    bytes += end - offset

    let sess: ReturnType<Writer["session"]> | null = null
    let pendingTitle: string | null = null
    const open = (rec: any, ts: number) => {
      sess ??= w.session({
        id: f.sessionId, source, ts, updatedTs: ts, title,
        directory: typeof rec.cwd === "string" ? rec.cwd : "", agent, parentId: f.parentId,
      })
      return sess
    }

    for (const line of lines) {
      if (!INTERESTING.test(line.text)) continue
      const rec = parse(line.text)
      if (!rec || typeof rec !== "object") continue
      used++
      if (rec.type === "custom-title" && typeof rec.customTitle === "string") {
        pendingTitle = rec.customTitle
        continue
      }
      if (rec.type === "ai-title" && typeof rec.aiTitle === "string") {
        pendingTitle ??= rec.aiTitle
        continue
      }
      if ((rec.type !== "user" && rec.type !== "assistant") || rec.isMeta) continue
      // old Claude Code versions logged subagent turns inline; they live in subagents/ now
      if (rec.isSidechain && !f.parentId) continue
      const ts = Date.parse(rec.timestamp) || mtime
      const msgId = typeof rec.uuid === "string" ? rec.uuid : String(line.pos)
      const content = rec.message?.content
      const base = { pos: line.pos, msgId, ts }

      if (rec.type === "user") {
        if (rec.isCompactSummary) {
          const text = textOf(content)
          if (text.trim()) open(rec, ts).add({ ...base, role: "system", kind: "compaction", tool: null, content: text })
          continue
        }
        if (typeof content === "string") {
          if (content.trim()) open(rec, ts).add({ ...base, role: "user", kind: "text", tool: null, content })
          continue
        }
        if (!Array.isArray(content)) continue
        const texts: string[] = []
        for (const b of content) {
          if (!b || typeof b !== "object") continue
          if (b.type === "tool_result" || (typeof b.type === "string" && b.type.endsWith("_tool_result"))) {
            const out = (b.is_error ? "error: " : "") + (typeof b.content === "string" ? b.content : textOf(b.content) || json(b.content))
            const s = open(rec, ts)
            if (!(typeof b.tool_use_id === "string" && s.mergeToolOutput(b.tool_use_id, out))) {
              s.add({ ...base, role: "tool", kind: "tool", tool: null, callId: b.tool_use_id ?? null, content: `[result]\n${out}` })
            }
          } else if (b.type === "text" && typeof b.text === "string") {
            texts.push(b.text)
          } else if (typeof b.type === "string") {
            texts.push(`[${b.type}]`)
          }
        }
        const text = texts.join("\n")
        if (text.trim()) open(rec, ts).add({ ...base, role: "user", kind: "text", tool: null, content: text })
        continue
      }

      // assistant: Claude Code writes one content block per line.
      // message.model is the model that actually served the reply (unlike requestedModel, which is
      // still claude-* when a router/fallback sent the request to another model); "<synthetic>" is a
      // local placeholder, not a model, so leave it for neighbor inference.
      const rawModel = rec.message?.model
      const model = typeof rawModel === "string" && rawModel && rawModel !== "<synthetic>" ? rawModel : null
      if (!Array.isArray(content)) continue
      for (const b of content) {
        if (!b || typeof b !== "object") continue
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          open(rec, ts).add({ ...base, role: "assistant", kind: "text", tool: null, model, content: b.text })
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          open(rec, ts).add({ ...base, role: "assistant", kind: "reasoning", tool: null, model, content: b.thinking })
        } else if (b.type === "tool_use" || b.type === "server_tool_use") {
          const name = typeof b.name === "string" ? b.name : "tool"
          open(rec, ts).add({ ...base, role: "assistant", kind: "tool", tool: name, callId: b.id ?? null, model, content: `[${name}] ${json(b.input)}` })
        }
      }
      if (rec.isApiErrorMessage || rec.error) {
        open(rec, ts).add({ ...base, role: "assistant", kind: "error", tool: null, model, content: textOf(content) || json(rec.error) })
      }
    }

    if (sess) {
      const s = sess as ReturnType<Writer["session"]>
      s.setTitle(pendingTitle)
      fillMissingModels(idx, f.sessionId)
      if (s.save()) sessions++
    } else if (pendingTitle) {
      // title-only chunk for a session indexed earlier
      const s = w.session({ id: f.sessionId, source, ts: mtime, updatedTs: mtime, title: pendingTitle, directory: "", agent, parentId: f.parentId })
      s.save()
    }
    setWm.run(f.sessionId, f.path, end)
    if (end < size) done = false
  }
  return { sessions, used, done }
}

function pasted(p: unknown): string {
  if (!p || typeof p !== "object") return ""
  return Object.values(p as Record<string, any>)
    .map((v) => (v?.type === "text" && typeof v.content === "string" ? `\n[pasted]\n${v.content}` : `\n[pasted ${v?.type ?? "content"}]`))
    .join("")
}

/** prompts of sessions that have no transcript anywhere; run after syncClaude caught up */
export function syncClaudeHistory(idx: Database, w: Writer, historyPath: string): { sessions: number } {
  let size: number
  try {
    size = statSync(historyPath).size
  } catch {
    return { sessions: 0 }
  }
  const key = `history_offset:${historyPath}`
  let offset = Number((idx.query("SELECT value FROM meta WHERE key = ?").get(key) as any)?.value ?? 0)
  if (size === offset) return { sessions: 0 }
  if (size < offset) offset = 0 // rotated: re-read, rows are deduped by msg_id below
  const { lines, end } = readLines(historyPath, offset, size, size - offset)
  if (end === offset) return { sessions: 0 }

  const indexed = idx.query("SELECT 1 FROM sessions WHERE session_id = ?")
  const isHistoryOnly = idx.query("SELECT 1 FROM history_sessions WHERE session_id = ?")
  const markHistory = idx.query("INSERT OR IGNORE INTO history_sessions (session_id) VALUES (?)")
  const seen = idx.query("SELECT 1 FROM turns WHERE session_id = ? AND msg_id = ?")

  const bySession = new Map<string, any[]>()
  for (const line of lines) {
    const r = parse(line.text)
    if (!r || typeof r.sessionId !== "string" || typeof r.display !== "string") continue
    const list = bySession.get(r.sessionId) ?? []
    list.push({ ...r, pos: line.pos })
    bySession.set(r.sessionId, list)
  }
  let sessions = 0
  for (const [sid, entries] of bySession) {
    // a transcript already covers it
    if (indexed.get(sid) && !isHistoryOnly.get(sid)) continue
    const first = entries[0]
    const sess = w.session({
      id: sid, source: "archive", ts: first.timestamp, updatedTs: first.timestamp, title: null,
      directory: typeof first.project === "string" ? first.project : "", agent: "prompt-history", parentId: null,
    })
    for (const e of entries) {
      const msgId = `history:${e.timestamp}`
      if (seen.get(sid, msgId)) continue
      const content = e.display + pasted(e.pastedContents)
      if (content.trim()) sess.add({ pos: e.pos, msgId, ts: e.timestamp, role: "user", kind: "text", tool: null, content })
    }
    if (sess.save()) {
      markHistory.run(sid)
      sessions++
    }
  }
  idx.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(end))
  return { sessions }
}

export function claudeHome(home: string): string {
  return process.env.CLAUDE_CONFIG_DIR || join(home, ".claude")
}

export function defaultClaudeProjectsDir(home: string): string {
  return join(claudeHome(home), "projects")
}
