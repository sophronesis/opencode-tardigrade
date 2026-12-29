# opencode-tardigrade

Raw-log agent memory for opencode (V2 plugin API) and Claude Code (MCP), after
[The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory)
and Tardigrade's `sessions` library
([clavia-labs/agent-memory-benchmarks](https://github.com/clavia-labs/agent-memory-benchmarks) `lib/sessions.ts`).

See [INSTALL.md](INSTALL.md) for the complete install guide (opencode plugin,
Claude Code MCP server, archive + claude.ai import, env overrides).

**There is a faster version in Rust: [tardigrade-rs](https://github.com/sophronesis/tardigrade-rs).**
Same index file, same tools, same answers, a call is 3 to 9 times faster
([charts](https://github.com/sophronesis/tardigrade-rs#how-much-faster)). Both can work on one
index at the same time. Switching the zsh source on or off and migrating an older index still
need this version.

The idea: don't compress conversations into curated memories at write time. Keep
the event log lossless and let the agent search it itself (closed-loop FTS5 + SQL).

The verbatim logs already exist: opencode keeps every session in `opencode.db`,
Claude Code in `~/.claude/projects/<project>/<session>.jsonl`, claude.ai hands out
full exports on request. Four conversation sources, two for the curated memories
and, opt-in, the shell history:

| source | from |
|---|---|
| `opencode` | `~/.local/share/opencode/opencode.db` |
| `claude` | live Claude Code transcripts, `~/.claude/projects` (incl. Task and Workflow subagents) |
| `archive` | older Claude Code transcripts in the same layout under `$XDG_DATA_HOME/opencode-tardigrade/archive/claude-projects` (copied out of backups and btrfs snapshots), plus `~/.claude/history.jsonl` prompts for sessions with no transcript left (agent `prompt-history`, user turns only) |
| `web` | claude.ai chats from the official data export (Settings -> Privacy -> Export data), unpacked under `$XDG_DATA_HOME/opencode-tardigrade/web/<export-date>/`; directory `claude.ai` |
| `claude-memory` | Claude Code auto memory, `<projects or archive dir>/<project>/memory/*.md` (also what opencode-claude-memory reads and writes): one session per file (`claude-memory:<project>/<file>`, title = frontmatter `name`, agent = memory `type` or `index` for MEMORY.md, directory = the project's cwd), one turn (kind `memory`) per distinct version, a `[deleted]` turn when a live file disappears |
| `web-memory` | claude.ai's memory, `memories/*.json` of the same exports: session `claude.ai-memory/<key>`, one turn per export that changed it |
| `shell/zsh` | commands typed in zsh, merged from atuin, a preexec log and `~/.zsh_history`, credentials redacted: one session per day (`shell/zsh:<date>`), one turn (kind `shell`) per command, with cwd, exit code and duration where known. Off until [`bin/tardigrade-shell`](bin/tardigrade-shell) turns it on |

This plugin:

- tails them (read-only) past their watermarks (opencode: per-session message
  seq, Claude Code: per-session byte offset, shared by all copies of a
  transcript since they are append-only prefixes of each other) into
  `$XDG_DATA_HOME/opencode-tardigrade/index.sqlite`: `sessions`, `turns`
  (one row per user turn / assistant text / reasoning / tool call with full
  input+output / error / subagent result / compaction summary, tagged with
  `source` and `model`) and an FTS5 `porter unicode61` index.
  `turns.model` is the model that produced the reply: `provider/id` on opencode
  (e.g. `zai-coding-plan/glm-5.3-flash`), Claude Code's `message.model` (the
  serving model, not `requestedModel`, so router fallbacks show up) on
  `claude`/`archive`. Exact on assistant turns (and opencode tool turns), inferred
  from the nearest reply in the same session on user/system turns, `NULL` where
  no log recorded one (`web` exports carry no model name, `prompt-history` prompts
  whose transcript is gone, memory versions, shell commands).
  No LLM, $0 ingest. The first backfill runs in slices so the server never
  blocks for long (~5s for ~50k turns from both sources)
- re-syncs right before every tool call (a few ms when incremental)
- registers Tardigrade's four read-only tools, exposed directly (`codemode: false`):
  `sessions_list`, `sessions_search`, `sessions_read`, `sessions_query`
- injects a short system block saying when to search the log, only into
  sessions where the tools exist (memory-plugin forks run sandboxed and get nothing)

It runs alongside a curated-memory plugin (e.g. opencode-claude-memory): it does
not write to opencode.db, the transcripts or any memory store, and skips the
sessions of agents named `opencode-memory-*` (their forks would duplicate every
transcript). Subagent sessions (opencode child sessions, Claude Code
`<session>/subagents/agent-*.jsonl`) are indexed as children and hidden unless
`includeSubagents` is set.

## The calling session is left out

The session that calls a tool is in the log too, and its own turns would come back
as the best hits for whatever it is working on: text the model already has in its
context, paid for twice. So every tool leaves out the caller's turns from its last
compaction on (all of them if it was never compacted). What was compacted away is no
longer in the context, so it stays searchable.

- `sessions_search` drops those hits and only counts them: `skippedOwn: {sessionId, fromSeq, hits}`
- `sessions_list` hides the caller's session while all of it is still in its context
- `sessions_read` of the caller's own session stops at `skippedOwn.fromSeq`
- `sessions_query`: `turns` and `sessions` are temp views without those rows, on that one
  read-only connection; `main.turns` / `main.sessions` hold everything (`turns_fts` on its own is not filtered)
- `includeCurrentSession: true` on any tool turns it off for that call

Who is calling ([`src/caller.ts`](src/caller.ts)):

- opencode plugin: the session id each tool call carries (`context.sessionID`)
- MCP server and CLI: the nearest Claude Code or opencode process above them. Claude Code keeps
  `~/.claude/sessions/<pid>.json` with the session the process runs (read on every call,
  checked against the process start time so a reused pid can't match), else the
  `CLAUDE_CODE_SESSION_ID` it exports; opencode's shell tool exports `OPENCODE_SESSION_ID`.
  Claude Code subagents call through their parent's server, so for them the parent session is the caller
- `TARDIGRADE_SESSION_ID=<id>` overrides that, `TARDIGRADE_SESSION_ID=` (empty) turns it off;
  the CLI also takes `--session <id>` and `--no-session`

## Turns right after a safeguards flag are left out

When Claude's safeguards block a reply ("API Error: Opus 5.6's safeguards flagged this
message"), the thread often goes on with another model: T3 code hands it over, by hand or on
its own with the safeguard-fallback patch of [t3code-patches](https://github.com/sophronesis/t3code-patches).
The new session opens with a `Context handoff` (the whole thread, flagged part included) and
runs "Continue where you left off." Those turns repeat what got flagged, and a session that
reads them back gets flagged too, whatever it was about. So the tools leave out the turns that
ran right after a flag ([`src/flagged.ts`](src/flagged.ts)):

- a window opens at an error turn with the safeguards text (older wordings: "content filtering
  policy", "Usage Policy"), from the first turn of that message, and at a handoff whose
  `[Historical assistant; error; ...]` item carries such an error. Quotes of the error in tool
  output or in a reply don't count
- it closes at the next message the user wrote (handoffs and T3's own "Continue where you left
  off." don't count); with none yet it stays open, and new turns of that session fall in
- `sessions_search` drops hits inside a window and counts them: `skippedFlagged: {hits}`
- `sessions_list` hides sessions that are one open window from their first turn: `skippedFlagged: {sessions}`
- `sessions_read` skips the windows and names them: `skippedFlagged: {windows: [{fromSeq, toSeq}]}`
  (`toSeq` = first turn after, `null` = to the end)
- `sessions_query`: the `turns` / `sessions` views leave them out too, the windows are in
  `flagged(session_id, from_seq, to_seq)`; `main.turns` / `main.sessions` hold everything
- `includeFlagged: true` on any tool turns it off for that call

Every sync looks at the turns added since the last one (`meta.flag_scan_id`), so turns written
by an older tardigrade process are picked up by the next one that knows the table.

## MCP mode (Claude Code)

The same four tools over the same index are also exposed as a stdio MCP
server (`src/mcp.ts`, raw newline-delimited JSON-RPC 2.0, no SDK), so Claude
Code or any other MCP client can search the same log:

```sh
claude mcp add --scope user tardigrade -- /path/to/opencode-tardigrade/bin/tardigrade-mcp
```

`bin/tardigrade-mcp` runs `src/mcp.ts` with bun from PATH (falling back to a
nixpkgs bun kept next to the index, so it also starts offline); paths come
from the `TARDIGRADE_*` env vars
([`src/env.ts`](src/env.ts)). Every tool call syncs first, like the plugin,
and sync runs under `BEGIN IMMEDIATE` - any number of MCP servers and
opencode plugin instances can share one index safely.

## Install

```json
"plugins": [
  { "package": "/home/sph/projects/opencode-tardigrade", "options": {} }
]
```

Options: `sourceDb`, `claudeProjectsDir` (default `~/.claude/projects`, `false`
= skip), `archiveDirs` (default `[$XDG_DATA_HOME/opencode-tardigrade/archive/claude-projects]`),
`claudeHistory` (default `~/.claude/history.jsonl`, `false` = skip), `webDirs`
(default `[$XDG_DATA_HOME/opencode-tardigrade/web]`), `claudeMemory` / `webMemory`
(default `true`), `indexDb`,
`excludeAgentPrefixes` (default `["opencode-memory-"]`), `injectPrompt` (default `true`).

Adding old conversations: copy `<project>/<session>.jsonl` trees (from a backup,
a snapshot, another machine) into the archive dir; the next sync picks them up.
Copies of sessions that are still live are skipped automatically.

Adding claude.ai chats: unzip each export into its own dated dir under the web
dir (`web/2026-12-06/conversations.json`, `memories/`, ...). Exports are full
snapshots: a newer one only appends the messages (by uuid) and summaries the
index doesn't have yet, and a `conversations.json` is re-read only when its size
or mtime changes. Every message of every edit/retry branch is kept, in time order.
Indexed: user text + attachment text, assistant text / thinking / tool calls
(tool results appended to their call, id-less calls of old exports paired in
order), and claude.ai's own conversation summary as kind `summary`. Skipped:
injected date notes and token budgets.

Adding the zsh history: run `bin/tardigrade-shell` once, every later sync keeps it
current. `--dry-run` prints counts and the redacted commands and writes nothing,
`--off` removes the source again. It merges atuin's `history.db`, `~/.zsh_history`
and, if there is one, `~/zsh/.fullhistory`: a `<pid> <iso time> <command>` line per
command from a preexec hook (`echo "$$ $(date +%FT%T%z) $1"`). Credentials are taken
out before anything is written ([`src/redact.ts`](src/redact.ts)), but by pattern:
one can slip through, and agents can read whatever is in the index. Also left out
are commands with a leading space and lines that could be a password typed at the
wrong prompt (first word never worked and is no known program, no options or paths).
Unlike the logs it is a mirror: a command gone from all three files is gone from the
index after the next sync. Single commands rarely rank next to session text, so
search them with `source: "shell/zsh"`.

No dependencies: `bun:sqlite` comes from opencode's own Bun runtime, tool inputs
are plain JSON Schema.

## Dev

```sh
bun test                                   # synthetic opencode.db, both content shapes
bun run src/cli.ts sync
bun run src/cli.ts backfill-model            # fill turns.model on pre-v5 rows (runs once automatically; --force repeats)
bun run src/cli.ts search '{"query":"hydrascale \"1.8.0\""}'
bun run src/cli.ts read '{"sessionId":"ses_...","fromSeq":10,"toSeq":20}'
bun run src/cli.ts query '{"sql":"select kind, count(*) from turns group by kind"}'
bun run src/cli.ts search --no-session '{"query":"..."}'   # keep the calling session's own turns in
```

`TARDIGRADE_SOURCE_DB` / `TARDIGRADE_CLAUDE_DIR` / `TARDIGRADE_ARCHIVE_DIRS` and
`TARDIGRADE_WEB_DIRS` (colon-separated) / `TARDIGRADE_CLAUDE_MEMORY=0` / `TARDIGRADE_WEB_MEMORY=0` / `TARDIGRADE_CLAUDE_HISTORY` / `TARDIGRADE_INDEX_DB` /
`TARDIGRADE_ATUIN_DB` / `TARDIGRADE_FULL_HISTORY` / `TARDIGRADE_ZSH_HISTORY` override
the paths for the CLI. `TARDIGRADE_SESSION_ID` sets the calling session (empty: none).

## Notes

- opencode moved assistant content from `session_message.data.content` to
  `session_part` rows in late 2026-11; both shapes are read. A future opencode
  schema change can break the sync: the tools then keep answering from the old
  index and report `syncWarning`.
- The index is append-only like the logs, and outlives them: reverted or
  deleted opencode messages stay searchable, and so do Claude Code transcripts
  after Claude Code's `cleanupPeriodDays` (30 by default, minimum 1 - 0 is
  rejected; use e.g. 3650) deletes them. That is
  also why deleting `index.sqlite` is no longer a free rebuild: transcripts
  already cleaned up from disk are gone for good. Schema changes from v2 on must
  migrate, never drop. The `web` and `web-memory` sources are the exception: their
  exports stay on disk, so their sessions can be dropped and rebuilt from them.
- Memory files are mutable, so they are logged as versions: the curated store
  only holds the current text, the index keeps every version it saw (from the
  first sync on) and deleted memories, with dates. A version is the file text;
  a file is re-read only when its size or mtime changes.
- Claude Code tool results arrive on a later line than their `tool_use`; they are
  appended to the call's turn, so tool turns look the same for both sources.
- An unfinished assistant message is held back while the session was touched in
  the last 10 minutes (it may still be streaming).
