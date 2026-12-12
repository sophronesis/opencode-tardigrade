#!/usr/bin/env bun
/**
 * Manual driver: bun run src/cli.ts <sync|list|search|read|query> [json-input]
 *   bun run src/cli.ts search '{"query":"\"hydrascale\" AND dns"}'
 * Env: TARDIGRADE_SOURCE_DB, TARDIGRADE_INDEX_DB, TARDIGRADE_CLAUDE_DIR,
 * TARDIGRADE_ARCHIVE_DIRS / TARDIGRADE_WEB_DIRS (colon-separated), TARDIGRADE_CLAUDE_HISTORY override the default paths;
 * TARDIGRADE_CLAUDE_MEMORY=0 / TARDIGRADE_WEB_MEMORY=0 leave the memory sources out.
 */
import { optsFromEnv } from "./env.js"
import { sync } from "./indexer.js"
import { DEFAULT_POLICY, TOOL_SPECS } from "./tools.js"

const opts = optsFromEnv()
const indexDb = opts.indexDb

const [cmd, arg] = process.argv.slice(2)
if (cmd === "sync") {
  // the same slices the plugin's backfill runs in
  for (;;) {
    const r = sync(opts)
    console.log(JSON.stringify(r))
    if (r.done) break
  }
} else {
  const spec = TOOL_SPECS.find((t) => t.name === `sessions_${cmd}`)
  if (!spec) {
    console.error("usage: cli.ts <sync|list|search|read|query> [json-input]")
    process.exit(2)
  }
  while (!sync(opts).done) {}
  console.log(JSON.stringify(spec.run(indexDb, DEFAULT_POLICY, arg ? JSON.parse(arg) : {}), null, 2))
}
