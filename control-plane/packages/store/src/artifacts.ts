/**
 * PRs and tickets, and what they cost (docs/internal/artifacts.md §8).
 *
 * Ported from tuneloop-enterprise: `artifactList`, `costPerArtifact` and
 * `shippedPopulation` from packages/store/src/store.ts, the scope fragments
 * they use from packages/store/src/metric-scope.ts (`scopeCostPredicate`,
 * `scopeCostPopulation`, `withSubtreeReach`), and the session drawer's
 * artifact query from `sessionDetail`. The SQL is enterprise's, clause for
 * clause, so an owner's or an admin's numbers are enterprise's on the same
 * rows. What changed, and why:
 *
 * - **Every cost reads `block_artifacts_resolved`,** never `block_artifacts`.
 *   The view picks one PR per block by enterprise's ranks
 *   (`block-reconcile.ts`), which enterprise's writers did before inserting,
 *   and gives a ticket its PRs' block rows (migrations/071_artifacts.sql).
 * - **Every clause carries the organization,** joins and recursive walks
 *   included: an id is unique only within one.
 * - **The feature-only branches are gone.** There are no features here, so
 *   neither the `derived` edge cut in the subtree walk nor the feature
 *   population is ported, and nor is the complexity filter, which nothing
 *   here sets.
 * - **A PR in a repo the installation doesn't reach is not shown**
 *   (`github_repos`): docs/internal/artifacts.md §2 drops them.
 * - **Scopes below the organization are a team's sessions or a person's**
 *   (docs/internal/metrics.md §3): enterprise's team and user axes, both reached
 *   through the session that spent -- its key's person (`sessions.key_id` ->
 *   `api_keys.user_id`), and that person's team when it started
 *   (`sessionTeamSql`). There are no repo filters. See `MetricScope`.
 * - **The list shows whole costs.** Under a scope, each row also carries the
 *   scope's share, which is what the headline counts (docs/internal/metrics.md §3).
 * - **A cost is flagged estimated** when any usage row in it is an imported
 *   session's (`usage_facts.estimated`).
 */
import type { DB } from './db'
import type { MetricScope } from './policy'
import { NO_TEAM, sessionTeamSql } from './teams'

export type ArtifactKind = 'pr' | 'ticket'

/** Every artifact in the organization, at its whole cost: enterprise's `GLOBAL_SCOPE`. */
export const ORG_SCOPE: MetricScope = { team: null, userId: null }

/**
 * Whether a scope narrows at all. Under one, enterprise's three rules apply,
 * by the session that spent:
 *
 * - **reach** is the artifacts the scope's sessions touched: a link, or a
 *   charged block (`artifactReach`);
 * - **cost** sums only the scope's sessions' usage rows (`scopeCostPredicate`);
 * - **the headline's denominator** counts only the artifacts the scope paid
 *   into (`scopeCostPopulation`).
 *
 * One departure from enterprise, on both axes (docs/internal/metrics.md §3): there, a
 * PR keeps its full cost under a team, because a PR reaches a team by its
 * repo. Here a PR reaches a team or a person only through their sessions, so
 * by enterprise's own rule -- cost is sliced by the spender exactly when
 * reach was granted by the spender -- a PR is sliced as a ticket is, and its
 * `repo IS NOT NULL` opt-out is not ported.
 */
export function isScoped(scope: MetricScope): boolean {
  return Boolean(scope.team || scope.userId)
}

export interface ArtifactListItem {
  /** `pr:owner/repo:N` or `jira:KEY`. */
  id: string
  kind: ArtifactKind
  title: string | null
  /** A PR's number, a ticket's key. */
  ident: string | null
  /** A PR's `owner/name`; null for a ticket. */
  repo: string | null
  status: string | null
  source: string | null
  /** A PR's URL, a ticket's browse URL. */
  externalId: string | null
  createdAt: string | null
  completedAt: string | null
  parentId: string | null
  complexity: number | null
  complexityBasis: string | null
  /**
   * A PR's: the non-synthetic sessions linked to it. A ticket's: the sessions
   * with blocks charged anywhere in its subtree. Never sliced to a scope.
   */
  sessions: number
  /**
   * Distinct non-synthetic sessions linked or charged to this artifact (or its
   * subtree, for tickets): the exact count `/sessions?artifact=...&linked=1`
   * opens.
   */
  linkedSessions: number
  /** Latest timestamp across completion, session activity, and creation. */
  lastActivityAt: string | null
  /** The whole cost, from every session. 0 when `costMeasured` is false. */
  costUsd: number
  /** False when no block carries this row's cost: "not measured", which is not $0. */
  costMeasured: boolean
  /** Under a scope, its own sessions' part of `costUsd`; null when the list isn't scoped. 0 when not measured. */
  shareUsd: number | null
  /** Under a scope: false when none of its sessions' blocks carry any of the cost. */
  shareMeasured: boolean
  /** Some of the cost is an imported session's estimate. */
  costEstimated: boolean
  storyPoints: number | null
  /** Jira's own issue type, verbatim. */
  issueType: string | null
  /** The parent's Jira key, present even when the parent has no row. */
  parentKey: string | null
}

export interface CostPerArtifact {
  count: number
  /** Null when nothing counts: no denominator is not $0. */
  costPerUnit: number | null
  /** Some of the cost is an imported session's estimate. */
  estimated: boolean
}

interface WindowOptions {
  /** Completed at or after. */
  from?: Date | string
  /** Completed before. */
  to?: Date | string
  scope?: MetricScope
  /** PRs of these sizes only (enterprise's `complexity`); tickets ignore it. Absent: every size. */
  complexity?: ComplexityBucket[]
  /** Tickets of these Jira issue types only; PRs ignore it. Absent: every type. */
  itypes?: string[]
}

export interface ArtifactListOptions extends WindowOptions {
  /**
   * When true and a `[from, to)` window is set, include open/uncompleted
   * artifacts (`completed_at IS NULL`) whose latest session activity or
   * `created_at` falls in `[from, to)`, and keep parent tickets above matched
   * descendants so windowed trees stay intact.
   */
  includeActive?: boolean
}

export interface ArtifactListResult {
  artifacts: ArtifactListItem[]
  totals: {
    costUsd: number
    shareUsd: number | null
  }
}

/** Postgres placeholders, numbered as they are bound; `$1` is always the organization. Shared with defect-rate.ts. */
export class Params {
  readonly values: unknown[]
  constructor(orgId: string) {
    this.values = [orgId]
  }
  bind(value: unknown): string {
    this.values.push(value)
    return `$${this.values.length}`
  }
}

/** A boolean SQL expression; `1=1` is "no constraint", so `AND ${frag}` always splices. */
const NO_CONSTRAINT = '1=1'

/**
 * "This session is in the scope", over a `sessions` row `s` and its LEFT
 * JOINed `api_keys` row `k`: its person is the scope's, and its person's team
 * when it started is the scope's team (or none, for `NO_TEAM`). Null when the
 * scope narrows nothing. A session with no key has no person and no team.
 */
function sessionInScope(scope: MetricScope, s: string, k: string, p: Params): string | null {
  const conds: string[] = []
  if (scope.userId) conds.push(`${k}.user_id = ${p.bind(scope.userId)}`)
  if (scope.team === NO_TEAM) conds.push(`${sessionTeamSql(s)} IS NULL`)
  else if (scope.team) conds.push(`${sessionTeamSql(s)} = ${p.bind(scope.team)}`)
  return conds.length ? conds.join(' AND ') : null
}

/**
 * "This charged block's money belongs to the scope": the block's session is
 * in it. Enterprise's `spenderPredicate`, on its team and user axes.
 */
function spenderPredicate(scope: MetricScope, blockAlias: string, p: Params): string | null {
  const cond = sessionInScope(scope, 'cus', 'cuk', p)
  if (!cond) return null
  return `EXISTS (SELECT 1 FROM sessions cus
                    LEFT JOIN api_keys cuk ON cuk.org_id = cus.org_id AND cuk.id = cus.key_id
                   WHERE cus.org_id = ${blockAlias}.org_id AND cus.session_id = ${blockAlias}.session_id
                     AND ${cond})`
}

/**
 * The scope condition on a cost chain: which charged blocks' money a scope
 * counts (metric-scope.ts `scopeCostPredicate`). Unconditional here, where
 * enterprise exempts repo-bearing rows: see `isScoped`.
 */
function scopeCostPredicate(scope: MetricScope, p: Params, blockAlias = 'ba'): string {
  return spenderPredicate(scope, blockAlias, p) ?? NO_CONSTRAINT
}

/**
 * The denominator half of the same rule: the artifacts this scope paid into
 * (metric-scope.ts `scopeCostPopulation`), without the repo opt-out, as
 * `scopeCostPredicate`.
 */
function scopeCostPopulation(
  scope: MetricScope,
  p: Params,
  artifactAlias = 'a',
  resolved = 'block_artifacts_resolved',
): string {
  const spender = spenderPredicate(scope, 'bap', p)
  if (!spender) return NO_CONSTRAINT
  return `EXISTS (SELECT 1 FROM ${resolved} bap
                   WHERE bap.org_id = ${artifactAlias}.org_id AND bap.artifact_id = ${artifactAlias}.id AND ${spender})`
}

/**
 * Which artifact rows a scope sees: enterprise's `scopePredicate().artifact`
 * on its team and user axes ("contributed-to": a session of theirs acted on it), with
 * the charge arm back. Enterprise dropped that arm once every charge also
 * wrote a link; here a ticket's charges come from its PRs through the view
 * and write none, so a scope's money on a ticket is reached only this way.
 */
export function artifactReach(
  scope: MetricScope,
  p: Params,
  artifactAlias = 'a',
  resolved = 'block_artifacts_resolved',
): string {
  if (!isScoped(scope)) return NO_CONSTRAINT
  const theirs = (alias: string) =>
    `JOIN sessions su ON su.org_id = ${alias}.org_id AND su.session_id = ${alias}.session_id
     LEFT JOIN api_keys ku ON ku.org_id = su.org_id AND ku.id = su.key_id`
  return `(EXISTS (SELECT 1 FROM session_artifacts sau ${theirs('sau')}
                    WHERE sau.org_id = ${artifactAlias}.org_id AND sau.artifact_id = ${artifactAlias}.id
                      AND ${sessionInScope(scope, 'su', 'ku', p)})
           OR EXISTS (SELECT 1 FROM ${resolved} bau ${theirs('bau')}
                       WHERE bau.org_id = ${artifactAlias}.org_id AND bau.artifact_id = ${artifactAlias}.id
                         AND ${sessionInScope(scope, 'su', 'ku', p)}))`
}

/**
 * `artifactReach`, widened by one arm: an artifact is also in reach when the
 * scope reaches something in its subtree (metric-scope.ts
 * `withSubtreeReach`). Nothing acts on an epic, so without this a team's or
 * a member's stories would list with no epic above them. It widens which rows the
 * ticket tree lists; it moves no money and no count, so the headline keeps
 * `artifactReach`.
 */
