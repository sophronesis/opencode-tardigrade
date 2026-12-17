/**
 * Sync options from the environment, shared by the CLI and the MCP server
 * (the opencode plugin takes the same settings from opencode.json instead).
 *   TARDIGRADE_SOURCE_DB, TARDIGRADE_INDEX_DB, TARDIGRADE_CLAUDE_DIR,
 *   TARDIGRADE_ARCHIVE_DIRS / TARDIGRADE_WEB_DIRS (colon-separated), TARDIGRADE_CLAUDE_HISTORY
 *   TARDIGRADE_ATUIN_DB, TARDIGRADE_FULL_HISTORY, TARDIGRADE_ZSH_HISTORY
 *   override the default paths; TARDIGRADE_CLAUDE_MEMORY=0 / TARDIGRADE_WEB_MEMORY=0 leave the memory sources out.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import type { SyncOptions } from "./indexer.js"
import { claudeHome, defaultClaudeProjectsDir } from "./sources/claude.js"
import { defaultShellPaths } from "./sources/shell.js"

export function optsFromEnv(env: Record<string, string | undefined> = process.env): SyncOptions {
  const dataHome = env.XDG_DATA_HOME || join(homedir(), ".local/share")
  const shell = defaultShellPaths(homedir(), dataHome)
  const dirs = (v: string) => v.split(":").filter(Boolean)
  return {
    sourceDb: env.TARDIGRADE_SOURCE_DB ?? join(dataHome, "opencode/opencode.db"),
    indexDb: env.TARDIGRADE_INDEX_DB ?? join(dataHome, "opencode-tardigrade/index.sqlite"),
    claudeProjectsDir: env.TARDIGRADE_CLAUDE_DIR ?? defaultClaudeProjectsDir(homedir()),
    archiveDirs: dirs(env.TARDIGRADE_ARCHIVE_DIRS ?? join(dataHome, "opencode-tardigrade/archive/claude-projects")),
    claudeHistory: env.TARDIGRADE_CLAUDE_HISTORY ?? join(claudeHome(homedir()), "history.jsonl"),
    webDirs: dirs(env.TARDIGRADE_WEB_DIRS ?? join(dataHome, "opencode-tardigrade/web")),
    claudeMemory: env.TARDIGRADE_CLAUDE_MEMORY !== "0",
    webMemory: env.TARDIGRADE_WEB_MEMORY !== "0",
    shell: {
      atuinDb: env.TARDIGRADE_ATUIN_DB ?? shell.atuinDb,
      fullHistory: env.TARDIGRADE_FULL_HISTORY ?? shell.fullHistory,
      zshHistory: env.TARDIGRADE_ZSH_HISTORY ?? shell.zshHistory,
    },
    excludeAgentPrefixes: ["opencode-memory-"],
  }
}
