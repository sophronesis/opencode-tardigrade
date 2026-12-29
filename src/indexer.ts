/**
 * Raw-log session index, after Tardigrade's `sessions` library
 * (https://github.com/clavia-labs/agent-memory-benchmarks lib/sessions.ts).
 *
 * The verbatim logs already exist: opencode keeps every session in
 * opencode.db, Claude Code in ~/.claude/projects/<project>/<session>.jsonl.
 * sync() tails them past their watermarks into one index.sqlite (sessions +
 * turns + FTS5 `porter unicode61`). No LLM, no summaries, no extraction.
 *
 * Four sources: opencode, claude (live transcripts), archive (older Claude
 * Code transcripts copied out of backups/snapshots, plus prompt history for
 * sessions with no transcript left) and web (claude.ai data exports), plus the
 * curated memory stores, every version of them: claude-memory (Claude Code auto
 * memory files) and web-memory (claude.ai memory from the exports). And, opt-in,
 * shell/zsh: the commands typed in zsh, with credentials taken out.
 *
 * Each sync also marks the turns that ran right after a safeguards flag
 * (src/flagged.ts): the tools leave them out.
 */

import { syncClaude, syncClaudeHistory } from "./sources/claude.js"
import { syncOpencode } from "./sources/opencode.js"
import { syncClaudeMemory, syncWebMemory } from "./sources/memory.js"
import { type ShellPaths, syncShell } from "./sources/shell.js"
import { syncWeb } from "./sources/web.js"
import { backfillModels } from "./model-backfill.js"
import { scanFlags } from "./flagged.js"
import { openIndex, Writer } from "./store.js"

export { fmtDate } from "./store.js"

export interface SyncOptions {
  readonly sourceDb: string
  /** live Claude Code transcripts (~/.claude/projects); null leaves Claude Code out */
  readonly claudeProjectsDir?: string | null
  /** older transcripts in the same <project>/<session>.jsonl layout, indexed as source "archive" */
  readonly archiveDirs?: readonly string[]
  /** ~/.claude/history.jsonl: prompts of sessions with no transcript anywhere, source "archive"; null = skip */
  readonly claudeHistory?: string | null
  /** dirs holding unpacked claude.ai exports, one subdir per export (<dir>/<date>/conversations.json), source "web" */
  readonly webDirs?: readonly string[]
  /** <claudeProjectsDir|archiveDirs>/<project>/memory/*.md as source "claude-memory"; default true */
  readonly claudeMemory?: boolean
  /** memories/*.json of the webDirs exports as source "web-memory"; default true */
  readonly webMemory?: boolean
  /** atuin + zsh history as source "shell/zsh"; indexed only after bin/tardigrade-shell turned it on */
  readonly shell?: ShellPaths
  readonly indexDb: string
  /** opencode agent names (prefix match) whose sessions are skipped, e.g. memory-plugin forks */
  readonly excludeAgentPrefixes: readonly string[]
}

export interface SyncResult {
  readonly sessions: number
  readonly turns: number
  readonly ms: number
  /** false when the budget ran out before the index caught up */
  readonly done: boolean
}

/** copy everything past the watermarks; stops after ~budget source records (done=false) */
export function sync(opts: SyncOptions, budget = Number.POSITIVE_INFINITY): SyncResult {
  const t0 = Date.now()
  const idx = openIndex(opts.indexDb)
  let result: SyncResult
  try {
    // BEGIN IMMEDIATE: several opencode processes may run this plugin against one index
    idx.exec("BEGIN IMMEDIATE")
    try {
      const w = new Writer(idx)
      const oc = syncOpencode(idx, w, opts.sourceDb, opts.excludeAgentPrefixes, budget, t0)
      let cc = { sessions: 0, used: 0, done: oc.done }
      // live before archive: a session in both keeps source "claude", its archive copy is a shorter prefix and gets skipped
      if (oc.done && opts.claudeProjectsDir) cc = syncClaude(idx, w, [opts.claudeProjectsDir], budget - oc.used, "claude")
      if (cc.done && opts.archiveDirs?.length) {
        const ar = syncClaude(idx, w, opts.archiveDirs, budget - oc.used - cc.used, "archive")
        cc = { sessions: cc.sessions + ar.sessions, used: cc.used + ar.used, done: ar.done }
      }
      // only once every transcript is in: history fills the gaps transcripts leave
      if (cc.done && opts.claudeHistory) cc.sessions += syncClaudeHistory(idx, w, opts.claudeHistory).sessions
      // a whole export is read at once, and only when its files changed
      if (cc.done && opts.webDirs?.length) cc.sessions += syncWeb(idx, w, opts.webDirs).sessions
      if (cc.done && opts.claudeMemory !== false)
        cc.sessions += syncClaudeMemory(idx, w, opts.claudeProjectsDir ?? null, opts.archiveDirs ?? []).sessions
      if (cc.done && opts.webMemory !== false && opts.webDirs?.length) cc.sessions += syncWebMemory(idx, w, opts.webDirs).sessions
      if (cc.done && opts.shell) cc.sessions += syncShell(idx, w, opts.shell).sessions
      // windows of turns run right after a safeguards flag, for the new turns (any process may have written them)
      scanFlags(idx)
      idx
        .query("INSERT INTO meta (key, value) VALUES ('last_sync_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(t0))
      idx.exec("COMMIT")
      result = { sessions: oc.sessions + cc.sessions, turns: w.turns, ms: Date.now() - t0, done: oc.done && cc.done }
    } catch (e) {
      idx.exec("ROLLBACK")
      throw e
    }
  } finally {
    idx.close()
  }
  // one-time backfill of model on rows indexed before schema v5, run once full catch-up is reached
  // (separate transaction so it never rolls back or holds up incremental sync; self-skips once done)
  if (result.done) {
    try {
      backfillModels(opts)
    } catch (e) {
      console.error(`[opencode-tardigrade] model backfill failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return result
}