function withSubtreeReach(scope: MetricScope, p: Params, artifactAlias: string, resolved?: string): string {
  const own = artifactReach(scope, p, artifactAlias, resolved)
  if (own === NO_CONSTRAINT) return own
  const inner = artifactReach(scope, p, 'd', resolved)
  return `((${own}) OR EXISTS (
            SELECT 1 FROM artifacts d
             WHERE d.org_id = ${artifactAlias}.org_id
               AND d.id IN (${subtreeOf(`${artifactAlias}.org_id`, `${artifactAlias}.id`)})
               AND ${inner}))`
}

/**
 * Whether a scope reaches one artifact, as the Artifacts tab decides which
 * rows to list (`artifactReach`, or `withSubtreeReach` for a ticket's tree).
 * What a drill-in may reveal about an artifact follows the same rule.
 */
export async function artifactInReach(
  db: DB,
  orgId: string,
  scope: MetricScope,
  artifactId: string,
  subtree: boolean,
): Promise<boolean> {
  const p = new Params(orgId)
  const id = p.bind(artifactId)
  const reach = subtree ? withSubtreeReach(scope, p, 'a') : artifactReach(scope, p, 'a')
  const row = await db.get<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM artifacts a WHERE a.org_id = $1 AND a.id = ${id} AND ${reach}) AS ok`,
    p.values,
  )
  return !!row?.ok
}

/**
 * The PRs the organization's GitHub App reaches. A PR in any other repo
 * (open source, a personal repo, another organization's) is dropped
 * (docs/internal/artifacts.md §2).
 */
function reachableRepo(alias: string): string {
  return `(${alias}.kind <> 'pr' OR EXISTS (
            SELECT 1 FROM github_repos gr
             WHERE gr.org_id = ${alias}.org_id
               AND lower(gr.repo_owner || '/' || gr.repo_name) = lower(${alias}.repo)))`
}

/**
 * "This id and every descendant": store.ts `artifactSubtreeSql`, with the
 * organization. Recursive, since the tree is epic -> story -> subtask, and a
 * `UNION` so a parent cycle ends. The anchor reads the row out of
 * `artifacts`, so an id that isn't one yields nothing rather than itself.
 * Its own aliases avoid `s`, which the Sessions list's outer row is.
 */
export function artifactSubtreeSql(orgExpr: string, idExpr: string): string {
  return `SELECT id FROM (
    WITH RECURSIVE subtree(id) AS (
      SELECT r.id FROM artifacts r WHERE r.org_id = ${orgExpr} AND r.id = ${idExpr}
      UNION
      SELECT c.id FROM artifacts c JOIN subtree sub ON c.parent_artifact_id = sub.id WHERE c.org_id = ${orgExpr}
    ) SELECT id FROM subtree
  ) st`
}

/**
 * The same walk descending from a row of the outer query rather than a
 * value (artifactList's inline `subtreeIds`). Enterprise's carries one more
 * edge rule, that a Jira parent never reaches an LLM-derived feature, which
 * has nothing to apply to here.
 */
function subtreeOf(orgExpr: string, idExpr: string): string {
  return `WITH RECURSIVE st(id) AS (
            SELECT ${idExpr}
            UNION
            SELECT c.id FROM artifacts c JOIN st ON c.parent_artifact_id = st.id WHERE c.org_id = ${orgExpr}
          ) SELECT id FROM st`
}

/**
 * The shipped population for a kind (store.ts `shippedPopulation`): a PR
 * with a completion date; a ticket at any level of the tree, epics included,
 * whose status is done -- won't-do is not delivered work, and status is the
 * truth where the timestamp only bounds the window.
 */
function shippedPopulation(kind: ArtifactKind, alias: string): string {
  if (kind === 'ticket') {
    return `${alias}.kind = 'ticket' AND ${alias}.status = 'done' AND ${alias}.completed_at IS NOT NULL`
  }
  return `${alias}.kind = 'pr' AND ${alias}.completed_at IS NOT NULL`
}

/** The completion window. Enterprise takes both ends or neither; here each end binds on its own. */
function completionWindow(opts: WindowOptions, p: Params, alias = 'a'): string {
  let sql = ''
  if (opts.from) sql += ` AND ${alias}.completed_at >= ${p.bind(new Date(opts.from))}`
  if (opts.to) sql += ` AND ${alias}.completed_at < ${p.bind(new Date(opts.to))}`
  return sql
}

/**
 * The windowed cost per shipped artifact (store.ts `costPerArtifact`): the
 * cost of the blocks that produced each artifact completed in the window,
 * over how many there are. No window is all time.
 *
 * The numerator is a DISTINCT union of usage rows over the population, so a
 * usage row reachable from two artifacts counts once. The denominator counts
 * every level of a ticket tree as a unit, so for tickets it is spend per
 * closed item, not per delivered increment. A PR counts once any session is
 * linked to it, whether it reviewed it or built it, at its full cost.
 */
export async function costPerArtifact(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: WindowOptions = {},
): Promise<CostPerArtifact> {
  const scope = opts.scope ?? ORG_SCOPE
  const pop = shippedPopulation(kind, 'a')
  // Every shipped PR you contributed to counts, one you only reviewed too.
  const contributed =
    kind === 'pr'
      ? 'AND EXISTS (SELECT 1 FROM session_artifacts spx WHERE spx.org_id = a.org_id AND spx.artifact_id = a.id)'
      : ''
  // The window, reach and contribution, which both queries share. Built once
  // per query, since Postgres refuses a bound parameter a statement never uses.
  const cx = complexityWhere(opts.complexity, 'a', kind)
  const itypeFilter = (p: Params) => {
    const itypes = kind === 'ticket' ? opts.itypes : undefined
    if (!itypes) return ''
    return itypes.length === 0 ? 'AND 1 = 0' : `AND ${itypeKeySql('a')} = ANY(${p.bind(itypes)}::text[])`
  }
  const range2 = (p: Params) =>
    `${completionWindow(opts, p)} AND ${artifactReach(scope, p)} ${contributed} ${cx} ${itypeFilter(p)} AND ${reachableRepo('a')}`

  // The denominator is sliced too: a ticket another scope paid for entirely
  // may be visible to you, and counting it while its cost contributes nothing
  // would understate your cost per unit, and improve it whenever visibility
  // widened -- a cost number moving for a non-cost reason.
  const pc = new Params(orgId)
  const shared = range2(pc)
  const popScope = scopeCostPopulation(scope, pc)
  const paidFor = popScope === NO_CONSTRAINT ? '' : `AND ${popScope}`
  const countRow = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM artifacts a WHERE a.org_id = $1 AND ${pop} ${shared} ${paidFor}`,
    pc.values,
  )
  const count = Number(countRow?.n ?? 0)
  if (count === 0) return { count: 0, costPerUnit: null, estimated: false }

  const p = new Params(orgId)
  const range = range2(p)
  const scopedCost = scopeCostPredicate(scope, p)
  const num = await db.get<{ s: number; e: boolean }>(
    `SELECT COALESCE(SUM(cost_usd), 0) AS s, COALESCE(bool_or(estimated), false) AS e FROM (
       -- Usage rows in blocks charged to an in-window completed artifact, every
       -- role: production and the reviews of it.
       SELECT DISTINCT u.session_id, u.idx AS uidx, u.cost_usd, u.estimated
         FROM artifacts a
         JOIN block_artifacts_resolved ba ON ba.org_id = a.org_id AND ba.artifact_id = a.id
         JOIN block_usage bu ON bu.org_id = ba.org_id AND bu.session_id = ba.session_id AND bu.block_idx = ba.block_idx
         JOIN usage_facts u ON u.org_id = bu.org_id AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
        WHERE a.org_id = $1 AND ${pop} ${range} AND ${scopedCost}
     ) dedup`,
    p.values,
  )
  return { count, costPerUnit: Number(num?.s ?? 0) / count, estimated: Boolean(num?.e) }
}

