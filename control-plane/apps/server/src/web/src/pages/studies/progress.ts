/**
 * A running run's progress as its pages say it (AL-268): a line of what it is doing, a short one for the study's
 * table, and whether its worker has gone quiet. The worker writes as each phase starts and every 30 seconds after
 * (`replay/cell.py` `Progress`), so a write missed a few times over says it has stopped, well before its lease
 * lapses and another worker runs it again.
 */
import type { StudyRunProgress } from '@/lib/api'
import { duration, plural } from '../benchmarks/fmt'

/** How long without a write before a run is called quiet: six of its worker's beats. */
export const QUIET_S = 3 * 60

const secondsSince = (iso: string | null, now: number) => (iso ? Math.max(0, (now - Date.parse(iso)) / 1000) : null)

/** The calls of its phase, and when the last came: none yet, one, or many. */
function callsText(p: StudyRunProgress, now: number): string | null {
  if (p.calls === null) return null
  if (p.calls === 0) return 'no calls yet'
  const last = secondsSince(p.lastCallAt, now)
  if (last === null) return plural(p.calls, 'call')
  return p.calls === 1 ? `1 call, ${duration(last)} ago` : `${p.calls} calls, the last ${duration(last)} ago`
}

const onMessage = (p: StudyRunProgress) =>
  p.message !== null && p.messages !== null ? `message ${p.message} of ${p.messages}` : null

/** What it is doing, in full: its phase and what the phase says of itself, then how long this attempt has run. */
export function progressLine(p: StudyRunProgress, now: number): string {
  const parts: Array<string | null> =
    p.phase === 'setup'
      ? ['setting up its sandbox']
      : p.phase === 'agent'
        ? [`agent run ${p.agentRun}`, onMessage(p), callsText(p, now)]
        : p.phase === 'simulator'
          ? [`the simulated user deciding what follows agent run ${p.agentRun}`, onMessage(p)]
          : p.phase === 'verifier'
            ? ['checking the candidate’s changes']
            : p.phase === 'grader'
              ? ['grading', callsText(p, now)]
              : [p.phase]
  if (p.phase === 'agent' && p.answers) parts.push(plural(p.answers, 'environment answer'))
  const since = secondsSince(p.since, now)
  if (since !== null) parts.push(`${duration(since)} in`)
  return parts.filter(Boolean).join(' · ')
}

/** What it is doing, in a word or two, for a cell of the study's table. */
export function progressShort(p: StudyRunProgress): string {
  switch (p.phase) {
    case 'setup':
      return 'setting up'
    case 'agent':
      return [`run ${p.agentRun}`, p.calls !== null ? plural(p.calls, 'call') : null].filter(Boolean).join(' · ')
    case 'simulator':
      return 'simulated user'
    case 'verifier':
      return 'verifying'
    case 'grader':
      return 'grading'
    default:
      return p.phase
  }
}

/** How long, in seconds, since its worker last wrote, once that is past `QUIET_S`; else null. */
export function quietFor(p: StudyRunProgress, now: number): number | null {
  const s = secondsSince(p.at, now)
  return s !== null && s >= QUIET_S ? Math.round(s) : null
}
