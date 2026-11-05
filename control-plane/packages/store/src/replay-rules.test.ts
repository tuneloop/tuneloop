import { describe, it, expect } from 'vitest'
/** Enterprise's tests of its routing rules (`apps/server/src/shared/replay.test.ts`), with the datasets list's headline. */
import {
  asGoodOrBetter,
  bound,
  broader,
  defaultBaseline,
  estimate,
  expectedScore,
  headline,
  recommend,
  sliceLabel,
  tasksToSettle,
  type RoutingEvidence,
  type Slice,
} from './replay-rules'

const row = (
  slice: Slice,
  candidate: string,
  gap: number,
  low: { q05?: number; q01?: number; q005?: number },
  over: Partial<RoutingEvidence> = {},
): RoutingEvidence => ({
  slice,
  baseline: 'opus',
  candidate,
  tasks: 20,
  gap,
  quantiles: { '0.005': low.q005 ?? gap - 60, '0.01': low.q01 ?? gap - 50, '0.05': low.q05 ?? gap - 30, '0.5': gap },
  parts: {
    pairwise: gap,
    per_cell: gap,
    judge: { wins: 5, ties: 5, losses: 5 },
    scores: { baseline: 0.9, candidate: 0.85 },
  },
  cost: { baseline: 2, candidate: candidate === 'haiku' ? 0.3 : 1, savings: candidate === 'haiku' ? 0.85 : 0.5 },
  ...over,
})

describe('expectedScore', () => {
  it('turns an Elo gap into the expected score in one task', () => {
    expect(expectedScore(0)).toBe(0.5)
    expect(expectedScore(-70)).toBeCloseTo(0.4, 2)
    expect(expectedScore(70)).toBeCloseTo(0.6, 2)
  })
})

describe('asGoodOrBetter', () => {
  it('counts a tie whole, at the pair’s own tie rate', () => {
    // 50 behind: an expected score of 0.43; with 23% ties, wins 31% and ties 23%
    expect(asGoodOrBetter(-50, { wins: 31, ties: 23, losses: 46 })).toBeCloseTo(0.54, 2)
    expect(asGoodOrBetter(0, { wins: 1, ties: 0, losses: 1 })).toBe(0.5)
    expect(asGoodOrBetter(-50, { wins: 6, ties: 0, losses: 4 })).toBeCloseTo(expectedScore(-50), 6)
  })

  it('stays a share, and needs a record', () => {
    expect(asGoodOrBetter(-1000, { wins: 0, ties: 9, losses: 1 })).toBeCloseTo(0.9, 6)
    expect(asGoodOrBetter(1000, { wins: 1, ties: 9, losses: 0 })).toBe(1)
    expect(asGoodOrBetter(-50, { wins: 0, ties: 0, losses: 0 })).toBeNull()
  })
})

describe('bound', () => {
  it('asks for stronger evidence the more dimensions a slice fixes', () => {
    const r = row({}, 'sonnet', -10, { q05: -20, q01: -30, q005: -40 })
    expect(bound(r)).toBe(-20)
    expect(bound({ ...r, slice: { task_type: 'coding:explore' } })).toBe(-20)
    expect(bound({ ...r, slice: { task_type: 'coding:explore', complexity: 'routine' } })).toBe(-30)
    expect(bound({ ...r, slice: { task_type: 'coding:explore', complexity: 'routine', repo: 'a/b' } })).toBe(-40)
  })
})

describe('broader', () => {
  it('is a slice that fixes a subset of the same values', () => {
    expect(broader({}, { task_type: 'x' })).toBe(true)
    expect(broader({ task_type: 'x' }, { task_type: 'x', complexity: 'routine' })).toBe(true)
    expect(broader({ task_type: 'y' }, { task_type: 'x', complexity: 'routine' })).toBe(false)
    expect(broader({ task_type: 'x' }, { task_type: 'x' })).toBe(false)
  })
})