interface ListRow {
  id: string
  kind: ArtifactKind
  title: string | null
  ident: string | null
  repo: string | null
  status: string | null
  source: string | null
  details: Record<string, unknown> | null
  externalId: string | null
  createdAt: Date | null
  completedAt: Date | null
  lastActivityAt: Date | null
  parentId: string | null
  complexity: number | null
  complexityBasis: string | null
  sessions: number
  linkedSessions: number
  costUsd: number | null
  costEstimated: boolean | null
  shareUsd: number | null
  totalCostUsd: number | null
  totalShareUsd: number | null
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

/** PR-only arm of `block_artifacts_resolved` (074), skipping ticket resolution when listing PRs. */
function prBlocksResolvedSql(orgExpr: string): string {
  return `SELECT org_id, session_id, block_idx, artifact_id FROM (
    SELECT ba.org_id, ba.session_id, ba.block_idx, ba.artifact_id,
           ROW_NUMBER() OVER (
             PARTITION BY ba.org_id, ba.session_id, ba.block_idx
             ORDER BY CASE
                        WHEN ba.producer = 'pr-attribution' THEN 4
                        WHEN ba.producer = 'outcomes-git' AND ba.role = 'reviewed' THEN 3
                        WHEN ba.producer = 'enrich-session' AND ba.role = 'reviewed' THEN 2
                        ELSE 1
                      END DESC,
                      CASE WHEN a.ident ~ '^[0-9]+$' THEN a.ident::bigint END ASC NULLS LAST,
                      ba.artifact_id ASC
           ) AS n
      FROM block_artifacts ba
      JOIN artifacts a ON a.org_id = ba.org_id AND a.id = ba.artifact_id AND a.kind = 'pr'
     WHERE ba.org_id = ${orgExpr}
  ) ranked WHERE n = 1`
}

/**
 * The Artifacts tab's rows alongside deduplicated total spend across the
 * matched items. Bounds `block_usage` / `usage_facts` joins to candidate
 * artifacts (`pop`), excludes synthetic sessions, and computes whole `cost_usd`
 * + scoped `share_usd` in one pass.
 */
export async function artifactListWithTotals(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: ArtifactListOptions = {},
): Promise<ArtifactListResult> {
  const scope = opts.scope ?? ORG_SCOPE
  const scoped = isScoped(scope)
  const ticketTree = kind === 'ticket'
  const p = new Params(orgId)
  const kindParam = p.bind(kind)
  const fromParam = opts.from ? p.bind(new Date(opts.from)) : null
  const toParam = opts.to ? p.bind(new Date(opts.to)) : null
  const hasWindow = Boolean(fromParam || toParam)

  const ctes: string[] = []
  if (scoped) {
    ctes.push(`scoped_sessions AS MATERIALIZED (
         SELECT s.session_id
           FROM sessions s
           LEFT JOIN api_keys k ON k.org_id = s.org_id AND k.id = s.key_id
          WHERE s.org_id = $1 AND s.synthetic IS NULL AND ${sessionInScope(scope, 's', 'k', p)}
       )`)
  }
  const inScopeSql = (sessionCol: string) =>
    scoped ? `EXISTS (SELECT 1 FROM scoped_sessions ss WHERE ss.session_id = ${sessionCol})` : 'false'

  ctes.push(
    `res AS MATERIALIZED (
       SELECT r.org_id, r.session_id, r.block_idx, r.artifact_id,
              COALESCE(s.ended_at, s.last_request_at, s.started_at) AS session_at,
              ${inScopeSql('r.session_id')} AS in_scope
         FROM (${ticketTree ? 'SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1' : prBlocksResolvedSql('$1')}) r
         JOIN sessions s ON s.org_id = r.org_id AND s.session_id = r.session_id
        WHERE s.synthetic IS NULL
     )`,
    `links AS MATERIALIZED (
       SELECT sa.org_id, sa.session_id, sa.artifact_id,
              COALESCE(s.ended_at, s.last_request_at, s.started_at) AS session_at,
              ${inScopeSql('sa.session_id')} AS in_scope
         FROM session_artifacts sa
         JOIN sessions s ON s.org_id = sa.org_id AND s.session_id = sa.session_id
        WHERE sa.org_id = $1 AND s.synthetic IS NULL
     )`,
    `act AS (
       SELECT artifact_id, MAX(session_at) AS last_session_at
         FROM (
           SELECT artifact_id, session_at FROM links
           UNION ALL
           SELECT artifact_id, session_at FROM res
         ) ev
        GROUP BY artifact_id
     )`,
  )

  const completedCond = [
    fromParam ? `a.completed_at >= ${fromParam}` : '',
    toParam ? `a.completed_at < ${toParam}` : '',
  ]
    .filter(Boolean)
    .join(' AND ')
  const activeExpr = 'COALESCE(act.last_session_at, a.created_at)'
  const activeCond = [
    `${activeExpr} IS NOT NULL`,
    fromParam ? `${activeExpr} >= ${fromParam}` : '',
    toParam ? `${activeExpr} < ${toParam}` : '',
  ]
    .filter(Boolean)
    .join(' AND ')
  const windowMatchSql = !hasWindow
    ? NO_CONSTRAINT
    : opts.includeActive
      ? `((a.completed_at IS NOT NULL AND ${completedCond}) OR (a.completed_at IS NULL AND ${activeCond}))`
      : completedCond

  const directReachSql = (alias: string) =>
    !scoped
      ? NO_CONSTRAINT
      : `(EXISTS (SELECT 1 FROM links lk WHERE lk.artifact_id = ${alias}.id AND lk.in_scope)
          OR EXISTS (SELECT 1 FROM res rs WHERE rs.artifact_id = ${alias}.id AND rs.in_scope))`

  if (ticketTree && opts.includeActive) {
    ctes.push(
      `worked_reached AS MATERIALIZED (
         SELECT t.id
           FROM artifacts t
          WHERE t.org_id = $1 AND t.kind = ${kindParam}
            AND ${directReachSql('t')}
            AND (EXISTS (SELECT 1 FROM links lk WHERE lk.artifact_id = t.id)
                 OR EXISTS (SELECT 1 FROM res rs WHERE rs.artifact_id = t.id)
                 OR COALESCE(t.source, '') = 'user')
       )`,
      `matched_base AS MATERIALIZED (
         SELECT a.id
           FROM artifacts a
           JOIN worked_reached wr ON wr.id = a.id
           LEFT JOIN act ON act.artifact_id = a.id
          WHERE a.org_id = $1 AND ${windowMatchSql}
       )`,
      `tree_parents(id) AS (
         SELECT c.parent_artifact_id FROM artifacts c
           JOIN matched_base mb ON mb.id = c.id
          WHERE c.org_id = $1 AND c.parent_artifact_id IS NOT NULL
         UNION
         SELECT p.parent_artifact_id FROM artifacts p
           JOIN tree_parents tp ON tp.id = p.id
          WHERE p.org_id = $1 AND p.parent_artifact_id IS NOT NULL
       )`,
      `pop AS MATERIALIZED (
         SELECT id FROM matched_base
         UNION
         SELECT tp.id FROM tree_parents tp
           JOIN artifacts pa ON pa.org_id = $1 AND pa.id = tp.id AND pa.kind = ${kindParam}
       )`,
    )
  } else if (ticketTree) {
    ctes.push(
      `worked_reached AS MATERIALIZED (
         SELECT t.id
           FROM artifacts t
          WHERE t.org_id = $1 AND t.kind = ${kindParam}
            AND ${directReachSql('t')}
            AND (EXISTS (SELECT 1 FROM links lk WHERE lk.artifact_id = t.id)
                 OR EXISTS (SELECT 1 FROM res rs WHERE rs.artifact_id = t.id)
                 OR COALESCE(t.source, '') = 'user')
       )`,
      `tree_parents(id) AS (
         SELECT c.parent_artifact_id FROM artifacts c
           JOIN worked_reached wr ON wr.id = c.id
          WHERE c.org_id = $1 AND c.parent_artifact_id IS NOT NULL
         UNION
         SELECT p.parent_artifact_id FROM artifacts p
           JOIN tree_parents tp ON tp.id = p.id
          WHERE p.org_id = $1 AND p.parent_artifact_id IS NOT NULL
       )`,
      `reachable_tickets AS (
         SELECT id FROM worked_reached
         UNION
         SELECT tp.id FROM tree_parents tp
           JOIN artifacts pa ON pa.org_id = $1 AND pa.id = tp.id AND pa.kind = ${kindParam}
       )`,
      `matched_base AS MATERIALIZED (
         SELECT a.id
           FROM artifacts a
           JOIN reachable_tickets rt ON rt.id = a.id
           LEFT JOIN act ON act.artifact_id = a.id
          WHERE a.org_id = $1 AND ${windowMatchSql}
       )`,
      `pop AS MATERIALIZED (SELECT id FROM matched_base)`,
    )
  } else {
    ctes.push(
      `matched_base AS MATERIALIZED (
         SELECT a.id
           FROM artifacts a
           LEFT JOIN act ON act.artifact_id = a.id
          WHERE a.org_id = $1 AND a.kind = ${kindParam}
            AND ${reachableRepo('a')}
            AND ${directReachSql('a')}
            AND (EXISTS (SELECT 1 FROM links lk WHERE lk.artifact_id = a.id) OR COALESCE(a.source, '') = 'user')
            AND ${windowMatchSql}
       )`,
      `pop AS MATERIALIZED (SELECT id FROM matched_base)`,
    )
  }

  if (ticketTree) {
    ctes.push(
      `subtree(root, id) AS (
         SELECT pop.id, pop.id FROM pop
         UNION
         SELECT st.root, c.id FROM artifacts c JOIN subtree st ON c.parent_artifact_id = st.id WHERE c.org_id = $1
       )`,
      `charged AS (
         SELECT r.org_id, st.root, r.session_id, r.block_idx, r.session_at, r.in_scope
           FROM res r JOIN subtree st ON st.id = r.artifact_id
       )`,
      `linked_work AS (
         SELECT root, COUNT(DISTINCT session_id)::int AS linked_sessions, MAX(session_at) AS last_session_at
           FROM (
             SELECT st.root, lk.session_id, lk.session_at FROM links lk JOIN subtree st ON st.id = lk.artifact_id
             UNION ALL
             SELECT ch.root, ch.session_id, ch.session_at FROM charged ch
           ) lw
          GROUP BY root
       )`,
    )
  } else {
    ctes.push(
      `charged AS (
         SELECT r.org_id, r.artifact_id AS root, r.session_id, r.block_idx, r.session_at, r.in_scope
           FROM res r JOIN pop ON pop.id = r.artifact_id
       )`,
      `pr_links AS (
         SELECT lk.artifact_id AS root, COUNT(DISTINCT lk.session_id)::int AS sessions
           FROM links lk JOIN pop ON pop.id = lk.artifact_id
          GROUP BY lk.artifact_id
       )`,
      `linked_work AS (
         SELECT root, COUNT(DISTINCT session_id)::int AS linked_sessions, MAX(session_at) AS last_session_at
           FROM (
             SELECT lk.artifact_id AS root, lk.session_id, lk.session_at FROM links lk JOIN pop ON pop.id = lk.artifact_id
             UNION ALL
             SELECT ch.root, ch.session_id, ch.session_at FROM charged ch
           ) lw
          GROUP BY root
       )`,
    )
  }

  ctes.push(
    `work AS (SELECT root, COUNT(DISTINCT session_id)::int AS sessions FROM charged GROUP BY root)`,
    `usage_rows AS MATERIALIZED (
       SELECT DISTINCT ch.root, u.session_id, u.idx, u.cost_usd, u.estimated, ch.in_scope
         FROM charged ch
         JOIN block_usage bu ON bu.org_id = ch.org_id AND bu.session_id = ch.session_id AND bu.block_idx = ch.block_idx
         JOIN usage_facts u ON u.org_id = bu.org_id AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
     )`,
    `cost AS (
       SELECT root,
              SUM(cost_usd) AS cost_usd,
              bool_or(estimated) AS estimated,
              SUM(cost_usd) FILTER (WHERE in_scope) AS share_usd
         FROM usage_rows
        GROUP BY root
     )`,
    `totals AS (
       SELECT COALESCE(SUM(cost_usd), 0) AS total_usd,
              COALESCE(SUM(cost_usd) FILTER (WHERE in_scope), 0) AS share_usd
         FROM (
           SELECT DISTINCT session_id, idx, cost_usd, in_scope
             FROM usage_rows
            WHERE root IN (SELECT id FROM matched_base)
         ) td
     )`,
  )

  const sessionsExpr = ticketTree ? `COALESCE(w.sessions, 0)` : `COALESCE(pl.sessions, 0)`
  const rows = await db.all<ListRow>(
    `WITH RECURSIVE ${ctes.join(',\n     ')}
     SELECT a.id, a.kind, a.title, a.ident, a.repo, a.status, a.source, a.details,
            a.external_id AS "externalId", a.created_at AS "createdAt", a.completed_at AS "completedAt",
            GREATEST(a.completed_at, lw.last_session_at, a.created_at) AS "lastActivityAt",
            a.parent_artifact_id AS "parentId", a.complexity, a.complexity_basis AS "complexityBasis",
            ${sessionsExpr} AS sessions,
            COALESCE(lw.linked_sessions, 0) AS "linkedSessions",
            c.cost_usd AS "costUsd",
            c.estimated AS "costEstimated",
            ${scoped ? 'c.share_usd' : 'NULL::double precision'} AS "shareUsd",
            tot.total_usd AS "totalCostUsd",
            ${scoped ? 'tot.share_usd' : 'NULL::double precision'} AS "totalShareUsd"
       FROM pop
       JOIN artifacts a ON a.org_id = $1 AND a.id = pop.id
       LEFT JOIN cost c ON c.root = a.id
       LEFT JOIN work w ON w.root = a.id
       ${ticketTree ? '' : 'LEFT JOIN pr_links pl ON pl.root = a.id'}
       LEFT JOIN linked_work lw ON lw.root = a.id
       CROSS JOIN totals tot
      ORDER BY COALESCE(a.created_at, a.completed_at) DESC NULLS LAST, "costUsd" DESC NULLS LAST, a.id`,
    p.values,
  )

  const artifacts = rows.map((r) => {
    const details = r.details ?? {}
    return {
      id: r.id,
      kind: r.kind,
      title: r.title,
      ident: r.ident,
      repo: r.repo,
      status: r.status,
      source: r.source,
      externalId: r.externalId,
      createdAt: iso(r.createdAt),
      completedAt: iso(r.completedAt),
      lastActivityAt: iso(r.lastActivityAt),
      parentId: r.parentId,
      complexity: r.complexity == null ? null : Number(r.complexity),
      complexityBasis: r.complexityBasis,
      sessions: Number(r.sessions),
      linkedSessions: Number(r.linkedSessions),
      costUsd: Number(r.costUsd ?? 0),
      costMeasured: r.costUsd != null,
      costEstimated: r.costEstimated === true,
      shareUsd: scoped ? Number(r.shareUsd ?? 0) : null,
      shareMeasured: scoped && r.shareUsd != null,
      storyPoints: typeof details.story_points === 'number' ? details.story_points : null,
      issueType: typeof details.issuetype === 'string' && details.issuetype ? details.issuetype : null,
      parentKey: typeof details.parent_key === 'string' && details.parent_key ? details.parent_key : null,
    }
  })

  return {
    artifacts,
    totals: {
      costUsd: rows.length ? Number(rows[0]!.totalCostUsd ?? 0) : 0,
      shareUsd: scoped ? (rows.length ? Number(rows[0]!.totalShareUsd ?? 0) : 0) : null,
    },
  }
}

/**
 * The Artifacts tab's rows (store.ts `artifactList`): the PRs, or the ticket
 * tree, with each row's sessions and cost.
 */
export async function artifactList(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: ArtifactListOptions = {},
): Promise<ArtifactListItem[]> {
  return (await artifactListWithTotals(db, orgId, kind, opts)).artifacts
}

/** One of a session's PRs or tickets, for the drawer's chips. */
export interface SessionArtifact {
  id: string
  kind: ArtifactKind
  title: string | null
  ident: string | null
  status: string | null
  repo: string | null
  externalId: string | null
  /** The strongest link's: created | reviewed | edited | contributed. */
  role: string
  /** The strongest link's: explicit | derived | user. */
  source: string | null
  /** The artifact's own source (`github`, `jira`). */
  artifactSource: string | null
  parentArtifactId: string | null
  issuetype: string | null
  storyPoints: number | null
}

/**
 * A session's artifacts, one row each by its strongest link (store.ts
 * `sessionDetail`): created, then reviewed, then edited, then the rest;
 * explicit before user before derived.
 *
 * Enterprise read only `session_artifacts`, since every charge it wrote also
 * wrote a link. A ticket's charges here are its PRs' and write none, so the
 * session's resolved block rows are read too, as `contributed` links.
 * Ordered by id, the order enterprise's window sort leaves them in.
 */
export async function sessionArtifacts(db: DB, orgId: string, sessionId: string): Promise<SessionArtifact[]> {
  const rows = await db.all<SessionArtifact>(
    `SELECT id, kind, title, ident, status, repo, "externalId", role, source, "artifactSource", "parentArtifactId",
            issuetype, "storyPoints"
       FROM (
         SELECT a.id, a.kind, a.title, a.ident, a.status, a.repo, a.external_id AS "externalId", l.role, l.source,
                a.source AS "artifactSource", a.parent_artifact_id AS "parentArtifactId",
                a.details->>'issuetype' AS issuetype,
                -- Gated on the JSON type: a bare cast over a non-number raises,
                -- which would fail the whole drawer over one malformed row.
                CASE WHEN jsonb_typeof(a.details->'story_points') = 'number'
                     THEN (a.details->>'story_points')::double precision END AS "storyPoints",
                ROW_NUMBER() OVER (PARTITION BY a.id ORDER BY
                  CASE l.role WHEN 'created' THEN 0 WHEN 'reviewed' THEN 1 WHEN 'edited' THEN 2 ELSE 3 END,
                  CASE COALESCE(l.source, '') WHEN 'explicit' THEN 0 WHEN 'user' THEN 1 ELSE 2 END) AS rn
           FROM (
             SELECT artifact_id, role, source
               FROM session_artifacts WHERE org_id = $1 AND session_id = $2
             UNION ALL
             SELECT artifact_id, role, source
               FROM block_artifacts_resolved WHERE org_id = $1 AND session_id = $2
           ) l
           JOIN artifacts a ON a.org_id = $1 AND a.id = l.artifact_id
          WHERE ${reachableRepo('a')}
       ) x
      WHERE rn = 1
      ORDER BY id`,
    [orgId, sessionId],
  )
  return rows.map((r) => ({
    ...r,
    storyPoints: r.storyPoints == null ? null : Number(r.storyPoints),
  }))
}

// ---------------------------------------------------------------------------
// The Metrics tab's cost per shipped artifact (docs/internal/metrics.md §4): enterprise's
// `costCurves`, `unconvertedDetail` and `ticketItypes` (store.ts), and the
// helpers they use (`complexityWhere`, `bucketExpr`, `bucketAxis`,
// `attributedPopulation`, `usageArtifactExists`, itype.ts), ported.
// ---------------------------------------------------------------------------

/** A PR's size, by its changed lines (enterprise's `ComplexityBucket`). */
export type ComplexityBucket = 'trivial' | 'small' | 'medium' | 'large' | 'xl'

/** Enterprise's `COMPLEXITY_RANGES`, inclusive at both ends. */
export const COMPLEXITY_RANGES: Record<ComplexityBucket, [number, number]> = {
  trivial: [0, 10],
  small: [11, 100],
  medium: [101, 500],
  large: [501, 1500],
  xl: [1501, 999999999],
}

/** A `complexity` filter from a query: known buckets only; undefined when absent or empty. */
export function parseComplexity(raw: string | undefined | null): ComplexityBucket[] | undefined {
  if (!raw) return undefined
  const keys = raw
    .split(',')
    .map((b) => b.trim())
    .filter((b): b is ComplexityBucket => b in COMPLEXITY_RANGES)
  return keys.length ? [...new Set(keys)] : undefined
}

/**
 * store.ts `complexityWhere`, for PRs: `AND (...)` over the size buckets, or
 * '' when there is no filter or the kind has no size (a ticket's estimate
 * would need a scale of its own). Inlines numbers from a fixed table, so it
 * binds nothing.
 */
function complexityWhere(buckets: ComplexityBucket[] | undefined, alias: string, kind: ArtifactKind): string {
  if (!buckets?.length || kind !== 'pr') return ''
  const clauses = buckets.map((b) => {
    const [lo, hi] = COMPLEXITY_RANGES[b]
    return `(${alias}.complexity >= ${lo} AND ${alias}.complexity <= ${hi})`
  })
  return `AND (${clauses.join(' OR ')})`
}

export type Bucket = 'day' | 'week' | 'month'

/**
 * sql.ts `bucketExpr`: the labels the charts print, `2026-07-20`, `2026-W29`, `2026-07`. In UTC, where
 * enterprise takes the database session's zone: a bucket shouldn't move with the server's.
 */
function bucketExpr(col: string, bucket: Bucket): string {
  const ts = `((${col})::timestamptz AT TIME ZONE 'UTC')`
  if (bucket === 'day') return `to_char(date_trunc('day', ${ts}), 'YYYY-MM-DD')`
  if (bucket === 'month') return `to_char(date_trunc('month', ${ts}), 'YYYY-MM')`
  return `to_char(date_trunc('week', ${ts}), 'IYYY-"W"IW')`
}

/** store.ts `bucketAxis`: every bucket from `from` to `to`, both ends included, so empty periods show as gaps. */
async function bucketAxis(db: DB, from: Date | string, to: Date | string, bucket: Bucket): Promise<string[]> {
  const rows = await db.all<{ bucket: string }>(
    // Each day as UTC midnight, the zone bucketExpr reads it back in.
    `SELECT DISTINCT ${bucketExpr("(d::timestamp AT TIME ZONE 'UTC')", bucket)} AS bucket
       FROM (SELECT generate_series(($1::timestamptz AT TIME ZONE 'UTC')::date, ($2::timestamptz AT TIME ZONE 'UTC')::date,
                                    '1 day')::date AS d) days(d)
      ORDER BY bucket`,
    [new Date(from), new Date(to)],
  )
  return rows.map((r) => r.bucket)
}

/** store.ts `attributedPopulation`: `shippedPopulation` with its completion gate lifted. Change one, change both. */
function attributedPopulation(kind: ArtifactKind, alias: string): string {
  return `${alias}.kind = '${kind}'`
}

/**
 * The per-usage-row classifier the burn and the unconverted table share
 * (store.ts `usageArtifactExists`), as one pass rather than a correlated
 * EXISTS per row: `block_artifacts_resolved` evaluates its whole ranking on
 * every read (artifactList's note), so `res` reads it once. For each usage
 * row charged to an artifact of `kind` (of the sizes asked for, in a repo the
 * App reaches): `shipped` when any of them shipped. A usage row in no row
 * here reached no artifact of the kind.
 */
function usageFlagsCtes(kind: ArtifactKind, complexity: ComplexityBucket[] | undefined): string {
  return `res AS MATERIALIZED (
       SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1
     ),
     flags AS (
       SELECT bu.session_id, bu.usage_idx, bool_or(${shippedPopulation(kind, 'fa')}) AS shipped
         FROM block_usage bu
         JOIN res r ON r.session_id = bu.session_id AND r.block_idx = bu.block_idx
         JOIN artifacts fa ON fa.org_id = $1 AND fa.id = r.artifact_id
        WHERE bu.org_id = $1 AND ${attributedPopulation(kind, 'fa')} ${complexityWhere(complexity, 'fa', kind)}
          AND ${reachableRepo('fa')}
        GROUP BY bu.session_id, bu.usage_idx
     )`
}

/** Spend's window: when it was spent, the call's time or else its session's start (store.ts `burnRange`). */
function spendWindow(opts: { from?: Date | string; to?: Date | string }, p: Params): string {
  let sql = ''
  if (opts.from) sql += ` AND COALESCE(u.ts, s.started_at) >= ${p.bind(new Date(opts.from))}`
  if (opts.to) sql += ` AND COALESCE(u.ts, s.started_at) < ${p.bind(new Date(opts.to))}`
  return sql
}

/** A Jira issuetype's filter key: casefolded, separators dropped (itype.ts `itypeKeySql`, on `details`). */
function itypeKeySql(alias: string): string {
  return `regexp_replace(lower(${alias}.details->>'issuetype'), '[^a-z0-9]', '', 'g')`
}

/** itype.ts `canonItype`: the same key in TypeScript. Change one, change both. */
export function canonItype(raw: string | null | undefined): string {
  return raw ? raw.toLowerCase().replace(/[^a-z0-9]/g, '') : ''
}

const KNOWN_ITYPES: Record<string, string> = {
  epic: 'Epic',
  story: 'Story',
  task: 'Task',
  subtask: 'Subtask',
  bug: 'Bug',
  spike: 'Spike',
  improvement: 'Improvement',
  incident: 'Incident',
}

/** itype.ts `itypeLabel`: a known type's usual spelling, else the raw value as its project spells it. */
export function itypeLabel(key: string, raw?: string | null): string {
  return KNOWN_ITYPES[key] ?? (raw || key)
}

/**
 * itype.ts `parseItypes`: undefined is no filter; an empty array is a
 * selection of nothing, which must not widen back to everything.
 */
export function parseItypes(raw: string | undefined | null): string[] | undefined {
  if (raw == null || raw === '') return undefined
  return [...new Set(raw.split(',').map(canonItype).filter(Boolean))]
}

export type CostThroughputPoint = {
  bucket: string
  count: number
  spend: number
  costPerUnit: number | null
}

export type CostGroup = {
  key: string
  label: string
  count: number
  spend: number
  costPerUnit: number | null
}

export interface CostCurves {
  /**
   * Spend per bucket, dated when it was spent, three nested sums: all of the
   * scope's `spend`; `attributedSpend`, what reached an artifact of the kind;
   * `shippedSpend`, what reached one that shipped.
   */
  burn: Array<{ bucket: string; spend: number; attributedSpend: number; shippedSpend: number }>
  /** Artifacts of the kind shipped per bucket, dated when they shipped, with their lifetime session spend. */
  throughput: CostThroughputPoint[]
  /** Dimensional breakdown of shipped artifacts (highest cost per unit first) when `by` is requested. */
  breakdown: CostGroup[]
  /** Per-group bucketed cost series when `by` is requested. */
  series: Array<{ key: string; label: string; points: CostThroughputPoint[] }>
  /** The x-axis: every bucket of the window, or the data's own with none. */
  buckets: string[]
}

export interface CostKpisResult {
  pr: { current: CostPerArtifact; previous: CostPerArtifact | null }
  ticket: { current: CostPerArtifact; previous: CostPerArtifact | null }
}

/**
 * Both PR and ticket headline cost KPIs (`current` and `previous`) in a single
 * SQL pass, materializing `block_artifacts_resolved` once instead of 8 queries.
 */
export async function costKpis(
  db: DB,
  orgId: string,
  opts: { from?: Date | string; to?: Date | string; previousFrom?: Date | string; scope?: MetricScope } = {},
): Promise<CostKpisResult> {
  const scope = opts.scope ?? ORG_SCOPE
  const hasPrev = Boolean(opts.previousFrom && opts.from)
  const p = new Params(orgId)
  const span = { from: hasPrev ? opts.previousFrom : opts.from, to: opts.to }
  const winSql = completionWindow(span, p, 'a')
  const splitSql = hasPrev
    ? `CASE WHEN a.completed_at < ${p.bind(new Date(opts.from!))} THEN 'prev' ELSE 'cur' END`
    : `'cur'`
  const reachSql = artifactReach(scope, p, 'a', 'res')
  const popScope = scopeCostPopulation(scope, p, 'a', 'res')
  const paidFor = popScope === NO_CONSTRAINT ? '' : `AND ${popScope}`
  const scopedCost = scopeCostPredicate(scope, p, 'r')
  const rows = await db.all<{ kind: ArtifactKind; span: 'cur' | 'prev'; n: number; s: number; e: boolean }>(
    `WITH res AS MATERIALIZED (
       SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1
     ),
     pop AS MATERIALIZED (
       SELECT a.id, a.kind, ${splitSql} AS span
         FROM artifacts a
        WHERE a.org_id = $1
          AND ((a.kind = 'pr' AND a.completed_at IS NOT NULL
                AND EXISTS (SELECT 1 FROM session_artifacts spx WHERE spx.org_id = a.org_id AND spx.artifact_id = a.id)
                AND ${reachableRepo('a')})
               OR (a.kind = 'ticket' AND a.status = 'done' AND a.completed_at IS NOT NULL))
          ${winSql} AND ${reachSql} ${paidFor}
     ),
     counts AS (
       SELECT kind, span, COUNT(*)::int AS n FROM pop GROUP BY kind, span
     ),
     sums AS (
       SELECT kind, span, COALESCE(SUM(cost_usd), 0) AS s, COALESCE(bool_or(estimated), false) AS e
         FROM (
           SELECT DISTINCT pop.kind, pop.span, u.session_id, u.idx AS uidx, u.cost_usd, u.estimated
             FROM pop
             JOIN res r ON r.artifact_id = pop.id
             JOIN block_usage bu ON bu.org_id = $1 AND bu.session_id = r.session_id AND bu.block_idx = r.block_idx
             JOIN usage_facts u ON u.org_id = $1 AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
            WHERE ${scopedCost}
         ) dedup
        GROUP BY kind, span
     )
     SELECT c.kind, c.span, c.n, COALESCE(s.s, 0) AS s, COALESCE(s.e, false) AS e
       FROM counts c
       LEFT JOIN sums s ON s.kind = c.kind AND s.span = c.span`,
    p.values,
  )
  const pick = (kind: ArtifactKind, sp: 'cur' | 'prev'): CostPerArtifact => {
    const row = rows.find((r) => r.kind === kind && r.span === sp)
    if (!row || Number(row.n) === 0) return { count: 0, costPerUnit: null, estimated: false }
    const count = Number(row.n)
    return { count, costPerUnit: Number(row.s) / count, estimated: Boolean(row.e) }
  }
  return {
    pr: { current: pick('pr', 'cur'), previous: hasPrev ? pick('pr', 'prev') : null },
    ticket: { current: pick('ticket', 'cur'), previous: hasPrev ? pick('ticket', 'prev') : null },
  }
}

export async function costCurves(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  bucket: Bucket,
  opts: WindowOptions & { itypes?: string[]; by?: ShipGroupBy } = {},
): Promise<CostCurves> {
  const scope = opts.scope ?? ORG_SCOPE

  const pb = new Params(orgId)
  const spentBy = sessionInScope(scope, 's', 'k', pb) ?? NO_CONSTRAINT
  const burnRows = await db.all<{ bucket: string; spend: number; attributedSpend: number; shippedSpend: number }>(
    `WITH ${usageFlagsCtes(kind, opts.complexity)}
     SELECT ${bucketExpr('COALESCE(u.ts, s.started_at)', bucket)} AS bucket,
            COALESCE(SUM(u.cost_usd), 0) AS spend,
            COALESCE(SUM(CASE WHEN f.session_id IS NOT NULL THEN u.cost_usd ELSE 0 END), 0) AS "attributedSpend",
            COALESCE(SUM(CASE WHEN f.shipped THEN u.cost_usd ELSE 0 END), 0) AS "shippedSpend"
       FROM usage_facts u
       JOIN sessions s ON s.org_id = u.org_id AND s.session_id = u.session_id
       LEFT JOIN api_keys k ON k.org_id = s.org_id AND k.id = s.key_id
       LEFT JOIN flags f ON f.session_id = u.session_id AND f.usage_idx = u.idx
      WHERE u.org_id = $1 AND s.synthetic IS NULL AND COALESCE(u.ts, s.started_at) IS NOT NULL
            ${spendWindow(opts, pb)} AND ${spentBy}
      GROUP BY 1 ORDER BY 1`,
    pb.values,
  )

  const pt = new Params(orgId)
  const pop = shippedPopulation(kind, 'a')
  const contributed =
    kind === 'pr'
      ? 'AND EXISTS (SELECT 1 FROM session_artifacts spx WHERE spx.org_id = a.org_id AND spx.artifact_id = a.id)'
      : ''
  const reachSql = artifactReach(scope, pt, 'a', 'res')
  const popScope = scopeCostPopulation(scope, pt, 'a', 'res')
  const paidFor = popScope === NO_CONSTRAINT ? '' : `AND ${popScope}`
  const itypes = kind === 'ticket' ? opts.itypes : undefined
  const itypeSql = !itypes
    ? ''
    : itypes.length === 0
      ? 'AND 1 = 0'
      : `AND ${itypeKeySql('a')} = ANY(${pt.bind(itypes)}::text[])`

  const shippedItemsRows = await db.all<{
    id: string
    bucket: string
    repo: string | null
    complexity: number | null
    issueType: string | null
    issueKey: string
  }>(
    `WITH res AS MATERIALIZED (
       SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1
     )
     SELECT a.id, ${bucketExpr('a.completed_at', bucket)} AS bucket, a.repo, a.complexity,
            a.details->>'issuetype' AS "issueType", ${itypeKeySql('a')} AS "issueKey"
       FROM artifacts a
      WHERE a.org_id = $1 AND ${pop} ${completionWindow(opts, pt)} ${contributed}
            ${complexityWhere(opts.complexity, 'a', kind)} AND ${reachSql} ${paidFor} ${itypeSql}
            AND ${reachableRepo('a')}`,
    pt.values,
  )

  const artifactIds = shippedItemsRows.map((r) => r.id)
  const chargeRows = artifactIds.length
    ? await (() => {
        const pc = new Params(orgId)
        const idsParam = pc.bind(artifactIds)
        const costPred = scopeCostPredicate(scope, pc, 'ba')
        return db.all<{ artifactId: string; uid: string; cost: number }>(
          `SELECT DISTINCT ba.artifact_id AS "artifactId", (u.session_id || ':' || u.idx::text) AS uid, u.cost_usd AS cost
             FROM block_artifacts_resolved ba
             JOIN block_usage bu ON bu.org_id = ba.org_id AND bu.session_id = ba.session_id AND bu.block_idx = ba.block_idx
             JOIN usage_facts u ON u.org_id = bu.org_id AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
            WHERE ba.org_id = $1 AND ba.artifact_id = ANY(${idsParam}::text[]) AND ${costPred}`,
          pc.values,
        )
      })()
    : []

  const chargesByArtifact = new Map<string, Array<{ uid: string; cost: number }>>()
  for (const c of chargeRows) {
    const entry = { uid: c.uid, cost: Number(c.cost) }
    const list = chargesByArtifact.get(c.artifactId)
    if (list) list.push(entry)
    else chargesByArtifact.set(c.artifactId, [entry])
  }

  const dedupCost = (ids: readonly string[]): number => {
    const seen = new Map<string, number>()
    for (const id of ids) {
      for (const c of chargesByArtifact.get(id) ?? []) {
        if (!seen.has(c.uid)) seen.set(c.uid, c.cost)
      }
    }
    let total = 0
    for (const v of seen.values()) total += v
    return total
  }

  const burn = burnRows.map((r) => ({
    bucket: r.bucket,
    spend: Number(r.spend),
    attributedSpend: Number(r.attributedSpend),
    shippedSpend: Number(r.shippedSpend),
  }))

  const set = new Set<string>()
  if (opts.from && opts.to) (await bucketAxis(db, opts.from, opts.to, bucket)).forEach((b) => set.add(b))
  burn.forEach((r) => set.add(r.bucket))
  shippedItemsRows.forEach((r) => set.add(r.bucket))
  const buckets = [...set].sort()

  const buildPoints = (items: typeof shippedItemsRows): CostThroughputPoint[] => {
    const byB = new Map<string, string[]>()
    for (const r of items) {
      const list = byB.get(r.bucket)
      if (list) list.push(r.id)
      else byB.set(r.bucket, [r.id])
    }
    return buckets.map((b) => {
      const ids = byB.get(b) ?? []
      const count = ids.length
      const spend = count > 0 ? dedupCost(ids) : 0
      return { bucket: b, count, spend, costPerUnit: count > 0 ? spend / count : null }
    })
  }

  // Keep `throughput` emitting non-empty buckets where items shipped (plus full series alignment via `buckets`).
  const allPoints = buildPoints(shippedItemsRows)
  const throughput = allPoints.filter((p) => p.count > 0)

  const breakdown: CostGroup[] = []
  const series: CostCurves['series'] = []
  const by = opts.by && (opts.by === 'type' ? kind === 'ticket' : kind === 'pr') ? opts.by : undefined
  if (by) {
    const groups = new Map<string, { label: string; rows: typeof shippedItemsRows }>()
    for (const r of shippedItemsRows) {
      const g =
        by === 'repo'
          ? { key: r.repo ?? 'none', label: r.repo ?? 'none' }
          : by === 'size'
            ? (() => {
                const k = sizeOf(r.complexity == null ? null : Number(r.complexity))
                return { key: k, label: k }
              })()
            : { key: r.issueKey || 'none', label: r.issueKey ? itypeLabel(r.issueKey, r.issueType) : 'none' }
      const entry = groups.get(g.key)
      if (entry) entry.rows.push(r)
      else groups.set(g.key, { label: g.label, rows: [r] })
    }
    for (const [key, g] of groups) {
      const ids = g.rows.map((r) => r.id)
      const count = ids.length
      const spend = count > 0 ? dedupCost(ids) : 0
      breakdown.push({ key, label: g.label, count, spend, costPerUnit: count > 0 ? spend / count : null })
      series.push({ key, label: g.label, points: buildPoints(g.rows) })
    }
    breakdown.sort((a, b) => (b.costPerUnit ?? -1) - (a.costPerUnit ?? -1) || a.key.localeCompare(b.key))
    const order = new Map(breakdown.map((g, i) => [g.key, i]))
    series.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0))
  }

  return { burn, throughput, breakdown, series, buckets }
}

