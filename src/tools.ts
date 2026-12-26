/**
 * The four read-only `sessions_*` tools over index.sqlite, ported from
 * Tardigrade's multi-session log library (same names, same limits), plus
 * opencode-specific filters (directory, kinds, child sessions).
 */

import { Database } from "bun:sqlite"

export interface Policy {
  readonly maxListResults: number
  readonly maxSearchResults: number
  readonly maxReadTurns: number
  readonly maxSqlRows: number
  readonly maxRecordChars: number
  readonly maxQueryChars: number
  readonly maxSnippetTokens: number
}

// Tardigrade's DEFAULT_MULTI_SESSION_LOG_POLICY
export const DEFAULT_POLICY: Policy = {
  maxListResults: 50,
  maxSearchResults: 25,
  maxReadTurns: 60,
  maxSqlRows: 100,
  maxRecordChars: 32_768,
  maxQueryChars: 8_192,
  maxSnippetTokens: 32,
}

const KINDS = ["text", "reasoning", "tool", "error", "synthetic", "compaction", "summary", "memory", "shell"] as const

function clip(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: text.slice(0, max), truncated: true }
}

function withDb<T>(path: string, fn: (db: Database) => T): T {
  const db = new Database(path, { readonly: true })
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec("PRAGMA query_only = 1")
    return fn(db)
  } finally {
    db.close()
  }
}

function int(v: unknown, name: string, min: number): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== "number" || !Number.isInteger(v) || v < min) throw new Error(`${name} must be an integer >= ${min}`)
  return v
}

function str(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined
  if (typeof v !== "string") throw new Error(`${name} must be a string`)
  return v
}

/** session filters shared by list and search; `p` is the column prefix */
function sessionWhere(input: any, p: string, where: string[], params: (string | number)[]) {
  const fromDate = str(input.fromDate, "fromDate")
  const toDate = str(input.toDate, "toDate")
  const directory = str(input.directory, "directory")
  const source = str(input.source, "source")
  if (source) {
    where.push("s.source = ?")
    params.push(source)
  }
  if (fromDate) {
    where.push(`${p}date >= ?`)
    params.push(fromDate)
  }
  if (toDate) {
    where.push(`${p}date <= ?`)
    params.push(`${toDate}￿`)
  }
  if (directory) {
    where.push(`s.directory LIKE ? ESCAPE '\\'`)
    params.push(`%${directory.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
  }
  if (input.includeSubagents !== true) where.push("s.parent_id IS NULL")
}

export function sessionsList(indexDb: string, policy: Policy, input: any) {
  return withDb(indexDb, (db) => {
    const where: string[] = []
    const params: (string | number)[] = []
    sessionWhere(input, "s.", where, params)
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : ""
    const total = (db.query(`SELECT COUNT(*) AS n FROM sessions s ${clause}`).get(...params) as { n: number }).n
    const cursor = int(input.cursor, "cursor", 0) ?? 0
    const limit = Math.min(int(input.limit, "limit", 1) ?? policy.maxListResults, policy.maxListResults)
    // newest first: the recent past is what gets asked about most
    const order = input.order === "asc" ? "ASC" : "DESC"
    const rows = db
      .query(
        `SELECT session_index AS sessionIndex, session_id AS sessionId, source, date, title, directory, agent,
                parent_id AS parentId, turn_count AS turnCount, preview
         FROM sessions s ${clause} ORDER BY ts ${order} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, cursor)
    return {
      totalSessions: total,
      sessions: rows,
      nextCursor: cursor + rows.length < total ? cursor + rows.length : null,
    }
  })
}

