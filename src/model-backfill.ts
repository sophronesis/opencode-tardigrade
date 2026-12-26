/**
 * Backfill of turns.model for rows already in index.sqlite (indexed before v5, or
 * by an older plugin process still running in memory) straight from the raw logs:
 *
 * - opencode: session_message.data.model keyed by message id (assistant text /
 *   reasoning / tool turns all carry their assistant message's id), then
 *   neighbor inference from replies in the same session, then model-switched /
 *   session_v2.model selection history for sessions with no modeled reply yet.
 * - claude / archive: message.model keyed by line uuid from transcript files still
 *   on disk (live + archive roots), then neighbor inference. "<synthetic>" model
 *   strings are local placeholders, not models, and are ignored.
 * - stays NULL where no log ever recorded a model: claude.ai web exports (the
 *   export format has no model field), prompt-history-only archive sessions
 *   (transcript gone, only history.jsonl prompts survived), deleted transcripts,
 *   memory versions and shell commands.
 *
 * Heavy reading (opencode.db + ~GB of .jsonl) and matching run WITHOUT a write
 * lock on index.sqlite, so live opencode instances keep syncing meanwhile; only
 * the actual UPDATEs run in one short BEGIN IMMEDIATE transaction.
 */

import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import type { SyncOptions } from "./indexer.js"
import { fillMissingModels, openIndex, parse } from "./store.js"
import { listTranscripts, readLines } from "./sources/claude.js"
import { fillFromOpencodeSelection, ocModelName } from "./sources/opencode.js"

const META_KEY = "model_backfill_v1"

export interface ModelBackfillResult {
  readonly skipped: boolean
  readonly exact: number
  readonly inferred: number
  readonly nullBySource: Record<string, number>
}

export function backfillModels(opts: SyncOptions, force = false): ModelBackfillResult {
  if (!force && existsSync(opts.indexDb)) {
    const check = new Database(opts.indexDb, { readonly: true })
    try {
      const row = check.query("SELECT value FROM meta WHERE key = ?").get(META_KEY) as { value: string } | null
      if (row?.value === "done") return { skipped: true, exact: 0, inferred: 0, nullBySource: {} }
    } finally {
      check.close()
    }
  }
  // make sure schema v5 (turns.model) exists before querying it read-only below
  openIndex(opts.indexDb).close()

  // 1. msg_id/uuid -> exact model maps from source logs (no index lock held)
  const ocModels = new Map<string, string>()
  if (existsSync(opts.sourceDb)) {
    const src = new Database(opts.sourceDb, { readonly: true })
    try {
      src.exec("PRAGMA busy_timeout = 5000")
      for (const r of src.query("SELECT id, data FROM session_message WHERE type = 'assistant'").all() as { id: string; data: string }[]) {
        const m = ocModelName(parse(r.data)?.model)
        if (m) ocModels.set(r.id, m)
      }
    } finally {
      src.close()
    }
  }

  const clModels = new Map<string, string>()
  const roots = [...(opts.claudeProjectsDir ? [opts.claudeProjectsDir] : []), ...(opts.archiveDirs ?? [])]
  for (const f of listTranscripts(roots)) {
    let offset = 0
    while (offset < f.size) {
      const { lines, end } = readLines(f.path, offset, f.size, 32 * 1024 * 1024)
      if (end === offset) break
      for (const line of lines) {
        if (!line.text.includes('"type":"assistant"') || !line.text.includes('"model"')) continue
        const d = parse(line.text)
        if (d?.type !== "assistant" || typeof d.uuid !== "string") continue
        const m = d.message?.model
        if (typeof m === "string" && m && m !== "<synthetic>") clModels.set(d.uuid, m)
      }
      offset = end
    }
  }

  // 2. match against NULL-model rows on a read-only connection (still no write lock)
  const ro = new Database(opts.indexDb, { readonly: true })
  const exactPairs: [string, number][] = []
  try {
    for (const r of ro.query("SELECT id, msg_id FROM turns WHERE source = 'opencode' AND model IS NULL").all() as { id: number; msg_id: string }[]) {
      const m = ocModels.get(r.msg_id)
      if (m) exactPairs.push([m, r.id])
    }
    for (const r of ro.query("SELECT id, msg_id FROM turns WHERE source IN ('claude', 'archive') AND model IS NULL").all() as { id: number; msg_id: string }[]) {
      const m = clModels.get(r.msg_id)
      if (m) exactPairs.push([m, r.id])
    }
  } finally {
    ro.close()
  }

  // 3. short write transaction: exact updates + neighbor fill + selection fallback
  const idx = openIndex(opts.indexDb)
  let exact = 0
  let inferred = 0
  try {
    idx.exec("BEGIN IMMEDIATE")
    try {
      const upd = idx.query("UPDATE turns SET model = ? WHERE id = ? AND model IS NULL")
      for (const [m, id] of exactPairs) {
        exact += Number(upd.run(m, id).changes)
      }
      exactPairs.length = 0
      for (const s of idx.query("SELECT session_id FROM sessions WHERE source IN ('opencode', 'claude', 'archive')").all() as { session_id: string }[]) {
        inferred += fillMissingModels(idx, s.session_id)
      }
      if (existsSync(opts.sourceDb)) {
        const src = new Database(opts.sourceDb, { readonly: true })
        try {
          src.exec("PRAGMA busy_timeout = 5000")
          const leftOc = idx
            .query("SELECT DISTINCT session_id FROM turns WHERE source = 'opencode' AND model IS NULL")
            .all() as { session_id: string }[]
          for (const s of leftOc) inferred += fillFromOpencodeSelection(idx, src, s.session_id)
        } finally {
          src.close()
        }
      }
      idx
        .query("INSERT INTO meta (key, value) VALUES (?, 'done') ON CONFLICT(key) DO UPDATE SET value = 'done'")
        .run(META_KEY)
      idx.exec("COMMIT")
    } catch (e) {
      idx.exec("ROLLBACK")
      throw e
    }

    const nullBySource: Record<string, number> = {}
    for (const r of idx
      .query("SELECT source, COUNT(*) AS n FROM turns WHERE model IS NULL GROUP BY source ORDER BY source")
      .all() as { source: string; n: number }[]) {
      nullBySource[r.source] = Number(r.n)
    }
    return { skipped: false, exact, inferred, nullBySource }
  } finally {
    idx.close()
  }
}