export interface UnconvertedRow {
  id: string
  ident: string | null
  externalId: string | null
  repo: string | null
  title: string | null
  status: string | null
  /** Cancelled: money that will never convert, apart from work still in flight. */
  wontDo: boolean
  spend: number
  sessions: number
  /** When its latest unconverted spend was. */
  lastTs: string | null
}

/**
 * store.ts `unconvertedDetail`: the burn's pale band, by artifact -- the
 * still-open (or won't-do) artifacts of the kind that took the window's
 * unconverted spend, with how many sessions and how recently. A dollar is
 * here exactly when the burn drew it pale: the same window, the same scope
 * and the same classifier, negated.
 *
 * Rows don't partition the band: a block charged to a story and its open
 * subtask counts under both, as the section's other per-item figures do, so
 * the rows can add up to more than the band, and the page headlines the
 * band's own total (the burn's). `limit` caps the page, most spend first;
 * `totalRows` and `totalSpend` cover every row, for "Show all".
 */
export async function unconvertedDetail(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: WindowOptions & { limit?: number } = {},
): Promise<{ rows: UnconvertedRow[]; totalRows: number; totalSpend: number }> {
  const scope = opts.scope ?? ORG_SCOPE
  const p = new Params(orgId)
  const spentBy = sessionInScope(scope, 's', 'k', p) ?? NO_CONSTRAINT
  const limit = opts.limit && opts.limit > 0 ? `LIMIT ${Math.floor(opts.limit)}` : ''
  const rows = await db.all<{
    id: string
    ident: string | null
    externalId: string | null
    repo: string | null
    title: string | null
    status: string | null
    spend: number
    sessions: number
    lastTs: Date | null
    totalRows: number
    totalSpend: number
  }>(
    `WITH ${usageFlagsCtes(kind, opts.complexity)},
     pale AS (
       SELECT u.session_id, u.idx, u.cost_usd, COALESCE(u.ts, s.started_at) AS ts
         FROM usage_facts u
         JOIN sessions s ON s.org_id = u.org_id AND s.session_id = u.session_id
         LEFT JOIN api_keys k ON k.org_id = s.org_id AND k.id = s.key_id
         JOIN flags f ON f.session_id = u.session_id AND f.usage_idx = u.idx AND NOT f.shipped
        WHERE u.org_id = $1 AND s.synthetic IS NULL AND COALESCE(u.ts, s.started_at) IS NOT NULL
              ${spendWindow(opts, p)} AND ${spentBy}
     ),
     x AS (
       SELECT DISTINCT r.artifact_id, pl.session_id, pl.idx, pl.cost_usd, pl.ts
         FROM pale pl
         JOIN block_usage bu ON bu.org_id = $1 AND bu.session_id = pl.session_id AND bu.usage_idx = pl.idx
         JOIN res r ON r.session_id = bu.session_id AND r.block_idx = bu.block_idx
     )
     SELECT a.id, a.ident, a.external_id AS "externalId", a.repo, a.title, a.status,
            SUM(x.cost_usd) AS spend,
            COUNT(DISTINCT x.session_id)::int AS sessions,
            MAX(x.ts) AS "lastTs",
            COUNT(*) OVER ()::int AS "totalRows",
            SUM(SUM(x.cost_usd)) OVER () AS "totalSpend"
       FROM x
       JOIN artifacts a ON a.org_id = $1 AND a.id = x.artifact_id
      WHERE ${attributedPopulation(kind, 'a')} ${complexityWhere(opts.complexity, 'a', kind)} AND ${reachableRepo('a')}
      GROUP BY a.id, a.ident, a.external_id, a.repo, a.title, a.status
      ORDER BY spend DESC, a.id
      ${limit}`,
    p.values,
  )
  return {
    rows: rows.map((r) => ({
      id: r.id,
      ident: r.ident,
      externalId: r.externalId,
      repo: r.repo,
      title: r.title,
      status: r.status,
      wontDo: r.status === 'wont_do',
      spend: Number(r.spend),
      sessions: Number(r.sessions),
      lastTs: r.lastTs ? new Date(r.lastTs).toISOString() : null,
    })),
    totalRows: Number(rows[0]?.totalRows ?? 0),
    totalSpend: Number(rows[0]?.totalSpend ?? 0),
  }
}

