/**
 * Commands typed in zsh, source "shell/zsh": one session per day, one turn (kind
 * "shell") per command, credentials taken out (../redact.ts). Merged from:
 *
 *   atuin         history.db: exact time, cwd, exit code, duration, host
 *   .fullhistory  "<pid> <iso time> <command>" lines appended by a preexec hook,
 *                 echo "$$ $(date +%FT%T%z) $1"; covers what atuin does not have
 *   .zsh_history  commands found in neither; without EXTENDED_HISTORY they have
 *                 no time and get that of the command before them
 *
 * A mirror, not a log: the history files stay on disk, so a day is rewritten
 * whenever it comes out differently - a command finished, one was deleted from
 * atuin, a redaction rule changed.
 *
 * Opt-in, because unlike every other source it has never been through a model:
 * bin/tardigrade-shell imports it and turns it on for all later syncs of the index.
 */

import { Database } from "bun:sqlite"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { commandWord, hasSyntax, redactAll, strayInput } from "../redact.js"
import { fileChanged, fmtDate, type Writer } from "../store.js"

export const SHELL = "shell/zsh"

export interface ShellPaths {
  readonly atuinDb: string
  readonly fullHistory: string
  readonly zshHistory: string
}

export function defaultShellPaths(home: string, dataHome: string): ShellPaths {
  return { atuinDb: join(dataHome, "atuin/history.db"), fullHistory: join(home, "zsh/.fullhistory"), zshHistory: join(home, ".zsh_history") }
}

interface Command {
  ts: number
  text: string
  from: "atuin" | "fullhistory" | "zsh_history"
  /** ts is borrowed from a neighbour */
  approx?: boolean
  // atuin only
  cwd?: string
  exit?: number
  ms?: number
  host?: string
}

// --- readers -------------------------------------------------------------

function readAtuin(path: string): Command[] {
  if (!existsSync(path)) return []
  const db = new Database(path, { readonly: true })
  try {
    // `atuin import` rows have cwd "unknown" and the time of the import: the history files know better
    const rows = db
      .query(
        `SELECT timestamp / 1000000 AS ts, command AS text, cwd, exit, duration / 1000000 AS ms, hostname AS host
         FROM history WHERE deleted_at IS NULL AND cwd NOT IN ('', 'unknown') ORDER BY timestamp`,
      )
      .all() as Required<Omit<Command, "from" | "approx">>[]
    return rows.map((r) => ({ ...r, host: r.host.split(":")[0]!, from: "atuin" }))
  } finally {
    db.close()
  }
}

const HEADER = String.raw`\d+ (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d)(\d\d) ?`

function readFullHistory(path: string): Command[] {
  if (!existsSync(path)) return []
  const out: Command[] = []
  // a command can span lines, and one with \c in it swallowed the newline after it
  for (const entry of readFileSync(path, "utf8").split(new RegExp(`(?<!\\d)(?=${HEADER.replace(/[()]/g, "")})`))) {
    const m = new RegExp(`^${HEADER}([\\s\\S]*?)\\n?$`).exec(entry)
    const ts = m ? Date.parse(`${m[1]}:${m[2]}`) : NaN
    if (Number.isFinite(ts)) out.push({ ts, text: m![3]!, from: "fullhistory" })
  }
  return out
}

/** ts 0 = the file has no time for it */
function readZshHistory(path: string): Command[] {
  if (!existsSync(path)) return []
  // zsh "metafies" its file: 0x83 marks the next byte as xor 32 (any non-ascii text has such bytes)
  const raw = readFileSync(path)
  const bytes = Buffer.alloc(raw.length)
  let n = 0
  for (let i = 0; i < raw.length; i++) bytes[n++] = raw[i] === 0x83 ? raw[++i]! ^ 32 : raw[i]!
  return bytes
    .toString("utf8", 0, n)
    .split(/(?<!\\)\n/)
    .map((entry) => {
      const m = /^: (\d+):\d+;([\s\S]*)$/.exec(entry)
      return { ts: m ? Number(m[1]) * 1000 : 0, text: (m ? m[2]! : entry).replace(/\\\n/g, "\n"), from: "zsh_history" }
    })
}

// --- merge ---------------------------------------------------------------

/** the preexec hook's `echo` turned \n, \t, \x1b... into what they stand for, so compare without them and without whitespace */
const key = (cmd: string) => cmd.replace(/\\(?:x[0-9a-fA-F]{1,2}|0[0-7]{0,3}|u[0-9a-fA-F]{4}|[abeEfnrtv\\])|[\s\\\x00-\x1f\x7f]+/g, "")

/** longer ones are pasted files; the redaction rules are not all linear */
const MAX_CHARS = 20_000

/** how far apart two stores can date the same run of a command */
const TWIN_MS = 5_000

