/**
 * The idle pass's reads and writes (docs/artifacts.md §13), against the gateway
 * ledger's tables (migrations 071 and 074).
 *
 * **A session is due** once it has been idle `idleSeconds` and was last active
 * within `windowDays`, while its deterministic analysis is current for the same
 * document (so the links it reads are this document's), and while it has no
 * `session_enrichment` row for that document under this `ENRICH_VERSION`. Never
 * a synthetic one. The row is also the claim, a lease, as `claimAnalyses` takes
 * its own.
 *
 * **What a session's enrichment writes replaces what its last one wrote,** in
 * one transaction: its `enrich-session` links. Artifacts are shared rows, merged
 * in and never deleted; a charged owner's ticket gets its row through the Jira
 * poll's writer, before its charges.
 */
import type { DB } from '@tuneloop/cp-store'
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import { applyTicketSnapshot } from '@tuneloop/cp-store/jira'
import type { SessionOwner, TicketCandidate, TicketTouch } from './enterprise/core/processor'
import type { EnrichResult } from './enterprise/processors/enrich-session'
import { upsertPrs } from './store'

/** What the idle pass's links are written as, and the only rows it replaces. */
export const ENRICH_PRODUCER = 'enrich-session'

/**
 * What a session's enrichment was made under: a session enriched under an older
 * one is enriched again, once idle. Bump it when the prompt, the candidates or
 * the attribution change what is written. Each bump spends a model call on every
 * session in the window.
 */
export const ENRICH_VERSION = 1

export interface EnrichmentClaim {
  version: number
  leaseSeconds: number
  limit: number
  /** How long a session must have been idle (`last_request_at`). */
  idleSeconds: number
  /** How far back a session may have been active and still be enriched: the backfill. */
  windowDays: number
}

export interface ClaimedEnrichment {
  orgId: string
  sessionId: string
  claimedAt: Date
}

/**
 * Claim due sessions, newest first. One statement, as `claimAnalyses`: a session
 * with no row yet gets one, and one with a row takes the lease only while no live
 * lease holds it and it is still due.
 */
export async function claimEnrichments(db: DB, claim: EnrichmentClaim): Promise<ClaimedEnrichment[]> {
  return db.all<ClaimedEnrichment>(
    `INSERT INTO session_enrichment AS e (org_id, session_id, version, claimed_at, claimed_hash)
     SELECT s.org_id, s.session_id, 0, date_trunc('milliseconds', clock_timestamp()), s.content_hash
       FROM sessions s
       JOIN session_analysis an ON an.org_id = s.org_id AND an.session_id = s.session_id
                               AND an.content_hash = s.content_hash AND an.error IS NULL
       LEFT JOIN session_enrichment x ON x.org_id = s.org_id AND x.session_id = s.session_id
      WHERE s.content_hash IS NOT NULL
        AND s.synthetic IS NULL
        AND s.last_request_at < now() - $4::double precision * interval '1 second'
        AND s.last_request_at >= now() - $5::double precision * interval '1 day'
        AND (x.session_id IS NULL OR x.content_hash IS DISTINCT FROM s.content_hash OR x.version < $1)
        AND (x.claimed_at IS NULL OR x.claimed_at < now() - $2::double precision * interval '1 second')
      ORDER BY s.last_request_at DESC, s.org_id, s.session_id
      LIMIT $3
     ON CONFLICT (org_id, session_id) DO UPDATE SET claimed_at = excluded.claimed_at, claimed_hash = excluded.claimed_hash
      WHERE (e.claimed_at IS NULL OR e.claimed_at < now() - $2::double precision * interval '1 second')
        AND EXISTS (SELECT 1 FROM sessions s
                     WHERE s.org_id = e.org_id AND s.session_id = e.session_id
                       AND (e.content_hash IS DISTINCT FROM s.content_hash OR e.version < $1))
     RETURNING e.org_id AS "orgId", e.session_id AS "sessionId", e.claimed_at AS "claimedAt"`,
    [claim.version, claim.leaseSeconds, claim.limit, claim.idleSeconds, claim.windowDays],
  )
}