export function sessionsSearch(indexDb: string, policy: Policy, input: any) {
  const query = str(input.query, "query")
  if (!query) throw new Error("query is required")
  if (query.length > policy.maxQueryChars) throw new Error(`query exceeds maxQueryChars ${policy.maxQueryChars}`)
  return withDb(indexDb, (db) => {
    const where: string[] = ["turns_fts MATCH ?"]
    const params: (string | number)[] = [query]
    sessionWhere(input, "t.", where, params)
    if (Array.isArray(input.sessionIds) && input.sessionIds.length > 0) {
      where.push(`t.session_id IN (${input.sessionIds.map(() => "?").join(", ")})`)
      params.push(...input.sessionIds.map(String))
    }
    const role = str(input.role, "role")
    if (role) {
      where.push("t.role = ?")
      params.push(role)
    }
    if (Array.isArray(input.kinds) && input.kinds.length > 0) {
      const kinds = input.kinds.map(String).filter((k: string) => (KINDS as readonly string[]).includes(k))
      if (kinds.length) {
        where.push(`t.kind IN (${kinds.map(() => "?").join(", ")})`)
        params.push(...kinds)
      }
    }
    const limit = Math.min(int(input.limit, "limit", 1) ?? policy.maxSearchResults, policy.maxSearchResults)
    let rewrittenQuery: string | undefined
    const run = (sql: string) => {
      try {
        return db.query(sql).all(...params, limit + 1) as any[]
      } catch (e) {
        // models keep sending bare `flake.nix` / `accept-dns`: retry once with every bare term quoted
        const quoted = quoteBareTerms(query)
        if (quoted !== query) {
          try {
            params[0] = quoted
            const rows = db.query(sql).all(...params, limit + 1) as any[]
            rewrittenQuery = quoted
            return rows
          } catch {}
        }
        const msg = e instanceof Error ? e.message : String(e)
        throw new Error(
          `FTS5 query error: ${msg}. Quote terms containing '-', '.', '/', ':' or other punctuation, e.g. "accept-dns" OR "flake.nix"`,
        )
      }
    }
    const rows = run(
        `SELECT t.session_id, t.source, t.session_index, t.date, t.seq, t.role, t.kind, t.tool, t.model, s.title,
                bm25(turns_fts) AS score,
                snippet(turns_fts, 0, '[', ']', '...', ${policy.maxSnippetTokens}) AS snippet
         FROM turns_fts
         JOIN turns t ON t.id = turns_fts.rowid
         JOIN sessions s ON s.session_id = t.session_id
         WHERE ${where.join(" AND ")}
         ORDER BY score
         LIMIT ?`,
    )
    const more = rows.length > limit
    let budget = policy.maxRecordChars
    const hits = rows.slice(0, limit).map((r) => {
      const c = clip(r.snippet, Math.max(256, budget))
      budget = Math.max(0, budget - c.text.length)
      return {
        sessionId: r.session_id,
        source: r.source,
        sessionIndex: r.session_index,
        title: r.title,
        date: r.date,
        seq: r.seq,
        role: r.role,
        kind: r.kind,
        ...(r.tool ? { tool: r.tool } : {}),
        ...(r.model ? { model: r.model } : {}),
        score: Number.isFinite(r.score) ? Math.round(r.score * 100) / 100 : 0,
        snippet: c.text,
        ...(c.truncated ? { truncated: true } : {}),
      }
    })
    return { ...(rewrittenQuery ? { rewrittenQuery } : {}), hits, more }
  })
}

/** quote every whitespace-separated term that is not an operator, a quoted phrase or a prefix* term */
export function quoteBareTerms(q: string): string {
  const parts = q.match(/"(?:[^"]|"")*"|\S+/g) ?? []
  return parts
    .map((t) => {
      if (t.startsWith('"') || /^(AND|OR|NOT|NEAR)$/.test(t) || /^[\p{L}\p{N}_]+\*?$/u.test(t)) return t
      if (/^[()]+$/.test(t)) return t
      const star = t.endsWith("*") ? "*" : ""
      const body = star ? t.slice(0, -1) : t
      return `"${body.replace(/"/g, '""')}"${star}`
    })
    .join(" ")
}

