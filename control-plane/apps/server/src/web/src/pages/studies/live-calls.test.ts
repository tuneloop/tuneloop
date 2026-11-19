import { describe, expect, it } from 'vitest'
import type { StudyRunCall } from '@/lib/api'
import { callRows, olderCalls } from './live-calls'

const call = (over: Partial<StudyRunCall>): StudyRunCall => ({
  at: '2026-11-19T13:56:00.000Z',
  ended: '2026-11-19T13:56:14.500Z',
  message: 2,
  grader: false,
  status: 200,
  error: null,
  tools: [],
  text: null,
  outputTokens: null,
  ...over,
})

describe("a running run's live call list (AL-297)", () => {
  it('says which calls are still being answered, and how long each answered one took', () => {
    const rows = callRows([
      call({}),
      call({ status: 429, ended: '2026-11-19T13:56:00.250Z' }),
      call({ status: 502 }),
      call({ error: 'Overloaded' }),
      call({ ended: null }),
      call({ ended: null, status: null }),
    ])
    expect(rows.map((r) => [r.state, r.seconds])).toEqual([
      ['answered', 14.5],
      ['refused', 0.25],
      ['refused', 14.5],
      ['broke', 14.5],
      ['answering', null],
      ['answering', null],
    ])
  })

  it('counts the calls older than the list holds', () => {
    const calls = [call({}), call({})]
    expect(olderCalls(412, calls)).toBe(410)
    expect(olderCalls(2, calls)).toBe(0)
    expect(olderCalls(null, calls), 'a worker from before AL-297 writes no count').toBe(0)
  })
})