/** A session as the idle pass reads it, beside its document. */
export interface SessionToEnrich {
  /** `sessions.repo`: where it started. */
  repo: string | null
  /** When it started, the backlog window's anchor. */
  startedAt: Date | null
  /** Who it belongs to: its key's user. Null for a session no user owns. */
  owner: SessionOwner | null
}

export async function sessionToEnrich(db: DB, orgId: string, sessionId: string): Promise<SessionToEnrich | undefined> {
  const row = await db.get<{
    repo: string | null
    startedAt: Date | null
    userId: string | null
    email: string | null
    name: string | null
  }>(
    `SELECT s.repo, coalesce(s.started_at, s.first_request_at) AS "startedAt",
            u.id AS "userId", u.email, u.name
       FROM sessions s
       LEFT JOIN api_keys k ON k.org_id = s.org_id AND k.id = s.key_id
       LEFT JOIN users u ON u.org_id = s.org_id AND u.id = k.user_id
      WHERE s.org_id = $1 AND s.session_id = $2`,
    [orgId, sessionId],
  )
  if (!row) return undefined
  return {
    repo: row.repo,
    startedAt: row.startedAt,
    owner: row.userId && row.email ? { userId: row.userId, email: row.email, name: row.name } : null,
  }
}

/**
 * The tickets this session touched, for cost attribution: enterprise's
 * `ticketCandidates` (`packages/store/src/store.ts`), on these tables.
 *
 * Its three populations: the parsed sightings (`outcomes-ticket`), hand-linked
 * tickets (`source = 'user'`, none yet: AL-310), and the ANCESTORS of both,
 * walked up `parent_artifact_id` (`linked: false`). Deliberately NOT included:
 * the rows this method's own consumer wrote (`enrich-session`), which would make
 * the candidate list feed on its own output and grow on every pass.
 *
 * Enterprise also read a `transitioned` outcome; there is no outcomes table here,
 * and nothing here sees a transition yet (AL-307).
 */
export async function ticketCandidates(db: DB, orgId: string, sessionId: string): Promise<TicketCandidate[]> {
  const rows = await db.all<{
    artifactId: string
    key: string | null
    title: string | null
    status: string | null
    role: string | null
    source: string | null
    linked: boolean
    handLinked: boolean
    parentArtifactId: string | null
    issuetype: string | null
  }>(
    // `links` is DISTINCT ON because one session can hold several link rows for one
    // ticket: outcomes-ticket's parsed role, plus a `user` row if a human also
    // hand-linked it. The parsed role wins the row, while `hand_linked` is carried
    // separately as a window aggregate so the human's assertion isn't lost.
    `WITH RECURSIVE links AS (
       SELECT DISTINCT ON (sa.artifact_id) sa.artifact_id AS id, sa.role, sa.source,
              bool_or(sa.source = 'user') OVER (PARTITION BY sa.artifact_id) AS "handLinked"
         FROM session_artifacts sa
         JOIN artifacts a ON a.org_id = sa.org_id AND a.id = sa.artifact_id
        WHERE sa.org_id = $1 AND sa.session_id = $2 AND a.kind = 'ticket'
          AND (sa.producer = 'outcomes-ticket' OR sa.source = 'user')
        ORDER BY sa.artifact_id,
                 CASE sa.role WHEN 'created' THEN 0 WHEN 'edited' THEN 1 WHEN 'referenced' THEN 2 ELSE 3 END,
                 CASE COALESCE(sa.source, '') WHEN 'explicit' THEN 0 WHEN 'derived' THEN 1 ELSE 2 END
     ),
     tree AS (
       SELECT id FROM links
       UNION
       SELECT p.id FROM tree t
         JOIN artifacts c ON c.org_id = $1 AND c.id = t.id
         JOIN artifacts p ON p.org_id = $1 AND p.id = c.parent_artifact_id
        WHERE p.kind = 'ticket'
     )
     SELECT a.id AS "artifactId", a.ident AS key, a.title, a.status, l.role, l.source,
            (l.id IS NOT NULL) AS linked, COALESCE(l."handLinked", false) AS "handLinked",
            a.parent_artifact_id AS "parentArtifactId",
            a.details->>'issuetype' AS issuetype
       FROM tree
       JOIN artifacts a ON a.org_id = $1 AND a.id = tree.id
       LEFT JOIN links l ON l.id = a.id
      ORDER BY a.ident`,
    [orgId, sessionId],
  )
  return rows.map((r) => ({
    artifactId: r.artifactId,
    key: r.key ?? r.artifactId.replace(/^jira:/, ''),
    title: r.title && r.title !== '' ? r.title : null,
    status: r.status ?? null,
    touches: ticketTouches(r),
    parentArtifactId: r.parentArtifactId ?? null,
    issuetype: r.issuetype && r.issuetype !== '' ? r.issuetype : null,
    linked: r.linked,
  }))
}

