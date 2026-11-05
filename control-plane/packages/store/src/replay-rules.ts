/**
 * Task replay's routing rules (docs/task-replay.md §6), shared by the server
 * (the datasets list's headline) and the browser (the dataset page's Routing,
 * recomputed as the margin changes). Dependency-free, so the web app bundles it
 * too. Enterprise's `apps/server/src/shared/replay.ts`, its routing half, as it
 * is; the sides it compares are a model in a harness (`<harness>/<model>`).
 *
 * The evidence is `replay_routing` (mining's `replay/routing.py`): per slice of
 * the routable dimensions and per two sides, how far the cheaper (candidate) is
 * behind the dearer (baseline) on the combined rating, with its spread over
 * resampled tasks, and what each costs per task. A rule is a slice where the
 * gap's lower bound clears the margin and the candidate saves enough; the
 * narrower the slice, the stronger the evidence asked for, since the more
 * slices are searched the more pass by chance.
 */

export type Dimension = 'task_type' | 'complexity' | 'repo'
export const DIMENSIONS: Dimension[] = ['task_type', 'complexity', 'repo']

/** Values of the routable dimensions; {} is every task in the pool. */
export type Slice = Partial<Record<Dimension, string>>

export interface RoutingEvidence {
  slice: Slice
  baseline: string
  candidate: string
  tasks: number
  /** candidate − baseline on the combined rating, in Elo; negative: behind. */
  gap: number
  /** The gap at each quantile over resampled tasks, keyed "0.005" … "0.995". */
  quantiles: Record<string, number>
  parts: {
    pairwise: number | null
    per_cell: number | null
    judge: { wins: number; ties: number; losses: number }
    scores: { baseline: number; candidate: number }
  }
  cost: { baseline: number; candidate: number; savings: number | null }
}

/** How far behind the baseline a candidate may be, in Elo: 35 is an expected score of 0.45 against it, about a
 *  10-point mean score gap on the cells' own scores. */
export const DEFAULT_MARGIN = 35
/** The least share of the baseline's cost per task a rule must save. */
export const DEFAULT_MIN_SAVINGS = 0.2

/** The quantile a slice's bound is read at, by how many dimensions it fixes: 95% for the whole pool or one
 *  dimension, 99% for two, 99.5% for three. */
const LEVEL: Record<number, string> = { 0: '0.05', 1: '0.05', 2: '0.01', 3: '0.005' }

export const level = (slice: Slice): number => 1 - Number(LEVEL[depth(slice)] ?? '0.005')
export const depth = (slice: Slice): number => DIMENSIONS.filter((d) => slice[d]).length

/** The candidate's expected score against the baseline in one task from the slice (a win 1, a tie ½, partial
 *  results between), from a gap in Elo. */
export const expectedScore = (gap: number): number => 1 / (1 + 10 ** (-gap / 400))

/** The share of tasks on which the candidate's work is judged as good as the baseline's or better, at a gap in Elo:
 *  the expected score counts a tie as half, this counts it whole, at the tie rate of the judge's `record` of the two
 *  (wins, ties and losses from the candidate's side). Null without a record. */
export function asGoodOrBetter(gap: number, record: { wins: number; ties: number; losses: number }): number | null {
  const n = record.wins + record.ties + record.losses
  if (!n) return null
  const ties = record.ties / n
  return Math.min(1, Math.max(0, expectedScore(gap) - ties / 2) + ties)
}

/** The gap's lower bound at the slice's level: how far behind the candidate could be. */
export function bound(row: RoutingEvidence): number {
  const q = LEVEL[depth(row.slice)] ?? '0.005'
  return row.quantiles[q] ?? row.gap
}

/** Whether `a` is a broader slice than `b`: every value it fixes, `b` fixes the same, and `b` fixes more. */
export function broader(a: Slice, b: Slice): boolean {
  return depth(a) < depth(b) && DIMENSIONS.every((d) => !a[d] || a[d] === b[d])
}

