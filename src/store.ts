/**
 * index.sqlite: the searchable copy of every source log (opencode.db, Claude
 * Code transcripts). Append-only like the logs themselves - and it outlives
 * them: Claude Code deletes transcripts after cleanupPeriodDays (30 by default),
 * the index keeps them.
 */

import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, statSync } from "node:fs"
import { dirname } from "node:path"

// v1 (opencode only) is dropped and rebuilt; that loses nothing because opencode.db still has it all.
// From v2 on the index holds Claude Code transcripts that may be gone from disk: migrate, never drop.
// v3: file_watermarks keyed by session (copies of one transcript share it), history_sessions.
// v5: turns.model (opencode providerID/id, Claude Code message.model; inferred on non-assistant turns).
// flagged (src/flagged.ts) needs no version: created when missing, filled and caught up by the scan in sync().
export const SCHEMA_VERSION = 5

/**
 * archive = older Claude Code conversations recovered from backups/snapshots and the prompt history,
 * web = claude.ai conversations from the official data export,
 * claude-memory = every version of Claude Code's auto-memory files, web-memory = claude.ai's memory,
 * shell/zsh = commands typed in zsh
 */
export type Source = "opencode" | "claude" | "archive" | "web" | "claude-memory" | "web-memory" | "shell/zsh"

export interface Turn {
  /** position in the source: opencode message seq, or byte offset of the transcript line */
  readonly pos: number
  readonly msgId: string
  readonly ts: number
  readonly role: string
  readonly kind: string
  readonly tool: string | null
  readonly callId?: string | null
  readonly content: string
  /** exact on assistant turns, inferred from neighbor replies on user/system turns, null when unknown */
  readonly model?: string | null
}

export interface SessionMeta {
  readonly id: string
  readonly source: Source
  readonly ts: number
  readonly updatedTs: number
  readonly title: string | null
  readonly directory: string
  readonly agent: string | null
  readonly parentId: string | null
}

export function pad(n: number): string {
  return String(n).padStart(2, "0")
}

