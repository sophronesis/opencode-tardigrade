import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sync } from "../src/indexer"
import { DEFAULT_POLICY, quoteBareTerms, sessionsList, sessionsRead, sessionsSearch } from "../src/tools"

// minimal slice of opencode.db's schema (opencode 2.4)
function fakeSource(path: string) {
  const db = new Database(path, { create: true })
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, agent TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  `)
  return db
}

const old = Date.now() - 3600_000

function msg(db: Database, sid: string, seq: number, type: string, data: object) {
  db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(`${sid}_m${seq}`, sid, type, seq, old, old, JSON.stringify(data))
}

test("indexes inline and session_part content, skips forks, waits for streaming", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  const src = fakeSource(join(dir, "src.db"))
  const opts = { sourceDb: join(dir, "src.db"), indexDb: join(dir, "index.sqlite"), excludeAgentPrefixes: ["opencode-memory-"] }

  src.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run("s1", null, "/p/nixos", "t1", "build", old, old)
  src.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run("fork", "s1", "/p/nixos", null, "opencode-memory-extract", old, old)
  msg(src, "s1", 0, "user", { time: { created: old }, text: "why does accept-dns break?" })
  // old shape: content inline
  msg(src, "s1", 1, "assistant", {
    time: { created: old, completed: old },
    content: [
      { type: "reasoning", text: "check resolv.conf" },
      { type: "tool", name: "shell", state: { status: "completed", input: { command: "cat /etc/resolv.conf" }, content: [{ type: "text", text: "nameserver 100.100.100.100" }] } },
      { type: "text", text: "tailscaled owns resolv.conf" },
    ],
  })
  // new shape: content in session_part
  msg(src, "s1", 2, "assistant", { time: { created: old, completed: old }, content: [] })
  src.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("s1_m2", "s1", 0, "text", null, old, old, JSON.stringify({ type: "text", text: "fixed via the netns wrapper" }))
  msg(src, "s1", 3, "idle", {})
  msg(src, "fork", 0, "user", { text: "extract memories" })

  let r = sync(opts)
  expect(r.done).toBe(true)
  expect(r.sessions).toBe(1)
  expect(r.turns).toBe(5)

  const read = sessionsRead(opts.indexDb, DEFAULT_POLICY, { sessionId: "s1" }) as any
  expect(read.turns.map((t: any) => t.kind)).toEqual(["text", "reasoning", "tool", "text", "text"])
  expect(read.turns[2].content).toContain("nameserver 100.100.100.100")

  // a still-streaming last assistant message is held back, then picked up once completed
  msg(src, "s1", 4, "user", { time: { created: old }, text: "and on reboot?" })
  msg(src, "s1", 5, "assistant", { time: { created: old }, content: [{ type: "text", text: "partial" }] })
  r = sync(opts)
  expect(r.turns).toBe(1)
  src.query("UPDATE session_message SET data = ? WHERE id = 's1_m5'").run(
    JSON.stringify({ time: { created: old, completed: old }, content: [{ type: "text", text: "survives reboots" }] }),
  )
  r = sync(opts)
  expect(r.turns).toBe(1)
  expect(sync(opts).turns).toBe(0)

  const hits = (sessionsSearch(opts.indexDb, DEFAULT_POLICY, { query: "netns" }) as any).hits
  expect(hits.length).toBe(1)
  expect(hits[0].seq).toBe(4)

  // bare punctuation gets auto-quoted on retry
  const res = sessionsSearch(opts.indexDb, DEFAULT_POLICY, { query: "accept-dns" }) as any
  expect(res.rewrittenQuery).toBe('"accept-dns"')
  expect(res.hits.length).toBe(1)
})

test("sliced sync equals one-shot sync", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  const src = fakeSource(join(dir, "src.db"))
  for (let s = 0; s < 5; s++) {
    src.query("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run(`s${s}`, null, "/p", null, "build", old + s, old)
    for (let i = 0; i < 7; i++) msg(src, `s${s}`, i, "user", { text: `message ${s}-${i}` })
  }
  const a = { sourceDb: join(dir, "src.db"), indexDb: join(dir, "a.sqlite"), excludeAgentPrefixes: [] }
  const b = { ...a, indexDb: join(dir, "b.sqlite") }
  sync(a)
  let n = 0
  while (!sync(b, 3).done) n++
  expect(n).toBeGreaterThan(5)
  const dump = (p: string) => new Database(p).query("SELECT session_id, seq, content FROM turns ORDER BY session_id, seq").all()
  expect(dump(b.indexDb)).toEqual(dump(a.indexDb))
})

test("indexes Claude Code transcripts incrementally, merges tool results, subagents are children", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  fakeSource(join(dir, "src.db")) // empty opencode db
  const proj = join(dir, "projects", "-home-sph-p")
  const sid = "11111111-2222-3333-4444-555555555555"
  mkdirSync(join(proj, sid, "subagents"), { recursive: true })
  const file = join(proj, `${sid}.jsonl`)
  const t = (s: number) => new Date(old + s * 1000).toISOString()
  const L = (o: object) => JSON.stringify(o) + "\n"
  writeFileSync(
    file,
    L({ type: "user", isMeta: true, message: { role: "user", content: "caveat noise" }, timestamp: t(0), cwd: "/home/sph/p" }) +
      L({ type: "user", uuid: "u1", message: { role: "user", content: "why is the noctalia tray empty?" }, timestamp: t(1), cwd: "/home/sph/p" }) +
      L({ type: "api-request", blob: "x".repeat(1000) }) +
      L({ type: "assistant", uuid: "a1", message: { id: "m1", content: [{ type: "thinking", thinking: "check qt platform theme" }] }, timestamp: t(2) }) +
      L({ type: "assistant", uuid: "a2", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "env | grep QT" } }] }, timestamp: t(3) }) +
      L({ type: "custom-title", customTitle: "Noctalia tray", sessionId: sid }),
  )
  const opts = {
    sourceDb: join(dir, "src.db"),
    claudeProjectsDir: join(dir, "projects"),
    indexDb: join(dir, "index.sqlite"),
    excludeAgentPrefixes: [],
  }
  let r = sync(opts)
  expect(r.turns).toBe(3)
  // tool result arrives in a later sync, gets appended to its tool_use turn; plus a partial line at EOF
  appendFileSync(
    file,
    L({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "QT_QPA_PLATFORMTHEME=gnome" }] }, timestamp: t(4) }) +
      L({ type: "assistant", uuid: "a3", message: { id: "m2", content: [{ type: "text", text: "qgnomeplatform has no Qt6 tray" }] }, timestamp: t(5) }) +
      '{"type":"user","uuid":"u3","mess',
  )
  writeFileSync(join(proj, sid, "subagents", "agent-abc.jsonl"), L({ type: "user", isSidechain: true, message: { role: "user", content: "fetch the qt docs" }, timestamp: t(6) }))
  writeFileSync(join(proj, sid, "subagents", "agent-abc.meta.json"), JSON.stringify({ agentType: "web-fetch", description: "Fetch qt docs" }))
  // Workflow agents sit one level deeper, next to a journal.jsonl that is not a conversation
  mkdirSync(join(proj, sid, "subagents", "workflows", "wf_1"), { recursive: true })
  writeFileSync(join(proj, sid, "subagents", "workflows", "wf_1", "agent-wf.jsonl"), L({ type: "user", isSidechain: true, message: { role: "user", content: "workflow step" }, timestamp: t(7) }))
  writeFileSync(join(proj, sid, "subagents", "workflows", "wf_1", "journal.jsonl"), L({ type: "started", agentId: "wf" }))
  r = sync(opts)
  expect(r.turns).toBe(3)
  expect(sync(opts).turns).toBe(0)

  const read = sessionsRead(opts.indexDb, DEFAULT_POLICY, { sessionId: sid }) as any
  expect(read.source).toBe("claude")
  expect(read.title).toBe("Noctalia tray")
  expect(read.directory).toBe("/home/sph/p")
  expect(read.turns.map((x: any) => x.kind)).toEqual(["text", "reasoning", "tool", "text"])
  expect(read.turns[2].content).toContain("--- output ---\nQT_QPA_PLATFORMTHEME=gnome")

  const hits = (sessionsSearch(opts.indexDb, DEFAULT_POLICY, { query: "QT_QPA_PLATFORMTHEME" }) as any).hits
  expect(hits.length).toBe(1)
  expect(hits[0].tool).toBe("Bash")
  // subagent: hidden by default, a child of the main session
  expect((sessionsList(opts.indexDb, DEFAULT_POLICY, {}) as any).totalSessions).toBe(1)
  const all = (sessionsList(opts.indexDb, DEFAULT_POLICY, { includeSubagents: true }) as any).sessions
  const sub = all.find((s: any) => s.sessionId === "agent-abc")
  expect(sub.parentId).toBe(sid)
  expect(sub.agent).toBe("web-fetch")
  expect(all.find((s: any) => s.sessionId === "agent-wf").parentId).toBe(sid)
})

test("archive source: old-only sessions, copies of live sessions skipped, prompt history fills gaps", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  fakeSource(join(dir, "src.db"))
  const L = (o: object) => JSON.stringify(o) + "\n"
  const t = (s: number) => new Date(old + s * 1000).toISOString()
  const live = join(dir, "projects", "-p")
  const arch = join(dir, "archive", "-p")
  mkdirSync(live, { recursive: true })
  mkdirSync(arch, { recursive: true })
  const u = (id: string, text: string, s: number) => L({ type: "user", uuid: id, message: { role: "user", content: text }, timestamp: t(s), cwd: "/p" })
  // "both": live copy has grown past the archived prefix; "gone": only the archive has it
  writeFileSync(join(live, "both.jsonl"), u("b1", "first", 1) + u("b2", "second", 2))
  writeFileSync(join(arch, "both.jsonl"), u("b1", "first", 1))
  writeFileSync(join(arch, "gone.jsonl"), u("g1", "ancient question about peerix", 0))
  const hist = join(dir, "history.jsonl")
  writeFileSync(
    hist,
    L({ display: "ancient question about peerix", timestamp: old, project: "/p", sessionId: "gone", pastedContents: {} }) +
      L({ display: "prompt from a lost session", timestamp: old + 5, project: "/q", sessionId: "lost", pastedContents: { "1": { type: "text", content: "pasted log" } } }),
  )
  const opts = {
    sourceDb: join(dir, "src.db"),
    claudeProjectsDir: join(dir, "projects"),
    archiveDirs: [join(dir, "archive")],
    claudeHistory: hist,
    indexDb: join(dir, "index.sqlite"),
    excludeAgentPrefixes: [],
  }
  sync(opts)
  const ls = (sessionsList(opts.indexDb, DEFAULT_POLICY, { order: "asc" }) as any).sessions
  const by = Object.fromEntries(ls.map((s: any) => [s.sessionId, s]))
  expect(by.both.source).toBe("claude")
  expect(by.both.turnCount).toBe(2)
  expect(by.gone.source).toBe("archive")
  expect(by.gone.turnCount).toBe(1) // its history line is not duplicated
  expect(by.lost.source).toBe("archive")
  expect(by.lost.agent).toBe("prompt-history")
  const lost = sessionsRead(opts.indexDb, DEFAULT_POLICY, { sessionId: "lost" }) as any
  expect(lost.turns[0].content).toBe("prompt from a lost session\n[pasted]\npasted log")

  // the lost transcript turns up later: it replaces the prompts-only stand-in
  writeFileSync(join(arch, "lost.jsonl"), u("l1", "prompt from a lost session", 5) + L({ type: "assistant", uuid: "l2", message: { content: [{ type: "text", text: "found it" }] }, timestamp: t(6) }))
  sync(opts)
  const again = sessionsRead(opts.indexDb, DEFAULT_POLICY, { sessionId: "lost" }) as any
  expect(again.turns.map((x: any) => x.content)).toEqual(["prompt from a lost session", "found it"])
  expect(sync(opts).turns).toBe(0)
})

test("web source: claude.ai export, tool results merged, later exports only append", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  fakeSource(join(dir, "src.db"))
  const web = join(dir, "web")
  const opts = { sourceDb: join(dir, "src.db"), indexDb: join(dir, "index.sqlite"), webDirs: [web], excludeAgentPrefixes: [] }
  const m = (uuid: string, sender: string, at: string, content: object[], extra: object = {}) => ({
    uuid, sender, created_at: at, updated_at: at, text: "", content, attachments: [], files: [], parent_message_uuid: null, ...extra,
  })
  const conv = (msgs: object[], summary = "") => ({
    uuid: "c1", name: "pipewire crackle", summary, created_at: "2026-01-02T10:00:00Z", updated_at: "2026-01-02T10:05:00Z",
    account: { uuid: "a" }, chat_messages: msgs,
  })
  const first = [
    m("m1", "human", "2026-01-02T10:00:00Z", [{ type: "text", text: "why does pipewire crackle at 48kHz?" }], {
      attachments: [{ file_name: "pw.log", file_size: 3, file_type: "txt", extracted_content: "xrun detected quantum=64" }],
    }),
    m("m2", "assistant", "2026-01-02T10:01:00Z", [
      { type: "injected_prompt_block", prompt: "today is 2026-01-02" },
      { type: "thinking", thinking: "quantum too small for usb dac" },
      { type: "tool_use", id: "tu1", name: "web_search", input: { query: "pipewire quantum xrun" } },
      { type: "tool_result", tool_use_id: "tu1", name: "web_search", content: [{ type: "text", text: "set default.clock.min-quantum" }] },
      { type: "token_budget" },
      { type: "text", text: "raise min-quantum to 1024" },
      // old exports: no ids, paired in order
      { type: "tool_use", id: null, name: "bash_tool", input: { command: "pw-top" } },
      { type: "tool_result", tool_use_id: null, name: "bash_tool", content: [{ type: "text", text: "ERR 0 xruns" }] },
    ]),
  ]
  mkdirSync(join(web, "2026-01-03", "memories"), { recursive: true })
  writeFileSync(join(web, "2026-01-03", "conversations.json"), JSON.stringify([conv(first), { uuid: "empty", name: "", chat_messages: [] }]))
  writeFileSync(join(web, "2026-01-03", "memories", "x.json"), JSON.stringify({ conversations_memory: "user runs NixOS on a FW16", account_uuid: "u-1" }))

  let r = sync(opts)
  expect(r.done).toBe(true)
  const idx = new Database(opts.indexDb, { readonly: true })
  const turns = () => idx.query("SELECT session_id, role, kind, tool, content FROM turns ORDER BY session_id, seq").all() as any[]
  let t = turns().filter((x) => x.session_id === "c1")
  expect(t.map((x) => `${x.role}/${x.kind}`)).toEqual(["user/text", "assistant/reasoning", "assistant/tool", "assistant/text", "assistant/tool"])
  expect(t[4].content).toContain("[bash_tool]")
  expect(t[4].content).toContain("--- output ---\nERR 0 xruns")
  const mem = idx.query("SELECT source, title, date FROM sessions WHERE session_id = 'claude.ai-memory/conversations_memory'").get()
  expect(mem).toEqual({ source: "web-memory", title: "claude.ai memory", date: expect.stringMatching(/^2026\/01\/03/) })
  expect(turns().filter((x) => x.session_id.startsWith("claude.ai-memory")).length).toBe(1) // account_uuid skipped
  expect(t[0].content).toContain("[attached: pw.log]\nxrun detected")
  expect(t[2].content).toContain("[web_search]")
  expect(t[2].content).toContain("--- output ---\nset default.clock.min-quantum")
  expect(turns().some((x) => x.content.includes("today is"))).toBe(false)
  expect(idx.query("SELECT COUNT(*) AS n FROM sessions WHERE session_id = 'empty'").get()).toEqual({ n: 0 })
  const s = idx.query("SELECT source, title, directory FROM sessions WHERE session_id = 'c1'").get()
  expect(s).toEqual({ source: "web", title: "pipewire crackle", directory: "claude.ai" })
  expect(turns().find((x) => x.session_id === "claude.ai-memory/conversations_memory")?.content).toContain("FW16")

  // unchanged files: nothing re-read
  expect(sync(opts).turns).toBe(0)

  // a later export repeats everything and adds one reply + a summary: only those are appended
  mkdirSync(join(web, "2026-02-01"))
  const later = [...first, m("m3", "human", "2026-01-02T10:04:00Z", [{ type: "text", text: "fixed, thanks" }])]
  writeFileSync(join(web, "2026-02-01", "conversations.json"), JSON.stringify([conv(later, "**Conversation Overview** pipewire quantum")]))
  // same memory text in the new export: no new version; a changed one: appended
  mkdirSync(join(web, "2026-02-01", "memories"))
  writeFileSync(join(web, "2026-02-01", "memories", "x.json"), JSON.stringify({ conversations_memory: "user runs NixOS on a FW16" }))
  r = sync(opts)
  expect(r.turns).toBe(2)
  writeFileSync(join(web, "2026-02-01", "memories", "y.json"), JSON.stringify({ conversations_memory: "user runs NixOS on a FW16 and an HP" }))
  expect(sync(opts).turns).toBe(1)
  t = turns().filter((x) => x.session_id === "c1")
  expect(t.slice(-2).map((x) => `${x.role}/${x.kind}`)).toEqual(["user/text", "system/summary"])
  expect(sessionsSearch(opts.indexDb, DEFAULT_POLICY, { query: "quantum", source: "web" }).hits.length).toBeGreaterThan(0)
  idx.close()
})

test("claude-memory: a turn per version, [deleted] when removed, archive copies first", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  fakeSource(join(dir, "src.db"))
  const live = join(dir, "projects")
  const arch = join(dir, "archive")
  const opts = { sourceDb: join(dir, "src.db"), indexDb: join(dir, "index.sqlite"), claudeProjectsDir: live, archiveDirs: [arch], excludeAgentPrefixes: [] }
  const memDir = join(live, "-home-u-my-proj", "memory")
  mkdirSync(memDir, { recursive: true })
  mkdirSync(join(arch, "-home-u-my-proj", "memory"), { recursive: true })
  // the project's real cwd comes from a transcript ("-" in the dir name is ambiguous)
  writeFileSync(join(live, "-home-u-my-proj", "s1.jsonl"), JSON.stringify({ type: "user", cwd: "/home/u/my-proj", sessionId: "s1" }) + "\n")
  const v = (body: string) => `---\nname: pin hydra builds\ndescription: use pin for uncached pkgs\nmetadata:\n  type: feedback\n---\n\n${body}\n`
  writeFileSync(join(arch, "-home-u-my-proj", "memory", "pin.md"), v("old text"))
  writeFileSync(join(memDir, "pin.md"), v("new text"))
  writeFileSync(join(memDir, "MEMORY.md"), "- [pin](pin.md) - pin hydra builds\n")
  writeFileSync(join(memDir, ".consolidate-lock"), "x")

  sync(opts)
  const idx = new Database(opts.indexDb, { readonly: true })
  const versions = () =>
    (idx.query("SELECT content FROM turns WHERE session_id = 'claude-memory:-home-u-my-proj/pin.md' ORDER BY seq").all() as any[]).map((r) => r.content)
  expect(versions().map((c) => c.match(/(old|new|newer) text|\[deleted\]/)?.[0])).toEqual(["old text", "new text"])
  const s = idx.query("SELECT source, title, agent, directory, preview FROM sessions WHERE session_id = 'claude-memory:-home-u-my-proj/pin.md'").get()
  expect(s).toEqual({ source: "claude-memory", title: "pin hydra builds", agent: "feedback", directory: "/home/u/my-proj", preview: "use pin for uncached pkgs" })
  expect(idx.query("SELECT title, agent FROM sessions WHERE session_id = 'claude-memory:-home-u-my-proj/MEMORY.md'").get()).toEqual({
    title: "MEMORY.md (memory index)", agent: "index",
  })
  expect(idx.query("SELECT COUNT(*) AS n FROM sessions WHERE source = 'claude-memory'").get()).toEqual({ n: 2 })

  expect(sync(opts).turns).toBe(0) // unchanged
  writeFileSync(join(memDir, "pin.md"), v("newer text"))
  expect(sync(opts).turns).toBe(1)
  rmSync(join(memDir, "pin.md"))
  expect(sync(opts).turns).toBe(1)
  expect(sync(opts).turns).toBe(0) // deleted only once
  writeFileSync(join(memDir, "pin.md"), v("newer text")) // back: a new version, even with the old text
  expect(sync(opts).turns).toBe(1)
  expect(versions().map((c) => c.match(/(old|new|newer) text|\[deleted\]/)?.[0])).toEqual(["old text", "new text", "newer text", "[deleted]", "newer text"])
  expect(idx.query("SELECT agent FROM sessions WHERE session_id = 'claude-memory:-home-u-my-proj/pin.md'").get()).toEqual({ agent: "feedback" })
  expect(sessionsSearch(opts.indexDb, DEFAULT_POLICY, { query: "hydra", source: "claude-memory", kinds: ["memory"] }).hits.length).toBeGreaterThan(0)
  idx.close()
})

test("v3 index: claude.ai memory moves from web to web-memory", () => {
  const dir = mkdtempSync(join(tmpdir(), "tardigrade-test-"))
  fakeSource(join(dir, "src.db"))
  const web = join(dir, "web")
  mkdirSync(join(web, "2026-01-03", "memories"), { recursive: true })
  writeFileSync(join(web, "2026-01-03", "conversations.json"), "[]")
  writeFileSync(join(web, "2026-01-03", "memories", "x.json"), JSON.stringify({ conversations_memory: "likes nix" }))
  const opts = { sourceDb: join(dir, "src.db"), indexDb: join(dir, "index.sqlite"), webDirs: [web], excludeAgentPrefixes: [] }
  sync(opts)
  // fake the v3 layout: memory as session 'claude.ai-memory' in source web, stamped under web_file
  const db = new Database(opts.indexDb)
  db.exec(`
    DELETE FROM turns; DELETE FROM sessions; DELETE FROM turns_fts; DELETE FROM meta WHERE key LIKE 'webmem_file:%';
    INSERT INTO sessions VALUES ('claude.ai-memory', 'web', 1, '2026/01/03 00:00', 0, 0, 'claude.ai memory', 'claude.ai', 'memory', NULL, 1, '');
    INSERT INTO turns (session_id, source, session_index, seq, msg_seq, msg_id, ts, date, role, kind, tool, call_id, content)
      VALUES ('claude.ai-memory', 'web', 1, 0, 0, 'memory:x', 0, '2026/01/03 00:00', 'system', 'summary', NULL, NULL, '[conversations_memory] likes nix');
    INSERT INTO turns_fts (rowid, content) SELECT id, content FROM turns;
    INSERT INTO meta VALUES ('web_file:${join(web, "2026-01-03", "memories", "x.json")}', '1:1');
    UPDATE meta SET value = '3' WHERE key = 'schema_version';
  `)
  db.close()
  sync(opts)
  const idx = new Database(opts.indexDb, { readonly: true })
  expect(idx.query("SELECT session_id, source FROM sessions").all()).toEqual([{ session_id: "claude.ai-memory/conversations_memory", source: "web-memory" }])
  expect(idx.query("SELECT COUNT(*) AS n FROM turns").get()).toEqual({ n: 1 })
  idx.close()
  const rw = new Database(opts.indexDb)
  rw.exec("INSERT INTO turns_fts(turns_fts) VALUES ('integrity-check')")
  rw.close()
})

test("quoteBareTerms", () => {
  expect(quoteBareTerms("hydrascale 1.8.0")).toBe('hydrascale "1.8.0"')
  expect(quoteBareTerms('"already quoted" AND foo-bar*')).toBe('"already quoted" AND "foo-bar"*')
  expect(quoteBareTerms("plain words NOT here")).toBe("plain words NOT here")
})