export interface CostArtifactItem {
  id: string
  ident: string | null
  externalId: string | null
  repo: string | null
  title: string | null
  status: string | null
  wontDo: boolean
  complexity: number | null
  issueType: string | null
  spend: number
  sessions: number
  lastTs: string | null
}

/**
 * Shipped or open/unmerged artifacts sorted by session spend descending, for
 * the Cost tab's unified items-by-spend table.
 */
export async function costArtifactItems(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: WindowOptions & { status?: 'shipped' | 'unmerged'; limit?: number } = {},
): Promise<{ rows: CostArtifactItem[]; totalRows: number; totalSpend: number }> {
  const mode = opts.status ?? 'shipped'
  const scope = opts.scope ?? ORG_SCOPE
  const limit = opts.limit && opts.limit > 0 ? `LIMIT ${Math.floor(opts.limit)}` : ''

  if (mode === 'unmerged') {
    const p = new Params(orgId)
    const spentBy = sessionInScope(scope, 's', 'k', p) ?? NO_CONSTRAINT
    const itypes = kind === 'ticket' ? opts.itypes : undefined
    const itypeSql = !itypes
      ? ''
      : itypes.length === 0
        ? 'AND 1 = 0'
        : `AND ${itypeKeySql('a')} = ANY(${p.bind(itypes)}::text[])`
    const rows = await db.all<{
      id: string
      ident: string | null
      externalId: string | null
      repo: string | null
      title: string | null
      status: string | null
      complexity: number | null
      issueType: string | null
      spend: number
      sessions: number
      lastTs: Date | null
      totalRows: number
      totalSpend: number
    }>(
      `WITH ${usageFlagsCtes(kind, opts.complexity)},
       pale AS (
         SELECT u.session_id, u.idx, u.cost_usd, COALESCE(u.ts, s.started_at) AS ts
           FROM usage_facts u
           JOIN sessions s ON s.org_id = u.org_id AND s.session_id = u.session_id
           LEFT JOIN api_keys k ON k.org_id = s.org_id AND k.id = s.key_id
           JOIN flags f ON f.session_id = u.session_id AND f.usage_idx = u.idx AND NOT f.shipped
          WHERE u.org_id = $1 AND s.synthetic IS NULL AND COALESCE(u.ts, s.started_at) IS NOT NULL
                ${spendWindow(opts, p)} AND ${spentBy}
       ),
       x AS (
         SELECT DISTINCT r.artifact_id, pl.session_id, pl.idx, pl.cost_usd, pl.ts
           FROM pale pl
           JOIN block_usage bu ON bu.org_id = $1 AND bu.session_id = pl.session_id AND bu.usage_idx = pl.idx
           JOIN res r ON r.session_id = bu.session_id AND r.block_idx = bu.block_idx
       )
       SELECT a.id, a.ident, a.external_id AS "externalId", a.repo, a.title, a.status,
              a.complexity, a.details->>'issuetype' AS "issueType",
              SUM(x.cost_usd) AS spend,
              COUNT(DISTINCT x.session_id)::int AS sessions,
              MAX(x.ts) AS "lastTs",
              COUNT(*) OVER ()::int AS "totalRows",
              SUM(SUM(x.cost_usd)) OVER () AS "totalSpend"
         FROM x
         JOIN artifacts a ON a.org_id = $1 AND a.id = x.artifact_id
        WHERE ${attributedPopulation(kind, 'a')} ${complexityWhere(opts.complexity, 'a', kind)} ${itypeSql}
              AND ${reachableRepo('a')}
        GROUP BY a.id, a.ident, a.external_id, a.repo, a.title, a.status, a.complexity, a.details
        ORDER BY spend DESC, a.id
        ${limit}`,
      p.values,
    )
    return {
      rows: rows.map((r) => ({
        id: r.id,
        ident: r.ident,
        externalId: r.externalId,
        repo: r.repo,
        title: r.title,
        status: r.status,
        wontDo: r.status === 'wont_do',
        complexity: r.complexity == null ? null : Number(r.complexity),
        issueType: r.issueType,
        spend: Number(r.spend),
        sessions: Number(r.sessions),
        lastTs: r.lastTs ? new Date(r.lastTs).toISOString() : null,
      })),
      totalRows: Number(rows[0]?.totalRows ?? 0),
      totalSpend: Number(rows[0]?.totalSpend ?? 0),
    }
  }

  const p = new Params(orgId)
  const pop = shippedPopulation(kind, 'a')
  const contributed =
    kind === 'pr'
      ? 'AND EXISTS (SELECT 1 FROM session_artifacts spx WHERE spx.org_id = a.org_id AND spx.artifact_id = a.id)'
      : ''
  const reachSql = artifactReach(scope, p, 'a', 'res')
  const popScope = scopeCostPopulation(scope, p, 'a', 'res')
  const paidFor = popScope === NO_CONSTRAINT ? '' : `AND ${popScope}`
  const itypes = kind === 'ticket' ? opts.itypes : undefined
  const itypeSql = !itypes
    ? ''
    : itypes.length === 0
      ? 'AND 1 = 0'
      : `AND ${itypeKeySql('a')} = ANY(${p.bind(itypes)}::text[])`
  const scopedCost = scopeCostPredicate(scope, p, 'r')
  const rows = await db.all<{
    id: string
    ident: string | null
    externalId: string | null
    repo: string | null
    title: string | null
    status: string | null
    complexity: number | null
    issueType: string | null
    completedAt: Date | null
    spend: number
    sessions: number
    totalRows: number
    totalSpend: number
  }>(
    `WITH res AS MATERIALIZED (
       SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1
     ),
     pop AS MATERIALIZED (
       SELECT a.id, a.ident, a.external_id AS "externalId", a.repo, a.title, a.status,
              a.complexity, a.details->>'issuetype' AS "issueType", a.completed_at AS "completedAt"
         FROM artifacts a
        WHERE a.org_id = $1 AND ${pop} ${completionWindow(opts, p)} ${contributed}
              ${complexityWhere(opts.complexity, 'a', kind)} ${itypeSql} AND ${reachSql} ${paidFor}
              AND ${reachableRepo('a')}
     ),
     dedup AS (
       SELECT DISTINCT pop.id, u.session_id, u.idx, u.cost_usd
         FROM pop
         LEFT JOIN res r ON r.artifact_id = pop.id AND ${scopedCost}
         LEFT JOIN block_usage bu ON bu.org_id = $1 AND bu.session_id = r.session_id AND bu.block_idx = r.block_idx
         LEFT JOIN usage_facts u ON u.org_id = $1 AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
     ),
     sess AS (
       SELECT pop.id, COUNT(DISTINCT sid)::int AS sessions
         FROM pop
         LEFT JOIN (
           SELECT artifact_id, session_id AS sid FROM session_artifacts WHERE org_id = $1
           UNION
           SELECT artifact_id, session_id AS sid FROM res
         ) l ON l.artifact_id = pop.id
        GROUP BY pop.id
     ),
     agg AS (
       SELECT pop.id, pop.ident, pop."externalId", pop.repo, pop.title, pop.status,
              pop.complexity, pop."issueType", pop."completedAt",
              COALESCE(SUM(dedup.cost_usd), 0) AS spend,
              COALESCE(sess.sessions, 0) AS sessions
         FROM pop
         LEFT JOIN dedup ON dedup.id = pop.id
         LEFT JOIN sess ON sess.id = pop.id
        GROUP BY pop.id, pop.ident, pop."externalId", pop.repo, pop.title, pop.status,
                 pop.complexity, pop."issueType", pop."completedAt", sess.sessions
     )
     SELECT agg.*,
            COUNT(*) OVER ()::int AS "totalRows",
            COALESCE(SUM(agg.spend) OVER (), 0) AS "totalSpend"
       FROM agg
      ORDER BY agg.spend DESC, agg."completedAt" DESC NULLS LAST, agg.id
      ${limit}`,
    p.values,
  )
  return {
    rows: rows.map((r) => ({
      id: r.id,
      ident: r.ident,
      externalId: r.externalId,
      repo: r.repo,
      title: r.title,
      status: r.status,
      wontDo: r.status === 'wont_do',
      complexity: r.complexity == null ? null : Number(r.complexity),
      issueType: r.issueType,
      spend: Number(r.spend),
      sessions: Number(r.sessions),
      lastTs: r.completedAt ? new Date(r.completedAt).toISOString() : null,
    })),
    totalRows: Number(rows[0]?.totalRows ?? 0),
    totalSpend: Number(rows[0]?.totalSpend ?? 0),
  }
}

