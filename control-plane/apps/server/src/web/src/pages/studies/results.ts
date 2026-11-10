/**
 * A study's results as its page reads them (docs/session-grading.md,
 * "Results"): the dataset page's leaderboard and quality-against-cost chart
 * (`benchmarks/Judging`), with configs as the sides and a session as what a
 * side's numbers are per, and each candidate against the baseline. The
 * study's pool is rated with its baseline at 1000, and each resample of the
 * interval is anchored there too, so a candidate's interval is its distance
 * from the baseline's.
 */
import type { Study } from '@/lib/api'
import { sideColors } from '../benchmarks/sides'
import type { View } from '../benchmarks/Judging'

type Results = Pick<Study, 'configs' | 'results'>

/** How a config is named in the results: the baseline, or its number in the configs table and its label. */
export function configNames(study: Pick<Study, 'configs'>): Map<string, string> {
  return new Map(study.configs.map((c, i) => [c.id, c.role === 'baseline' ? 'Baseline' : `#${i} ${c.label}`]))
}

export function studyView(study: Results): View {
  const combined = study.results.ratings.combined?.overall ?? {}
  const stats = new Map(
    study.results.stats.map((s) => [
      s.config,
      { tasks: s.sessions, meanScore: s.meanScore, costPerTask: s.costPerSession, secondsPerTask: s.secondsPerSession },
    ]),
  )
  const ids = study.configs.map((c) => c.id)
  return {
    combined,
    pairwise: study.results.ratings.pairwise?.overall ?? {},
    perCell: study.results.ratings['per-cell']?.overall ?? {},
    stats,
    sides: ids
      .filter((s) => combined[s] || stats.has(s))
      .sort((a, b) => (combined[b]?.elo ?? -Infinity) - (combined[a]?.elo ?? -Infinity) || a.localeCompare(b)),
    colors: sideColors(ids),
    names: configNames(study),
    unit: 'session',
  }
}

/** A candidate against the baseline: its rating's distance from the baseline's, with its 90% interval, and how much
 *  cheaper its agent is per session. `better` or `worse` when the interval leaves no doubt, else `unclear`. */
export interface AgainstBaseline {
  config: string
  name: string
  gap: number | null
  low: number | null
  high: number | null
  call: 'better' | 'worse' | 'unclear' | 'unrated'
  /** 1 − its cost per session over the baseline's; negative when dearer. */
  savings: number | null
}

export function againstBaseline(study: Results): AgainstBaseline[] {
  const names = configNames(study)
  const combined = study.results.ratings.combined?.overall ?? {}
  const base = study.configs.find((c) => c.role === 'baseline')
  const at = base ? combined[base.id] : undefined
  const cost = new Map(study.results.stats.map((s) => [s.config, s.costPerSession]))
  const baseCost = base ? (cost.get(base.id) ?? null) : null
  return study.configs
    .filter((c) => c.role === 'candidate')
    .map((c) => {
      const r = combined[c.id]
      const mine = cost.get(c.id) ?? null
      const savings = mine != null && baseCost ? Math.round((1 - mine / baseCost) * 1000) / 1000 : null
      if (!r || !at)
        return { config: c.id, name: names.get(c.id)!, gap: null, low: null, high: null, call: 'unrated', savings }
      const low = r.low != null ? r.low - at.elo : null
      const high = r.high != null ? r.high - at.elo : null
      const call = low != null && low > 0 ? 'better' : high != null && high < 0 ? 'worse' : 'unclear'
      return { config: c.id, name: names.get(c.id)!, gap: Math.round(r.elo - at.elo), low, high, call, savings }
    })
}
