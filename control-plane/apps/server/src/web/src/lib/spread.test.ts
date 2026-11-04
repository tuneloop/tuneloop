import { describe, expect, it } from 'vitest'
import { halfWidth, labelsMatch, slices, spread, tasksFor, type Sampled } from './spread'

// Ported from enterprise's `apps/server/src/shared/replay.test.ts` ("sizing a dataset").

const SIGNALS = ['task_type', 'complexity']

const task = (id: string, taskType: string, complexity: string, repo: string, sessionId: string): Sampled => ({
  id,
  labels: { task_type: taskType, complexity },
  repo,
  sessionId,
})

describe('sizing a dataset', () => {
  it('halves the interval with four times the tasks', () => {
    expect(halfWidth(30, 140)).toBeCloseTo((1.645 * 140) / Math.sqrt(30))
    expect(halfWidth(120, 140)).toBeCloseTo(halfWidth(30, 140) / 2)
    expect(tasksFor(halfWidth(120, 140), 140)).toBe(120)
  })

  it('spreads a sample across strata, at most two from a session until nothing else is left', () => {
    const pool = [
      ...Array.from({ length: 6 }, (_, i) => task('e' + i, 'coding:explore', 'routine', 'a/a', 's1')),
      task('p1', 'coding:plan', 'routine', 'a/a', 's2'),
      task('p2', 'coding:plan', 'substantial', 'b/b', 's3'),
    ]
    const four = spread(pool, 4, SIGNALS)
    expect(
      four
        .map((t) => t.id)
        .filter((id) => id.startsWith('p'))
        .sort(),
    ).toEqual(['p1', 'p2'])
    expect(four.filter((t) => t.sessionId === 's1')).toHaveLength(2)
    expect(spread(pool, 8, SIGNALS)).toHaveLength(8) // the cap is raised once the other strata are used up
    expect(spread(pool, 4, SIGNALS).map((t) => t.id)).toEqual(four.map((t) => t.id)) // the same filters, the same sample
  })

  it('takes the whole pool when asked for more than it holds', () => {
    const pool = [task('a', 'coding:plan', 'routine', 'a/a', 's1'), task('b', 'coding:plan', 'routine', 'a/a', 's1')]
    expect(
      spread(pool, 60, SIGNALS)
        .map((t) => t.id)
        .sort(),
    ).toEqual(['a', 'b'])
  })

  it('counts the slices a rule could be read on: each value, repo, and type by each other signal', () => {
    const ten = (prefix: string, type: string, cx: string, repo: string) =>
      Array.from({ length: 10 }, (_, i) => task(`${prefix}${i}`, type, cx, repo, `${prefix}s${i}`))
    const sample = [...ten('a', 'coding:plan', 'routine', 'x/x'), ...ten('b', 'coding:plan', 'substantial', 'x/x')]
    // coding:plan, routine, substantial, x/x, plan × routine, plan × substantial
    expect(slices(sample, SIGNALS)).toBe(6)
    expect(slices(sample.slice(0, 15), SIGNALS)).toBe(4) // substantial and plan × substantial hold 5
  })
})

describe('labelsMatch', () => {
  // The client's twin of the gateway's `tr_labels_match` (migration 042).
  const labels = { task_type: 'coding:debug', complexity: 'routine', repo: 'acme/api' }

  it('passes a task when every signal named has one of its values', () => {
    expect(labelsMatch(labels, {})).toBe(true)
    expect(labelsMatch(labels, { task_type: ['coding:plan', 'coding:debug'], repo: ['acme/api'] })).toBe(true)
    expect(labelsMatch(labels, { task_type: ['coding:plan'] })).toBe(false)
    expect(labelsMatch(labels, { task_type: ['coding:debug'], complexity: ['substantial'] })).toBe(false)
  })

  it('does not pass a task with no label for a filtered signal', () => {
    expect(labelsMatch({ task_type: 'coding:debug' }, { complexity: ['routine'] })).toBe(false)
  })
})