/** local time as YYYY/MM/DD HH:MM, prefix-comparable */
export function fmtDate(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function parse(json: string): any {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

/** text of a string or of an array of {type:"text", text} blocks; other blocks become [type] */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((c: any) => {
      if (!c || typeof c !== "object") return ""
      if (typeof c.text === "string") return c.text
      return typeof c.type === "string" ? `[${c.type}]` : ""
    })
    .filter(Boolean)
    .join("\n")
}

export function json(v: unknown): string {
  try {
    return v === undefined ? "" : JSON.stringify(v)
  } catch {
    return ""
  }
}

export function openIndex(path: string): Database {
  // transcripts carry whatever was pasted into a session: keep the copy as private as the originals
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path, { create: true })
  try {
    chmodSync(path, 0o600)
  } catch {}
  // first, or everything before it fails at once when another process has the index locked
  db.exec("PRAGMA busy_timeout = 10000")
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA synchronous = NORMAL")
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  const version = Number((db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as any)?.value ?? 0)
  const hasTurns = db.query("SELECT 1 FROM sqlite_master WHERE name = 'turns'").get() !== null
  if (hasTurns && version < 2) {
    db.exec(`
      DROP TABLE IF EXISTS turns_fts; DROP TABLE IF EXISTS turns; DROP TABLE IF EXISTS sessions;
      DROP TABLE IF EXISTS watermarks; DELETE FROM meta;
    `)
  }
  if (hasTurns && version === 2) {
    db.exec(`
      CREATE TABLE file_watermarks_v3 (session_id TEXT PRIMARY KEY, path TEXT NOT NULL, offset INTEGER NOT NULL) WITHOUT ROWID;
      INSERT INTO file_watermarks_v3 (session_id, path, offset)
        SELECT session_id, path, MAX(offset) FROM file_watermarks GROUP BY session_id;
      DROP TABLE file_watermarks;
      ALTER TABLE file_watermarks_v3 RENAME TO file_watermarks;
    `)
  }
  if (hasTurns && version === 3) {
    // v4: claude.ai memory moved from source "web" to "web-memory"; rebuilt from the export on the next sync
    db.exec(`
      INSERT INTO turns_fts (turns_fts, rowid, content) SELECT 'delete', id, content FROM turns WHERE session_id = 'claude.ai-memory';
      DELETE FROM turns WHERE session_id = 'claude.ai-memory';
      DELETE FROM sessions WHERE session_id = 'claude.ai-memory';
      DELETE FROM meta WHERE key LIKE 'web_file:%/memories/%';
    `)
  }
  // check the column itself rather than only `version`: an older plugin process still running in memory
  // writes its own schema_version back into meta, and re-adding an existing column would throw
  const hasModelCol =
    hasTurns && (db.query("PRAGMA table_info(turns)").all() as { name: string }[]).some((c) => c.name === "model")
  if (hasTurns && version >= 2 && !hasModelCol) {
    db.exec("ALTER TABLE turns ADD COLUMN model TEXT")
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS watermarks (
      session_id TEXT PRIMARY KEY,
      msg_seq INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS file_watermarks (
      session_id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      offset INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS history_sessions (
      session_id TEXT PRIMARY KEY
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      session_index INTEGER NOT NULL,
      date TEXT NOT NULL,
      ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL,
      title TEXT,
      directory TEXT NOT NULL,
      agent TEXT,
      parent_id TEXT,
      turn_count INTEGER NOT NULL,
      preview TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL,
      session_index INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      msg_seq INTEGER NOT NULL,
      msg_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      date TEXT NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      tool TEXT,
      call_id TEXT,
      content TEXT NOT NULL,
      model TEXT,
      UNIQUE(session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS turns_ts_idx ON turns(ts);
    CREATE INDEX IF NOT EXISTS turns_call_idx ON turns(session_id, call_id) WHERE call_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turns_model_idx ON turns(model) WHERE model IS NOT NULL;
    CREATE INDEX IF NOT EXISTS sessions_ts_idx ON sessions(ts);
    CREATE TABLE IF NOT EXISTS flagged (
      session_id TEXT NOT NULL,
      from_seq INTEGER NOT NULL,
      to_seq INTEGER,
      PRIMARY KEY (session_id, from_seq)
    ) WITHOUT ROWID;
    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      content,
      content='turns',
      content_rowid='id',
      tokenize='porter unicode61'
    );
  `)
  db.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    String(SCHEMA_VERSION),
  )
  return db
}

/**
 * true when the file's size/mtime differ from the stamp stored under `${prefix}:${path}`, and stores the
 * new stamp (inside the sync transaction, so a failed sync re-reads it). Missing file: false.
 */
export function fileChanged(db: Database, prefix: string, path: string): boolean {
  let st
  try {
    st = statSync(path)
  } catch {
    return false
  }
  const key = `${prefix}:${path}`
  const stamp = `${st.size}:${Math.round(st.mtimeMs)}`
  const prev = (db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value
  if (prev === stamp) return false
  db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, stamp)
  return true
}

/** all index writes, shared by the sources; call inside one transaction */
export class Writer {
  turns = 0
  private readonly q

  constructor(private readonly db: Database) {
    this.q = {
      getSess: db.query("SELECT session_index, turn_count, preview, title, directory, ts FROM sessions WHERE session_id = ?"),
      maxIndex: db.query("SELECT COALESCE(MAX(session_index), 0) AS m FROM sessions"),
      upsertSess: db.query(`
        INSERT INTO sessions (session_id, source, session_index, date, ts, updated_ts, title, directory, agent, parent_id, turn_count, preview)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          updated_ts = excluded.updated_ts, title = excluded.title, agent = excluded.agent,
          turn_count = excluded.turn_count, preview = excluded.preview`),
      insTurn: db.query(`
        INSERT OR IGNORE INTO turns (session_id, source, session_index, seq, msg_seq, msg_id, ts, date, role, kind, tool, call_id, content, model)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insFts: db.query("INSERT INTO turns_fts (rowid, content) VALUES (?, ?)"),
      delFts: db.query("INSERT INTO turns_fts (turns_fts, rowid, content) VALUES ('delete', ?, ?)"),
      findCall: db.query("SELECT id, content FROM turns WHERE session_id = ? AND call_id = ? ORDER BY id DESC LIMIT 1"),
      setContent: db.query("UPDATE turns SET content = ? WHERE id = ?"),
      sessTurns: db.query("SELECT id, content FROM turns WHERE session_id = ?"),
      delTurns: db.query("DELETE FROM turns WHERE session_id = ?"),
      delSess: db.query("DELETE FROM sessions WHERE session_id = ?"),
      delFlags: db.query("DELETE FROM flagged WHERE session_id = ?"),
    }
  }

  /** open a session for appending; returns the handle to add turns through */
  session(meta: SessionMeta) {
    const existing = this.q.getSess.get(meta.id) as {
      session_index: number
      turn_count: number
      preview: string
      title: string | null
      directory: string
      ts: number
    } | null
    const sessionIndex = existing?.session_index ?? (this.q.maxIndex.get() as { m: number }).m + 1
    let turnCount = existing?.turn_count ?? 0
    let preview = existing?.preview ?? ""
    let title = meta.title ?? existing?.title ?? null
    let updatedTs = meta.updatedTs
    const w = this
    return {
      get turnCount() {
        return turnCount
      },
      setTitle(t: string | null) {
        if (t) title = t
      },
      setPreview(p: string) {
        preview = p.replace(/\s+/g, " ").slice(0, 160)
      },
      add(t: Turn) {
        const res = w.q.insTurn.run(
          meta.id, meta.source, sessionIndex, turnCount, t.pos, t.msgId, t.ts, fmtDate(t.ts),
          t.role, t.kind, t.tool, t.callId ?? null, t.content, t.model ?? null,
        )
        if (res.changes > 0) {
          w.q.insFts.run(Number(res.lastInsertRowid), t.content)
          turnCount++
          w.turns++
          if (t.ts > updatedTs) updatedTs = t.ts
          if (!preview && t.role === "user" && t.kind === "text") preview = t.content.replace(/\s+/g, " ").slice(0, 160)
        }
      },
      /** append a tool result to its call's turn; false when the call is not indexed */
      mergeToolOutput(callId: string, output: string): boolean {
        const row = w.q.findCall.get(meta.id, callId) as { id: number; content: string } | null
        if (!row) return false
        const content = `${row.content}\n--- output ---\n${output}`
        w.q.delFts.run(row.id, row.content)
        w.q.setContent.run(content, row.id)
        w.q.insFts.run(row.id, content)
        return true
      },
      /** write the session row; skipped while it has no turns */
      save() {
        if (turnCount === 0 && !existing) return false
        w.q.upsertSess.run(
          meta.id, meta.source, sessionIndex, fmtDate(existing?.ts ?? meta.ts), existing?.ts ?? meta.ts, updatedTs,
          title, existing?.directory || meta.directory, meta.agent, meta.parentId, turnCount, preview,
        )
        return true
      },
    }
  }

  /** forget a session entirely (its source file was rewritten) */
  dropSession(id: string) {
    for (const r of this.q.sessTurns.all(id) as { id: number; content: string }[]) this.q.delFts.run(r.id, r.content)
    this.q.delTurns.run(id)
    this.q.delSess.run(id)
    // the turns come back with new ids, the flag scan looks at them again
    this.q.delFlags.run(id)
  }
}

const fillStmts = new WeakMap<
  Database,
  { sel: ReturnType<Database["query"]>; upd: ReturnType<Database["query"]> }
>()

/**
 * Fill model IS NULL turns of one session from its neighboring assistant turns:
 * the nearest model after them (the reply that answered that prompt), else the
 * nearest model before them (unanswered trailing prompt). Never overwrites a model
 * that is already set, so exact source values always win over inferred ones.
 * Call inside a transaction.
 */
export function fillMissingModels(db: Database, sessionId: string): number {
  let s = fillStmts.get(db)
  if (!s) {
    s = {
      sel: db.query("SELECT id, model FROM turns WHERE session_id = ? ORDER BY seq"),
      upd: db.query("UPDATE turns SET model = ? WHERE id = ? AND model IS NULL"),
    }
    fillStmts.set(db, s)
  }
  const rows = s.sel.all(sessionId) as { id: number; model: string | null }[]
  if (rows.length === 0 || rows.every((r) => r.model !== null)) return 0
  const next: (string | null)[] = new Array(rows.length).fill(null)
  let last: string | null = null
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]!.model !== null) last = rows[i]!.model
    next[i] = last
  }
  let prev: string | null = null
  let filled = 0
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i]!.model
    if (m !== null) {
      prev = m
      continue
    }
    const v = next[i] ?? prev
    if (v !== null) {
      s.upd.run(v, rows[i]!.id)
      prev = v
      filled++
    }
  }
  return filled
}