/** Enterprise's `ticketTouches`, with no outcomes to say a ticket was transitioned. */
function ticketTouches(row: { role: string | null; source: string | null; handLinked?: boolean }): TicketTouch[] {
  // No link row at all: this ticket is in the candidate list only because a
  // candidate hangs off it. Not a touch — and the prompt must say so.
  if (row.role == null) return ['ancestor']
  // `source='user'` on the WINNING row means the hand-link is the only link there is.
  if (row.source === 'user') return ['hand_linked']
  const parsed: TicketTouch =
    row.source === 'derived'
      ? 'sighted'
      : row.role === 'created'
        ? 'created'
        : row.role === 'edited'
          ? 'edited'
          : 'referenced'
  return row.handLinked ? [parsed, 'hand_linked'] : [parsed]
}

/** The organization's Mining model and its sealed key, when its admin has set them up. */
export async function miningModelOf(db: DB, orgId: string): Promise<{ model: string; sealedKey: unknown } | undefined> {
  const row = await db.get<{ model: string | null; key: unknown }>(
    `SELECT mining_model AS model, mining_key AS key FROM org_sandbox WHERE org_id = $1`,
    [orgId],
  )
  return row?.model && row.key ? { model: row.model, sealedKey: row.key } : undefined
}

/** How a session's turns were labelled, as `session_enrichment.labels` says it. */
export type LabelsNote = 'labelled' | `refused: ${string}`

/**
 * Record a session's enrichment: everything it found, in place of what the last
 * one wrote, and the document it was made from. Only while the claim is still
 * this pass's; false, with nothing written, when it lapsed.
 *
 * A charged owner's ticket is written first, by the Jira poll's writer, and its
 * charges after it: a charge with no row would vanish from every cost join.
 */