export function sessionsRead(indexDb: string, policy: Policy, input: any) {
  const sessionId = str(input.sessionId, "sessionId")
  if (!sessionId) throw new Error("sessionId is required")
  return withDb(indexDb, (db) => {
    const meta = db
      .query(
        `SELECT session_id AS sessionId, source, session_index AS sessionIndex, date, title, directory, agent,
                parent_id AS parentId, turn_count AS turnCount
         FROM sessions WHERE session_id = ?`,
      )
      .get(sessionId) as { turnCount: number } | null
    if (!meta) throw new Error(`unknown sessionId: ${sessionId} (use sessions_list or sessions_search to find ids)`)
    const fromSeq = int(input.fromSeq, "fromSeq", 0) ?? 0
    const toSeq = int(input.toSeq, "toSeq", 0) ?? meta.turnCount
    const limit = Math.min(int(input.limit, "limit", 1) ?? policy.maxReadTurns, policy.maxReadTurns)
    const kinds = Array.isArray(input.kinds) && input.kinds.length > 0 ? input.kinds.map(String) : null
    const kindClause = kinds ? `AND kind IN (${kinds.map(() => "?").join(", ")})` : ""
    const rows = db
      .query(
        `SELECT seq, date, role, kind, tool, model, content FROM turns
         WHERE session_id = ? AND seq >= ? AND seq <= ? ${kindClause}
         ORDER BY seq LIMIT ?`,
      )
      .all(sessionId, fromSeq, toSeq, ...(kinds ?? []), limit + 1) as any[]
    const more = rows.length > limit
    let budget = policy.maxRecordChars
    const turns = rows.slice(0, limit).map((r) => {
      const c = clip(r.content, Math.max(256, budget))
      budget = Math.max(0, budget - c.text.length)
      return {
        seq: r.seq,
        date: r.date,
        role: r.role,
        kind: r.kind,
        ...(r.tool ? { tool: r.tool } : {}),
        ...(r.model ? { model: r.model } : {}),
        content: c.text,
        ...(c.truncated ? { truncated: true } : {}),
      }
    })
    return { ...meta, turns, more }
  })
}

export function sessionsQuery(indexDb: string, policy: Policy, input: any) {
  const sql = (str(input.sql, "sql") ?? "").trim()
  if (!sql) throw new Error("sql is required")
  if (sql.length > policy.maxQueryChars) throw new Error(`sql exceeds maxQueryChars ${policy.maxQueryChars}`)
  if (!/^(SELECT|WITH)\b/i.test(sql)) throw new Error("only read-only SELECT or WITH queries are allowed")
  return withDb(indexDb, (db) => {
    const all = db.query(sql).all() as Record<string, unknown>[]
    const rows = all.slice(0, policy.maxSqlRows)
    const columns = rows.length > 0 ? Object.keys(rows[0]!) : []
    const c = clip(JSON.stringify({ columns, rows }), policy.maxRecordChars)
    return { text: c.text, truncated: c.truncated, moreRows: all.length > policy.maxSqlRows }
  })
}

const dateFilters = {
  fromDate: { type: "string", description: "inclusive lower bound, YYYY/MM/DD[ HH:MM] prefix comparison (local time)" },
  toDate: { type: "string", description: "inclusive upper bound, YYYY/MM/DD[ HH:MM] prefix comparison (local time)" },
  directory: { type: "string", description: "substring of the session's working directory, e.g. a project name" },
  source: {
    type: "string",
    enum: ["opencode", "claude", "archive", "web", "claude-memory", "web-memory", "shell/zsh"],
    description: "opencode, claude (live Claude Code transcripts), archive (older Claude Code conversations from backups; agent 'prompt-history' = only the user's prompts survived), web (claude.ai chats from the data export, directory 'claude.ai'), claude-memory (Claude Code auto-memory files, one session per file, one turn per version, '[deleted]' when removed; agent = memory type), web-memory (claude.ai's memory, one turn per export that changed it) or shell/zsh (commands the user typed in zsh, one session per day, cwd and exit code under the command where known, credentials redacted; needs this filter, they rarely rank next to session text)",
  },
  includeSubagents: { type: "boolean", description: "also include subagent (child) sessions; default false" },
}

