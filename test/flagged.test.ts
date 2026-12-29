import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handoffCarriesFlag, SAFEGUARD_ERROR, scanFlags } from "../src/flagged"
import { sync } from "../src/indexer"
import { openIndex, Writer } from "../src/store"
import { DEFAULT_POLICY, sessionsList, sessionsQuery, sessionsRead, sessionsSearch, TOOL_SPECS } from "../src/tools"

const F = "bbbbbbbb-0000-0000-0000-00000000000f" // flagged mid-session, then a handoff back, then the user again
const G = "bbbbbbbb-0000-0000-0000-00000000000a" // the continuation T3 started: a handoff carrying the flag
const H = "bbbbbbbb-0000-0000-0000-00000000000b" // a handoff after another error: not flagged
const Q = "bbbbbbbb-0000-0000-0000-00000000000c" // quotes the error text in tool output and a reply: not flagged

const SG = "API Error: Opus 5.6's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations."
const item = (kind: string, status = "completed") =>
  `[Historical assistant; ${kind}; thread=th1; run=run:thread:th1:ordinal:1; item=turn-item:provider:claudeAgent:native-item:x; status=${status}; run-status=failed]`
const handoff = (mode: string, body: string) => `Context handoff (${mode}):\nProvider context handoff. Thread: th1\n${body}\n\nUser message: Continue where you left off.`

