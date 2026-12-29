/**
 * opencode-tardigrade: raw-log agent memory for opencode (V2 plugin API).
 *
 * After "The bitter lesson for agent memory" (hatchery.build, 2026-12-02):
 * keep the event log lossless and let the agent search it itself, instead of
 * compressing it into curated memories at write time. opencode's own
 * opencode.db and Claude Code's JSONL transcripts are the immutable logs; this
 * plugin indexes both (FTS5) and exposes Tardigrade's four `sessions_*` tools. It runs alongside any curated-memory
 * plugin and touches neither opencode.db nor other memory stores.
 *
 * Options (opencode.json plugins[].options):
 *   sourceDb              path to opencode.db       (default $XDG_DATA_HOME/opencode/opencode.db)
 *   claudeProjectsDir     Claude Code transcripts   (default ~/.claude/projects; false = opencode only)
 *   archiveDirs           older transcripts, source "archive" (default [$XDG_DATA_HOME/opencode-tardigrade/archive/claude-projects])
 *   claudeHistory         prompt history fallback, source "archive" (default ~/.claude/history.jsonl; false = skip)
 *   webDirs               unpacked claude.ai exports, source "web" (default [$XDG_DATA_HOME/opencode-tardigrade/web])
 *   claudeMemory          Claude Code memory/*.md of the projects + archive dirs, source "claude-memory" (default true)
 *   webMemory             claude.ai memory of the webDirs exports, source "web-memory" (default true)
 *   indexDb               path to the index         (default $XDG_DATA_HOME/opencode-tardigrade/index.sqlite)
 *   excludeAgentPrefixes  skip sessions of agents   (default ["opencode-memory-"])
 *   injectPrompt          add the system block      (default true)
 */

import { homedir } from "node:os"
import { join } from "node:path"
import { sync, type SyncOptions } from "./indexer.js"
import { claudeHome, defaultClaudeProjectsDir } from "./sources/claude.js"
import { defaultShellPaths } from "./sources/shell.js"
import { DEFAULT_POLICY, TOOL_SPECS } from "./tools.js"

const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local/share")

// backfill in slices so a first run over a large opencode.db never blocks the server for long
const SLICE_MESSAGES = 2_000

function systemBlock(sessionID: string): string {
  return [
    "# Session log (raw memory)",
    "Every past opencode and Claude Code session on this machine (all projects) is kept verbatim - user turns, assistant replies, reasoning, tool calls with their full input and output - and indexed for search through the sessions_* tools (each hit says its source: opencode, claude, archive = older Claude Code conversations recovered from backups, some only as the user's prompts, web = claude.ai chats from the data export; plus every version of the curated memories, deleted ones included: claude-memory = Claude Code auto-memory files, web-memory = claude.ai's memory; and, if turned on, shell/zsh = commands the user typed in zsh, with cwd and exit code where known, credentials redacted. Those rarely rank next to session text: set source \"shell/zsh\" when asking what the user ran by hand):",
    "- sessions_search: FTS5 full-text search, returns sessionId + seq + snippet",
    "- sessions_read: verbatim window of turns around a seq",
    "- sessions_list: sessions by date/project, newest first",
    "- sessions_query: read-only SQL over sessions/turns (turns.model = model per turn where known, NULL on web/prompt-history/memory/shell)",
    "This log is the lossless ground truth. Curated memory (memory_* tools, MEMORY.md) is a distilled summary that can miss details or be stale. Search the log when the user refers to earlier work (\"last time\", \"that error\", \"what did we decide about X\", \"how did we fix Y\"), when you need an exact command, path, error message, config value or decision from a past session, or when curated memory is missing or may be outdated.",
    "How: sessions_search with distinctive terms first (quote terms with '-', '.', '/' or ':'), sessions_read around the best hits (seq-5..seq+10), refine and repeat; use sessions_query for counts and date ranges. Prefer the most recent evidence and state the session date when you rely on it. Verify against the current state of files before acting on old facts.",
    `Your own session (${sessionID}) is in the log too: its turns since the last compaction are left out of every result (you have them), the part compacted away stays searchable. Turns that ran right after a safeguards flag are left out as well (skippedFlagged): they get the session reading them flagged too.`,
  ].join("\n")
}