export const TOOL_SPECS = [
  {
    name: "sessions_list",
    description:
      "List past opencode, Claude Code and claude.ai sessions and memories (all projects) from the raw session log, newest first, with sessionId, source, date, title, directory, turnCount and a first-user-turn preview. Filter by fromDate/toDate/directory/source, paginate with cursor and limit, order 'asc' for chronological.",
    input: {
      type: "object",
      properties: {
        ...dateFilters,
        order: { type: "string", enum: ["desc", "asc"] },
        cursor: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
    run: sessionsList,
  },
  {
    name: "sessions_search",
    description:
      "Full-text search across the verbatim log of all past opencode, Claude Code and claude.ai sessions (user turns, assistant text, reasoning, tool calls with their full input and output) using SQLite FTS5 MATCH syntax (porter unicode61 tokenizer; quoted phrases, AND, OR, NOT, prefix*; quote terms containing '-', '.', '/' or ':'). Lower scores rank better. Filter by sessionIds, fromDate, toDate, directory, source (opencode|claude|archive|web|claude-memory|web-memory|shell/zsh), role (user|assistant|system|tool) or kinds (text|reasoning|tool|error|synthetic|compaction|summary = claude.ai's own conversation summary|memory = a version of a memory file|shell = a command typed in zsh). Then use sessions_read with sessionId and seq to read the surrounding turns.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "FTS5 MATCH expression" },
        sessionIds: { type: "array", items: { type: "string" } },
        role: { type: "string", enum: ["user", "assistant", "system", "tool"] },
        kinds: { type: "array", items: { type: "string", enum: [...KINDS] } },
        ...dateFilters,
        limit: { type: "integer", minimum: 1 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: sessionsSearch,
  },
  {
    name: "sessions_read",
    description:
      "Read verbatim turns of one past session from the raw session log (each turn includes model when known). fromSeq/toSeq are 0-based turn indices (inclusive) - read a window around a search hit, e.g. seq-5..seq+10. kinds filters turn kinds (e.g. ['text'] to skip tool noise).",
    input: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        fromSeq: { type: "integer", minimum: 0 },
        toSeq: { type: "integer", minimum: 0 },
        kinds: { type: "array", items: { type: "string", enum: [...KINDS] } },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    run: sessionsRead,
  },
  {
    name: "sessions_query",
    description:
      "Run one read-only SQLite SELECT/WITH over the raw session log index. Tables: sessions(session_id, source, session_index, date, ts, updated_ts, title, directory, agent, parent_id, turn_count, preview) and turns(id, session_id, source, session_index, seq, msg_seq, msg_id, ts, date, role, kind, tool, call_id, content, model); turns.model is the model that answered (opencode 'provider/id' e.g. 'zai-coding-plan/glm-5.3-flash', Claude Code model id on claude/archive; exact on assistant turns, inferred from the nearest reply in the session on user/system turns, NULL where no log has it: web, prompt-history-only archive, memories, shell); source is 'opencode', 'claude', 'archive' (older Claude Code conversations from backups, agent 'prompt-history' = user prompts only) 'web' (claude.ai chats from the data export), 'claude-memory' (Claude Code auto-memory files: session per file, turn per version, kind 'memory') 'web-memory' (claude.ai's memory, turn per changed export) or 'shell/zsh' (commands the user typed, session per day, kind 'shell'); FTS5 table turns_fts(content) with rowid = turns.id. date is local 'YYYY/MM/DD HH:MM', ts is epoch ms. Good for counting, chronological scans, date ranges, model usage (WHERE model = ...), LIKE/GLOB, or which tools ran with what input.",
    input: {
      type: "object",
      properties: { sql: { type: "string" } },
      required: ["sql"],
      additionalProperties: false,
    },
    run: sessionsQuery,
  },
] as const
