#!/usr/bin/env bun
/**
 * stdio MCP server: the opencode plugin's four read-only sessions_* tools over
 * the same index, for Claude Code or any other MCP client.
 *   claude mcp add --scope user tardigrade -- /home/sph/projects/opencode-tardigrade/bin/tardigrade-mcp
 *
 * No SDK: newline-delimited JSON-RPC 2.0 on stdin/stdout, diagnostics on stderr.
 * Paths come from the TARDIGRADE_* env vars (src/env.ts). Every tool call syncs
 * first, like the plugin; sync() runs under BEGIN IMMEDIATE, so any number of
 * these servers and opencode plugin instances can share one index.
 * The Claude Code session that started the server is the caller (src/caller.ts):
 * its turns since the last compaction are left out of every answer, like the
 * turns that ran right after a safeguards flag (src/flagged.ts).
 */
import { createInterface } from "node:readline"
import { detectCaller } from "./caller.js"
import { optsFromEnv } from "./env.js"
import { sync } from "./indexer.js"
import { DEFAULT_POLICY, TOOL_SPECS } from "./tools.js"

const opts = optsFromEnv()
const SLICE_MESSAGES = 2_000

// kept short: Claude Code cuts long server instructions when its prompt is tight
const INSTRUCTIONS = [
  "Raw session log: every past opencode and Claude Code session on this machine (all projects), verbatim - user turns, assistant replies, reasoning, tool calls with full input and output - plus claude.ai chats (source web) and every version of the curated memories, deleted ones included (claude-memory = Claude Code auto memory, web-memory = claude.ai memory). If turned on, also the commands the user typed in zsh (set source shell/zsh when asking what they ran by hand: those rarely rank next to session text). FTS5-indexed, read-only.",
  "It is the lossless ground truth; auto memory (MEMORY.md + topic files) is a distilled summary that can miss details, go stale, or be cut off when MEMORY.md is over its size cap.",
  "Search it when the user refers to earlier work (\"last time\", \"that error\", \"what did we decide\", \"how did we fix\"), when you need an exact command, path, error, config value or decision from a past session, or when auto memory is missing, thin or possibly outdated.",
  "How: sessions_search with distinctive terms (quote terms containing '-', '.', '/' or ':'), sessions_read around the best hits (seq-5..seq+10), refine and repeat; sessions_query for counts and date ranges. Prefer the newest evidence, give the session date when you rely on it, and check old facts against the current files before acting on them. Your own session is in the log too: its turns since the last compaction are left out of every result (you have them), the part compacted away stays searchable. Turns that ran right after a safeguards flag are left out as well (skippedFlagged): they get the session reading them flagged too.",
].join("\n")

let lastError: string | null = null
function syncAll(budget: number) {
  try {
    const r = sync(opts, budget)
    lastError = null
    return r
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e)
    console.error(`[tardigrade-mcp] sync failed: ${lastError}`)
    return null
  }
}

function send(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\n")
}
const reply = (id: unknown, result: unknown) => send({ jsonrpc: "2.0", id, result })
const fail = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } })

function handle(msg: any) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return
  const { id, method, params } = msg
  const isRequest = id !== undefined && id !== null
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "tardigrade", version: "0.1.0" },
        instructions: INSTRUCTIONS,
      })
    case "ping":
      return reply(id, {})
    case "tools/list":
      return reply(id, {
        tools: TOOL_SPECS.map((s) => ({
          name: s.name,
          description: s.description,
          inputSchema: s.input,
          annotations: { readOnlyHint: true, openWorldHint: false },
        })),
      })
    case "tools/call": {
      const spec = TOOL_SPECS.find((t) => t.name === params?.name)
      if (!spec) return fail(id, -32602, `unknown tool: ${params?.name}`)
      // closed loop: catch up with the logs right before every lookup (ms when incremental)
      syncAll(Number.POSITIVE_INFINITY)
      try {
        // looked up per call: /clear or a resume can change the session under a running server
        const result = spec.run(opts.indexDb, DEFAULT_POLICY, params?.arguments ?? {}, detectCaller())
        const warn = lastError ? { syncWarning: `index may be stale: ${lastError}` } : {}
        return reply(id, { content: [{ type: "text", text: JSON.stringify({ ...result, ...warn }) }] })
      } catch (e) {
        return reply(id, { content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true })
      }
    }
    default:
      // notifications (initialized, cancelled, ...) need no answer
      if (isRequest) fail(id, -32601, `method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
rl.on("line", (line) => {
  if (!line.trim()) return
  let msg: unknown
  try {
    msg = JSON.parse(line)
  } catch {
    return fail(null, -32700, "parse error")
  }
  try {
    handle(msg)
  } catch (e) {
    console.error(`[tardigrade-mcp] ${e instanceof Error ? e.stack : String(e)}`)
  }
})
// client went away: flush what is queued on a piped stdout, then leave
rl.on("close", () => process.stdout.write("", () => process.exit(0)))

// catch up in slices after startup so the handshake is never stuck behind a long backfill
void (async () => {
  await new Promise((res) => setTimeout(res, 100))
  for (;;) {
    const r = syncAll(SLICE_MESSAGES)
    if (!r || r.done) break
    await new Promise((res) => setTimeout(res, 50))
  }
})()
