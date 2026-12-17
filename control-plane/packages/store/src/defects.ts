/**
 * The defects store (docs/internal/metrics.md §6): enterprise's
 * packages/store/src/defects.ts, with an organization on every query. One
 * table, `defects`, a chain per closed Jira Bug: the fix PR that closed it,
 * the origin whose lines the fix removed, and the sessions behind both.
 * Rows are written whole by the trace (apps/server/src/defect-trace.ts).
 *
 * This module owns the row, the fix-PR lookups and the session joins over
 * the attribution ledger (`pr_attribution_lines`, which content match
 * writes), as enterprise's does. Finding an origin is the blame ladder's
 * (apps/server/src/defect-blame.ts). Two additions of this port's own: the
 * queue of tickets to trace and each organization's sweep claim, since bugs
 * are found by polling Jira rather than by its webhook (docs/internal/artifacts.md §2).
 */
import type { DB } from './db'

export type DefectStatus = 'linked' | 'untraced' | 'unlinked'
export type OriginSource = 'traced' | 'inferred'
/** pr: a merged PR. commit: a bare commit no PR carried, a linked answer of its own. */
export type OriginKind = 'pr' | 'commit'
/**
 * Which arm of the blame ladder decided the origin; internal, for measuring the gate against the agent. no-blame:
 * nothing to blame (no merge commit, nothing blameable); blame-failed: GitHub blamed none of the fix's files.
 */
export type OriginResolver = 'gate' | 'agent' | 'none' | 'no-blame' | 'blame-failed'

/**
 * The blame ladder's concentration gate: the top target must own at least
 * this share of the fix's blamed removed lines, and at least this many.
 */
export const TRACE_MIN_SHARE = 0.6
export const TRACE_MIN_LINES = 3

/** The selected origin's evidence, as enterprise's `OriginCandidate`. */
export interface OriginCandidate {
  repoOwner: string
  repoName: string
  /** 0 for a commit (`sha` names it). */
  number: number
  sha?: string | null
  /** Fix-PR removed lines whose last touch was this origin. */
  lines: number
  title?: string | null
  /** The lines it introduced among the fix's removals. */
  introducedLines?: Array<{ path: string; text: string }>
  /** The fix's landed diff, as a unified diff. */
  contextDiff?: string | null
  /** Where the bug lived, snapshotted from the code before the fix. */
  culpritBlocks?: CulpritBlock[]
}

export interface CulpritBlock {
  path: string
  startLine: number
  endLine: number
  /** An LLM's one-line why; empty when derived from the traced lines. */
  why: string
  lines: Array<{ no: number; text: string; traced?: boolean }>
}

/** An LLM's verdict on the origin: enterprise's, for when that layer lands. */
export interface DefectLlmVerdict {
  verdict: 'confirms' | 'disputes' | 'picked' | 'none'
  origin?: { repoOwner: string; repoName: string; number: number } | null
  rationale: string
}

export interface DefectLlmInsight {
  category: string
  rootCause: string
  preventability: string
}

export interface DefectRow {
  ticketKey: string
  ticketTitle: string | null
  ticketPriority: string | null
  ticketCreatedAt: string | null
  ticketClosedAt: string | null
  status: DefectStatus
  fixRepoOwner: string | null
  fixRepoName: string | null
  fixNumber: number | null
  fixTitle: string | null
  fixUrl: string | null
  fixMergedAt: string | null
  fixSessionId: string | null
  fixUserId: string | null
  originRepoOwner: string | null
  originRepoName: string | null
  originNumber: number | null
  originTitle: string | null
  originUrl: string | null
  originMergedAt: string | null
  originSessionId: string | null
  originUserId: string | null
  originSource: OriginSource | null
  originResolver: OriginResolver | null
  originKind: OriginKind | null
  originCommitSha: string | null
  originCommitDate: string | null
  originCommitMsg: string | null
  originHarness: string | null
  aiIntroduced: boolean
  tracedLines: number
  originCandidates: OriginCandidate[]
  latentDays: number | null
  timeToFixDays: number | null
  llmVerdict: DefectLlmVerdict | null
  llmInsight: DefectLlmInsight | null
  /** The analysis model the trace asked; null when it traced with blame alone, or the model failed. */
  llmModel: string | null
  /** Files of the fix GitHub failed to blame, left out of the evidence; the sweep traces such a row again. */
  unblamedPaths: string[]
  /** The trace had the analysis model, and it gave no answer the trace needed. False with blame alone. */
  llmFailed: boolean
  createdAt: string
  updatedAt: string
}

