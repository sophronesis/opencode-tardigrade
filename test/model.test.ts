import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sync } from "../src/indexer"
import { backfillModels } from "../src/model-backfill"
import { openIndex } from "../src/store"
import { DEFAULT_POLICY, sessionsRead, sessionsSearch } from "../src/tools"

function fakeSource(path: string) {
  const db = new Database(path, { create: true })
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, agent TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, model TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  `)
  return db
}

const t0 = Date.now() - 3600_000

function msg(src: Database, sid: string, seq: number, type: string, data: object, ts?: number) {
  const t = ts ?? t0 + seq * 1000
  src.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(`${sid}_m${seq}`, sid, type, seq, t, t, JSON.stringify(data))
}

function baseOpts(dir: string) {
  return {
    sourceDb: join(dir, "src.db"),
    indexDb: join(dir, "index.sqlite"),
    excludeAgentPrefixes: [],
    claudeProjectsDir: null,
    archiveDirs: [],
    claudeHistory: null,
    webDirs: [],
    claudeMemory: false,
    webMemory: false,
  }
}

test("opencode turns record exact assistant/tool model and infer user turns around model switches", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-model-"))
  const src = fakeSource(join(dir, "src.db"))
  src.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("s1", null, "/p", "t", "build", t0, t0, null)
  msg(src, "s1", 0, "user", { text: "first question" })
  msg(src, "s1", 1, "assistant", {
    time: { created: t0 + 1000, completed: t0 + 1500 },
    model: { id: "glm-5.3-flash", providerID: "zai-coding-plan", variant: "max" },
    content: [
      { type: "text", text: "answer one" },
      { type: "tool", name: "shell", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "ok" }] } },
    ],
  })
  msg(src, "s1", 2, "user", { text: "second question after switch" })
  msg(src, "s1", 3, "model-switched", {
    time: { created: t0 + 3000 },
    model: { id: "k3.2-flash", providerID: "kimi-code-plan-global", variant: "max" },
    previous: { id: "glm-5.3-flash", providerID: "zai-coding-plan", variant: "max" },
  })
  msg(src, "s1", 4, "assistant", {
    time: { created: t0 + 4000, completed: t0 + 4500 },
    model: { id: "k3.2-flash", providerID: "kimi-code-plan-global", variant: "max" },
    content: [{ type: "reasoning", text: "reason" }, { type: "text", text: "answer two" }],
  })
  msg(src, "s1", 5, "user", { text: "trailing unanswered question" })

  const opts = baseOpts(dir)
  sync(opts)
  const models = new Database(opts.indexDb)
    .query("SELECT seq, role, model FROM turns WHERE session_id = 's1' ORDER BY seq")
    .all()
  expect(models).toEqual([
    { seq: 0, role: "user", model: "zai-coding-plan/glm-5.3-flash" },
    { seq: 1, role: "assistant", model: "zai-coding-plan/glm-5.3-flash" },
    { seq: 2, role: "assistant", model: "zai-coding-plan/glm-5.3-flash" },
    { seq: 3, role: "user", model: "kimi-code-plan-global/k3.2-flash" },
    { seq: 4, role: "assistant", model: "kimi-code-plan-global/k3.2-flash" },
    { seq: 5, role: "assistant", model: "kimi-code-plan-global/k3.2-flash" },
    { seq: 6, role: "user", model: "kimi-code-plan-global/k3.2-flash" },
  ])
  // model-switched itself is not a conversation turn, and sessions_read exposes model
  const read = sessionsRead(opts.indexDb, DEFAULT_POLICY, { sessionId: "s1" }) as any
  expect(read.turns[3].model).toBe("kimi-code-plan-global/k3.2-flash")
  expect(read.turns.every((t: any) => typeof t.model === "string")).toBe(true)
})

test("streaming user prompt fills model once the assistant reply lands; model-switched fallback when no reply ever records model", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-model-"))
  const src = fakeSource(join(dir, "src.db"))
  src.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("s1", null, "/p", null, "build", t0, t0, null)
  msg(src, "s1", 0, "user", { text: "q1" })
  msg(src, "s1", 1, "assistant", {
    time: { created: t0 + 1000 },
    model: { id: "m-stream", providerID: "p1" },
    content: [{ type: "text", text: "partial" }],
  })
  const opts = baseOpts(dir)
  let r = sync(opts)
  expect(r.turns).toBe(1) // user only; assistant still streaming
  let db = new Database(opts.indexDb)
  expect(db.query("SELECT model FROM turns").get()).toEqual({ model: null })
  db.close()

  // complete the assistant reply; next sync fills the already-indexed user turn too
  src.query("UPDATE session_message SET data = ? WHERE id = 's1_m1'").run(
    JSON.stringify({
      time: { created: t0 + 1000, completed: t0 + 2000 },
      model: { id: "m-stream", providerID: "p1" },
      content: [{ type: "text", text: "full reply" }],
    }),
  )
  r = sync(opts)
  expect(r.turns).toBe(1)
  db = new Database(opts.indexDb)
  expect(db.query("SELECT role, model FROM turns ORDER BY seq").all()).toEqual([
    { role: "user", model: "p1/m-stream" },
    { role: "assistant", model: "p1/m-stream" },
  ])
  db.close()

  // s2 has no assistant turns at all: model comes from model-switched history (before and after the switch)
  src.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("s2", null, "/p", null, "build", t0, t0, null)
  msg(src, "s2", 0, "user", { time: { created: t0 - 500 }, text: "before switch" }, t0 - 500)
  msg(src, "s2", 1, "model-switched", {
    time: { created: t0 },
    model: { id: "m-after", providerID: "p1" },
    previous: { id: "m-before", providerID: "p0" },
  }, t0)
  msg(src, "s2", 2, "user", { time: { created: t0 + 500 }, text: "after switch" }, t0 + 500)
  sync(opts)
  const db2 = new Database(opts.indexDb)
  expect(db2.query("SELECT model FROM turns WHERE session_id = 's2' ORDER BY seq").all()).toEqual([
    { model: "p0/m-before" },
    { model: "p1/m-after" },
  ])
  db2.close()
})

test("claude uses message.model (not requestedModel), skips <synthetic>, infers user/standalone tool turns", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-model-"))
  fakeSource(join(dir, "src.db"))
  const proj = join(dir, "projects", "-p")
  mkdirSync(proj, { recursive: true })
  const sid = "11111111-2222-3333-4444-555555555555"
  const L = (o: object) => JSON.stringify(o) + "\n"
  const iso = (ms: number) => new Date(ms).toISOString()
  writeFileSync(
    join(proj, `${sid}.jsonl`),
    L({ type: "user", uuid: "u1", message: { role: "user", content: "hi" }, timestamp: iso(t0), cwd: "/p" }) +
      L({ type: "assistant", uuid: "a1", requestedModel: "claude-opus-5-5", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "hello" }] }, timestamp: iso(t0 + 1000) }) +
      L({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "unknown", content: "orphan result" }] }, timestamp: iso(t0 + 1500) }) +
      L({ type: "assistant", uuid: "a2", requestedModel: "claude-opus-5-5", message: { model: "z-ai/glm-5.3-flash", content: [{ type: "text", text: "fallback reply" }] }, timestamp: iso(t0 + 2000) }) +
      L({ type: "assistant", uuid: "a3", message: { model: "<synthetic>", content: [{ type: "text", text: "synthetic note" }] }, timestamp: iso(t0 + 3000) }),
  )
  const opts = { ...baseOpts(dir), claudeProjectsDir: join(dir, "projects") }
  sync(opts)
  const read = sessionsRead(opts.indexDb, DEFAULT_POLICY, { sessionId: sid }) as any
  expect(read.turns.map((t: any) => [t.role, t.model])).toEqual([
    ["user", "claude-opus-5-5"],
    ["assistant", "claude-opus-5-5"],
    ["tool", "z-ai/glm-5.3-flash"], // next modeled reply after it
    ["assistant", "z-ai/glm-5.3-flash"],
    ["assistant", "z-ai/glm-5.3-flash"], // <synthetic> treated as unknown -> inferred from neighbor
  ])
})

test("schema v5 migration is re-entrant and auto-backfills pre-existing NULL models once on full sync", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-model-"))
  const src = fakeSource(join(dir, "src.db"))
  src.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("s1", null, "/p", null, "build", t0, t0, null)
  msg(src, "s1", 0, "user", { text: "old question" })
  msg(src, "s1", 1, "assistant", {
    time: { created: t0 + 1000, completed: t0 + 1200 },
    model: { id: "glm-5.3-flash", providerID: "zai-coding-plan" },
    content: [{ type: "text", text: "old answer" }],
  })
  const opts = baseOpts(dir)
  sync(opts)

  // pretend the index was written before v5: NULL models, old schema_version, backfill flag cleared
  let db = openIndex(opts.indexDb)
  db.exec("UPDATE turns SET model = NULL; DELETE FROM meta WHERE key = 'model_backfill_v1'; UPDATE meta SET value = '4' WHERE key = 'schema_version';")
  db.close()

  // full sync with nothing new in source triggers the one-time backfill
  sync(opts)
  db = new Database(opts.indexDb)
  expect(db.query("SELECT model FROM turns WHERE session_id = 's1' ORDER BY seq").all()).toEqual([
    { model: "zai-coding-plan/glm-5.3-flash" },
    { model: "zai-coding-plan/glm-5.3-flash" },
  ])
  expect(db.query("SELECT value FROM meta WHERE key = 'model_backfill_v1'").get()).toEqual({ value: "done" })
  expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: "5" })
  // an older plugin process still running in memory writes schema_version = 4 back; reopening must not throw
  db.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'")
  db.close()

  openIndex(opts.indexDb).close()
  db = new Database(opts.indexDb)
  expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: "5" })
  expect(db.query("SELECT COUNT(*) AS n FROM turns WHERE model IS NOT NULL").get()).toEqual({ n: 2 })
  db.close()

  // explicit --force backfill re-fills NULLs and reports skipped=false; default call self-skips
  const forced = backfillModels(opts, true)
  expect(forced.skipped).toBe(false)
  expect(backfillModels(opts).skipped).toBe(true)

  // search hits include model
  const hits = (sessionsSearch(opts.indexDb, DEFAULT_POLICY, { query: "answer" }) as any).hits
  expect(hits[0].model).toBe("zai-coding-plan/glm-5.3-flash")
})
