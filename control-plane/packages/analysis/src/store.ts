/**
 * The analysis loop's reads and writes (docs/artifacts.md §3), against the
 * gateway ledger's tables (migration 071).
 *
 * **A session is due** while it has no `session_analysis` row, while its row
 * was made from another document (`content_hash`), or under an older
 * `ANALYSIS_VERSION`. Only once its rebuild has written a document, and never a
 * synthetic one. The row is also the claim: a lease, as `claimUploads` and
 * `router sessions` take theirs.
 *
 * **What a session's analysis writes replaces what its last one wrote,** in one
 * transaction: its usage rows and blocks, which are this loop's alone, and its
 * links from the two producers here. Content match's links (`pr-attribution`)
 * are the mining service's and are never touched. Artifacts are shared rows,
 * merged in as enterprise merged them and never deleted.
 */
import { gunzipSync } from 'node:zlib'
import type { DB } from '@tuneloop/cp-store'
import type { SessionDoc } from '@tuneloop/cp-store/session-doc'
import { PRODUCERS, type CapturedRequest, type SessionAnalysis } from './analyze'

export interface AnalysisClaim {
  /** `ANALYSIS_VERSION`: a session analysed under an older one is due. */
  version: number
  leaseSeconds: number
  limit: number
}

export interface ClaimedAnalysis {
  orgId: string
  sessionId: string
  claimedAt: Date
}

/**
 * Claim due sessions, newest first. One statement: a session with no row yet gets
 * one, and one with a row takes the lease only while no live lease holds it.
 * Two loops that pick the same session meet on its row, and the second finds it
 * leased (or no longer due) and goes without.
 *
 * To the millisecond: the lease is matched by its time when the analysis is
 * recorded, and a `Date` holds no finer.
 */
export async function claimAnalyses(db: DB, claim: AnalysisClaim): Promise<ClaimedAnalysis[]> {
  return db.all<ClaimedAnalysis>(
    `INSERT INTO session_analysis AS a (org_id, session_id, version, claimed_at, claimed_hash)
     SELECT s.org_id, s.session_id, 0, date_trunc('milliseconds', clock_timestamp()), s.content_hash
       FROM sessions s
       LEFT JOIN session_analysis x ON x.org_id = s.org_id AND x.session_id = s.session_id
      WHERE s.content_hash IS NOT NULL
        AND s.synthetic IS NULL
        AND (x.session_id IS NULL OR x.content_hash IS DISTINCT FROM s.content_hash OR x.version < $1)
        AND (x.claimed_at IS NULL OR x.claimed_at < now() - $2::double precision * interval '1 second')
      ORDER BY s.last_request_at DESC, s.org_id, s.session_id
      LIMIT $3
     ON CONFLICT (org_id, session_id) DO UPDATE SET claimed_at = excluded.claimed_at, claimed_hash = excluded.claimed_hash
      WHERE (a.claimed_at IS NULL OR a.claimed_at < now() - $2::double precision * interval '1 second')
        AND EXISTS (SELECT 1 FROM sessions s
                     WHERE s.org_id = a.org_id AND s.session_id = a.session_id
                       AND (a.content_hash IS DISTINCT FROM s.content_hash OR a.version < $1))
     RETURNING a.org_id AS "orgId", a.session_id AS "sessionId", a.claimed_at AS "claimedAt"`,
    [claim.version, claim.leaseSeconds, claim.limit],
  )
}

/** A session as its analysis reads it. */
export interface SessionToAnalyse {
  /** `sessions.content_hash` of the document read with it. */
  contentHash: string
  /** `gateway` (captured) or `import`. */
  costSource: string
  /** The newest request the document reflects (`rebuilt_through`); null for an import. */
  rebuiltThrough: Date | null
  doc: SessionDoc
}

/** The session's document, and what it was rebuilt from, read together so the two agree. */
export async function loadSessionToAnalyse(
  db: DB,
  orgId: string,
  sessionId: string,
): Promise<SessionToAnalyse | undefined> {
  const row = await db.get<{ contentHash: string; costSource: string; rebuiltThrough: Date | null; gz: Buffer }>(
    `SELECT s.content_hash AS "contentHash", s.cost_source AS "costSource",
            s.rebuilt_through AS "rebuiltThrough", b.gz
       FROM sessions s
       JOIN session_blobs b ON b.org_id = s.org_id AND b.session_id = s.session_id
      WHERE s.org_id = $1 AND s.session_id = $2 AND s.content_hash IS NOT NULL`,
    [orgId, sessionId],
  )
  if (!row) return undefined
  return {
    contentHash: row.contentHash,
    costSource: row.costSource,
    rebuiltThrough: row.rebuiltThrough,
    doc: JSON.parse(gunzipSync(row.gz).toString('utf8')) as SessionDoc,
  }
}

