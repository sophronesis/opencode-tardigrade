/**
 * The curated memory stores, as two sources. They are mutable files, so the
 * index keeps them like a log: one session per memory, one turn per distinct
 * version of its text, and a "[deleted]" turn when a live file disappears.
 * Old and deleted memories stay searchable, with their dates.
 *
 *   claude-memory  Claude Code auto memory, <projects>/<project>/memory/*.md
 *                  (opencode-claude-memory reads and writes the same files).
 *                  Session `claude-memory:<project>/<file>`, title = frontmatter
 *                  name, agent = memory type, directory = the project's cwd.
 *   web-memory     claude.ai memory from the data exports,
 *                  <webDir>/<export-date>/memories/*.json. Session
 *                  `claude.ai-memory/<key>`, one turn per export that changed it.
 *
 * Files are re-read only when their size/mtime change.
 */

import type { Database } from "bun:sqlite"
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileChanged, type Writer } from "../store.js"
import { exportDirs } from "./web.js"

const CWD_RE = /"cwd":"((?:[^"\\]|\\.)*)"/

function lastMsgId(idx: Database, sessionId: string): string | null {
  return (idx.query("SELECT msg_id FROM turns WHERE session_id = ? ORDER BY seq DESC LIMIT 1").get(sessionId) as { msg_id: string } | null)
    ?.msg_id ?? null
}

function versionId(text: string): string {
  return `v:${Bun.hash(text).toString(16)}`
}