/**
 * store.ts `ticketItypes`: the Jira issue types the throughput's Type filter
 * offers, from the population it counts over the same window and scope, so
 * every option has rows behind it. The producers' spellings fold into one key.
 */
export async function ticketItypes(
  db: DB,
  orgId: string,
  opts: WindowOptions = {},
): Promise<Array<{ key: string; label: string; count: number }>> {
  const scope = opts.scope ?? ORG_SCOPE
  const p = new Params(orgId)
  const popScope = scopeCostPopulation(scope, p)
  const paidFor = popScope === NO_CONSTRAINT ? '' : `AND ${popScope}`
  const rows = await db.all<{ key: string; label: string | null; count: number }>(
    `SELECT ${itypeKeySql('a')} AS key, MIN(a.details->>'issuetype') AS label, COUNT(*)::int AS count
       FROM artifacts a
      WHERE a.org_id = $1 AND ${shippedPopulation('ticket', 'a')} ${completionWindow(opts, p)}
            AND ${artifactReach(scope, p)} ${paidFor}
            AND ${itypeKeySql('a')} <> ''
      GROUP BY 1 ORDER BY 3 DESC, 1`,
    p.values,
  )
  return rows.map((r) => ({ key: r.key, label: itypeLabel(r.key, r.label), count: Number(r.count) }))
}

