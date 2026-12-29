import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { detectCaller } from "../src/caller"
import { sync } from "../src/indexer"
import plugin from "../src/index"
import { DEFAULT_POLICY, sessionsList, sessionsQuery, sessionsRead, sessionsSearch } from "../src/tools"

// a /proc/<pid>/stat with the fields detectCaller reads: ppid (4) and starttime (22)
function fakeProc(root: string, pid: number, comm: string, ppid: number, start = "1000") {
  mkdirSync(join(root, String(pid)), { recursive: true })
  const rest = ["S", String(ppid), ...Array(17).fill("0"), start, "0", "0"]
  writeFileSync(join(root, String(pid), "stat"), `${pid} (${comm}) ${rest.join(" ")}\n`)
}

test("detectCaller: nearest claude or opencode above, guarded and overridable", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  const proc = join(dir, "proc")
  const sessions = join(dir, "sessions")
  mkdirSync(sessions)
  // bun (300) <- zsh (200) <- claude (100) <- electron (50)
  fakeProc(proc, 300, "bun", 200)
  fakeProc(proc, 200, "zsh", 100)
  fakeProc(proc, 100, "claude", 50, "555")
  fakeProc(proc, 50, "electron", 1)
  writeFileSync(join(sessions, "100.json"), JSON.stringify({ pid: 100, sessionId: "cc-live", procStart: "555" }))
  const at = (pid: number, env: Record<string, string> = {}) => detectCaller({ pid, env, procRoot: proc, claudeSessionsDir: sessions })

  expect(at(300)).toEqual({ sessionId: "cc-live", via: "claude pid 100" })
  // the file is the live value: after /clear it differs from what the env said at start
  expect(at(300, { CLAUDE_CODE_SESSION_ID: "cc-at-start" }).sessionId).toBe("cc-live")
  // the pid came back as another claude: the file is stale, the exported id of the nearest claude wins
  writeFileSync(join(sessions, "100.json"), JSON.stringify({ pid: 100, sessionId: "cc-dead", procStart: "1" }))
  expect(at(300, { CLAUDE_CODE_SESSION_ID: "cc-env" })).toEqual({ sessionId: "cc-env", via: "CLAUDE_CODE_SESSION_ID" })
  expect(at(300).sessionId).toBeNull()

  // opencode's shell tool between: OPENCODE_SESSION_ID, never the claude further up
  fakeProc(proc, 400, "bun", 410)
  fakeProc(proc, 410, "bash", 420)
  fakeProc(proc, 420, ".opencode-wrapp", 100)
  writeFileSync(join(sessions, "100.json"), JSON.stringify({ pid: 100, sessionId: "cc-live", procStart: "555" }))
  expect(at(400, { OPENCODE_SESSION_ID: "ses_oc", CLAUDE_CODE_SESSION_ID: "cc-env" })).toEqual({ sessionId: "ses_oc", via: "OPENCODE_SESSION_ID" })
  // an opencode process that did not say which session (an MCP server it started): nothing to leave out
  expect(at(400, { CLAUDE_CODE_SESSION_ID: "cc-env" }).sessionId).toBeNull()

  // comm with spaces and parens does not shift the fields
  fakeProc(proc, 500, "we (ird) name", 100)
  expect(at(500).sessionId).toBe("cc-live")

  // TARDIGRADE_SESSION_ID beats everything, empty turns it off
  expect(at(300, { TARDIGRADE_SESSION_ID: "forced" }).sessionId).toBe("forced")
  expect(at(300, { TARDIGRADE_SESSION_ID: "" }).sessionId).toBeNull()

  // no /proc: the env alone
  const bare = (env: Record<string, string>) => detectCaller({ pid: 1234, env, procRoot: join(dir, "none"), claudeSessionsDir: sessions })
  expect(bare({ CLAUDE_CODE_SESSION_ID: "cc-env" }).sessionId).toBe("cc-env")
  expect(bare({ OPENCODE_SESSION_ID: "ses_oc", CLAUDE_CODE_SESSION_ID: "cc-env" }).sessionId).toBe("ses_oc")
  expect(bare({}).sessionId).toBeNull()
})

const old = Date.now() - 3600_000
const S = "aaaaaaaa-0000-0000-0000-000000000001" // compacted once: seq 2 is the summary
const T = "aaaaaaaa-0000-0000-0000-000000000002"
const N = "aaaaaaaa-0000-0000-0000-000000000003" // never compacted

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
  const t = (s: number) => new Date(old + s * 1000).toISOString()
  const L = (o: object) => JSON.stringify(o) + "\n"
  const user = (uuid: string, text: string, s: number, extra: object = {}) =>
    L({ type: "user", uuid, message: { role: "user", content: text }, timestamp: t(s), cwd: "/home/sph/p", ...extra })
  const said = (uuid: string, text: string, s: number) => L({ type: "assistant", uuid, message: { id: uuid, content: [{ type: "text", text }] }, timestamp: t(s) })
  writeFileSync(
    join(proj, `${S}.jsonl`),
    user("s1", "first marker question", 1) +
      said("s2", "first marker answer", 2) +
      user("s3", "compact summary marker", 3, { isCompactSummary: true }) +
      user("s4", "second marker question", 4) +
      said("s5", "second marker answer", 5),
  )
  writeFileSync(join(proj, `${T}.jsonl`), user("t1", "other marker", 6))
  writeFileSync(join(proj, `${N}.jsonl`), user("n1", "fresh marker question", 7) + said("n2", "fresh marker answer", 8))
  const opts = { sourceDb: join(dir, "src.db"), claudeProjectsDir: join(dir, "projects"), indexDb: join(dir, "index.sqlite"), excludeAgentPrefixes: [] }
  expect(sync(opts).turns).toBe(8)
  return { dir, opts }
}

