/**
 * Turns that ran right after a safeguards flag. When Claude's safeguards block a
 * reply, the error lands in the log, and T3 code continues the thread on another
 * model: a new session that opens with a "Context handoff" (the whole thread,
 * flagged part included) and runs "Continue where you left off.". Those turns
 * repeat what got flagged, so a session that reads them back gets flagged too,
 * whatever it was about. The tools leave them out unless includeFlagged is set.
 *
 * A window opens at a flag: an error turn with the safeguards text (from the
 * first turn of the message it belongs to), or a handoff that carries such a
 * failed run. It closes at the next message the user wrote, open-ended when there
 * is none yet. Windows live in the `flagged` table; sync() keeps it current by
 * looking at the turns added since the last look (meta flag_scan_id), so turns
 * written by an older process that does not know the table are caught up later.
 */

import type { Database } from "bun:sqlite"

/** the text of a provider error that is a safety block: Claude Code's safeguards wordings and older ones */
export const SAFEGUARD_ERROR = /safeguard|content filtering policy|usage policy/i
/**
 * T3 code's handoff item for a failed run: `[Historical assistant; error; ...; run-status=failed]`, the
 * error text on the next line. Quotes of it inside tool output don't start a line like this.
 */
const HANDOFF_ERROR_ITEM = /^\[Historical assistant; error;[^\]\n]*\]([^\n]*)(?:\n([^\n]*))?/gm
const HANDOFF = "Context handoff ("
/** what T3 code's fallback sends; never a message of the user's own */
const RESUME = "Continue where you left off."

export interface FlagWindow {
  readonly sessionId: string
  readonly fromSeq: number
  /** first turn after the window (the user's next message); null = to the end, still open */
  readonly toSeq: number | null
}

interface Row {
  seq: number
  role: string
  kind: string
  msgId: string
  content: string | null
}

const isHandoff = (r: Row) => r.role === "user" && r.kind === "text" && r.content !== null && r.content.startsWith(HANDOFF)

/** a handoff that carries a run which failed on a safety block */
export function handoffCarriesFlag(content: string): boolean {
  if (!content.startsWith(HANDOFF)) return false
  for (const m of content.matchAll(HANDOFF_ERROR_ITEM)) if (SAFEGUARD_ERROR.test(m[1]!) || SAFEGUARD_ERROR.test(m[2] ?? "")) return true
  return false
}

function isFlag(r: Row): boolean {
  if (r.content === null) return false
  if (r.kind === "error") return SAFEGUARD_ERROR.test(r.content)
  return isHandoff(r) && handoffCarriesFlag(r.content)
}

/** a message the user wrote: ends a window */
const isUserMessage = (r: Row) => r.role === "user" && r.kind === "text" && !isHandoff(r) && r.content?.trim() !== RESUME

/** the windows of one session, recomputed from its turns */
export function sessionWindows(db: Database, sessionId: string): FlagWindow[] {
  const rows = db
    .query(
      `SELECT seq, role, kind, msg_id AS msgId,
              CASE WHEN kind = 'error' OR (role = 'user' AND kind = 'text') THEN content END AS content
       FROM turns WHERE session_id = ? ORDER BY seq`,
    )
    .all(sessionId) as Row[]
  const firstOfMsg = new Map<string, number>()
  const out: FlagWindow[] = []
  let open: number | null = null
  for (const r of rows) {
    if (!firstOfMsg.has(r.msgId)) firstOfMsg.set(r.msgId, r.seq)
    if (isFlag(r)) {
      // Claude Code logs the error text twice (a text block and the error), opencode on the message's last part
      if (open === null) open = r.kind === "error" ? firstOfMsg.get(r.msgId)! : r.seq
    } else if (open !== null && isUserMessage(r)) {
      out.push({ sessionId, fromSeq: open, toSeq: r.seq })
      open = null
    }
  }
  if (open !== null) out.push({ sessionId, fromSeq: open, toSeq: null })
  return out
}

const CANDIDATES = `(kind = 'error' AND (content LIKE '%safeguard%' OR content LIKE '%content filtering policy%' OR content LIKE '%usage policy%'))
  OR (role = 'user' AND kind = 'text' AND substr(content, 1, 17) = 'Context handoff (' AND content LIKE '%[Historical assistant; error;%')`

