/**
 * A study's results as its page reads them (docs/internal/session-grading.md, "Results"):
 * unified result rows across baseline and candidates, quality-vs-cost view data,
 * and study-mode helpers (`isSignalStudy`).
 */
import type { Study, StudyConfig, StudyListItem } from '@/lib/api'
import type { StudyBase, StudyEffort } from '@/lib/study-rule'
import { sideColors } from '../benchmarks/sides'
import type { View } from '../benchmarks/Judging'

type Results = Pick<Study, 'configs' | 'results'>

/** True when a study routes turns by signals or uses the published routing as its baseline; false for model-only studies. */
export function isSignalStudy(study: Pick<StudyListItem, 'rule' | 'baselineModel'>): boolean {
  return (
    study.baselineModel === null ||
    study.rule.rules.some((e) => Object.values(e.match).some((values) => values.length > 0))
  )
}

/** Strip provider prefixes (`anthropic/claude-sonnet-4-6` -> `claude-sonnet-4-6`). */
const bareLabel = (label: string) => label.replace(/\b[a-z0-9][a-z0-9-]*\//g, '')

/** How a config is named in `studyView` (`#1 <label>` for candidates, `Baseline` for baseline). */
export function configNames(study: Pick<Study, 'configs'>, bySignals = true): Map<string, string> {
  const sameEffort = new Set(study.configs.map((c) => c.effort ?? '')).size <= 1
  const clean = (c: StudyConfig) => {
    const short = bareLabel(c.label)
    return sameEffort && c.effort ? short.replace(/ · effort [a-z]+$/, '') : short
  }
  return new Map(
    study.configs.map((c, i) => [
      c.id,
      c.role === 'baseline'
        ? bySignals
          ? 'Baseline'
          : `Baseline (${clean(c)})`
        : bySignals
          ? `#${i} ${clean(c)}`
          : clean(c),
    ]),
  )
}

/** Compact header text for a config column in the `Sessions` matrix. */
export function configColumnHeader(
  c: StudyConfig,
  index: number,
  configs: ReadonlyArray<StudyConfig>,
  bySignals: boolean,
): { title: string; sub?: string } {
  const sameEffort = new Set(configs.map((x) => x.effort ?? '')).size <= 1
  const stripEffort = (s: string) => (sameEffort && c.effort ? s.replace(/ · effort [a-z]+$/, '') : s)
  const short = stripEffort(bareLabel(c.label))
  if (c.role === 'baseline') {
    return {
      title: 'Baseline',
      sub: c.model
        ? stripEffort(bareLabel(c.model)) + (!sameEffort && c.effort ? ` · ${c.effort}` : '')
        : 'Current routing',
    }
  }
  if (!bySignals) {
    return { title: short }
  }
  return { title: `#${index}`, sub: short.length > 26 ? `${short.slice(0, 26)}…` : short }
}

export function studyView(study: Results & Partial<Pick<Study, 'rule' | 'baselineModel'>>): View {
  const combined = study.results.ratings.combined?.overall ?? {}
  const stats = new Map(
    study.results.stats.map((s) => [
      s.config,
      { tasks: s.sessions, meanScore: s.meanScore, costPerTask: s.costPerSession, secondsPerTask: s.secondsPerSession },
    ]),
  )
  const ids = study.configs.map((c) => c.id)
  const bySignals =
    study.rule !== undefined && study.baselineModel !== undefined
      ? isSignalStudy({ rule: study.rule, baselineModel: study.baselineModel })
      : true
  const baselineId = study.configs.find((c) => c.role === 'baseline')?.id ?? null
  return {
    combined,
    pairwise: study.results.ratings.pairwise?.overall ?? {},
    perCell: study.results.ratings['per-cell']?.overall ?? {},
    stats,
    sides: ids
      .filter((s) => combined[s] || stats.has(s))
      .sort((a, b) => (combined[b]?.elo ?? -Infinity) - (combined[a]?.elo ?? -Infinity) || a.localeCompare(b)),
    colors: sideColors(ids),
    names: configNames(study, bySignals),
    unit: 'session',
    baselineSide: baselineId,
    bySignals,
  }
}

export interface AgainstBaseline {
  config: string
  name: string
  gap: number | null
  low: number | null
  high: number | null
  call: 'better' | 'worse' | 'unclear' | 'unrated'
  /** 1 − its cost per session over the baseline's; negative when more expensive. */
  savings: number | null
}

export function againstBaseline(study: Results): AgainstBaseline[] {
  const names = configNames(study, true)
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

export interface ResultRow {
  id: string
  role: 'baseline' | 'candidate'
  index: number
  label: string
  lists: StudyBase | null
  effort: StudyEffort | null
  call: 'baseline' | 'better' | 'worse' | 'unclear' | 'unrated'
  elo: number | null
  low: number | null
  high: number | null
  gap: number | null
  gapLow: number | null
  gapHigh: number | null
  pairwiseElo: number | null
  perCellElo: number | null
  meanScore: number | null
  costPerSession: number | null
  savings: number | null
  secondsPerSession: number | null
  sessions: number
}

/** Unified rows across baseline and candidates, sorted by combined rating descending. */
export function resultRows(study: Results): ResultRow[] {
  const combined = study.results.ratings.combined?.overall ?? {}
  const pairwise = study.results.ratings.pairwise?.overall ?? {}
  const perCell = study.results.ratings['per-cell']?.overall ?? {}
  const statBy = new Map(study.results.stats.map((s) => [s.config, s]))
  const base = study.configs.find((c) => c.role === 'baseline')
  const at = base ? combined[base.id] : undefined
  const baseCost = base ? (statBy.get(base.id)?.costPerSession ?? null) : null

  const rows = study.configs.map((c, index): ResultRow => {
    const r = combined[c.id]
    const st = statBy.get(c.id)
    const costPerSession = st?.costPerSession ?? null
    const savings =
      c.role === 'candidate' && costPerSession != null && baseCost
        ? Math.round((1 - costPerSession / baseCost) * 1000) / 1000
        : null
    const pairwiseElo = pairwise[c.id] ? Math.round(pairwise[c.id]!.elo) : null
    const perCellElo = perCell[c.id] ? Math.round(perCell[c.id]!.elo) : null
    if (c.role === 'baseline') {
      return {
        id: c.id,
        role: 'baseline',
        index,
        label: bareLabel(c.label),
        lists: c.lists,
        effort: c.effort,
        call: r ? 'baseline' : 'unrated',
        elo: r ? Math.round(r.elo) : null,
        low: r?.low ?? null,
        high: r?.high ?? null,
        gap: r ? 0 : null,
        gapLow: null,
        gapHigh: null,
        pairwiseElo,
        perCellElo,
        meanScore: st?.meanScore ?? null,
        costPerSession,
        savings: null,
        secondsPerSession: st?.secondsPerSession ?? null,
        sessions: st?.sessions ?? 0,
      }
    }
    if (!r || !at) {
      return {
        id: c.id,
        role: 'candidate',
        index,
        label: bareLabel(c.label),
        lists: c.lists,
        effort: c.effort,
        call: 'unrated',
        elo: r ? Math.round(r.elo) : null,
        low: r?.low ?? null,
        high: r?.high ?? null,
        gap: null,
        gapLow: null,
        gapHigh: null,
        pairwiseElo,
        perCellElo,
        meanScore: st?.meanScore ?? null,
        costPerSession,
        savings,
        secondsPerSession: st?.secondsPerSession ?? null,
        sessions: st?.sessions ?? 0,
      }
    }
    const gapLow = r.low != null ? Math.round(r.low - at.elo) : null
    const gapHigh = r.high != null ? Math.round(r.high - at.elo) : null
    const call = gapLow != null && gapLow > 0 ? 'better' : gapHigh != null && gapHigh < 0 ? 'worse' : 'unclear'
    return {
      id: c.id,
      role: 'candidate',
      index,
      label: bareLabel(c.label),
      lists: c.lists,
      effort: c.effort,
      call,
      elo: Math.round(r.elo),
      low: r.low,
      high: r.high,
      gap: Math.round(r.elo - at.elo),
      gapLow,
      gapHigh,
      pairwiseElo,
      perCellElo,
      meanScore: st?.meanScore ?? null,
      costPerSession,
      savings,
      secondsPerSession: st?.secondsPerSession ?? null,
      sessions: st?.sessions ?? 0,
    }
  })

  return rows.sort((a, b) => (b.elo ?? -Infinity) - (a.elo ?? -Infinity) || a.index - b.index)
}