const hitsOf = (r: any) => r.hits.map((h: any) => `${h.sessionId.slice(-1)}${h.seq}`).sort()

test("own session: turns since the last compaction are left out of search, list, read and query", () => {
  const { opts } = fixture()
  const db = opts.indexDb
  const P = DEFAULT_POLICY
  expect((sessionsRead(db, P, { sessionId: S }) as any).turns[2].kind).toBe("compaction")

  // search: S keeps what came before its compaction; the rest is counted, not returned
  expect(hitsOf(sessionsSearch(db, P, { query: "marker" }))).toEqual(["10", "11", "12", "13", "14", "20", "30", "31"])
  let r = sessionsSearch(db, P, { query: "marker" }, { sessionId: S }) as any
  expect(hitsOf(r)).toEqual(["10", "11", "20", "30", "31"])
  expect(r.skippedOwn).toEqual({ sessionId: S, fromSeq: 2, hits: 3 })
  r = sessionsSearch(db, P, { query: "marker", includeCurrentSession: true }, { sessionId: S }) as any
  expect(r.hits.length).toBe(8)
  expect(r.skippedOwn).toBeUndefined()
  // never compacted: all of it is in context
  r = sessionsSearch(db, P, { query: "marker" }, { sessionId: N }) as any
  expect(hitsOf(r)).toEqual(["10", "11", "12", "13", "14", "20"])
  expect(r.skippedOwn).toEqual({ sessionId: N, fromSeq: 0, hits: 2 })
  // the count follows the other filters, and nothing is reported when nothing was left out
  expect((sessionsSearch(db, P, { query: "marker", role: "assistant" }, { sessionId: S }) as any).skippedOwn.hits).toBe(1)
  expect((sessionsSearch(db, P, { query: "other" }, { sessionId: S }) as any).skippedOwn).toBeUndefined()
  // a caller the index doesn't know yet (its first turn not written): nothing changes
  expect((sessionsSearch(db, P, { query: "marker" }, { sessionId: "ses_unknown" }) as any).hits.length).toBe(8)
  // the auto-quoting retry still works with the extra clause
  r = sessionsSearch(db, P, { query: "marker-question" }, { sessionId: S }) as any
  expect(r.rewrittenQuery).toBe('"marker-question"')
  expect(hitsOf(r)).toEqual(["10", "30"])
  expect(r.skippedOwn.hits).toBe(1)

  // list: hidden only while all of it is in context
  let l = sessionsList(db, P, {}, { sessionId: N }) as any
  expect(l.totalSessions).toBe(2)
  expect(l.sessions.map((s: any) => s.sessionId)).not.toContain(N)
  expect(l.skippedOwn).toEqual({ sessionId: N })
  l = sessionsList(db, P, {}, { sessionId: S }) as any
  expect(l.totalSessions).toBe(3)
  expect(l.skippedOwn).toBeUndefined()
  expect((sessionsList(db, P, { includeCurrentSession: true }, { sessionId: N }) as any).totalSessions).toBe(3)

  // read: its own session stops where the context begins
  let d = sessionsRead(db, P, { sessionId: S }, { sessionId: S }) as any
  expect(d.turns.map((x: any) => x.seq)).toEqual([0, 1])
  expect(d.skippedOwn).toEqual({ fromSeq: 2 })
  d = sessionsRead(db, P, { sessionId: S, toSeq: 1 }, { sessionId: S }) as any
  expect(d.turns.map((x: any) => x.seq)).toEqual([0, 1])
  expect(d.skippedOwn).toBeUndefined()
  expect((sessionsRead(db, P, { sessionId: S }, { sessionId: T }) as any).turns.length).toBe(5)
  expect((sessionsRead(db, P, { sessionId: S, includeCurrentSession: true }, { sessionId: S }) as any).turns.length).toBe(5)
  d = sessionsRead(db, P, { sessionId: N }, { sessionId: N }) as any
  expect(d.turns).toEqual([])
  expect(d.skippedOwn).toEqual({ fromSeq: 0 })

  // query: turns / sessions are views without the caller's context, main.* has everything
  const rows = (sql: string, caller: string | null, extra: object = {}) => {
    const q = sessionsQuery(db, P, { sql, ...extra }, { sessionId: caller }) as any
    return { rows: JSON.parse(q.text).rows, skippedOwn: q.skippedOwn }
  }
  let q = rows("SELECT session_id, seq FROM turns ORDER BY session_id, seq", S)
  expect(q.rows.length).toBe(5)
  expect(q.skippedOwn).toEqual({ sessionId: S, fromSeq: 2 })
  expect(rows("SELECT COUNT(*) AS n FROM main.turns", S).rows[0].n).toBe(8)
  expect(rows("SELECT COUNT(*) AS n FROM sessions", S).rows[0].n).toBe(3)
  expect(rows("SELECT COUNT(*) AS n FROM sessions", N).rows[0].n).toBe(2)
  q = rows("SELECT t.session_id, snippet(turns_fts, 0, '[', ']', '...', 8) AS s FROM turns_fts JOIN turns t ON t.id = turns_fts.rowid WHERE turns_fts MATCH 'marker'", S)
  expect(q.rows.length).toBe(5)
  expect(q.rows[0].s).toContain("[marker]")
  expect(rows("SELECT COUNT(*) AS n FROM turns", S, { includeCurrentSession: true }).rows[0].n).toBe(8)
  expect(rows("SELECT COUNT(*) AS n FROM turns", null).rows[0].n).toBe(8)
  // the views live on that one read-only connection: nothing is left behind in the index
  const raw = new Database(db, { readonly: true })
  expect(raw.query("SELECT COUNT(*) AS n FROM turns").get()).toEqual({ n: 8 })
  raw.close()
  // still read-only
  expect(() => sessionsQuery(db, P, { sql: "WITH x AS (SELECT 1) DELETE FROM turns" }, { sessionId: S })).toThrow()
})