const old = Date.now() - 3600_000
const t = (s: number) => new Date(old + s * 1000).toISOString()
const L = (o: object) => JSON.stringify(o) + "\n"
const user = (uuid: string, text: string, s: number) => L({ type: "user", uuid, message: { role: "user", content: text }, timestamp: t(s), cwd: "/home/sph/p" })
const said = (uuid: string, text: string, s: number) => L({ type: "assistant", uuid, message: { id: uuid, content: [{ type: "text", text }] }, timestamp: t(s) })
const apiError = (uuid: string, text: string, s: number) =>
  L({ type: "assistant", uuid, isApiErrorMessage: true, message: { id: uuid, model: "<synthetic>", content: [{ type: "text", text }] }, timestamp: t(s) })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  new Database(join(dir, "src.db"), { create: true }).exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, agent TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);`)
  const proj = join(dir, "projects", "-home-sph-p")
  mkdirSync(proj, { recursive: true })
  const fFile = join(proj, `${F}.jsonl`)
  writeFileSync(
    fFile,
    user("f1", "ask about widgets", 1) + // 0
      said("f2", "widget answer one", 2) + // 1
      user("f3", "second widget question", 3) + // 2
      apiError("f4", SG, 4) + // 3 text + 4 error, one message
      user("f5", handoff("delta_since_target_last_seen", `${item("assistant_message")}\nwidget delta from the other model`), 5) + // 5
      said("f6", "widget after the flag", 6), // 6
  )
  writeFileSync(
    join(proj, `${G}.jsonl`),
    user("g1", handoff("full_thread_summary", `[Historical user; user_message; thread=th1]\nsecond widget question\n${item("error")}\n${SG}`), 7) + // 0
      said("g2", "widget continued on another model", 8) + // 1
      user("g3", "Continue where you left off.", 9) + // 2: T3's, not the user's
      said("g4", "more widget work", 10), // 3
  )
  writeFileSync(
    join(proj, `${H}.jsonl`),
    user("h1", handoff("full_thread_summary", `[Historical user; user_message; thread=th2]\nwidget question\n${item("error")}\nClaude API rate limit reached. Try again later.`), 11) +
      said("h2", "widget fine", 12),
  )
  const quoted = `${SG}\n${item("error")}\n${SG}`
  writeFileSync(
    join(proj, `${Q}.jsonl`),
    user("q1", "why did the widget thing fail", 13) + // 0
      L({ type: "assistant", uuid: "q2", message: { id: "q2", content: [{ type: "tool_use", id: "tq", name: "Bash", input: { command: "grep safeguards log" } }] }, timestamp: t(14) }) + // 1
      L({ type: "user", uuid: "q3", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tq", content: quoted }] }, timestamp: t(15) }) + // output into 1
      said("q4", `the widget run hit ${SG}`, 16), // 2
  )
  const opts = { sourceDb: join(dir, "src.db"), claudeProjectsDir: join(dir, "projects"), indexDb: join(dir, "index.sqlite"), excludeAgentPrefixes: [] }
  expect(sync(opts).turns).toBe(16)
  return { dir, opts, fFile }
}

const windows = (db: string) => {
  const d = new Database(db, { readonly: true })
  try {
    return d.query("SELECT session_id AS s, from_seq AS f, to_seq AS t FROM flagged ORDER BY s, f").all().map((r: any) => `${r.s.slice(-1)}${r.f}..${r.t ?? "end"}`)
  } finally {
    d.close()
  }
}
const hitsOf = (r: any) => r.hits.map((h: any) => `${h.sessionId.slice(-1)}${h.seq}`).sort()

test("flag markers: the error text, T3's failed-run item, nothing else", () => {
  expect(SAFEGUARD_ERROR.test(SG)).toBe(true)
  expect(SAFEGUARD_ERROR.test("API Error: Output blocked by content filtering policy")).toBe(true)
  expect(SAFEGUARD_ERROR.test("Claude Code is unable to respond to this request, which appears to violate our Usage Policy")).toBe(true)
  expect(SAFEGUARD_ERROR.test("Insufficient balance or no resource package. Please recharge.")).toBe(false)
  expect(handoffCarriesFlag(handoff("full_thread_summary", `${item("error")}\n${SG}`))).toBe(true)
  expect(handoffCarriesFlag(handoff("full_thread_summary", `${item("error")}\nClaude Code: ${SG}`))).toBe(true)
  expect(handoffCarriesFlag(handoff("full_thread_summary", `${item("error")}\nClaude API rate limit reached.`))).toBe(false)
  // the error quoted inside some other item (a command's output, a reply) is no failed run
  expect(handoffCarriesFlag(handoff("full_thread_summary", `${item("command_execution")}\n${SG}`))).toBe(false)
  expect(handoffCarriesFlag(handoff("full_thread_summary", `${item("command_execution")}\n  ${item("error")}\n${SG}`))).toBe(false)
  expect(handoffCarriesFlag(`not a handoff\n${item("error")}\n${SG}`)).toBe(false)
})

test("turns run right after a safeguards flag are left out of search, list, read and query", () => {
  const { opts, fFile } = fixture()
  const db = opts.indexDb
  const P = DEFAULT_POLICY
  // F from the error's text block on, open while the user has not written again; G whole; H and Q nothing
  expect(windows(db)).toEqual(["a0..end", "f3..end"])

  // search
  let r = sessionsSearch(db, P, { query: "widget" }) as any
  expect(hitsOf(r)).toEqual(["b0", "b1", "c0", "c2", "f0", "f1", "f2"])
  expect(r.skippedFlagged).toEqual({ hits: 5 })
  r = sessionsSearch(db, P, { query: "widget", includeFlagged: true }) as any
  expect(r.hits.length).toBe(12)
  expect(r.skippedFlagged).toBeUndefined()
  // the error text itself: only the quotes in Q are found, the flags are inside their windows
  r = sessionsSearch(db, P, { query: '"safeguards flagged"' }) as any
  expect(hitsOf(r)).toEqual(["c1", "c2"])
  expect(r.skippedFlagged).toEqual({ hits: 3 })
  // own-session and flag filters together: counted once each
  r = sessionsSearch(db, P, { query: "widget" }, { sessionId: F }) as any
  expect(hitsOf(r)).toEqual(["b0", "b1", "c0", "c2"])
  expect(r.skippedOwn.hits).toBe(5)
  expect(r.skippedFlagged).toEqual({ hits: 3 })

  // list: G is a window from its first turn, nothing in it to show
  let l = sessionsList(db, P, {}) as any
  expect(l.sessions.map((s: any) => s.sessionId).sort()).toEqual([H, Q, F].sort())
  expect(l.totalSessions).toBe(3)
  expect(l.skippedFlagged).toEqual({ sessions: 1 })
  expect((sessionsList(db, P, { includeFlagged: true }) as any).totalSessions).toBe(4)

  // read: the window is skipped and named
  let d = sessionsRead(db, P, { sessionId: F }) as any
  expect(d.turns.map((x: any) => x.seq)).toEqual([0, 1, 2])
  expect(d.skippedFlagged).toEqual({ windows: [{ fromSeq: 3, toSeq: null }] })
  expect((sessionsRead(db, P, { sessionId: F, toSeq: 2 }) as any).skippedFlagged).toBeUndefined()
  d = sessionsRead(db, P, { sessionId: G }) as any
  expect(d.turns).toEqual([])
  expect(d.skippedFlagged).toEqual({ windows: [{ fromSeq: 0, toSeq: null }] })
  expect((sessionsRead(db, P, { sessionId: G, includeFlagged: true }) as any).turns.length).toBe(4)

  // query: the views leave the windows out, main.* and flagged are there
  const q = (sql: string, extra: object = {}) => {
    const res = sessionsQuery(db, P, { sql, ...extra }) as any
    return { rows: JSON.parse(res.text).rows, skippedFlagged: res.skippedFlagged }
  }
  let x = q("SELECT COUNT(*) AS n FROM turns")
  expect(x.rows[0].n).toBe(8)
  expect(x.skippedFlagged).toEqual({ turns: 8 })
  expect(q("SELECT COUNT(*) AS n FROM main.turns").rows[0].n).toBe(16)
  expect(q("SELECT COUNT(*) AS n FROM sessions").rows[0].n).toBe(3)
  expect(q("SELECT COUNT(*) AS n FROM turns", { includeFlagged: true }).rows[0].n).toBe(16)
  expect(q("SELECT session_id, from_seq, to_seq FROM flagged ORDER BY session_id").rows.length).toBe(2)
  x = q("SELECT t.session_id, t.seq FROM turns_fts JOIN turns t ON t.id = turns_fts.rowid WHERE turns_fts MATCH 'widget'")
  expect(x.rows.length).toBe(7)
  // own session and flags in one view
  const own = sessionsQuery(db, P, { sql: "SELECT COUNT(*) AS n FROM turns" }, { sessionId: Q }) as any
  expect(JSON.parse(own.text).rows[0].n).toBe(5)

  // the user writes again: the window closes there, what follows is searchable
  appendFileSync(fFile, user("f7", "next widget question", 17) + said("f8", "widget later answer", 18))
  expect(sync(opts).turns).toBe(2)
  expect(windows(db)).toEqual(["a0..end", "f3..7"])
  r = sessionsSearch(db, P, { query: "widget", sessionIds: [F] }) as any
  expect(hitsOf(r)).toEqual(["f0", "f1", "f2", "f7", "f8"])
  expect(r.skippedFlagged).toEqual({ hits: 2 })
  d = sessionsRead(db, P, { sessionId: F }) as any
  expect(d.turns.map((x: any) => x.seq)).toEqual([0, 1, 2, 7, 8])
  expect(d.skippedFlagged).toEqual({ windows: [{ fromSeq: 3, toSeq: 7 }] })
})

test("scan: catches up with turns another process wrote, rebuilds from scratch, forgets dropped sessions", () => {
  const { opts } = fixture()
  const db = opts.indexDb
  // an older tardigrade writes a flagged opencode message (reasoning, text, error: one message) without scanning
  const idx = openIndex(db)
  const ins = idx.query(`INSERT INTO turns (session_id, source, session_index, seq, msg_seq, msg_id, ts, date, role, kind, tool, content)
    VALUES ('ses_x', 'opencode', 9, ?, ?, ?, 0, '2026/12/29 00:00', ?, ?, NULL, ?)`)
  ins.run(0, 0, "m1", "user", "text", "hi")
  ins.run(1, 1, "m2", "assistant", "reasoning", "thinking")
  ins.run(2, 1, "m2", "assistant", "text", "partial")
  ins.run(3, 1, "m2", "assistant", "error", SG)
  idx.close()
  sync(opts)
  // from the first part of the flagged message
  expect(windows(db)).toEqual(["a0..end", "f3..end", "x1..end"])

  // start over: same windows
  const raw = new Database(db)
  raw.exec("DELETE FROM flagged; DELETE FROM meta WHERE key = 'flag_scan_id'")
  raw.close()
  sync(opts)
  expect(windows(db)).toEqual(["a0..end", "f3..end", "x1..end"])

  // a session dropped (its file rewritten) takes its windows along; the scan finds them again on re-insert
  const w = openIndex(db)
  new Writer(w).dropSession(G)
  // the newest turns gone: nothing new for the scan, no rebuild either (the other windows stay)
  w.exec("DELETE FROM turns WHERE session_id = 'ses_x' AND seq = 3")
  expect(scanFlags(w)).toBe(0)
  w.close()
  expect(windows(db)).toEqual(["f3..end", "x1..end"])
  // a turns table built anew (its id counter starts over) is looked at again from the start
  const r2 = openIndex(db)
  r2.exec("DELETE FROM turns; DELETE FROM sqlite_sequence WHERE name = 'turns'")
  r2.exec("INSERT INTO turns (session_id, source, session_index, seq, msg_seq, msg_id, ts, date, role, kind, content) VALUES ('ses_y', 'opencode', 1, 0, 0, 'm', 0, '2026/12/29 00:00', 'assistant', 'error', 'API Error: Output blocked by content filtering policy')")
  expect(scanFlags(r2)).toBe(1)
  r2.close()
  expect(windows(db)).toEqual(["y0..end"])
})

test("every tool takes includeFlagged", () => {
  for (const spec of TOOL_SPECS) expect(Object.keys(spec.input.properties)).toContain("includeFlagged")
})
