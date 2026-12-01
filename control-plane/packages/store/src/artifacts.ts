/**
 * PRs and tickets, and what they cost (docs/artifacts.md §8).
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
 *   (`github_repos`): docs/artifacts.md §2 drops them.
 * - **Scopes below the organization are a team's sessions or a person's**
 *   (docs/metrics.md §3): enterprise's team and user axes, both reached
 *   through the session that spent -- its key's person (`sessions.key_id` ->
 *   `api_keys.user_id`), and that person's team when it started
 *   (`sessionTeamSql`). There are no repo filters. See `MetricScope`.
 * - **The list shows whole costs.** Under a scope, each row also carries the
 *   scope's share, which is what the headline counts (docs/metrics.md §3).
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
 * One departure from enterprise, on both axes (docs/metrics.md §3): there, a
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
   * A PR's: the sessions linked to it. A ticket's: the sessions with blocks
   * charged anywhere in its subtree. Never sliced to a scope.
   */
  sessions: number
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
}

/** Postgres placeholders, numbered as they are bound; `$1` is always the organization. */
class Params {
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
function scopeCostPopulation(scope: MetricScope, p: Params, artifactAlias = 'a'): string {
  const spender = spenderPredicate(scope, 'bap', p)
  if (!spender) return NO_CONSTRAINT
  return `EXISTS (SELECT 1 FROM block_artifacts_resolved bap
                   WHERE bap.org_id = ${artifactAlias}.org_id AND bap.artifact_id = ${artifactAlias}.id AND ${spender})`
}

/**
 * Which artifact rows a scope sees: enterprise's `scopePredicate().artifact`
 * on its team and user axes ("contributed-to": a session of theirs acted on it), with
 * the charge arm back. Enterprise dropped that arm once every charge also
 * wrote a link; here a ticket's charges come from its PRs through the view
 * and write none, so a scope's money on a ticket is reached only this way.
 */
function artifactReach(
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
 * The PRs the organization's GitHub App reaches. A PR in any other repo
 * (open source, a personal repo, another organization's) is dropped
 * (docs/artifacts.md §2).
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
  const range2 = (p: Params) =>
    `${completionWindow(opts, p)} AND ${artifactReach(scope, p)} ${contributed} AND ${reachableRepo('a')}`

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
  parentId: string | null
  complexity: number | null
  complexityBasis: string | null
  sessions: number
  costUsd: number | null
  costEstimated: boolean | null
  shareUsd: number | null
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

/**
 * The Artifacts tab's rows (store.ts `artifactList`): the PRs, or the ticket
 * tree, with each row's sessions and cost.
 *
 * A row's cost is the distinct usage rows of the blocks charged to it -- to
 * it or anything under it, on the ticket tree -- summed. Blocks partition a
 * session, so a session that also did other work is not charged whole. A
 * session spanning several PRs is counted in each, so the column can exceed
 * total spend.
 *
 * Under a scope (a team, a person), the rows are what the scope's sessions
 * touched, each still at its whole cost, and `shareUsd` is the scope's own
 * part of it: enterprise slices the cost column itself, which here is the
 * share column (docs/metrics.md §3).
 *
 * The window, when there is one, keeps only artifacts completed in it, the
 * headline's basis; the cost stays all-time. With none, every row is listed,
 * open PRs too.
 */
export async function artifactList(
  db: DB,
  orgId: string,
  kind: ArtifactKind,
  opts: WindowOptions = {},
): Promise<ArtifactListItem[]> {
  const scope = opts.scope ?? ORG_SCOPE
  const p = new Params(orgId)
  const ticketTree = kind === 'ticket'
  // Every row's numbers in one pass, not a subquery per row: each read of
  // `block_artifacts_resolved` evaluates its whole ranking, so a correlated
  // read per row made the list quadratic (11 s for 200 PRs, 189 s for 120
  // tickets, on 2026-11-30). `res` is the view read once, `subtree` each
  // listed row's descendants (itself, for a PR), `charged` the blocks charged
  // anywhere in that subtree, and `cost` and `work` their sums.
  const ctes: string[] = [
    `res AS MATERIALIZED (
       SELECT org_id, session_id, block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = $1
     )`,
  ]
  if (ticketTree) {
    // In the tree, an ancestor of something worked on belongs in the list even
    // with no sessions of its own, or its whole subtree reparents itself to the
    // top level. Recursive, because the chain can have two unworked links.
    ctes.push(`tree_parents(id) AS (
         SELECT c.parent_artifact_id FROM artifacts c
          WHERE c.org_id = $1 AND c.parent_artifact_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM session_artifacts sa WHERE sa.org_id = c.org_id AND sa.artifact_id = c.id)
         UNION
         SELECT p.parent_artifact_id FROM artifacts p JOIN tree_parents t ON t.id = p.id
          WHERE p.org_id = $1 AND p.parent_artifact_id IS NOT NULL
       )`)
    // On the tree, a row's numbers are its subtree's: `sessions` counts the
    // population the drill-in selects, over the same walk the cost sums, so
    // count, cost and list are one rule. A `UNION`, so a parent cycle ends.
    ctes.push(`subtree(root, id) AS (
         SELECT t.id, t.id FROM artifacts t WHERE t.org_id = $1 AND t.kind = 'ticket'
         UNION
         SELECT st.root, c.id FROM artifacts c JOIN subtree st ON c.parent_artifact_id = st.id WHERE c.org_id = $1
       )`)
    ctes.push(`charged AS (
         SELECT r.org_id, st.root, r.session_id, r.block_idx FROM res r JOIN subtree st ON st.id = r.artifact_id
       )`)
  } else {
    ctes.push(`charged AS (SELECT r.org_id, r.artifact_id AS root, r.session_id, r.block_idx FROM res r)`)
  }
  // The cost column is the whole cost, from every session (docs/metrics.md
  // §3). NULL when no block carries any of it, "not measured": not coalesced,
  // since that NULL is what tells "measured as zero" from "never measured".
  // DISTINCT, so a usage row two blocks of a subtree reach counts once.
  const costOf = (name: string, where: string) =>
    `${name} AS (
       SELECT d.root, SUM(d.cost_usd) AS cost_usd, bool_or(d.estimated) AS estimated
         FROM (SELECT DISTINCT ch.root, u.session_id, u.idx, u.cost_usd, u.estimated
                 FROM charged ch
                 JOIN block_usage bu ON bu.org_id = ch.org_id AND bu.session_id = ch.session_id
                                    AND bu.block_idx = ch.block_idx
                 JOIN usage_facts u ON u.org_id = bu.org_id AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
                WHERE ${where}) d
        GROUP BY d.root
     )`
  ctes.push(costOf('cost', NO_CONSTRAINT))
  // Under a scope, the share column: whose money the headline counts. Under a
  // scope that paid nothing into a listed row, NULL, "not measured": the row
  // stays listed and reports no spend of theirs, rather than vanishing or
  // claiming $0 (enterprise's sliced cost column).
  const scoped = isScoped(scope)
  if (scoped) ctes.push(costOf('share', scopeCostPredicate(scope, p, 'ch')))
  ctes.push(`work AS (SELECT root, COUNT(DISTINCT session_id) AS sessions FROM charged GROUP BY root)`)
  const ancestorHaving = ticketTree ? `OR a.id IN (SELECT id FROM tree_parents)` : ''
  // A ticket's sessions are its subtree's charged sessions; a PR's, its links.
  const sessionsExpr = ticketTree ? `COALESCE(w.sessions, 0)` : `COUNT(DISTINCT sa.session_id)`
  // The list admits the population the numbers count: blocks and links come
  // from different writers, so "charged but not linked" is reachable (a
  // ticket's charges always are), and absent is worse than present.
  const workHaving = ticketTree ? `OR w.sessions IS NOT NULL` : ''
  const reach = ticketTree ? withSubtreeReach(scope, p, 'a', 'res') : artifactReach(scope, p, 'a', 'res')
  const range = completionWindow(opts, p)
  const rows = await db.all<ListRow>(
    `WITH RECURSIVE ${ctes.join(',\n     ')}
     SELECT a.id, a.kind, a.title, a.ident, a.repo, a.status, a.source, a.details,
            a.external_id AS "externalId", a.created_at AS "createdAt", a.completed_at AS "completedAt",
            a.parent_artifact_id AS "parentId", a.complexity, a.complexity_basis AS "complexityBasis",
            ${sessionsExpr} AS sessions,
            c.cost_usd AS "costUsd",
            c.estimated AS "costEstimated",
            ${scoped ? 'sh.cost_usd' : 'NULL::double precision'} AS "shareUsd"
       FROM artifacts a
       LEFT JOIN session_artifacts sa ON sa.org_id = a.org_id AND sa.artifact_id = a.id
       LEFT JOIN cost c ON c.root = a.id
       ${scoped ? 'LEFT JOIN share sh ON sh.root = a.id' : ''}
       LEFT JOIN work w ON w.root = a.id
      WHERE a.org_id = $1 AND a.kind = ${p.bind(kind)} ${range} AND ${reach} AND ${reachableRepo('a')}
      -- The primary key, so every other a.* column is functionally dependent;
      -- cost, share and work have one row per artifact.
      GROUP BY a.org_id, a.id, c.cost_usd, c.estimated, ${scoped ? 'sh.cost_usd,' : ''} w.sessions
     HAVING (COUNT(DISTINCT sa.session_id) > 0 OR COALESCE(a.source, '') = 'user' ${ancestorHaving} ${workHaving})
      ORDER BY COALESCE(a.created_at, a.completed_at) DESC NULLS LAST, "costUsd" DESC NULLS LAST, a.id`,
    p.values,
  )
  return rows.map((r) => {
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
      parentId: r.parentId,
      complexity: r.complexity == null ? null : Number(r.complexity),
      complexityBasis: r.complexityBasis,
      sessions: Number(r.sessions),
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