test("MCP server: the session from the environment is left out", async () => {
  const { dir, opts } = fixture()
  writeFileSync(join(dir, "history.jsonl"), "")
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/mcp.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      XDG_DATA_HOME: join(dir, "xdg"),
      TARDIGRADE_INDEX_DB: opts.indexDb,
      TARDIGRADE_SOURCE_DB: opts.sourceDb,
      TARDIGRADE_CLAUDE_DIR: opts.claudeProjectsDir,
      TARDIGRADE_ARCHIVE_DIRS: "",
      TARDIGRADE_WEB_DIRS: "",
      TARDIGRADE_CLAUDE_HISTORY: join(dir, "history.jsonl"),
      TARDIGRADE_SESSION_ID: S,
    },
  })
  const call = (id: number, name: string, args: object) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n"
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n")
  proc.stdin.write(call(2, "sessions_search", { query: "marker" }))
  proc.stdin.write(call(3, "sessions_search", { query: "marker", includeCurrentSession: true }))
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }) + "\n")
  proc.stdin.end()
  const out = (await new Response(proc.stdout).text()).trim().split("\n").map((l) => JSON.parse(l))
  await proc.exited
  const byId = (id: number) => out.find((m) => m.id === id)
  expect(byId(1).result.instructions).toContain("left out of every result")
  const own = JSON.parse(byId(2).result.content[0].text)
  expect(hitsOf(own)).toEqual(["10", "11", "20", "30", "31"])
  expect(own.skippedOwn).toEqual({ sessionId: S, fromSeq: 2, hits: 3 })
  expect(JSON.parse(byId(3).result.content[0].text).hits.length).toBe(8)
  for (const t of byId(4).result.tools) expect(t.inputSchema.properties.includeCurrentSession.type).toBe("boolean")
})

test("opencode plugin: the session the tool call names is left out", async () => {
  const { opts } = fixture()
  const tools: Record<string, any> = {}
  const blocks: any[] = []
  let hook: any
  const stop = await plugin.setup({
    options: { ...opts, archiveDirs: [], claudeHistory: false, webDirs: [], claudeMemory: false, webMemory: false },
    tool: {
      transform: async (fn: any) => {
        fn({ add: (t: any) => (tools[t.name] = t) })
        return { dispose() {} }
      },
    },
    session: {
      hook: async (_name: string, h: any) => {
        hook = h
        return { dispose() {} }
      },
    },
  })
  const run = async (name: string, input: object, sessionID?: string) =>
    JSON.parse((await tools[name].execute(input, sessionID ? { sessionID, agent: "build", messageID: "msg_1", id: "call_1" } : undefined)).content)
  let r = await run("sessions_search", { query: "marker" }, S)
  expect(hitsOf(r)).toEqual(["10", "11", "20", "30", "31"])
  expect(r.skippedOwn.hits).toBe(3)
  // no context (an older opencode): nothing is left out
  expect((await run("sessions_search", { query: "marker" })).hits.length).toBe(8)
  r = await run("sessions_list", {}, N)
  expect(r.totalSessions).toBe(2)
  r = await run("sessions_read", { sessionId: S }, S)
  expect(r.turns.length).toBe(2)
  r = await run("sessions_query", { sql: "SELECT COUNT(*) AS n FROM turns" }, S)
  expect(JSON.parse(r.text).rows[0].n).toBe(5)
  // the system block tells the model so
  const event = { sessionID: S, tools: { sessions_search: {} }, system: blocks }
  hook(event)
  expect(blocks[0].text).toContain(`Your own session (${S}) is in the log too`)
  await stop()
})