export async function finishEnrichment(
  db: DB,
  claimed: ClaimedEnrichment,
  write: {
    version: number
    contentHash: string
    labels: LabelsNote
    result: EnrichResult
    /** The Jira site the observations came from: their browse URLs. */
    jiraSiteUrl: string | null
  },
): Promise<boolean> {
  const { orgId, sessionId } = claimed
  const r = write.result
  return db.tx(async (tx) => {
    const done = await tx.get(
      `UPDATE session_enrichment
          SET version = $4, content_hash = $5, labels = $6, asked = $7, enriched_at = now(),
              claimed_at = NULL, attempts = 0, error = NULL
        WHERE org_id = $1 AND session_id = $2 AND claimed_at = $3
        RETURNING 1`,
      [orgId, sessionId, claimed.claimedAt, write.version, write.contentHash, write.labels, r.asked],
    )
    if (!done) return false

    const key = [orgId, sessionId]
    await tx.run(`DELETE FROM session_artifacts WHERE org_id = $1 AND session_id = $2 AND producer = $3`, [
      ...key,
      ENRICH_PRODUCER,
    ])
    await tx.run(`DELETE FROM block_artifacts WHERE org_id = $1 AND session_id = $2 AND producer = $3`, [
      ...key,
      ENRICH_PRODUCER,
    ])

    // Shared rows, taken in one order by every writer.
    const prs = r.artifacts.filter((a) => a.kind === 'pr').sort((x, y) => (x.id < y.id ? -1 : 1))
    await upsertPrs(tx, orgId, prs, ENRICH_PRODUCER)
    if (write.jiraSiteUrl) {
      const seen = new Set<string>()
      const issues: ParsedIssue[] = []
      for (const issue of r.ticketObservations) {
        const k = issue.key.toUpperCase()
        if (!seen.has(k)) issues.push(issue)
        seen.add(k)
      }
      issues.sort((x, y) => (x.key.toUpperCase() < y.key.toUpperCase() ? -1 : 1))
      for (const issue of issues) await applyTicketSnapshot(tx, orgId, write.jiraSiteUrl, issue, { insert: true })
    }

    await tx.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, confidence, producer)
       SELECT $1, $2, l.artifact_id, l.role, l.source, l.confidence, $6
         FROM unnest($3::text[], $4::text[], $5::text[], $7::float8[]) AS l(artifact_id, role, source, confidence)`,
      [
        ...key,
        r.sessionArtifacts.map((l) => l.artifactId),
        r.sessionArtifacts.map((l) => l.role),
        r.sessionArtifacts.map((l) => l.source),
        ENRICH_PRODUCER,
        r.sessionArtifacts.map((l) => l.confidence ?? null),
      ],
    )
    await tx.run(
      `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, confidence, producer)
       SELECT $1, $2, l.block_idx, l.artifact_id, l.role, l.source, l.confidence, $8
         FROM unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::float8[])
              AS l(block_idx, artifact_id, role, source, confidence)`,
      [
        ...key,
        r.blockArtifacts.map((l) => l.blockIdx),
        r.blockArtifacts.map((l) => l.artifactId),
        r.blockArtifacts.map((l) => l.role),
        r.blockArtifacts.map((l) => l.source ?? null),
        r.blockArtifacts.map((l) => l.confidence ?? null),
        ENRICH_PRODUCER,
      ],
    )
    return true
  })
}

/**
 * Record a failed enrichment. One that fails `maxAttempts` times in a row is given
 * up on for this document under this version, recorded with its error, so a new
 * document or a new version tries it again. What an earlier enrichment wrote stays.
 */
export async function failEnrichment(
  db: DB,
  claimed: ClaimedEnrichment,
  failure: { version: number; error: string; maxAttempts: number },
): Promise<boolean> {
  const n = await db.run(
    `UPDATE session_enrichment e
        SET attempts = CASE WHEN e.attempts + 1 >= $5 THEN 0 ELSE e.attempts + 1 END,
            version = CASE WHEN e.attempts + 1 >= $5 THEN $4 ELSE e.version END,
            content_hash = CASE WHEN e.attempts + 1 >= $5 THEN e.claimed_hash ELSE e.content_hash END,
            enriched_at = CASE WHEN e.attempts + 1 >= $5 THEN now() ELSE e.enriched_at END,
            error = $6, claimed_at = NULL
      WHERE e.org_id = $1 AND e.session_id = $2 AND e.claimed_at = $3`,
    [claimed.orgId, claimed.sessionId, claimed.claimedAt, failure.version, failure.maxAttempts, failure.error],
  )
  return n > 0
}

/**
 * Hand a claim back without spending an attempt: its organization's turns are
 * being labelled by another run (`router labels` answered busy). The next pass
 * takes it again.
 */
export async function releaseEnrichment(db: DB, claimed: ClaimedEnrichment): Promise<void> {
  await db.run(
    `UPDATE session_enrichment SET claimed_at = NULL
      WHERE org_id = $1 AND session_id = $2 AND claimed_at = $3`,
    [claimed.orgId, claimed.sessionId, claimed.claimedAt],
  )
}