function merge(p: ShellPaths): { cmds: Command[]; spaced: number; local: Set<string> } {
  let spaced = 0
  // a leading space means "keep this out of the history"
  const typed = (c: Command) => {
    if (!c.text.trim()) return false
    if (c.text.length > MAX_CHARS) c.text = `${c.text.slice(0, MAX_CHARS)} [cut]`
    if (c.text[0] !== " ") return true
    spaced++
    return false
  }
  const cmds = readAtuin(p.atuinDb).filter(typed)
  const full = readFullHistory(p.fullHistory).filter(typed)
  const zsh = readZshHistory(p.zshHistory).filter(typed)

  const runs = new Map<string, Command[]>()
  const verbatim = new Map<string, string>()
  for (const c of zsh) verbatim.set(key(c.text), c.text)
  for (const c of cmds) {
    const k = key(c.text)
    verbatim.set(k, c.text)
    const same = runs.get(k)
    if (same) same.push(c)
    else runs.set(k, [c])
  }
  // the same run in both: atuin knows more. its host is then this machine
  const local = new Set<string>()
  const since = (cmds[0]?.ts ?? Number.POSITIVE_INFINITY) - TWIN_MS
  for (const c of full) {
    const k = key(c.text)
    const same = c.ts >= since ? runs.get(k) : undefined
    const i = same ? same.findIndex((a) => Math.abs(a.ts - c.ts) <= TWIN_MS) : -1
    if (i >= 0) local.add(same!.splice(i, 1)[0]!.host!)
    else cmds.push({ ...c, text: verbatim.get(k) ?? c.text })
  }

  const dated = new Map<string, { n: number; ts: number }>()
  for (const c of cmds) {
    const d = dated.get(key(c.text))
    if (d) d.n++
    else dated.set(key(c.text), { n: 1, ts: c.ts })
  }
  const inZsh = new Map<string, number>()
  for (const c of zsh) inZsh.set(key(c.text), (inZsh.get(key(c.text)) ?? 0) + 1)
  // .zsh_history is in order, so a command that ran exactly once dates the ones after it
  const anchor = (c: Command) => {
    const d = dated.get(key(c.text))
    return d?.n === 1 && inZsh.get(key(c.text)) === 1 ? d.ts : 0
  }
  let last = 0
  for (const c of zsh) if ((last = anchor(c))) break
  for (const c of zsh) {
    if (dated.has(key(c.text))) last = Math.max(last, anchor(c))
    else if (c.ts) cmds.push(c)
    else if (last) cmds.push({ ...c, ts: last, approx: true })
  }
  return { cmds: cmds.sort((a, b) => a.ts - b.ts), spaced, local }
}

// --- days ----------------------------------------------------------------

interface Row {
  readonly ts: number
  readonly from: string
  readonly cwd?: string
  readonly content: string
}

export interface ShellHistory {
  readonly days: Map<string, Row[]>
  /** the words kept only because `programs` had them */
  readonly programs: string[]
  readonly stats: {
    readonly commands: Record<string, number>
    readonly leftOut: { readonly leadingSpace: number; readonly strayWords: number }
    /** commands per redaction rule */
    readonly redacted: Record<string, number>
  }
  /** every distinct command something was redacted from, as indexed */
  readonly redacted: string[]
}