export interface Recommendation {
  row: RoutingEvidence
  bound: number
  level: number
  /** route: the bound clears the margin; inconclusive: the gap does, the bound not yet. */
  verdict: 'route' | 'inconclusive'
  /** inconclusive: about how many more tasks would settle it if the gap held. */
  moreTasks?: number
}

/** About how many more tasks the slice needs for its bound to clear the margin, if the gap holds (the bound's
 *  distance from the gap shrinks with the square root of the tasks); null when the gap itself is past the margin. */
export function tasksToSettle(row: RoutingEvidence, margin: number): number | null {
  const now = row.gap - bound(row)
  const room = row.gap + margin
  if (room <= 0 || now <= 0) return null
  return Math.max(0, Math.ceil(row.tasks * (now / room) ** 2 - row.tasks))
}

/**
 * The routing rules the evidence supports for traffic now on `baseline`: a slice and a cheaper candidate that saves
 * at least `minSavings` and whose bound clears `margin`. Only the broadest slice is kept: a slice is dropped when a
 * broader one already routes to the same candidate, or to one at least as cheap. Slices that are close (the gap
 * clears the margin, the bound not yet) come back as inconclusive, with how many more tasks would settle them.
 */
export function recommend(
  rows: RoutingEvidence[],
  opts: { baseline: string; margin?: number; minSavings?: number },
): { routes: Recommendation[]; inconclusive: Recommendation[] } {
  const margin = opts.margin ?? DEFAULT_MARGIN
  const minSavings = opts.minSavings ?? DEFAULT_MIN_SAVINGS
  const mine = rows.filter((r) => r.baseline === opts.baseline && (r.cost.savings ?? 0) >= minSavings)
  // A model's cost per task over the whole pool where it is known, else its mean over the rows: "at least as cheap".
  const costOf = new Map<string, number>()
  for (const r of mine) {
    if (!depth(r.slice) || !costOf.has(r.candidate)) costOf.set(r.candidate, r.cost.candidate)
  }
  const cheapAsOrCheaper = (a: string, b: string) =>
    a === b || (costOf.get(a) ?? Infinity) <= (costOf.get(b) ?? Infinity)

  const judged = mine.map((row): Recommendation => {
    const b = bound(row)
    return { row, bound: b, level: level(row.slice), verdict: b >= -margin ? 'route' : 'inconclusive' }
  })
  const routes = judged.filter((r) => r.verdict === 'route')
  const covered = (r: Recommendation) =>
    routes.some(
      (o) => o !== r && broader(o.row.slice, r.row.slice) && cheapAsOrCheaper(o.row.candidate, r.row.candidate),
    )
  const impact = (r: Recommendation) => -(r.row.tasks * (r.row.cost.savings ?? 0))

  return {
    routes: routes.filter((r) => !covered(r)).sort((a, b) => impact(a) - impact(b)),
    inconclusive: judged
      .filter((r) => r.verdict === 'inconclusive' && r.row.gap > -margin && !covered(r))
      .map((r) => ({ ...r, moreTasks: tasksToSettle(r.row, margin) ?? undefined }))
      .sort((a, b) => (a.moreTasks ?? Infinity) - (b.moreTasks ?? Infinity)),
  }
}

/** The model traffic moves from unless the reader picks another: the dearest model the evidence has as a baseline
 *  (its cost per task over all the tasks where known). */
