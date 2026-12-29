# opencode-tardigrade - install guide

Two entry points share ONE index and can run at the same time:

- **opencode plugin** - registers `sessions_list / sessions_search /
  sessions_read / sessions_query` as opencode tools, injects a short
  "when to search the log" system block
- **Claude Code MCP server** - the same four tools over stdio JSON-RPC

Both are read-only. Nothing is written to opencode.db, the transcripts, or
any memory store.

## 1. opencode plugin

Clone the repo, then add it to the opencode config
(`~/.config/opencode/opencode.json`):

```json
{
  "plugins": [
    { "package": "/path/to/opencode-tardigrade", "options": {} }
  ]
}
```

Restart opencode. The first sync backfills every source in ~5s slices so the
server never blocks long; after that each sync is a few ms. A short system
block telling the agent when to search is injected only into sessions that
actually have the tools.

### options

| option | default | meaning |
|--------|---------|---------|
| `sourceDb` | `~/.local/share/opencode/opencode.db` | the opencode log to tail |
| `claudeProjectsDir` | `~/.claude/projects` | live Claude Code transcripts; `false` = skip |
| `claudeHistory` | `~/.claude/history.jsonl` | prompts for sessions with no transcript left (agent `prompt-history`, user turns only); `false` = skip |
| `archiveDirs` | `[$XDG_DATA_HOME/opencode-tardigrade/archive/claude-projects]` | older Claude Code transcripts, same layout |
| `webDirs` | `[$XDG_DATA_HOME/opencode-tardigrade/web]` | claude.ai data exports |
| `claudeMemory` / `webMemory` | `true` | index the curated memories (Claude Code auto memory / claude.ai memory) |
| `indexDb` | `$XDG_DATA_HOME/opencode-tardigrade/index.sqlite` | the FTS5 index |
| `excludeAgentPrefixes` | `["opencode-memory-"]` | agent name prefixes to skip (their forks would duplicate transcripts) |
| `injectPrompt` | `true` | inject the "when to search" system block |

## 2. Claude Code MCP server

```sh
claude mcp add --scope user tardigrade -- /path/to/opencode-tardigrade/bin/tardigrade-mcp
```

`bin/tardigrade-mcp` runs `src/mcp.ts` with bun from PATH, falling back to a
nixpkgs bun it keeps next to the index (NixOS: nothing else to install - the
plugin uses opencode's own Bun; the MCP server needs a bun on PATH or nix).
Only the first start may need the network, see `bin/with-bun`.
Paths come from the `TARDIGRADE_*` env vars (same names as the CLI below).
Syncs run under `BEGIN IMMEDIATE`, so any number of MCP servers and opencode
plugin instances can share one index.

## 3. sources beyond the defaults

Out of the box the index covers the live logs (opencode.db, Claude Code
transcripts) plus both curated-memory stores. Three more sources are opt-in
by placing files where the defaults look:

### archive (old Claude Code transcripts)

Copy `<project>/<session>.jsonl` trees (from backups, btrfs/snapper
snapshots, another machine) into
`$XDG_DATA_HOME/opencode-tardigrade/archive/claude-projects/`. The next
sync picks them up; copies of sessions that are still live are skipped
automatically. Sessions with no transcript left but a line in
`~/.claude/history.jsonl` appear as agent `prompt-history` (user turns only).

### web (claude.ai chats)

Settings -> Privacy -> Export data on claude.ai, then unzip each export into
its own dated dir under the web dir:

```
$XDG_DATA_HOME/opencode-tardigrade/web/2026-12-06/conversations.json
$XDG_DATA_HOME/opencode-tardigrade/web/2026-12-06/memories/
...
```

Exports are full snapshots: a newer export only appends messages (by uuid)
and summaries the index lacks, and a `conversations.json` is re-read only
when size/mtime change. Every message of every edit/retry branch is kept in
time order; claude.ai's own conversation summary lands as kind `summary`,
its memory as the separate `web-memory` source.

### memory sources

`claude-memory` indexes Claude Code auto memory
(`<projects or archive dir>/<project>/memory/*.md`): one session per file,
one turn per distinct version, a `[deleted]` turn when a live file
disappears. `web-memory` indexes claude.ai's memory (`memories/*.json` of
the exports). Both on by default; disable with the options above or
`TARDIGRADE_CLAUDE_MEMORY=0` / `TARDIGRADE_WEB_MEMORY=0`.

## 4. env overrides (CLI + MCP server)

| var | meaning |
|-----|---------|
| `TARDIGRADE_SOURCE_DB` | opencode.db location |
| `TARDIGRADE_CLAUDE_DIR` | Claude Code transcripts dir |
| `TARDIGRADE_ARCHIVE_DIRS` | colon-separated archive dirs |
| `TARDIGRADE_WEB_DIRS` | colon-separated web export dirs |
| `TARDIGRADE_CLAUDE_HISTORY` | history.jsonl path |
| `TARDIGRADE_CLAUDE_MEMORY` / `TARDIGRADE_WEB_MEMORY` | `0` = skip that memory source |
| `TARDIGRADE_INDEX_DB` | index location - **pass this to every CLI dry-run**, not just `sync`: the sync-first behavior means `search`/`read`/`query` also touch the index |
| `TARDIGRADE_SESSION_ID` | the calling session, whose turns since its last compaction are left out. default: found on its own (README, "The calling session is left out"); empty = leave nothing out |

## 5. CLI

```sh
bun run src/cli.ts sync
bun run src/cli.ts backfill-model            # fill turns.model on pre-v5 rows (--force repeats)
bun run src/cli.ts search '{"query":"hydrascale \"1.8.0\""}'
bun run src/cli.ts read '{"sessionId":"ses_...","fromSeq":10,"toSeq":20}'
bun run src/cli.ts query '{"sql":"select kind, count(*) from turns group by kind"}'
bun run src/cli.ts search --no-session '{"query":"..."}'   # keep the calling session's own turns in (--session <id> names one)
bun test    # synthetic opencode.db, both assistant content shapes
```

## 6. notes

- The index is append-only like the logs, and outlives them: reverted or
  deleted opencode messages stay searchable, and so do transcripts after
  Claude Code's `cleanupPeriodDays` deletes them (default 30; set it high,
  e.g. 3650, if you want the log preserved - CC rejects 0). Deleting
  `index.sqlite` is therefore NOT a free rebuild. Schema changes from v2 on
  must migrate, never drop. Exception: `web`/`web-memory` sessions are
  rebuildable from the exports on disk.
- opencode moved assistant content from `session_message.data.content` to
  `session_part` rows in late 2026-11; both shapes are read. A future
  opencode schema change can break the sync: the tools keep answering from
  the old index and report `syncWarning`.
- No dependencies: `bun:sqlite` comes from opencode's own Bun, tool inputs
  are plain JSON Schema.
