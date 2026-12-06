import { describe, expect, it } from 'vitest'
import type { Study } from '@/lib/api'
import { againstBaseline, isSignalStudy, resultRows, studyView } from './results'

const rating = (elo: number, low: number | null, high: number | null) => ({
  elo,
  low,
  high,
  wins: 0,
  ties: 0,
  losses: 0,
})

/** A done study's parts the results read: its configs, and what rating its pool came to. */
function study(): Pick<Study, 'configs' | 'results'> {
  const config = (id: string, role: 'baseline' | 'candidate', label: string) => ({
    id,
    role,
    label,
    draftId: null,
    model: null,
    servedAs: '',
    choice: null,
    effort: null,
    lists: null,
  })
  return {
    configs: [
      config('cfg_b', 'baseline', 'Base routing'),
      config('cfg_1', 'candidate', 'planning: sonnet'),
      config('cfg_2', 'candidate', 'planning: haiku'),
      config('cfg_3', 'candidate', 'planning: glm'),
    ],
    results: {
      ratings: {
        combined: {
          overall: {
            cfg_b: rating(1000, 1000, 1000),
            cfg_1: rating(1060, 1010, 1110),
            cfg_2: rating(930, 880, 980),
            cfg_3: rating(990, 950, 1040),
          },
        },
      },
      stats: [
        { config: 'cfg_b', sessions: 4, meanScore: 0.7, costPerSession: 2, secondsPerSession: 600 },
        { config: 'cfg_1', sessions: 4, meanScore: 0.8, costPerSession: 1, secondsPerSession: 500 },
        { config: 'cfg_2', sessions: 3, meanScore: 0.5, costPerSession: 0.5, secondsPerSession: 400 },
      ],
    },
  }
}

describe("a study's results", () => {
  it('reads each candidate against the baseline by its interval, with its cost beside it', () => {
    expect(againstBaseline(study())).toEqual([
      { config: 'cfg_1', name: '#1 planning: sonnet', gap: 60, low: 10, high: 110, call: 'better', savings: 0.5 },
      { config: 'cfg_2', name: '#2 planning: haiku', gap: -70, low: -120, high: -20, call: 'worse', savings: 0.75 },
      // no runs graded: no cost to set beside it
      { config: 'cfg_3', name: '#3 planning: glm', gap: -10, low: -50, high: 40, call: 'unclear', savings: null },
    ])
  })

  it('has no verdict for a candidate not rated yet', () => {
    const s = study()
    s.results.ratings = {}
    expect(againstBaseline(s).map((r) => r.call)).toEqual(['unrated', 'unrated', 'unrated'])
  })

  it('names its configs, per session, best rated first', () => {
    const v = studyView(study())
    expect(v.sides).toEqual(['cfg_1', 'cfg_b', 'cfg_3', 'cfg_2'])
    expect(v.names?.get('cfg_b')).toBe('Baseline')
    expect(v.names?.get('cfg_2')).toBe('#2 planning: haiku')
    expect(v.unit).toBe('session')
    expect(v.stats.get('cfg_1')).toEqual({ tasks: 4, meanScore: 0.8, costPerTask: 1, secondsPerTask: 500 })
  })

  it('detects model-only vs signal-routed studies', () => {
    expect(
      isSignalStudy({ baselineModel: 'anthropic/claude-opus-4-6', rule: { rules: [], default: ['openai/gpt-5.4'] } }),
    ).toBe(false)
    expect(isSignalStudy({ baselineModel: null, rule: { rules: [], default: ['openai/gpt-5.4'] } })).toBe(true)
    expect(
      isSignalStudy({
        baselineModel: 'anthropic/claude-opus-4-6',
        rule: {
          rules: [{ match: { task_type: ['coding:plan'] }, candidates: ['anthropic/claude-sonnet-4-6'] }],
          default: ['anthropic/claude-opus-4-6'],
        },
      }),
    ).toBe(true)
  })

  it('builds unified result rows with baseline comparison, score, cost delta, and pairwise/rubric breakdown', () => {
    const s = study()
    s.results.ratings.pairwise = { overall: { cfg_b: rating(1000, null, null), cfg_1: rating(1080, null, null) } }
    s.results.ratings['per-cell'] = { overall: { cfg_b: rating(1000, null, null), cfg_1: rating(1030, null, null) } }
    const rows = resultRows(s)
    expect(rows.map((r) => [r.id, r.call, r.elo, r.gap, r.savings, r.pairwiseElo, r.perCellElo])).toEqual([
      ['cfg_1', 'better', 1060, 60, 0.5, 1080, 1030],
      ['cfg_b', 'baseline', 1000, 0, null, 1000, 1000],
      ['cfg_3', 'unclear', 990, -10, null, null, null],
      ['cfg_2', 'worse', 930, -70, 0.75, null, null],
    ])
  })
})