/**
 * Every request in a captured session, by the rule its rebuild read them by
 * (`Store::session_turns` and `part_of_its_session` in
 * `crates/core/src/store.rs`): up to the request its document reflects, and only
 * its owner's, a person's rotated key and a request from before keys were
 * recorded included. So their costs sum to `sessions.cost_usd`, which the
 * rebuild summed over the same requests. In the order received.
 */
export async function sessionRequests(
  db: DB,
  orgId: string,
  sessionId: string,
  through: Date | null,
): Promise<CapturedRequest[]> {
  return db.all<CapturedRequest>(
    `SELECT r.id, r.received_at AS "receivedAt", r.agent_id AS "agentId", r.cost_usd AS "costUsd"
       FROM requests r
      WHERE r.org_id = $1 AND r.session_id = $2
        AND ($3::timestamptz IS NULL OR r.received_at <= $3)
        AND (r.key_id IS NULL
             OR EXISTS (SELECT 1
                          FROM sessions s
                          LEFT JOIN api_keys ours ON ours.id = s.key_id AND ours.org_id = s.org_id
                          LEFT JOIN api_keys theirs ON theirs.id = r.key_id AND theirs.org_id = s.org_id
                         WHERE s.org_id = r.org_id AND s.session_id = r.session_id
                           AND (s.key_id IS NULL OR s.key_id = r.key_id OR theirs.user_id = ours.user_id)))
      ORDER BY r.received_at, r.id`,
    [orgId, sessionId, through],
  )
}

/**
 * Record a session's analysis: everything it found, in place of what the last
 * one wrote, and the document it was made from. Only while the claim is still
 * this loop's; false, with nothing written, when it lapsed.
 */