export function defaultBaseline(rows: RoutingEvidence[]): string {
  const cost = new Map<string, number>()
  for (const r of rows) if (!depth(r.slice)) cost.set(r.baseline, Math.max(cost.get(r.baseline) ?? 0, r.cost.baseline))
  for (const r of rows) if (!cost.has(r.baseline)) cost.set(r.baseline, r.cost.baseline)
  return [...cost.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
}

/** A slice as words: "coding:explore · routine", or "all tasks". */
export function sliceLabel(slice: Slice): string {
  const parts = DIMENSIONS.map((d) => slice[d]).filter(Boolean)
  return parts.length ? parts.join(' · ') : 'all tasks'
}

/** What the datasets list says of a dataset's routing, at the default settings and baseline. */
export type Headline =
  | { kind: 'route'; slice: Slice; baseline: string; candidate: string; savings: number | null; rules: number }
  | { kind: 'close'; slice: Slice; baseline: string; candidate: string; moreTasks: number | null; closeCalls: number }
  | { kind: 'none'; baseline: string }

/** The broadest rule the evidence supports at the default settings, else its closest call, else that there is none; null without evidence. */
export function headline(rows: RoutingEvidence[]): Headline | null {
  if (!rows.length) return null
  const baseline = defaultBaseline(rows)
  const { routes, inconclusive } = recommend(rows, { baseline })
  const r = routes[0]
  if (r) {
    return {
      kind: 'route',
      slice: r.row.slice,
      baseline,
      candidate: r.row.candidate,
      savings: r.row.cost.savings,
      rules: routes.length,
    }
  }
  const c = inconclusive[0]
  if (c) {
    return {
      kind: 'close',
      slice: c.row.slice,
      baseline,
      candidate: c.row.candidate,
      moreTasks: c.moreTasks ?? null,
      closeCalls: inconclusive.length,
    }
  }
  return { kind: 'none', baseline }
}

/** What a run's cost is estimated from (`planningOf`): the averages of what the organization's cells cost so far. */
export interface Planning {
  /** A candidate's mean cost per task, by side (`<harness>/<model>`) and task type ("" is every type). */
  agentCost: Record<string, Record<string, number>>
  /** Per cell: the grader's mean cost, and the replay's own agents' (simulated user, environment); per pair: the judge's. */
  gradeCost: number | null
  replayCost: number | null
  judgeCost: number | null
}

export interface Estimate {
  /** Each side's candidate cost over the tasks it runs; null when it has never run in this harness. */
  agent: Record<string, number | null>
  /** Grading and the replay's own agents, per cell. */
  grading: number
  /** The judge, on each new pair of sides on each task. */
  judging: number
  total: number
  /** Whether anything is known to estimate from. */
  known: boolean
}

/**
 * What running `sides` on a dataset's `tasks` costs, from the averages so far (enterprise's `estimate`): each
 * side's candidate cost by task type (its mean over every type where a type is new to it), grading and the replay's
 * own agents per cell, and the judge per pair, between the new sides and each with the sides already on the task.
 * A side runs the tasks it holds no cell for, or every task when `force`, its new cell then replacing its old.
 */
export function estimate(
  tasks: Array<{ taskType: string; sides: string[] }>,
  sides: string[],
  force: boolean,
  p: Planning,
): Estimate {
  const runs = (t: { sides: string[] }, side: string) => force || !t.sides.includes(side)
  const agent: Record<string, number | null> = {}
  for (const side of sides) {
    const by = p.agentCost[side]
    agent[side] = by
      ? tasks.filter((t) => runs(t, side)).reduce((a, t) => a + (by[t.taskType] ?? by[''] ?? 0), 0)
      : null
  }
  let cells = 0
  let pairs = 0
  for (const t of tasks) {
    const fresh = sides.filter((s) => runs(t, s))
    const others = t.sides.filter((s) => !fresh.includes(s)).length
    cells += fresh.length
    pairs += (fresh.length * (fresh.length - 1)) / 2 + fresh.length * others
  }
  const grading = cells * ((p.gradeCost ?? 0) + (p.replayCost ?? 0))
  const judging = pairs * (p.judgeCost ?? 0)
  const total = Object.values(agent).reduce<number>((a, v) => a + (v ?? 0), 0) + grading + judging
  const known = sides.some((s) => p.agentCost[s]) || p.gradeCost != null || p.replayCost != null || p.judgeCost != null
  return { agent, grading, judging, total, known }
}
