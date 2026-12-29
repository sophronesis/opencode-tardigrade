/**
 * Which session is calling the tools. Its own turns that are still in the model's context
 * (everything from its last compaction on) are left out of what the sessions_* tools return:
 * the agent has them already, and they would come back as the best hits for whatever it is
 * working on right now.
 *
 * - opencode plugin: every tool call names its session (context.sessionID), no detection needed.
 * - Claude Code (MCP server, or the CLI run by its Bash tool): the nearest claude process above
 *   this one. Claude Code keeps ~/.claude/sessions/<pid>.json with the process's current
 *   sessionId (its procStart guards against a pid used again by another program).
 * - the CLI run by opencode's shell tool: OPENCODE_SESSION_ID, which opencode exports to the
 *   commands it runs, when an opencode process is the nearer of the two.
 * - no /proc (not Linux): OPENCODE_SESSION_ID, then CLAUDE_CODE_SESSION_ID (Claude Code exports
 *   it to MCP servers and Bash commands).
 * TARDIGRADE_SESSION_ID overrides all of it; set to the empty string it turns the filter off.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { claudeHome } from "./sources/claude.js"

export interface Caller {
  /** the calling session's id as the index stores it; null = nothing to leave out */
  readonly sessionId: string | null
  /** how it was found, for the CLI's note and for tests */
  readonly via?: string
}

export const NO_CALLER: Caller = { sessionId: null }

export interface DetectOptions {
  readonly env?: Record<string, string | undefined>
  /** the process to start from (default: this one); the walk begins at its parent */
  readonly pid?: number
  readonly procRoot?: string
  /** where Claude Code keeps <pid>.json per running session (default ~/.claude/sessions) */
  readonly claudeSessionsDir?: string
}

interface Proc {
  readonly ppid: number
  /** field 22 of /proc/<pid>/stat: start time in clock ticks, what Claude Code calls procStart */
  readonly start: string
  readonly comm: string
}

function readProc(root: string, pid: number): Proc | null {
  try {
    const stat = readFileSync(join(root, String(pid), "stat"), "utf8")
    // "pid (comm) state ppid ...": comm may hold spaces and parens, the fields after it don't
    const close = stat.lastIndexOf(")")
    if (close < 0) return null
    const f = stat.slice(close + 2).split(" ")
    return { ppid: Number(f[1]), start: f[19] ?? "", comm: stat.slice(stat.indexOf("(") + 1, close) }
  } catch {
    return null
  }
}

/** sessionId of a live Claude Code process, from the file it keeps per running session */
function claudeSessionOf(dir: string, pid: number, start: string): string | null {
  let rec: any
  try {
    rec = JSON.parse(readFileSync(join(dir, `${pid}.json`), "utf8"))
  } catch {
    return null
  }
  if (rec?.pid !== pid || typeof rec.sessionId !== "string" || !rec.sessionId) return null
  // the file can outlive its process: a pid that came back as another program must not match
  if (rec.procStart !== undefined && rec.procStart !== null && String(rec.procStart) !== start) return null
  return rec.sessionId
}

const OPENCODE_COMM = /opencode/i

export function detectCaller(o: DetectOptions = {}): Caller {
  const env = o.env ?? process.env
  const forced = env.TARDIGRADE_SESSION_ID
  if (forced !== undefined) return { sessionId: forced || null, via: "TARDIGRADE_SESSION_ID" }
  const procRoot = o.procRoot ?? "/proc"
  const sessionsDir = o.claudeSessionsDir ?? join(claudeHome(homedir()), "sessions")
  const opencode = env.OPENCODE_SESSION_ID || null

  // walk up from the parent: the nearest claude or opencode process is the session this runs for
  let pid = readProc(procRoot, o.pid ?? process.pid)?.ppid ?? 0
  for (let hops = 0; pid > 1 && hops < 64; hops++) {
    const p = readProc(procRoot, pid)
    if (!p) break
    const sid = claudeSessionOf(sessionsDir, pid, p.start)
    if (sid) return { sessionId: sid, via: `claude pid ${pid}` }
    // a Claude Code without that file (older versions): the session id it exported is the nearest one
    if (p.comm === "claude") return env.CLAUDE_CODE_SESSION_ID ? { sessionId: env.CLAUDE_CODE_SESSION_ID, via: "CLAUDE_CODE_SESSION_ID" } : { sessionId: null, via: `claude pid ${pid}` }
    // opencode runs many sessions in one process: only its shell tool says which one.
    // without that (e.g. an MCP server opencode started) nothing further up applies either
    if (OPENCODE_COMM.test(p.comm)) return opencode ? { sessionId: opencode, via: "OPENCODE_SESSION_ID" } : { sessionId: null, via: `opencode pid ${pid}` }
    pid = p.ppid
  }
  if (opencode) return { sessionId: opencode, via: "OPENCODE_SESSION_ID" }
  if (env.CLAUDE_CODE_SESSION_ID) return { sessionId: env.CLAUDE_CODE_SESSION_ID, via: "CLAUDE_CODE_SESSION_ID" }
  return NO_CALLER
}