/** Everything the trace decides; the timestamps are the store's. */
export type DefectInput = Omit<DefectRow, 'createdAt' | 'updatedAt'>

/** The columns, in the order `upsertDefect` binds them after the organization. */
const COLUMNS: Array<[keyof DefectInput, string]> = [
  ['ticketKey', 'ticket_key'],
  ['ticketTitle', 'ticket_title'],
  ['ticketPriority', 'ticket_priority'],
  ['ticketCreatedAt', 'ticket_created_at'],
  ['ticketClosedAt', 'ticket_closed_at'],
  ['status', 'status'],
  ['fixRepoOwner', 'fix_repo_owner'],
  ['fixRepoName', 'fix_repo_name'],
  ['fixNumber', 'fix_number'],
  ['fixTitle', 'fix_title'],
  ['fixUrl', 'fix_url'],
  ['fixMergedAt', 'fix_merged_at'],
  ['fixSessionId', 'fix_session_id'],
  ['fixUserId', 'fix_user_id'],
  ['originRepoOwner', 'origin_repo_owner'],
  ['originRepoName', 'origin_repo_name'],
  ['originNumber', 'origin_number'],
  ['originTitle', 'origin_title'],
  ['originUrl', 'origin_url'],
  ['originMergedAt', 'origin_merged_at'],
  ['originSessionId', 'origin_session_id'],
  ['originUserId', 'origin_user_id'],
  ['originSource', 'origin_source'],
  ['originResolver', 'origin_resolver'],
  ['originKind', 'origin_kind'],
  ['originCommitSha', 'origin_commit_sha'],
  ['originCommitDate', 'origin_commit_date'],
  ['originCommitMsg', 'origin_commit_msg'],
  ['originHarness', 'origin_harness'],
  ['aiIntroduced', 'ai_introduced'],
  ['tracedLines', 'traced_lines'],
  ['originCandidates', 'origin_candidates'],
  ['latentDays', 'latent_days'],
  ['timeToFixDays', 'time_to_fix_days'],
  ['llmVerdict', 'llm_verdict'],
  ['llmInsight', 'llm_insight'],
  ['llmModel', 'llm_model'],
  ['unblamedPaths', 'unblamed_paths'],
  ['llmFailed', 'llm_failed'],
]

const JSON_FIELDS = new Set<keyof DefectInput>(['originCandidates', 'llmVerdict', 'llmInsight'])
const TIME_FIELDS = new Set<string>([
  'ticketCreatedAt',
  'ticketClosedAt',
  'fixMergedAt',
  'originMergedAt',
  'originCommitDate',
  'createdAt',
  'updatedAt',
])

/** The select list, on the `d` alias, so a read that joins other tables stays unambiguous. */
export const DEFECT_COLUMNS = [
  ...COLUMNS.map(([field, column]) => `d.${column} AS "${field}"`),
  `d.created_at AS "createdAt"`,
  `d.updated_at AS "updatedAt"`,
].join(', ')

/** Summary select list without `origin_candidates` (diffs and code blocks), for list views that never render them. */
export const DEFECT_SUMMARY_COLUMNS = [
  ...COLUMNS.map(([field, column]) =>
    field === 'originCandidates' ? `'[]'::jsonb AS "${field}"` : `d.${column} AS "${field}"`,
  ),
  `d.created_at AS "createdAt"`,
  `d.updated_at AS "updatedAt"`,
].join(', ')

/** A row as Postgres hands it back: timestamps as dates, JSON parsed. */
export function hydrateDefect<T extends Record<string, unknown>>(raw: T): T & DefectRow {
  const out: Record<string, unknown> = { ...raw }
  for (const k of TIME_FIELDS) {
    const v = out[k]
    out[k] = v == null ? null : new Date(v as string | Date).toISOString()
  }
  out.originCandidates = (out.originCandidates as OriginCandidate[] | null) ?? []
  out.unblamedPaths = (out.unblamedPaths as string[] | null) ?? []
  out.aiIntroduced = Boolean(out.aiIntroduced)
  out.llmFailed = Boolean(out.llmFailed)
  return out as T & DefectRow
}