// ---------------------------------------------------------------------------
// Time to ship (docs/internal/metrics.md §5). Enterprise serves a demo mock here
// (apps/server/src/mock/time-to-ship.ts, its V2), so the response's shape
// and its aggregation (`median`, the trend, the breakdown, fastest first)
// are the mock's, and the durations are this port's own: from the first
// spend that reached an item to its merge or close.
// ---------------------------------------------------------------------------

/** What the breakdown splits by: a PR's repo or size, a ticket's Jira type. */
export type ShipGroupBy = 'repo' | 'size' | 'type'

/** A median time to ship, in hours (null with nothing shipped), over `count` items. */
export interface ShipStat {
  hours: number | null
  count: number
}

export interface ShipPoint {
  bucket: string
  count: number
  hours: number | null
}

export interface ShipGroup {
  /** A repo, a size bucket (or `none`), a Jira type's key (or `none`). */
  key: string
  label: string
  hours: number | null
  count: number
}

export interface TimeToShip {
  kpi: { current: ShipStat; previous: ShipStat | null }
  /** Per bucket of the axis, dated when each item shipped. */
  points: ShipPoint[]
  buckets: string[]
  /** Fastest first; empty without `by`. */
  breakdown: ShipGroup[]
  /** One line per group, in the breakdown's order. */
  series: Array<{ key: string; label: string; points: ShipPoint[] }>
  /** Tickets: the Jira types of what shipped in the window, before the Type filter. */
  itypeOptions: Array<{ key: string; label: string; count: number }>
}

export interface ShippedItem {
  id: string
  kind: ArtifactKind
  ident: string | null
  repo: string | null
  title: string | null
  externalId: string | null
  issueType: string | null
  complexity: number | null
  /** Its creation or its first AI work, whichever came first (`shipRows`). */
  startedAt: string
  completedAt: string
  hours: number
}

interface ShipOptions extends WindowOptions {
  /** The start of the span before `from` (which ends at `from`), for the headline's change. */
  previousFrom?: Date | string
  /** Tickets: Jira type keys. Undefined is every type; an empty list is none. */
  itypes?: string[]
  by?: ShipGroupBy
}

interface ShipRow extends ShippedItem {
  issueKey: string
  bucket: string | null
}

/** The mock's `median`: the middle value, or the mean of the middle two. */
function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = xs.slice().sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

/** A PR's size bucket by its changed lines (`COMPLEXITY_RANGES`), or `none`. */
function sizeOf(complexity: number | null): string {
  if (complexity == null) return 'none'
  for (const [key, [lo, hi]] of Object.entries(COMPLEXITY_RANGES)) {
    if (complexity >= lo && complexity <= hi) return key
  }
  return 'none'
}

/**
 * Every item of the kind shipped in the window, with when work on it began.
 * The population is cost per artifact's shipped one (a merged PR a session
 * is linked to, a done ticket; in a repo the App reaches; of the sizes asked
 * for), narrowed to what the scope's sessions touched (`artifactReach`).
 * Under a scope an item still keeps its whole time: its clock starts at the
 * first spend anyone put into it.
 *
 * The clock starts at the item's creation (a PR's opening, a ticket's filing)
 * or at its first AI work, whichever came first. Its first AI work is the
 * earliest usage row charged to it, or, when nothing was charged to it, the
 * start of the earliest session linked to it. So a ticket's time includes its
 * wait in the backlog, and a PR a session only reviewed runs from its opening.
 * An item no session reached before it shipped is left out: AI work didn't
 * help ship it. Synthetic sessions count for neither.
 */
async function shipRows(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: ShipOptions,
  bucket?: Bucket,
): Promise<ShipRow[]> {
  const scope = opts.scope ?? ORG_SCOPE
  const p = new Params(orgId)
  const contributed =
    kind === 'pr'
      ? 'AND EXISTS (SELECT 1 FROM session_artifacts spx WHERE spx.org_id = a.org_id AND spx.artifact_id = a.id)'
      : ''
  const span = { from: opts.previousFrom && opts.from ? opts.previousFrom : opts.from, to: opts.to }
  const rows = await db.all<
    Omit<ShipRow, 'startedAt' | 'completedAt' | 'hours' | 'complexity'> & {
      startedAt: Date
      completedAt: Date
      hours: number
      complexity: number | null
    }
  >(
    `WITH res AS MATERIALIZED (
       SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1
     ),
     pop AS MATERIALIZED (
       SELECT a.id, a.kind, a.ident, a.repo, a.title, a.external_id, a.details->>'issuetype' AS issue_type,
              ${itypeKeySql('a')} AS issue_key, a.complexity, a.created_at, a.completed_at
         FROM artifacts a
        WHERE a.org_id = $1 AND ${shippedPopulation(kind, 'a')} ${completionWindow(span, p)} ${contributed}
              ${complexityWhere(opts.complexity, 'a', kind)} AND ${artifactReach(scope, p, 'a', 'res')}
              AND ${reachableRepo('a')}
     ),
     charged AS (
       SELECT r.artifact_id, MIN(COALESCE(u.ts, s.started_at)) AS first_at
         FROM pop
         JOIN res r ON r.artifact_id = pop.id
         JOIN block_usage bu ON bu.org_id = $1 AND bu.session_id = r.session_id AND bu.block_idx = r.block_idx
         JOIN usage_facts u ON u.org_id = $1 AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
         JOIN sessions s ON s.org_id = $1 AND s.session_id = u.session_id
        WHERE s.synthetic IS NULL
        GROUP BY r.artifact_id
     ),
     linked AS (
       SELECT sa.artifact_id, MIN(s.started_at) AS first_at
         FROM pop
         JOIN session_artifacts sa ON sa.org_id = $1 AND sa.artifact_id = pop.id
         JOIN sessions s ON s.org_id = $1 AND s.session_id = sa.session_id
        WHERE s.synthetic IS NULL
        GROUP BY sa.artifact_id
     ),
     timed AS (
       SELECT pop.*, COALESCE(c.first_at, l.first_at) AS ai_at
         FROM pop
         LEFT JOIN charged c ON c.artifact_id = pop.id
         LEFT JOIN linked l ON l.artifact_id = pop.id
     ),
     clocked AS (
       -- LEAST skips a NULL: an item with no recorded creation starts at its first AI work.
       SELECT timed.*, LEAST(created_at, ai_at) AS started_at FROM timed WHERE ai_at < completed_at
     )
     SELECT id, kind, ident, repo, title, external_id AS "externalId", issue_type AS "issueType",
            issue_key AS "issueKey", complexity, started_at AS "startedAt", completed_at AS "completedAt",
            EXTRACT(EPOCH FROM (completed_at - started_at)) / 3600.0 AS hours,
            ${bucket ? bucketExpr('completed_at', bucket) : 'NULL'} AS bucket
       FROM clocked`,
    p.values,
  )
  return rows.map((r) => ({
    ...r,
    complexity: r.complexity == null ? null : Number(r.complexity),
    startedAt: new Date(r.startedAt).toISOString(),
    completedAt: new Date(r.completedAt).toISOString(),
    hours: Number(r.hours),
  }))
}

