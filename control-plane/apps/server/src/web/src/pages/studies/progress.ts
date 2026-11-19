/**
 * A running run's progress as its pages say it (AL-268), and a running prep's step (AL-274): a line of what it is
 * doing, a short one for the study's table, and whether its worker has gone quiet. The worker writes as each phase
 * or step starts and every 30 seconds after (`replay/cell.py` `Progress`, `study/prep.py` `Steps`), so a write
 * missed a few times over says it has stopped, well before its lease lapses and another worker takes it up again.
 *
 * All of it in words a new user knows, not the mining service's: never the agent run, which reads as the whole
 * session run that many times over, but the session's message the agent is on.
 */
import type { Study, StudyPrepProgress, StudyRunProgress } from '@/lib/api'
import { duration, plural } from '../benchmarks/fmt'

/** How long without a write before a run is called quiet: six of its worker's beats. */
export const QUIET_S = 3 * 60

const secondsSince = (iso: string | null, now: number) => (iso ? Math.max(0, (now - Date.parse(iso)) / 1000) : null)

/** The model calls of its phase, and when the last came: none yet, one, or many. */
function callsText(p: StudyRunProgress, now: number): string | null {
  if (p.calls === null) return null
  if (p.calls === 0) return 'no model calls yet'
  const last = secondsSince(p.lastCallAt, now)
  if (last === null) return plural(p.calls, 'model call')
  return p.calls === 1
    ? `1 model call, ${duration(last)} ago`
    : `${p.calls} model calls, the last ${duration(last)} ago`
}

const onMessage = (p: StudyRunProgress) =>
  p.message !== null && p.messages !== null ? `message ${p.message} of ${p.messages}` : null

/** What it is doing, in full: its phase and what the phase says of itself, then how long this attempt has run. */
export function progressLine(p: StudyRunProgress, now: number): string {
  const on = onMessage(p)
  const parts: Array<string | null> =
    p.phase === 'setup'
      ? ['Setting up the sandbox the agent works in']
      : p.phase === 'agent'
        ? [on ? `Running agent on ${on}` : 'Running agent', callsText(p, now)]
        : p.phase === 'simulator'
          ? [on ? `Simulated user deciding what to send after ${on}` : 'Simulated user deciding what to send next']
          : p.phase === 'verifier'
            ? ["Checking the agent's changes"]
            : p.phase === 'grader'
              ? ['Grading the run', callsText(p, now)]
              : [p.phase]
  if (p.phase === 'agent' && p.answers) {
    parts.push(`${plural(p.answers, 'command')} answered from the original session`)
  }
  const since = secondsSince(p.since, now)
  if (since !== null) parts.push(`${duration(since)} so far`)
  return parts.filter(Boolean).join(' · ')
}

/** What it is doing, in a few words, for a cell of the study's table. */
export function progressShort(p: StudyRunProgress): string {
  switch (p.phase) {
    case 'setup':
      return 'setting up the sandbox'
    case 'agent': {
      const on = onMessage(p)
      return [on ? `on ${on}` : 'running agent', p.calls !== null ? plural(p.calls, 'model call') : null]
        .filter(Boolean)
        .join(' · ')
    }
    case 'simulator':
      return 'simulated user replying'
    case 'verifier':
      return 'checking the changes'
    case 'grader':
      return 'grading'
    default:
      return p.phase
  }
}

/**
 * A prep's steps, in the order it takes them, in words a new user knows rather than the mining service's names
 * for them: in short for the study's table, and on hover what the step does and why.
 */
const STEPS: Record<string, { short: string; long: string }> = {
  snapshot: { short: 'setting up the repo', long: 'Rebuilding the repo as it was when the session started.' },
  classify: {
    short: 'checking commands run',
    long:
      "Checking which of the session's commands reached things a run's sandbox won't have, like a database or the " +
      'network, so runs can be given what they returned.',
  },
  draft: {
    short: 'writing the script',
    long: 'Writing the script the simulated user follows: the first message, and each one the developer sent after.',
  },
  reference: {
    short: 'building the reference',
    long: "Building the reference every run is graded against: the session's own steps replayed, to record what it changed.",
  },
  decisions: {
    short: 'listing decisions made',
    long: 'Listing the choices the developer made in the session, which every run is graded against.',
  },
}

/** The step a prep is on, in short, and how long it has been on it. */
export function prepShort(p: StudyPrepProgress, now: number): string {
  const on = secondsSince(p.since, now)
  const name = STEPS[p.step]?.short ?? p.step
  return on === null ? name : `${name} · ${duration(on)}`
}

/** What the step a prep is on does, and how long it has been on it. */
export function prepLine(p: StudyPrepProgress, now: number): string {
  const on = secondsSince(p.since, now)
  const what = STEPS[p.step]?.long ?? p.step
  return on === null ? what : `${what} On this step for ${duration(on)}.`
}

/** A run or prep whose worker hasn't written for `s` seconds, in short or in full. */
export const quietNote = (s: number, of: 'run' | 'prep', short: boolean) =>
  short ? `no update for ${duration(s)}` : `No update for ${duration(s)}: the ${of} may have stopped.`

/** How long, in seconds, since its worker last wrote, once that is past `QUIET_S`; else null. */
export function quietFor(p: { at: string }, now: number): number | null {
  const s = secondsSince(p.at, now)
  return s !== null && s >= QUIET_S ? Math.round(s) : null
}

/** Repos named in a line: `a`, `a and b`, `a, b and c`. */
const named = (repos: string[]) =>
  repos.length < 2 ? (repos[0] ?? '') : `${repos.slice(0, -1).join(', ')} and ${repos[repos.length - 1]}`

/** The study's first step, its repos' sandbox images (AL-289), in words: a label and its line. */
export function imageStep(image: NonNullable<Study['image']>): { label: string; line: string } {
  if (image.state === 'writing') {
    const need = image.repos.length === 1 ? 'needs' : 'need'
    return {
      label: 'Preparing the sandbox image',
      line: `Working out which tools and versions ${named(image.repos)} ${need}. Sessions are prepared once the image is built.`,
    }
  }
  if (image.state === 'building') {
    return { label: 'Preparing the sandbox image', line: 'Building the image with those tools.' }
  }
  return {
    label: 'Sandbox image not built',
    line:
      'It couldn’t be built, so these sessions use the default image and install their own tools. Details are ' +
      'under Sandbox image on the Session Replay page.',
  }
}
