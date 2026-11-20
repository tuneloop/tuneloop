import { describe, expect, it } from 'vitest'
import type { StudyPrepProgress, StudyRunProgress } from '@/lib/api'
import { QUIET_S, prepLine, prepShort, progressLine, progressShort, quietFor, quietNote } from './progress'

const NOW = Date.parse('2026-11-16T12:00:00Z')
const ago = (s: number) => new Date(NOW - s * 1000).toISOString()

/** The agent at work on the session's second message, an hour and twelve minutes in, heard from ten seconds ago. */
const progress = (over: Partial<StudyRunProgress> = {}): StudyRunProgress => ({
  phase: 'agent',
  agentRun: 3,
  message: 2,
  messages: 7,
  calls: 42,
  lastCallAt: ago(8),
  modelCalls: 120,
  answers: 5,
  since: ago(72 * 60 + 5),
  at: ago(10),
  ...over,
})

describe("a running run's progress (AL-268)", () => {
  it('says, in words a new user knows, the message the agent is on, its calls, the answers and how long it has run', () => {
    expect(progressLine(progress(), NOW)).toBe(
      'Running agent on message 2 of 7 · 42 model calls, the last 8s ago · ' +
        '5 commands answered from the original session · 1h 12m so far',
    )
    expect(progressShort(progress())).toBe('on message 2 of 7 · 42 model calls')
  })

  it('never names the agent run: the session is not run that many times over', () => {
    const shown = ['setup', 'agent', 'simulator', 'verifier', 'grader'].flatMap((phase) => [
      progressLine(progress({ phase }), NOW),
      progressShort(progress({ phase })),
    ])
    expect(shown.filter((s) => /\brun 3\b|agent run/i.test(s))).toEqual([])
  })

  it('says when the agent has made no call yet, and leaves out answers there are none of', () => {
    // the last call is the message before's: not this one's
    expect(progressLine(progress({ calls: 0, answers: 0 }), NOW)).toBe(
      'Running agent on message 2 of 7 · no model calls yet · 1h 12m so far',
    )
    expect(progressLine(progress({ calls: 1, answers: 1 }), NOW)).toBe(
      'Running agent on message 2 of 7 · 1 model call, 8s ago · 1 command answered from the original session · ' +
        '1h 12m so far',
    )
  })

  it('names each phase, with what it says of itself', () => {
    const early = { since: ago(90), answers: 0 }
    const alone = { agentRun: null, message: null, messages: null, calls: null, ...early }
    expect(progressLine(progress({ phase: 'setup', lastCallAt: null, ...alone }), NOW)).toBe(
      'Setting up the sandbox the agent works in · 1m 30s so far',
    )
    expect(progressLine(progress({ phase: 'simulator', ...early }), NOW)).toBe(
      'Simulated user deciding what to send after message 2 of 7 · 1m 30s so far',
    )
    expect(progressLine(progress({ phase: 'verifier', ...alone }), NOW)).toBe(
      "Checking the agent's changes · 1m 30s so far",
    )
    expect(progressLine(progress({ phase: 'grader', ...alone, calls: 12, lastCallAt: ago(5) }), NOW)).toBe(
      'Grading the run · 12 model calls, the last 5s ago · 1m 30s so far',
    )
    expect(
      ['setup', 'simulator', 'verifier', 'grader'].map((phase) => progressShort(progress({ phase, ...alone }))),
    ).toEqual(['setting up the sandbox', 'simulated user replying', 'checking the changes', 'grading'])
  })

  it('says when a run has gone without an update for a few of its worker’s beats', () => {
    expect(quietFor(progress({ at: ago(QUIET_S - 1) }), NOW)).toBeNull()
    expect(quietFor(progress({ at: ago(12 * 60) }), NOW)).toBe(12 * 60)
    expect(quietNote(12 * 60 + 42, 'run', true)).toBe('no update for 12m 42s')
    expect(quietNote(12 * 60 + 42, 'run', false)).toBe('No update for 12m 42s: the run may have stopped.')
  })
})

/** A prep replaying its session's reference, on it two minutes and ten seconds, its worker heard from 10s ago. */
const prep = (over: Partial<StudyPrepProgress> = {}): StudyPrepProgress => ({
  step: 'reference',
  since: ago(130),
  at: ago(10),
  ...over,
})

describe("a running prep's step (AL-274)", () => {
  it('says, in words a new user knows, the step it is on and how long it has been on it', () => {
    expect(prepShort(prep(), NOW)).toBe('building the reference · 2m 10s')
    expect(prepLine(prep(), NOW)).toBe(
      "Building the reference every run is graded against: the session's own steps replayed, to record what it " +
        'changed. On this step for 2m 10s.',
    )
  })

  it('names each step, and says on hover what it does', () => {
    const steps = ['snapshot', 'classify', 'draft', 'reference', 'decisions']
    expect(steps.map((step) => prepShort(prep({ step, since: null }), NOW))).toEqual([
      'setting up the repo',
      'checking commands run',
      'writing the script',
      'building the reference',
      'listing decisions made',
    ])
    expect(steps.map((step) => prepLine(prep({ step, since: null }), NOW))).toEqual([
      'Rebuilding the repo as it was when the session started.',
      "Checking which of the session's commands reached things a run's sandbox won't have, like a database or " +
        'the network, so runs can be given what they returned.',
      'Writing the script the simulated user follows: the first message, and each one the developer sent after.',
      "Building the reference every run is graded against: the session's own steps replayed, to record what it " +
        'changed.',
      'Listing the choices the developer made in the session, which every run is graded against.',
    ])
  })

  it('says when a prep has gone without an update for a few of its worker’s beats', () => {
    expect(quietFor(prep({ at: ago(QUIET_S - 1) }), NOW)).toBeNull()
    expect(quietFor(prep({ at: ago(12 * 60) }), NOW)).toBe(12 * 60)
    expect(quietNote(12 * 60 + 42, 'prep', true)).toBe('no update for 12m 42s')
    expect(quietNote(12 * 60 + 42, 'prep', false)).toBe('No update for 12m 42s: the prep may have stopped.')
  })
})