/** Write one ticket's chain whole; a replay converges (`created_at` survives). */
export async function upsertDefect(db: DB, orgId: string, d: DefectInput): Promise<void> {
  const values = COLUMNS.map(([field]) => {
    const v = d[field]
    return JSON_FIELDS.has(field) ? (v == null ? null : JSON.stringify(v)) : v
  })
  const cols = COLUMNS.map(([, column]) => column)
  await db.run(
    `INSERT INTO defects (org_id, ${cols.join(', ')})
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (org_id, ticket_key) DO UPDATE SET
       ${cols
         .filter((c) => c !== 'ticket_key')
         .map((c) => `${c} = excluded.${c}`)
         .join(', ')},
       updated_at = now()`,
    [orgId, ...values],
  )
}

/** A ticket that reopened is no longer a confirmed defect; it is traced again when it closes. */
export async function deleteDefect(db: DB, orgId: string, ticketKey: string): Promise<void> {
  await db.run(`DELETE FROM defects WHERE org_id = $1 AND ticket_key = $2`, [orgId, ticketKey])
}

export async function getDefect(db: DB, orgId: string, ticketKey: string): Promise<DefectRow | undefined> {
  const row = await db.get<Record<string, unknown>>(
    `SELECT ${DEFECT_COLUMNS} FROM defects d WHERE d.org_id = $1 AND d.ticket_key = $2`,
    [orgId, ticketKey],
  )
  return row ? hydrateDefect(row) : undefined
}

// ---------------------------------------------------------------------------
// The trace's lookups: fix-PR resolution, and sessions over the ledger
// ---------------------------------------------------------------------------

export interface PrCoord {
  repoOwner: string
  repoName: string
  number: number
}

export interface LineSession {
  sessionId: string
  source: string | null
  userId: string | null
}

/**
 * The dominant session among the lines one PR net-added, matched on exact
 * (path, line hash) pairs: the blame ladder's session join. A last-touch
 * lookup can't answer this for stacked PRs, where the outer PR re-records the
 * inner one's hashes. Ties go to no one (null).
 */