/** bring the flagged table up to date with the turns added since the last scan; call inside the sync transaction */
export function scanFlags(db: Database): number {
  // a bare MAX(id) is a lookup on the rowid; wrapped in anything it turns into a scan of every turn
  const max = (db.query("SELECT MAX(id) AS m FROM turns").get() as { m: number | null }).m ?? 0
  let from = Number((db.query("SELECT value FROM meta WHERE key = 'flag_scan_id'").get() as { value: string } | null)?.value ?? 0)
  if (max === from) return 0
  if (max < from) {
    // the newest turns are gone (a dropped session): nothing new. Ids never come back (AUTOINCREMENT)
    // unless the turns table was built anew, then its counter is below the mark: look at everything again
    const used = (db.query("SELECT seq FROM sqlite_sequence WHERE name = 'turns'").get() as { seq: number } | null)?.seq ?? 0
    if (used >= from) return 0
    db.exec("DELETE FROM flagged")
    from = 0
  }
  const ids = new Set<string>()
  for (const r of db.query(`SELECT DISTINCT session_id AS id FROM turns WHERE id > ? AND (${CANDIDATES})`).all(from) as { id: string }[]) ids.add(r.id)
  // an open window closes when the user writes again
  for (const r of db
    .query("SELECT DISTINCT session_id AS id FROM turns WHERE id > ? AND session_id IN (SELECT session_id FROM flagged WHERE to_seq IS NULL)")
    .all(from) as { id: string }[])
    ids.add(r.id)
  const del = db.query("DELETE FROM flagged WHERE session_id = ?")
  const ins = db.query("INSERT INTO flagged (session_id, from_seq, to_seq) VALUES (?, ?, ?)")
  for (const id of ids) {
    del.run(id)
    for (const w of sessionWindows(db, id)) ins.run(w.sessionId, w.fromSeq, w.toSeq)
  }
  db.query("INSERT INTO meta (key, value) VALUES ('flag_scan_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(max))
  return ids.size
}

/** every window, for the read-only tools; [] on an index the scan never ran on */
export function loadWindows(db: Database): FlagWindow[] {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'flagged'").get()) return []
  return db
    .query("SELECT session_id AS sessionId, from_seq AS fromSeq, to_seq AS toSeq FROM main.flagged ORDER BY session_id, from_seq")
    .all() as FlagWindow[]
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`

/**
 * SQL that is true for a turn (alias `t`) inside a window, literals inlined so it also works in a temp view;
 * the IN list keeps the per-row cost at a lookup for turns outside the flagged sessions
 */
export function flaggedSql(ws: readonly FlagWindow[], t = "t"): string | null {
  if (ws.length === 0) return null
  const ids = [...new Set(ws.map((w) => w.sessionId))].map(lit).join(", ")
  return `(${t}.session_id IN (${ids}) AND EXISTS (SELECT 1 FROM main.flagged f WHERE f.session_id = ${t}.session_id AND ${t}.seq >= f.from_seq AND (f.to_seq IS NULL OR ${t}.seq < f.to_seq)))`
}

/**
 * the turn-id spans the windows cover, merged where they nearly touch. Window turns sit close together
 * (one run each), so an FTS5 query limited to these rowid spans reads only those parts of its lists:
 * counting the hits left out costs a few ms instead of a second pass over every match
 */
export function windowIdRanges(db: Database, ws: readonly FlagWindow[], gap = 1000): [number, number][] {
  if (ws.length === 0) return []
  const spans = db
    .query(
      `SELECT MIN(t.id) AS lo, MAX(t.id) AS hi FROM main.flagged f
       JOIN main.turns t ON t.session_id = f.session_id AND t.seq >= f.from_seq AND (f.to_seq IS NULL OR t.seq < f.to_seq)
       GROUP BY f.session_id, f.from_seq ORDER BY lo`,
    )
    .all() as { lo: number; hi: number }[]
  const out: [number, number][] = []
  for (const s of spans) {
    const last = out[out.length - 1]
    if (last && s.lo - last[1] <= gap) last[1] = Math.max(last[1], s.hi)
    else out.push([s.lo, s.hi])
  }
  return out
}

/** how many turns the windows hold */
export function windowTurns(db: Database, ws: readonly FlagWindow[]): number {
  if (ws.length === 0) return 0
  return (
    db
      .query(
        `SELECT COUNT(*) AS n FROM main.flagged f
         JOIN main.turns t ON t.session_id = f.session_id AND t.seq >= f.from_seq AND (f.to_seq IS NULL OR t.seq < f.to_seq)`,
      )
      .get() as { n: number }
  ).n
}

/** sessions that are flagged from their first turn on with no end yet: nothing in them to show */
export function wholeSessions(ws: readonly FlagWindow[]): string[] {
  return ws.filter((w) => w.fromSeq === 0 && w.toSeq === null).map((w) => w.sessionId)
}

export const sqlList = (ids: readonly string[]) => ids.map(lit).join(", ")
