import { describe, expect, it } from 'vitest'
import type { StudyRunProgress } from '@/lib/api'
import { QUIET_S, progressLine, progressShort, quietFor } from './progress'

const NOW = Date.parse('2026-11-16T12:00:00Z')
const ago = (s: number) => new Date(NOW - s * 1000).toISOString()

/** An agent run in progress, an hour and twelve minutes in, its worker heard from ten seconds ago. */
const progress = (over: Partial<StudyRunProgress> = {}): StudyRunProgress => ({
  phase: 'agent',
  agentRun: 3,
  message: 2,
  messages: 7,
  calls: 42,
  lastCallAt: ago(8),
  answers: 5,
  since: ago(72 * 60 + 5),
  at: ago(10),
  ...over,
})

describe("a running run's progress (AL-268)", () => {
  it('says its agent run, the message it is on, its calls and when the last came, the answers and how long it has run', () => {
    expect(progressLine(progress(), NOW)).toBe(
      'agent run 3 · message 2 of 7 · 42 calls, the last 8s ago · 5 environment answers · 1h 12m in',
    )
    expect(progressShort(progress())).toBe('run 3 · 42 calls')
  })

  it('says when an agent run has made no call yet, and leaves out answers there are none of', () => {
    // the last call is the agent run before's: not this one's
    expect(progressLine(progress({ calls: 0, answers: 0 }), NOW)).toBe(
      'agent run 3 · message 2 of 7 · no calls yet · 1h 12m in',
    )
    expect(progressLine(progress({ calls: 1, answers: 1 }), NOW)).toBe(
      'agent run 3 · message 2 of 7 · 1 call, 8s ago · 1 environment answer · 1h 12m in',
    )
  })

  it('names each phase, with what it says of itself', () => {
    const early = { since: ago(90), answers: 0 }
    const alone = { agentRun: null, message: null, messages: null, calls: null, ...early }
    expect(progressLine(progress({ phase: 'setup', lastCallAt: null, ...alone }), NOW)).toBe(
      'setting up its sandbox · 1m 30s in',
    )
    expect(progressLine(progress({ phase: 'simulator', ...early }), NOW)).toBe(
      'the simulated user deciding what follows agent run 3 · message 2 of 7 · 1m 30s in',
    )
    expect(progressLine(progress({ phase: 'verifier', ...alone }), NOW)).toBe(
      'checking the candidate’s changes · 1m 30s in',
    )
    expect(progressLine(progress({ phase: 'grader', ...alone, calls: 12, lastCallAt: ago(5) }), NOW)).toBe(
      'grading · 12 calls, the last 5s ago · 1m 30s in',
    )
    expect(
      ['setup', 'simulator', 'verifier', 'grader'].map((phase) => progressShort(progress({ phase, ...alone }))),
    ).toEqual(['setting up', 'simulated user', 'verifying', 'grading'])
  })

  it('calls a run quiet once its worker has gone a few beats without writing', () => {
    expect(quietFor(progress({ at: ago(QUIET_S - 1) }), NOW)).toBeNull()
    expect(quietFor(progress({ at: ago(12 * 60) }), NOW)).toBe(12 * 60)
  })
})