export async function dominantLineSession(
  db: DB,
  orgId: string,
  pr: PrCoord,
  pairs: Array<{ path: string; lineHash: string }>,
): Promise<LineSession | null> {
  const seen = new Set<string>()
  const deduped = pairs
    .filter((p) => {
      const k = `${p.path}\n${p.lineHash}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .slice(0, 400)
  if (!deduped.length) return null
  const rows = await db.all<{ sessionId: string | null; source: string | null; userId: string | null; n: number }>(
    `WITH pairs(path, line_hash) AS (SELECT * FROM unnest($5::text[], $6::text[]))
     SELECT l.session_id AS "sessionId", s.source, l.user_id AS "userId", count(*)::int AS n
       FROM pr_attribution_lines l
       JOIN pairs p ON p.path = l.path AND p.line_hash = l.line_hash
       LEFT JOIN sessions s ON s.org_id = l.org_id AND s.session_id = l.session_id
      WHERE l.org_id = $1 AND l.repo_owner = $2 AND l.repo_name = $3 AND l.number = $4 AND l.side = 'added'
      GROUP BY l.session_id, s.source, l.user_id
      ORDER BY n DESC`,
    [
      orgId,
      pr.repoOwner.toLowerCase(),
      pr.repoName.toLowerCase(),
      pr.number,
      deduped.map((p) => p.path),
      deduped.map((p) => p.lineHash),
    ],
  )
  const humanLines = rows.filter((r) => !r.sessionId).reduce((sum, r) => sum + r.n, 0)
  const top = rows.find((r) => r.sessionId)
  if (!top || top.n <= humanLines) return null
  return { sessionId: top.sessionId!, source: top.source, userId: top.userId }
}

/** The session that wrote most of a PR's added lines: the fix session. */
export async function dominantPrSession(db: DB, orgId: string, pr: PrCoord): Promise<LineSession | null> {
  const row = await db.get<LineSession>(
    `SELECT l.session_id AS "sessionId", s.source, l.user_id AS "userId"
       FROM pr_attribution_lines l
       LEFT JOIN sessions s ON s.org_id = l.org_id AND s.session_id = l.session_id
      WHERE l.org_id = $1 AND l.repo_owner = $2 AND l.repo_name = $3 AND l.number = $4
        AND l.side = 'added' AND l.session_id IS NOT NULL
      GROUP BY 1, 2, 3
      ORDER BY count(*) DESC, 1
      LIMIT 1`,
    [orgId, pr.repoOwner.toLowerCase(), pr.repoName.toLowerCase(), pr.number],
  )
  return row ?? null
}

/** A merged PR that plausibly fixed the ticket, and how it was found. */
export interface FixPrCandidate {
  repoOwner: string
  repoName: string
  number: number
  title: string | null
  url: string | null
  mergedAt: string
  /**
   * key: the ticket key in its branch or title (the convention). session: a session worked on both. text: the
   * ticket's description or a comment names it.
   */
  via: 'key' | 'session' | 'text'
}

/**
 * A ticket's candidate fix PRs, strongest evidence first: its key in a
 * branch or title, then a session that worked on both; newest merge first
 * within each.
 */
export async function findFixPrCandidates(db: DB, orgId: string, ticketKey: string): Promise<FixPrCandidate[]> {
  // \m…\M are Postgres word boundaries: PROJ-12 must not match PROJ-123.
  const keyPattern = `\\m${ticketKey.replace(/[^A-Za-z0-9-]/g, '')}\\M`
  type Row = Omit<FixPrCandidate, 'via' | 'mergedAt'> & { mergedAt: Date }
  const byKey = await db.all<Row>(
    `SELECT repo_owner AS "repoOwner", repo_name AS "repoName", number, title,
            html_url AS url, merged_at AS "mergedAt"
       FROM pull_requests
      WHERE org_id = $1 AND state = 'merged' AND merged_at IS NOT NULL
        AND (head_ref ~* $2 OR title ~* $2)
      ORDER BY merged_at DESC`,
    [orgId, keyPattern],
  )
  const bySession = await db.all<Row>(
    `SELECT pr.repo_owner AS "repoOwner", pr.repo_name AS "repoName", pr.number, pr.title,
            pr.html_url AS url, pr.merged_at AS "mergedAt"
       FROM pull_requests pr
      WHERE pr.org_id = $1 AND pr.state = 'merged' AND pr.merged_at IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM session_artifacts st
            JOIN session_artifacts sp ON sp.org_id = st.org_id AND sp.session_id = st.session_id
           WHERE st.org_id = $1 AND st.artifact_id = $2 AND sp.artifact_id = pr.artifact_id
        )
      ORDER BY pr.merged_at DESC`,
    [orgId, `jira:${ticketKey}`],
  )
  const seen = new Set<string>()
  const out: FixPrCandidate[] = []
  for (const [via, rows] of [
    ['key', byKey],
    ['session', bySession],
  ] as const) {
    for (const r of rows) {
      const id = `${r.repoOwner}/${r.repoName}#${r.number}`
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ ...r, mergedAt: new Date(r.mergedAt).toISOString(), via })
    }
  }
  return out
}

/**
 * A prose PR shorthand, `repo#123` or `owner/repo#123`, as a merged PR. A
 * name that matches PRs in two repos is ambiguous, and resolves to nothing.
 */
export async function findPrByShorthand(
  db: DB,
  orgId: string,
  repoToken: string,
  number: number,
): Promise<PrCoord | null> {
  const rows = await db.all<{ repoOwner: string; repoName: string }>(
    `SELECT repo_owner AS "repoOwner", repo_name AS "repoName"
       FROM pull_requests
      WHERE org_id = $1 AND number = $2 AND state = 'merged'
        AND (lower(repo_name) = lower($3) OR lower(repo_owner || '/' || repo_name) = lower($3))`,
    [orgId, number, repoToken],
  )
  if (rows.length !== 1) return null
  return { ...rows[0]!, number }
}

/** One stored PR, for the trace's titles and URLs. */
export async function storedPullRequest(
  db: DB,
  orgId: string,
  pr: PrCoord,
): Promise<{ title: string | null; htmlUrl: string | null; state: string; mergedAt: string | null } | null> {
  const row = await db.get<{ title: string | null; htmlUrl: string | null; state: string; mergedAt: Date | null }>(
    `SELECT title, html_url AS "htmlUrl", state, merged_at AS "mergedAt"
       FROM pull_requests WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3 AND number = $4`,
    [orgId, pr.repoOwner.toLowerCase(), pr.repoName.toLowerCase(), pr.number],
  )
  return row ? { ...row, mergedAt: row.mergedAt ? new Date(row.mergedAt).toISOString() : null } : null
}