const fmtMs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 60_000)}m`)

/**
 * What zsh would run right now, and on NixOS every program in nixpkgs. Most of
 * the old history has no exit codes to tell a program from a mistyped password.
 */
export function programNames(): Set<string> {
  const out = new Set<string>()
  try {
    const zsh = Bun.spawnSync(["zsh", "-ic", "print -rl -- ${(k)commands} ${(k)aliases} ${(k)functions} ${(k)builtins}"], { stderr: "ignore", timeout: 10_000 })
    for (const name of zsh.stdout.toString().split("\n")) out.add(name)
  } catch {}
  const nixpkgs = "/nix/var/nix/profiles/per-user/root/channels/nixos/programs.sqlite" // command-not-found's
  if (existsSync(nixpkgs)) {
    const db = new Database(nixpkgs, { readonly: true })
    for (const r of db.query("SELECT DISTINCT name FROM Programs").all() as { name: string }[]) out.add(r.name)
    db.close()
  }
  return out
}

export function readShellHistory(p: ShellPaths, programs: ReadonlySet<string> = new Set()): ShellHistory {
  const { cmds, spaced, local } = merge(p)
  const clean = redactAll(cmds.map((c) => c.text))

  const known = new Set<string>()
  const uses = new Map<string, string>()
  for (const c of cmds) {
    const { text } = clean.get(c.text)!
    const word = commandWord(text)
    if (c.exit === 0) known.add(word)
    else if (hasSyntax(text)) {
      const other = uses.get(word)
      if (other === undefined) uses.set(word, text)
      else if (other !== text) known.add(word)
    }
  }

  const days = new Map<string, Row[]>()
  const vouched = new Set<string>()
  const commands: Record<string, number> = {}
  const rules: Record<string, number> = {}
  const redacted = new Set<string>()
  let stray = 0
  for (const c of cmds) {
    const { text, rules: fired } = clean.get(c.text)!
    if (strayInput(text, known)) {
      const word = commandWord(text)
      if (!programs.has(word)) {
        stray++
        continue
      }
      vouched.add(word)
    }
    commands[c.from] = (commands[c.from] ?? 0) + 1
    for (const rule of fired) rules[rule] = (rules[rule] ?? 0) + 1
    if (fired.size) redacted.add(text)
    let note = c.approx ? "\n[time approximate]" : ""
    if (c.from === "atuin") {
      const done = c.exit === -1 ? "no exit code" : `exit ${c.exit}, ${fmtMs(c.ms!)}`
      note = `\n[${local.has(c.host!) ? "" : `${c.host}:`}${c.cwd}] ${done}`
    }
    const day = fmtDate(c.ts).slice(0, 10).replaceAll("/", "-")
    const row = { ts: c.ts, from: c.from, cwd: c.cwd, content: `$ ${text}${note}` }
    const rows = days.get(day)
    if (rows) rows.push(row)
    else days.set(day, [row])
  }
  return { days, programs: [...vouched], stats: { commands, leftOut: { leadingSpace: spaced, strayWords: stray }, redacted: rules }, redacted: [...redacted] }
}

// --- index ---------------------------------------------------------------

/** set = the source is on; holds the program names found at import */
const ENABLED = `${SHELL}:enabled`
const FILE = `${SHELL}:file`
const DAY = `${SHELL}:day:`

const setMeta = (idx: Database, key: string, value: string) =>
  idx.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)

/** on: index the history from the next sync on. off: remove every trace of it. Call inside a transaction */
export function enableShell(idx: Database, w: Writer, on: boolean, programs: readonly string[] = []) {
  if (!on) for (const s of idx.query("SELECT session_id AS id FROM sessions WHERE source = ?").all(SHELL) as { id: string }[]) w.dropSession(s.id)
  idx.query("DELETE FROM meta WHERE key GLOB ?").run(on ? `${FILE}*` : `${SHELL}:*`)
  if (on) setMeta(idx, ENABLED, JSON.stringify(programs))
}

export function syncShell(idx: Database, w: Writer, p: ShellPaths): { sessions: number } {
  const enabled = idx.query("SELECT value FROM meta WHERE key = ?").get(ENABLED) as { value: string } | null
  if (!enabled) return { sessions: 0 }
  const changed = [p.atuinDb, `${p.atuinDb}-wal`, p.fullHistory, p.zshHistory].map((f) => fileChanged(idx, FILE, f))
  if (!changed.includes(true)) return { sessions: 0 }
  let days: ShellHistory["days"]
  try {
    days = readShellHistory(p, new Set(JSON.parse(enabled.value))).days
  } catch (e) {
    // a locked or changed atuin db must not keep the transcripts from being indexed
    idx.query("DELETE FROM meta WHERE key GLOB ?").run(`${FILE}*`)
    console.error(`[tardigrade] shell history skipped: ${e instanceof Error ? e.message : String(e)}`)
    return { sessions: 0 }
  }
  const stored = new Map(
    (idx.query("SELECT key, value FROM meta WHERE key GLOB ?").all(`${DAY}*`) as { key: string; value: string }[]).map((m) => [m.key.slice(DAY.length), m.value]),
  )
  let sessions = 0
  for (const [day, rows] of days) {
    const hash = Bun.hash(rows.map((r) => `${r.ts} ${r.content}`).join("\0")).toString(16)
    if (stored.get(day) === hash) continue
    const id = `${SHELL}:${day}`
    w.dropSession(id)
    // every cwd of the day, so the directory filter finds it
    const directory = [...new Set(rows.map((r) => r.cwd).filter(Boolean))].join(":")
    const sess = w.session({
      id, source: SHELL, ts: rows[0]!.ts, updatedTs: rows.at(-1)!.ts, title: `zsh ${day}`, directory, agent: null, parentId: null,
    })
    sess.setPreview(`${rows.length} commands`)
    for (const r of rows) sess.add({ pos: 0, msgId: r.from, ts: r.ts, role: "user", kind: "shell", tool: null, content: r.content })
    if (sess.save()) sessions++
    setMeta(idx, DAY + day, hash)
  }
  for (const day of stored.keys()) {
    if (days.has(day)) continue
    w.dropSession(`${SHELL}:${day}`)
    idx.query("DELETE FROM meta WHERE key = ?").run(DAY + day)
  }
  return { sessions }
}
