#!/usr/bin/env bun
/**
 * Manual driver: bun run src/cli.ts <sync|list|search|read|query> [--session <id> | --no-session] [json-input]
 *   bun run src/cli.ts search '{"query":"\"hydrascale\" AND dns"}'
 * The session that runs the command is left out like in the tools (its turns since the last
 * compaction): found on its own inside Claude Code or opencode (src/caller.ts), or given with
 * --session <id> / TARDIGRADE_SESSION_ID; --no-session or TARDIGRADE_SESSION_ID= turn it off.
 * Shell history:  bun run src/cli.ts shell [--dry-run|--off]   (bin/tardigrade-shell)
 * Model backfill: bun run src/cli.ts backfill-model [--force]
 * Env: TARDIGRADE_SOURCE_DB, TARDIGRADE_INDEX_DB, TARDIGRADE_CLAUDE_DIR,
 * TARDIGRADE_ARCHIVE_DIRS / TARDIGRADE_WEB_DIRS (colon-separated), TARDIGRADE_CLAUDE_HISTORY override the default paths;
 * TARDIGRADE_CLAUDE_MEMORY=0 / TARDIGRADE_WEB_MEMORY=0 leave the memory sources out.
 */
import { type Caller, detectCaller } from "./caller.js"
import { optsFromEnv } from "./env.js"
import { backfillModels } from "./model-backfill.js"
import { sync } from "./indexer.js"
import { enableShell, programNames, readShellHistory, SHELL } from "./sources/shell.js"
import { openIndex, Writer } from "./store.js"
import { DEFAULT_POLICY, TOOL_SPECS } from "./tools.js"

const opts = optsFromEnv()
const indexDb = opts.indexDb

// --session <id> / --session=<id> / --no-session anywhere after the command; the rest is positional
let session: string | null | undefined
const positional: string[] = []
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!
  if (a === "--session") session = argv[++i] || null
  else if (a.startsWith("--session=")) session = a.slice("--session=".length) || null
  else if (a === "--no-session") session = null
  else positional.push(a)
}
const [cmd, arg] = positional
if (cmd === "sync") {
  // the same slices the plugin's backfill runs in
  for (;;) {
    const r = sync(opts)
    console.log(JSON.stringify(r))
    if (r.done) break
  }
} else if (cmd === "shell") {
  const write = (on: boolean, programs?: string[]) => {
    const idx = openIndex(indexDb)
    idx.transaction(() => enableShell(idx, new Writer(idx), on, programs)).immediate()
    idx.close()
  }
  if (arg === "--off") {
    write(false)
    console.log(`removed source ${SHELL} from ${indexDb}`)
  } else if (arg && arg !== "--dry-run") {
    console.error("usage: cli.ts shell [--dry-run|--off]")
    process.exit(2)
  } else {
    const { days, stats, redacted, programs } = readShellHistory(opts.shell!, programNames())
    const dates = [...days.keys()].sort()
    console.log(JSON.stringify({ days: days.size, from: dates[0], to: dates.at(-1), ...stats }, null, 2))
    if (arg) {
      console.log(`\ncommands with something redacted, as they would be indexed:\n\n${redacted.join("\n")}`)
    } else {
      write(true, programs)
      while (!sync(opts).done) {}
      console.log(`indexed as source ${SHELL} in ${indexDb}; every sync keeps it current from now on (--off removes it)`)
    }
  }
} else if (cmd === "backfill-model") {
  console.log(JSON.stringify(backfillModels(opts, arg === "--force"), null, 2))
} else {
  const spec = TOOL_SPECS.find((t) => t.name === `sessions_${cmd}`)
  if (!spec) {
    console.error(
      "usage: cli.ts <sync|list|search|read|query> [--session <id> | --no-session] [json-input] | shell [--dry-run|--off] | backfill-model [--force]",
    )
    process.exit(2)
  }
  const caller: Caller = session === undefined ? detectCaller() : { sessionId: session, via: "--session" }
  if (caller.sessionId) console.error(`[tardigrade] leaving out session ${caller.sessionId} from its last compaction on (${caller.via})`)
  while (!sync(opts).done) {}
  console.log(JSON.stringify(spec.run(indexDb, DEFAULT_POLICY, arg ? JSON.parse(arg) : {}, caller), null, 2))
}