/** The Type filter, after the options are read off the unfiltered rows. */
function byItypes(rows: ShipRow[], kind: ArtifactKind, itypes: string[] | undefined): ShipRow[] {
  if (kind !== 'ticket' || !itypes) return rows
  const keep = new Set(itypes)
  return rows.filter((r) => keep.has(r.issueKey))
}

function shipStat(rows: ShipRow[]): ShipStat {
  return { hours: median(rows.map((r) => r.hours)), count: rows.length }
}

/** The rows in the window proper, and those in the span before it (null when there is none). */
function splitSpans(rows: ShipRow[], opts: ShipOptions): { current: ShipRow[]; previous: ShipRow[] | null } {
  if (!opts.previousFrom || !opts.from) return { current: rows, previous: null }
  const from = new Date(opts.from).getTime()
  return {
    current: rows.filter((r) => Date.parse(r.completedAt) >= from),
    previous: rows.filter((r) => Date.parse(r.completedAt) < from),
  }
}

/** The mock's `trendV2`: per bucket of the axis, how many shipped and their median. */
function trend(rows: ShipRow[], buckets: string[]): ShipPoint[] {
  const byBucket = new Map<string, number[]>()
  for (const r of rows) {
    if (!r.bucket) continue
    const list = byBucket.get(r.bucket)
    if (list) list.push(r.hours)
    else byBucket.set(r.bucket, [r.hours])
  }
  return buckets.map((b) => {
    const xs = byBucket.get(b) ?? []
    return { bucket: b, count: xs.length, hours: median(xs) }
  })
}

function groupOf(r: ShipRow, by: ShipGroupBy): { key: string; label: string } {
  if (by === 'repo') return { key: r.repo ?? 'none', label: r.repo ?? 'none' }
  if (by === 'size') {
    const key = sizeOf(r.complexity)
    return { key, label: key }
  }
  const key = r.issueKey || 'none'
  return { key, label: key === 'none' ? 'none' : itypeLabel(key, r.issueType) }
}

/**
 * Time to ship for one kind: the headline (and its change against the span
 * before), the trend, and with `by` the breakdown and a line per group.
 * The size filter applies to PRs, the Type filter to tickets, and both to
 * every series here (unlike cost per artifact's Type filter, which narrows
 * only its throughput: there is no shared money to count twice).
 */
export async function timeToShip(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  bucket: Bucket,
  opts: ShipOptions = {},
): Promise<TimeToShip> {
  const all = await shipRows(db, orgId, kind, opts, bucket)
  const spans = splitSpans(all, opts)

  const counts = new Map<string, { raw: string | null; count: number }>()
  if (kind === 'ticket') {
    for (const r of spans.current) {
      if (!r.issueKey) continue
      const c = counts.get(r.issueKey)
      if (c) c.count++
      else counts.set(r.issueKey, { raw: r.issueType, count: 1 })
    }
  }
  const itypeOptions = [...counts.entries()]
    .map(([key, c]) => ({ key, label: itypeLabel(key, c.raw), count: c.count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))

  const current = byItypes(spans.current, kind, opts.itypes)
  const previous = spans.previous ? byItypes(spans.previous, kind, opts.itypes) : null

  const set = new Set<string>()
  if (opts.from && opts.to) (await bucketAxis(db, opts.from, opts.to, bucket)).forEach((b) => set.add(b))
  current.forEach((r) => r.bucket && set.add(r.bucket))
  const buckets = [...set].sort()

  const breakdown: ShipGroup[] = []
  const series: TimeToShip['series'] = []
  const by = opts.by && (opts.by === 'type' ? kind === 'ticket' : kind === 'pr') ? opts.by : undefined
  if (by) {
    const groups = new Map<string, { label: string; rows: ShipRow[] }>()
    for (const r of current) {
      const g = groupOf(r, by)
      const entry = groups.get(g.key)
      if (entry) entry.rows.push(r)
      else groups.set(g.key, { label: g.label, rows: [r] })
    }
    for (const [key, g] of groups) {
      breakdown.push({ key, label: g.label, ...shipStat(g.rows) })
      series.push({ key, label: g.label, points: trend(g.rows, buckets) })
    }
    breakdown.sort((a, b) => (a.hours ?? Infinity) - (b.hours ?? Infinity) || a.key.localeCompare(b.key))
    const order = new Map(breakdown.map((g, i) => [g.key, i]))
    series.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0))
  }

  return {
    kpi: { current: shipStat(current), previous: previous ? shipStat(previous) : null },
    points: trend(current, buckets),
    buckets,
    breakdown,
    series,
    itypeOptions,
  }
}

/** The headline alone: the tile's figure when the Time to ship panels aren't open. */
export async function timeToShipKpi(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: ShipOptions = {},
): Promise<TimeToShip['kpi']> {
  const spans = splitSpans(await shipRows(db, orgId, kind, opts), opts)
  const current = byItypes(spans.current, kind, opts.itypes)
  const previous = spans.previous ? byItypes(spans.previous, kind, opts.itypes) : null
  return { current: shipStat(current), previous: previous ? shipStat(previous) : null }
}

/** Both PR and ticket Time to Ship headline KPIs in one SQL pass (one `block_artifacts_resolved` materialization). */
export async function timeToShipBothKpis(
  db: DB,
  orgId: string,
  opts: ShipOptions = {},
): Promise<{ pr: TimeToShip['kpi']; ticket: TimeToShip['kpi'] }> {
  const scope = opts.scope ?? ORG_SCOPE
  const p = new Params(orgId)
  const span = { from: opts.previousFrom && opts.from ? opts.previousFrom : opts.from, to: opts.to }
  const rows = await db.all<{ kind: ArtifactKind; completedAt: Date; hours: number }>(
    `WITH res AS MATERIALIZED (
       SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1
     ),
     pop AS MATERIALIZED (
       SELECT a.id, a.kind, a.created_at, a.completed_at
         FROM artifacts a
        WHERE a.org_id = $1
          AND ((a.kind = 'pr' AND a.completed_at IS NOT NULL
                AND EXISTS (SELECT 1 FROM session_artifacts spx WHERE spx.org_id = a.org_id AND spx.artifact_id = a.id)
                AND ${reachableRepo('a')})
               OR (a.kind = 'ticket' AND a.status = 'done' AND a.completed_at IS NOT NULL))
          ${completionWindow(span, p, 'a')} AND ${artifactReach(scope, p, 'a', 'res')}
     ),
     charged AS (
       SELECT r.artifact_id, MIN(COALESCE(u.ts, s.started_at)) AS first_at
         FROM pop
         JOIN res r ON r.artifact_id = pop.id
         JOIN block_usage bu ON bu.org_id = $1 AND bu.session_id = r.session_id AND bu.block_idx = r.block_idx
         JOIN usage_facts u ON u.org_id = $1 AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
         JOIN sessions s ON s.org_id = $1 AND s.session_id = u.session_id
        WHERE s.synthetic IS NULL
        GROUP BY r.artifact_id
     ),
     linked AS (
       SELECT sa.artifact_id, MIN(s.started_at) AS first_at
         FROM pop
         JOIN session_artifacts sa ON sa.org_id = $1 AND sa.artifact_id = pop.id
         JOIN sessions s ON s.org_id = $1 AND s.session_id = sa.session_id
        WHERE s.synthetic IS NULL
        GROUP BY sa.artifact_id
     ),
     timed AS (
       SELECT pop.*, COALESCE(c.first_at, l.first_at) AS ai_at
         FROM pop
         LEFT JOIN charged c ON c.artifact_id = pop.id
         LEFT JOIN linked l ON l.artifact_id = pop.id
     ),
     clocked AS (
       SELECT timed.*, LEAST(created_at, ai_at) AS started_at FROM timed WHERE ai_at < completed_at
     )
     SELECT kind, completed_at AS "completedAt",
            EXTRACT(EPOCH FROM (completed_at - started_at)) / 3600.0 AS hours
       FROM clocked`,
    p.values,
  )
  const mapped = rows.map((r) => ({
    kind: r.kind,
    completedAt: new Date(r.completedAt).toISOString(),
    hours: Number(r.hours),
  }))
  const statFor = (kind: ArtifactKind): TimeToShip['kpi'] => {
    const sub = mapped.filter((r) => r.kind === kind)
    if (!opts.previousFrom || !opts.from) {
      return { current: { hours: median(sub.map((r) => r.hours)), count: sub.length }, previous: null }
    }
    const cut = new Date(opts.from).getTime()
    const cur = sub.filter((r) => Date.parse(r.completedAt) >= cut)
    const prev = sub.filter((r) => Date.parse(r.completedAt) < cut)
    return {
      current: { hours: median(cur.map((r) => r.hours)), count: cur.length },
      previous: { hours: median(prev.map((r) => r.hours)), count: prev.length },
    }
  }
  return { pr: statFor('pr'), ticket: statFor('ticket') }
}

/**
 * The shipped items behind the numbers (the mock's `artifacts`): newest
 * first as there, or slowest first (`sort: 'time'`); `limit` caps the page,
 * `totalRows` counts them all.
 */
export async function shippedItems(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: ShipOptions & { sort?: 'shipped' | 'time'; limit?: number } = {},
): Promise<{ rows: ShippedItem[]; totalRows: number }> {
  const { previousFrom: _ignored, ...window } = opts
  const rows = byItypes(await shipRows(db, orgId, kind, window), kind, opts.itypes)
  rows.sort((a, b) =>
    opts.sort === 'time'
      ? b.hours - a.hours || a.id.localeCompare(b.id)
      : b.completedAt.localeCompare(a.completedAt) || a.id.localeCompare(b.id),
  )
  const page = opts.limit && opts.limit > 0 ? rows.slice(0, Math.floor(opts.limit)) : rows
  return {
    rows: page.map(({ issueKey: _k, bucket: _b, ...item }) => item),
    totalRows: rows.length,
  }
}