export async function finishAnalysis(
  db: DB,
  claimed: ClaimedAnalysis,
  result: { version: number; contentHash: string; analysis: SessionAnalysis },
): Promise<boolean> {
  const { orgId, sessionId } = claimed
  const a = result.analysis
  return db.tx(async (tx) => {
    const done = await tx.get(
      `UPDATE session_analysis
          SET version = $4, content_hash = $5, analyzed_at = now(), claimed_at = NULL, attempts = 0, error = NULL
        WHERE org_id = $1 AND session_id = $2 AND claimed_at = $3
        RETURNING 1`,
      [orgId, sessionId, claimed.claimedAt, result.version, result.contentHash],
    )
    if (!done) return false

    const key = [orgId, sessionId]
    for (const table of ['usage_facts', 'blocks', 'block_usage', 'block_tool']) {
      await tx.run(`DELETE FROM ${table} WHERE org_id = $1 AND session_id = $2`, key)
    }
    const producers = Object.values(PRODUCERS)
    await tx.run(`DELETE FROM session_artifacts WHERE org_id = $1 AND session_id = $2 AND producer = ANY($3)`, [
      ...key,
      producers,
    ])
    await tx.run(`DELETE FROM block_artifacts WHERE org_id = $1 AND session_id = $2 AND producer = ANY($3)`, [
      ...key,
      producers,
    ])

    await tx.run(
      `INSERT INTO usage_facts (org_id, session_id, idx, request_id, ts, agent_id, cost_usd, estimated)
       SELECT $1, $2, u.* FROM unnest($3::int[], $4::text[], $5::timestamptz[], $6::text[], $7::float8[], $8::bool[])
                         AS u(idx, request_id, ts, agent_id, cost_usd, estimated)`,
      [
        ...key,
        a.usage.map((u) => u.idx),
        a.usage.map((u) => u.requestId),
        a.usage.map((u) => u.ts),
        a.usage.map((u) => u.agentId),
        a.usage.map((u) => u.costUsd),
        a.usage.map((u) => u.estimated),
      ],
    )
    await tx.run(
      `INSERT INTO blocks (org_id, session_id, idx, start_seq, end_seq, boundary_kind, ts_start, ts_end)
       SELECT $1, $2, b.* FROM unnest($3::int[], $4::int[], $5::int[], $6::text[], $7::timestamptz[], $8::timestamptz[])
                         AS b(idx, start_seq, end_seq, boundary_kind, ts_start, ts_end)`,
      [
        ...key,
        a.blocks.map((b) => b.idx),
        a.blocks.map((b) => b.startSeq),
        a.blocks.map((b) => b.endSeq),
        a.blocks.map((b) => b.boundaryKind),
        a.blocks.map((b) => b.tsStart ?? null),
        a.blocks.map((b) => b.tsEnd ?? null),
      ],
    )
    await tx.run(
      `INSERT INTO block_usage (org_id, session_id, usage_idx, block_idx)
       SELECT $1, $2, u.* FROM unnest($3::int[], $4::int[]) AS u(usage_idx, block_idx)`,
      [...key, a.blockUsage.map((u) => u.usageIdx), a.blockUsage.map((u) => u.blockIdx)],
    )
    await tx.run(
      `INSERT INTO block_tool (org_id, session_id, call_id, block_idx)
       SELECT $1, $2, t.* FROM unnest($3::text[], $4::int[]) AS t(call_id, block_idx)`,
      [...key, a.blockTool.map((t) => t.callId), a.blockTool.map((t) => t.blockIdx)],
    )

    // Shared rows, taken in one order by every session's analysis, so two
    // analyses writing the same PRs or tickets at once queue rather than deadlock.
    const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((x, y) => (x.id < y.id ? -1 : 1))
    await upsertPrs(tx, orgId, byId(a.prs))
    // A ticket row for a key no writer has yet. The Jira poll fills it in.
    const tickets = byId(a.tickets)
    await tx.run(
      `INSERT INTO artifacts (org_id, id, kind, ident, source, producer)
       SELECT $1, t.id, 'ticket', t.key, 'jira', $4
         FROM unnest($2::text[], $3::text[]) AS t(id, key)
        WHERE ${KNOWN_KEY}
       ON CONFLICT (org_id, id) DO NOTHING`,
      [orgId, tickets.map((t) => t.id), tickets.map((t) => t.key), PRODUCERS.ticket],
    )
    await tx.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, confidence, producer, verdict)
       SELECT $1, $2, l.* FROM unnest($3::text[], $4::text[], $5::text[], $6::float8[], $7::text[], $8::text[])
                         AS l(artifact_id, role, source, confidence, producer, verdict)
        WHERE l.producer <> $9
           OR EXISTS (SELECT 1 FROM unnest($10::text[], $11::text[]) AS t(id, key)
                       WHERE t.id = l.artifact_id AND ${KNOWN_KEY})`,
      [
        ...key,
        a.links.map((l) => l.artifactId),
        a.links.map((l) => l.role),
        a.links.map((l) => l.source),
        a.links.map((l) => l.confidence ?? null),
        a.links.map((l) => l.producer),
        a.links.map((l) => l.verdict ?? null),
        PRODUCERS.ticket,
        a.tickets.map((t) => t.id),
        a.tickets.map((t) => t.key),
      ],
    )
    await tx.run(
      `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, confidence, producer)
       SELECT $1, $2, l.* FROM unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::float8[], $8::text[])
                         AS l(block_idx, artifact_id, role, source, confidence, producer)`,
      [
        ...key,
        a.blockLinks.map((l) => l.blockIdx),
        a.blockLinks.map((l) => l.artifactId),
        a.blockLinks.map((l) => l.role),
        a.blockLinks.map((l) => l.source ?? null),
        a.blockLinks.map((l) => l.confidence ?? null),
        a.blockLinks.map((l) => l.producer),
      ],
    )
    return true
  })
}

/**
 * A key Jira has not said it doesn't know: enterprise drops a sighted key that
 * 404s, and `jira_missing_keys` holds those for 30 days before asking again.
 * Reads `t.key` and the organization as `$1`.
 */
const KNOWN_KEY = `NOT EXISTS (SELECT 1 FROM jira_missing_keys m
                    WHERE m.org_id = $1 AND m.key = t.key AND m.checked_at > now() - interval '30 days')`

/**
 * Each PR's row, filled from `pull_requests` where the poll has one: what
 * enterprise's `enrichPrArtifact` read off GitHub, read off the poll's record
 * instead. Merged in by enterprise's upsert (`persistResult` in
 * `packages/store/src/store.ts`): a column takes the new value only when there
 * is one, so a field another writer filled is never blanked; `status` moves only
 * up its rank (`STATUS_RANK`), and `completed_at` is set once.
 */
async function upsertPrs(tx: DB, orgId: string, prs: SessionAnalysis['prs']): Promise<void> {
  if (!prs.length) return
  await tx.run(
    `INSERT INTO artifacts AS a (org_id, id, kind, repo, ident, external_id, source, title, owner,
                                 complexity, complexity_basis, status, created_at, completed_at, producer)
     SELECT $1, v.id, 'pr', v.repo, v.ident, v.external_id, v.source,
            pr.title, pr.author_login,
            CASE WHEN coalesce(pr.additions, 0) + coalesce(pr.deletions, 0) > 0
                 THEN coalesce(pr.additions, 0) + coalesce(pr.deletions, 0) END,
            CASE WHEN coalesce(pr.additions, 0) + coalesce(pr.deletions, 0) > 0 THEN 'diff_size' END,
            coalesce(pr.state, v.status), pr.opened_at, pr.merged_at, $8
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
            AS v(id, repo, ident, external_id, source, status)
       LEFT JOIN pull_requests pr ON pr.org_id = $1 AND pr.artifact_id = v.id
     ON CONFLICT (org_id, id) DO UPDATE SET
       kind = excluded.kind,
       repo = COALESCE(excluded.repo, a.repo),
       ident = COALESCE(excluded.ident, a.ident),
       external_id = COALESCE(excluded.external_id, a.external_id),
       source = COALESCE(excluded.source, a.source),
       title = COALESCE(excluded.title, a.title),
       owner = COALESCE(excluded.owner, a.owner),
       complexity = COALESCE(excluded.complexity, a.complexity),
       complexity_basis = COALESCE(excluded.complexity_basis, a.complexity_basis),
       status = CASE
         WHEN (CASE excluded.status
           WHEN 'open' THEN 1 WHEN 'pushed' THEN 1
           WHEN 'in_progress' THEN 2 WHEN 'closed' THEN 2
           WHEN 'merged' THEN 3 WHEN 'done' THEN 3 WHEN 'wont_do' THEN 3
           ELSE 0 END)
         >= (CASE a.status
           WHEN 'open' THEN 1 WHEN 'pushed' THEN 1
           WHEN 'in_progress' THEN 2 WHEN 'closed' THEN 2
           WHEN 'merged' THEN 3 WHEN 'done' THEN 3 WHEN 'wont_do' THEN 3
           ELSE 0 END)
         THEN COALESCE(excluded.status, a.status)
         ELSE a.status END,
       created_at = COALESCE(excluded.created_at, a.created_at),
       completed_at = COALESCE(excluded.completed_at, a.completed_at),
       producer = excluded.producer,
       updated_at = now()`,
    [
      orgId,
      prs.map((p) => p.id),
      prs.map((p) => p.repo ?? null),
      prs.map((p) => p.ident ?? null),
      prs.map((p) => p.externalId ?? null),
      prs.map((p) => p.source ?? null),
      prs.map((p) => p.status ?? null),
      PRODUCERS.git,
    ],
  )
}

/**
 * Record a failed analysis. One that fails `maxAttempts` times in a row is given
 * up on for this document under this version, recorded as analysed with its
 * error, so a new document or a new version tries it again. What an earlier
 * analysis wrote stays.
 */
export async function failAnalysis(
  db: DB,
  claimed: ClaimedAnalysis,
  failure: { version: number; error: string; maxAttempts: number },
): Promise<boolean> {
  const n = await db.run(
    `UPDATE session_analysis a
        SET attempts = CASE WHEN a.attempts + 1 >= $5 THEN 0 ELSE a.attempts + 1 END,
            version = CASE WHEN a.attempts + 1 >= $5 THEN $4 ELSE a.version END,
            -- The document claimed, not the session's latest: one the rebuild
            -- wrote since was never tried, and stays due.
            content_hash = CASE WHEN a.attempts + 1 >= $5 THEN a.claimed_hash ELSE a.content_hash END,
            analyzed_at = CASE WHEN a.attempts + 1 >= $5 THEN now() ELSE a.analyzed_at END,
            error = $6, claimed_at = NULL
      WHERE a.org_id = $1 AND a.session_id = $2 AND a.claimed_at = $3`,
    [claimed.orgId, claimed.sessionId, claimed.claimedAt, failure.version, failure.maxAttempts, failure.error],
  )
  return n > 0
}