// ---------------------------------------------------------------------------
// The sweep's claim, and the queue of tickets to trace
// ---------------------------------------------------------------------------

export interface DefectSweepClaim {
  orgId: string
  /** When this pass started: its claim. */
  startedAt: Date
  /** When the last pass that succeeded started; null before the first. */
  lastSweptAt: Date | null
}

/**
 * Claim every organization with Jira connected and the GitHub App installed
 * whose last sweep started at least `intervalSeconds` ago, or never.
 */
export async function claimDefectSweeps(db: DB, intervalSeconds: number): Promise<DefectSweepClaim[]> {
  await db.run(
    `INSERT INTO org_defect_sweeps (org_id)
     SELECT j.org_id FROM org_jira j
       JOIN org_github g ON g.org_id = j.org_id AND g.installation_id IS NOT NULL
     ON CONFLICT (org_id) DO NOTHING`,
  )
  return db.all<DefectSweepClaim>(
    `UPDATE org_defect_sweeps s SET claimed_at = now()
      WHERE (s.claimed_at IS NULL OR s.claimed_at <= now() - make_interval(secs => $1))
        AND EXISTS (SELECT 1 FROM org_jira j WHERE j.org_id = s.org_id)
        AND EXISTS (SELECT 1 FROM org_github g WHERE g.org_id = s.org_id AND g.installation_id IS NOT NULL)
     RETURNING s.org_id AS "orgId", s.claimed_at AS "startedAt", s.swept_at AS "lastSweptAt"`,
    [intervalSeconds],
  )
}

/** Record a sweep: on success when it started (the next one reads from there), else what went wrong. */
export async function finishDefectSweep(
  db: DB,
  orgId: string,
  outcome: { startedAt: Date } | { error: string },
): Promise<void> {
  if ('error' in outcome) {
    await db.run(`UPDATE org_defect_sweeps SET error = $2 WHERE org_id = $1`, [orgId, outcome.error])
  } else {
    await db.run(`UPDATE org_defect_sweeps SET swept_at = $2, error = NULL WHERE org_id = $1`, [
      orgId,
      outcome.startedAt,
    ])
  }
}

/** How long a failed trace waits before it is tried again, and how often it is tried. */
const RETRY_AFTER = '1 hour'
export const MAX_TRACE_ATTEMPTS = 5

/**
 * Queue tickets to trace; one already queued keeps its place. One that failed
 * too often starts over: queued again means its ticket changed in Jira.
 */
export async function enqueueDefectTraces(db: DB, orgId: string, keys: string[]): Promise<void> {
  if (!keys.length) return
  await db.run(
    `INSERT INTO defect_queue (org_id, ticket_key)
     SELECT $1, k FROM unnest($2::text[]) AS k
     ON CONFLICT (org_id, ticket_key) DO UPDATE
       SET attempts = 0, tried_at = NULL, error = NULL, queued_at = now()
       WHERE defect_queue.attempts >= $3`,
    [orgId, [...new Set(keys.map((k) => k.toUpperCase()))], MAX_TRACE_ATTEMPTS],
  )
}

/** The next tickets to trace, oldest first; a failure waits an hour, and one that failed too often is left. */
export async function dueDefectTraces(db: DB, orgId: string, limit: number): Promise<string[]> {
  const rows = await db.all<{ key: string }>(
    `SELECT ticket_key AS key FROM defect_queue
      WHERE org_id = $1 AND attempts < $2
        AND (tried_at IS NULL OR tried_at <= now() - interval '${RETRY_AFTER}')
      ORDER BY queued_at, ticket_key
      LIMIT $3`,
    [orgId, MAX_TRACE_ATTEMPTS, limit],
  )
  return rows.map((r) => r.key)
}

export async function finishDefectTrace(db: DB, orgId: string, key: string): Promise<void> {
  await db.run(`DELETE FROM defect_queue WHERE org_id = $1 AND ticket_key = $2`, [orgId, key])
}

export async function failDefectTrace(db: DB, orgId: string, key: string, error: string): Promise<void> {
  await db.run(
    `UPDATE defect_queue SET attempts = attempts + 1, tried_at = now(), error = $3
      WHERE org_id = $1 AND ticket_key = $2`,
    [orgId, key, error.slice(0, 500)],
  )
}