/** the cwd a project dir's transcripts ran in (project dir names can't be decoded: '-' is both '/' and '-') */
function projectCwd(projectDir: string): string | null {
  let files: { p: string; m: number }[] = []
  try {
    files = readdirSync(projectDir)
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => ({ p: join(projectDir, n), m: statSync(join(projectDir, n)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
  } catch {
    return null
  }
  const buf = Buffer.alloc(256 * 1024)
  for (const f of files.slice(0, 3)) {
    let fd: number | undefined
    try {
      fd = openSync(f.p, "r")
      const m = CWD_RE.exec(buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0)))
      if (m) return JSON.parse(`"${m[1]}"`)
    } catch {
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  return null
}

function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/.exec(text)
  const out: Record<string, string> = {}
  if (!m) return out
  for (const line of m[1]!.split("\n")) {
    const kv = /^\s*(name|description|type):\s*(.+?)\s*$/.exec(line)
    if (kv && !(kv[1]! in out)) out[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, "")
  }
  return out
}

interface MemFile {
  readonly path: string
  readonly id: string
  readonly project: string
  readonly name: string
}

function listMemoryFiles(root: string): MemFile[] | null {
  let projects: string[]
  try {
    projects = readdirSync(root)
  } catch {
    return null
  }
  const out: MemFile[] = []
  for (const project of projects.sort()) {
    const dir = join(root, project, "memory")
    let names: string[] = []
    try {
      names = readdirSync(dir).filter((n) => n.endsWith(".md"))
    } catch {
      continue
    }
    for (const name of names.sort()) out.push({ path: join(dir, name), id: `claude-memory:${project}/${name}`, project, name })
  }
  return out
}

/** archive roots first (older copies), then the live one, so versions land in time order */
export function syncClaudeMemory(idx: Database, w: Writer, liveRoot: string | null, archiveRoots: readonly string[]): { sessions: number } {
  let sessions = 0
  // a project's cwd: an indexed session's directory that encodes to the project dir name (Claude Code turns
  // every non-alphanumeric into '-'), else a transcript in any root, else the memory dir itself
  const roots = [...(liveRoot ? [liveRoot] : []), ...archiveRoots]
  let encodedDirs: Map<string, string> | null = null
  const cwds = new Map<string, string>()
  const cwdOf = (f: MemFile) => {
    if (!cwds.has(f.project)) {
      encodedDirs ??= new Map(
        (idx.query("SELECT DISTINCT directory FROM sessions WHERE directory != '' AND source IN ('claude', 'archive', 'opencode')").all() as {
          directory: string
        }[]).map((r) => [r.directory.replace(/[^A-Za-z0-9]/g, "-"), r.directory]),
      )
      let cwd = encodedDirs.get(f.project) ?? null
      if (!cwd) for (const r of roots) if ((cwd = projectCwd(join(r, f.project)))) break
      cwds.set(f.project, cwd ?? dirname(f.path))
    }
    return cwds.get(f.project)!
  }
  const index = (f: MemFile) => {
    if (!fileChanged(idx, "cmem_file", f.path)) return
    let text: string
    let st
    try {
      text = readFileSync(f.path, "utf8")
      st = statSync(f.path)
    } catch {
      return
    }
    if (lastMsgId(idx, f.id) === versionId(text)) return
    const fm = frontmatter(text)
    const isIndex = f.name === "MEMORY.md"
    const sess = w.session({
      id: f.id, source: "claude-memory", ts: st.birthtimeMs || st.mtimeMs, updatedTs: st.mtimeMs,
      title: isIndex ? "MEMORY.md (memory index)" : fm.name || f.name.replace(/\.md$/, ""),
      directory: cwdOf(f), agent: isIndex ? "index" : fm.type ?? null, parentId: null,
    })
    if (fm.description) sess.setPreview(fm.description)
    sess.add({ pos: 0, msgId: versionId(text), ts: st.mtimeMs, role: "system", kind: "memory", tool: null, content: text })
    if (sess.save()) sessions++
  }
  for (const root of archiveRoots) for (const f of listMemoryFiles(root) ?? []) index(f)
  if (!liveRoot) return { sessions }
  const live = listMemoryFiles(liveRoot)
  if (!live) return { sessions } // unreadable root: don't mistake it for every memory being deleted
  for (const f of live) index(f)

  // live files that vanished since the last sync get a "[deleted]" turn (a file that comes back gets a new version)
  const present = new Set(live.map((f) => f.path))
  const known = idx
    .query("SELECT key FROM meta WHERE key >= ? AND key < ? AND value != 'deleted'")
    .all(`cmem_file:${liveRoot}/`, `cmem_file:${liveRoot}0`) as { key: string }[]
  const now = Date.now()
  for (const { key } of known) {
    const path = key.slice("cmem_file:".length)
    if (present.has(path)) continue
    const rel = path.slice(liveRoot.length + 1).split("/") // <project>/memory/<file>
    if (rel.length !== 3 || rel[1] !== "memory") continue
    const id = `claude-memory:${rel[0]}/${rel[2]}`
    const prev = idx.query("SELECT agent FROM sessions WHERE session_id = ?").get(id) as { agent: string | null } | null
    const sess = w.session({ id, source: "claude-memory", ts: now, updatedTs: now, title: null, directory: "", agent: prev?.agent ?? null, parentId: null })
    sess.add({ pos: 0, msgId: "deleted", ts: now, role: "system", kind: "memory", tool: null, content: `[deleted] ${basename(path)} was removed from ${rel[0]}/memory` })
    if (sess.save()) sessions++
    idx.query("UPDATE meta SET value = 'deleted' WHERE key = ?").run(key)
  }
  return { sessions }
}

export function syncWebMemory(idx: Database, w: Writer, webDirs: readonly string[]): { sessions: number } {
  let sessions = 0
  for (const webDir of webDirs) {
    for (const dir of exportDirs(webDir)) {
      let names: string[] = []
      try {
        names = readdirSync(join(dir, "memories")).filter((n) => n.endsWith(".json"))
      } catch {}
      for (const n of names.sort()) {
        const path = join(dir, "memories", n)
        if (!fileChanged(idx, "webmem_file", path)) continue
        let mem: unknown
        try {
          mem = JSON.parse(readFileSync(path, "utf8"))
        } catch {
          continue
        }
        if (!mem || typeof mem !== "object") continue
        // unzip keeps the archive's 1980 mtimes: date by the export dir name (YYYY-MM-DD)
        const exportDate = Date.parse(basename(dir))
        const ts = Number.isFinite(exportDate) ? exportDate : statSync(path).mtimeMs
        // conversations_memory: string; anything else holding "memory" (e.g. per-project) may be {id: text}
        const entries: [string, string][] = []
        for (const [k, v] of Object.entries(mem)) {
          if (!k.includes("memory")) continue // account_uuid
          if (typeof v === "string") entries.push([k, v])
          else if (v && typeof v === "object") for (const [k2, v2] of Object.entries(v)) if (typeof v2 === "string") entries.push([`${k}/${k2}`, v2])
        }
        for (const [k, text] of entries) {
          if (!text.trim()) continue
          const id = `claude.ai-memory/${k}`
          if (lastMsgId(idx, id) === versionId(text)) continue
          const sess = w.session({
            id, source: "web-memory", ts, updatedTs: ts,
            title: k === "conversations_memory" ? "claude.ai memory" : `claude.ai memory: ${k}`, directory: "claude.ai", agent: null, parentId: null,
          })
          sess.setPreview(text)
          sess.add({ pos: 0, msgId: versionId(text), ts, role: "system", kind: "memory", tool: null, content: text })
          if (sess.save()) sessions++
        }
      }
    }
  }
  return { sessions }
}