export default {
  id: "tardigrade",
  async setup(ctx: any) {
    const o = (ctx.options ?? {}) as Record<string, unknown>
    const opts: SyncOptions = {
      sourceDb: typeof o.sourceDb === "string" ? o.sourceDb : join(dataHome, "opencode/opencode.db"),
      claudeProjectsDir:
        o.claudeProjectsDir === false ? null : typeof o.claudeProjectsDir === "string" ? o.claudeProjectsDir : defaultClaudeProjectsDir(homedir()),
      archiveDirs: Array.isArray(o.archiveDirs) ? o.archiveDirs.map(String) : [join(dataHome, "opencode-tardigrade/archive/claude-projects")],
      claudeHistory:
        o.claudeHistory === false ? null : typeof o.claudeHistory === "string" ? o.claudeHistory : join(claudeHome(homedir()), "history.jsonl"),
      webDirs: Array.isArray(o.webDirs) ? o.webDirs.map(String) : [join(dataHome, "opencode-tardigrade/web")],
      claudeMemory: o.claudeMemory !== false,
      webMemory: o.webMemory !== false,
      shell: defaultShellPaths(homedir(), dataHome),
      indexDb: typeof o.indexDb === "string" ? o.indexDb : join(dataHome, "opencode-tardigrade/index.sqlite"),
      excludeAgentPrefixes: Array.isArray(o.excludeAgentPrefixes) ? o.excludeAgentPrefixes.map(String) : ["opencode-memory-"],
    }
    const injectPrompt = o.injectPrompt !== false
    let stopped = false
    let lastError: string | null = null

    const syncAll = (budget: number) => {
      try {
        const r = sync(opts, budget)
        lastError = null
        return r
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
        console.error(`[opencode-tardigrade] sync failed: ${lastError}`)
        return null
      }
    }

    // initial backfill / catch-up, sliced and yielding between slices
    void (async () => {
      while (!stopped) {
        const r = syncAll(SLICE_MESSAGES)
        if (!r || r.done) break
        await new Promise((res) => setTimeout(res, 50))
      }
    })()

    const registrations: { dispose: () => Promise<void> | void }[] = []

    registrations.push(
      await ctx.tool.transform((editor: any) => {
        for (const spec of TOOL_SPECS) {
          editor.add({
            name: spec.name,
            description: spec.description,
            input: spec.input,
            options: { codemode: false },
            async execute(input: unknown, context?: { sessionID?: unknown }) {
              // closed loop: catch up with the log right before every lookup (ms when incremental)
              syncAll(Number.POSITIVE_INFINITY)
              try {
                // the calling session: its turns since the last compaction are left out (src/caller.ts)
                const caller = { sessionId: typeof context?.sessionID === "string" ? context.sessionID : null }
                const result = spec.run(opts.indexDb, DEFAULT_POLICY, input ?? {}, caller)
                const warn = lastError ? { syncWarning: `index may be stale: ${lastError}` } : {}
                return { content: JSON.stringify({ ...result, ...warn }) }
              } catch (e) {
                return { content: `Error: ${e instanceof Error ? e.message : String(e)}` }
              }
            },
          })
        }
      }),
    )

    if (injectPrompt) {
      registrations.push(
        await ctx.session.hook("context", (event: any) => {
          // only where the tools are actually available (memory-plugin forks run sandboxed)
          if (!event.tools || !("sessions_search" in event.tools)) return
          event.system.push({ type: "text", text: systemBlock(event.sessionID) })
        }),
      )
    }

    return async () => {
      stopped = true
      for (const r of registrations.reverse()) {
        try {
          await r.dispose()
        } catch {}
      }
    }
  },
}
