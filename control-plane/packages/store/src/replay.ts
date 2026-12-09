/**
 * What a study's runs share with the replay machinery they run on (the mining
 * service's `replay/cell.py`, `pairwise.py`): the harnesses a candidate runs
 * in, a grade's rows, and a pool's ratings in the gateway's `replay_ratings`
 * (repo-root migrations/043_replay_runs.sql). Every query is scoped by
 * organization as well as by pool.
 */
import type { DB } from './db'

/** The harnesses a candidate runs in. */
export const HARNESSES = ['claude-code', 'codex', 'opencode', 'pi', 'antigravity'] as const
export type Harness = (typeof HARNESSES)[number]

/** Runs a study may run at once. The organization's `max_sandboxes` caps every study together. */
export const MAX_PARALLEL = 32

/** A grade's gate, score or criterion row (`score.evaluate` in mining/…/replay/score.py). */
export interface CellCheck {
  name: string
  kind: 'deterministic' | 'judge' | 'criterion'
  score: number
  weight: number
  passed: boolean
  detail: string
  informational: boolean
}

/** A side's rating in one metric and scope (mining's `pairwise.rated`): Elo with its 90% interval, its judged record,
 *  and (per-cell and combined) the mean of its runs' own scores. */
export interface SideRating {
  elo: number
  low: number | null
  high: number | null
  wins: number
  ties: number
  losses: number
  score?: number | null
}

/** {metric: {scope: {side: rating}}}: the latest of each, for one pool. */
export type Ratings = Record<string, Record<string, Record<string, SideRating>>>

/** A pool's latest ratings. */
export async function ratingsOf(db: DB, orgId: string, pool: string): Promise<Ratings> {
  const rows = await db.all<{ metric: string; scope: string; ratings: Record<string, SideRating> }>(
    `SELECT DISTINCT ON (metric, scope) metric, scope, ratings FROM replay_ratings
      WHERE org_id = $1 AND pool = $2 ORDER BY metric, scope, computed_at DESC`,
    [orgId, pool],
  )
  const out: Ratings = {}
  for (const r of rows) (out[r.metric] ??= {})[r.scope] = r.ratings
  return out
}

/** A judge's preference from each side's view, A's then B's. */
export const FROM_SIDE: Record<string, [string, string]> = {
  A_clearly: ['clearly', 'clearly_other'],
  A_slightly: ['slightly', 'slightly_other'],
  tie: ['tie', 'tie'],
  B_slightly: ['slightly_other', 'slightly'],
  B_clearly: ['clearly_other', 'clearly'],
}