describe('recommend', () => {
  it('keeps the broadest slice a candidate wins, and a narrower one only for a cheaper candidate', () => {
    const rows = [
      row({}, 'sonnet', -10, { q05: -30 }),
      row({ complexity: 'trivial' }, 'sonnet', 5, { q05: -10 }), // covered by "all tasks → sonnet"
      row({ complexity: 'trivial' }, 'haiku', -5, { q05: -25 }), // a cheaper candidate: kept
      row({ complexity: 'routine' }, 'haiku', -60, { q05: -90 }), // past the margin
    ]
    const { routes } = recommend(rows, { baseline: 'opus' })
    expect(routes.map((r) => `${sliceLabel(r.row.slice)} → ${r.row.candidate}`)).toEqual([
      'trivial → haiku',
      'all tasks → sonnet',
    ])
  })

  it('returns close calls as inconclusive with the tasks it would take to settle them', () => {
    const close = row({ task_type: 'coding:explore' }, 'sonnet', -10, { q05: -50 }, { tasks: 14 })
    const { routes, inconclusive } = recommend([close], { baseline: 'opus', margin: 35 })
    expect(routes).toEqual([])
    expect(inconclusive).toHaveLength(1)
    // the bound is 40 from the gap; it must come within 25 (the gap's room to the margin): 14 × (40/25)² ≈ 36 tasks
    expect(inconclusive[0]?.moreTasks).toBe(22)
    expect(tasksToSettle({ ...close, gap: -40 }, 35)).toBeNull()
  })

  it('leaves out other baselines and candidates that save too little', () => {
    const rows = [
      row({}, 'sonnet', 0, { q05: -10 }, { baseline: 'sonnet-high' }),
      row({}, 'sonnet', 0, { q05: -10 }, { cost: { baseline: 2, candidate: 1.8, savings: 0.1 } }),
    ]
    expect(recommend(rows, { baseline: 'opus' }).routes).toEqual([])
  })
})

describe('defaultBaseline', () => {
  it('is the dearest model the evidence has as a baseline', () => {
    const rows = [
      row({}, 'haiku', -200, {}, { baseline: 'sonnet', cost: { baseline: 1, candidate: 0.3, savings: 0.7 } }),
      row({}, 'sonnet', -30, {}, { baseline: 'opus', cost: { baseline: 2, candidate: 1, savings: 0.5 } }),
    ]
    expect(defaultBaseline(rows)).toBe('opus')
    expect(defaultBaseline([])).toBe('')
  })
})

describe('headline', () => {
  it('is the broadest rule at the default settings, else the closest call, else none', () => {
    expect(headline([row({}, 'haiku', -10, { q05: -20 })])).toEqual({
      kind: 'route',
      slice: {},
      baseline: 'opus',
      candidate: 'haiku',
      savings: 0.85,
      rules: 1,
    })
    expect(headline([row({}, 'haiku', -10, { q05: -80 })])).toMatchObject({
      kind: 'close',
      candidate: 'haiku',
      closeCalls: 1,
    })
    expect(headline([row({}, 'haiku', -90, { q05: -150 })])).toEqual({ kind: 'none', baseline: 'opus' })
    expect(headline([])).toBeNull()
  })
})

describe('estimate', () => {
  // enterprise's: agents by task type, grading per cell, the judge per new pair; here by side, over the tasks each runs
  const planning = {
    agentCost: { 'claude-code/a': { 'coding:explore': 1, '': 2 }, 'claude-code/b': { '': 0.5 } },
    gradeCost: 0.2,
    replayCost: 0.3,
    judgeCost: 0.1,
  }
  const tasks = [
    { taskType: 'coding:explore', sides: ['claude-code/d'] },
    { taskType: 'coding:plan', sides: ['claude-code/d'] },
  ]

  it('costs agents by task type, grading per cell and the judge per new pair', () => {
    const e = estimate(tasks, ['claude-code/a', 'claude-code/b', 'claude-code/c'], false, planning)
    expect(e.agent).toEqual({ 'claude-code/a': 3, 'claude-code/b': 1, 'claude-code/c': null })
    expect(e.grading).toBeCloseTo(2 * 3 * 0.5)
    expect(e.judging).toBeCloseTo(2 * (3 + 3) * 0.1) // three pairs among the new sides, three with the one already there
    expect(e.total).toBeCloseTo(4 + 3 + 1.2)
  })

  it('counts only the tasks a side runs: one it has a cell for is skipped, unless every cell is run again', () => {
    const held = [
      { taskType: 'coding:explore', sides: ['claude-code/a', 'claude-code/d'] },
      { taskType: 'coding:plan', sides: ['claude-code/d'] },
    ]
    const e = estimate(held, ['claude-code/a'], false, planning)
    expect(e.agent).toEqual({ 'claude-code/a': 2 })
    expect(e.grading).toBeCloseTo(0.5)
    expect(e.judging).toBeCloseTo(0.1) // a against d on the one task it runs
    const forced = estimate(held, ['claude-code/a'], true, planning)
    expect(forced.agent).toEqual({ 'claude-code/a': 3 })
    expect(forced.judging).toBeCloseTo(2 * 0.1) // its own old cell is replaced, not judged against
  })

  it('knows nothing before any cell has run', () => {
    const e = estimate(tasks, ['claude-code/a'], false, {
      agentCost: {},
      gradeCost: null,
      replayCost: null,
      judgeCost: null,
    })
    expect(e).toEqual({ agent: { 'claude-code/a': null }, grading: 0, judging: 0, total: 0, known: false })
  })
})
