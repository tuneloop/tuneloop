/**
 * A study's steps (AL-295) as its page lists them, in words a new user knows: each step's name, what it costs (once,
 * once per repo or session, or every study), a mark for where it stands, its time once it has ended or since when
 * while it runs, and on hover what it does and why. A step a later study finds made reads as skipped, in words of
 * what was already there. The wording is the user's, confirmed 2026-11-19 (pairwise judging's, AL-296).
 */
import type { StudyStep } from '@/lib/api'
import { duration, plural } from '../benchmarks/fmt'

/** Repos named in a line: `a`, `a and b`, `a, b and c`. */
export const named = (repos: string[]) =>
  repos.length < 2 ? (repos[0] ?? '') : `${repos.slice(0, -1).join(', ')} and ${repos[repos.length - 1]}`

export function stepLabel(step: StudyStep, bySignals = false): string {
  const unit = bySignals ? 'routing config' : 'model'
  switch (step.kind) {
    case 'harness':
      return step.how === 'build' ? 'Build the harness image' : 'Download the harness image'
    case 'base':
      return 'Download the base image'
    case 'tools':
      return step.round > 1 ? 'Work out the tools again' : 'Work out the tools'
    case 'build':
      return step.round > 1 ? 'Build the image again' : 'Build the image'
    case 'prep':
      return step.sessions ? `Prepare ${plural(step.sessions, 'session')}` : 'Prepare the sessions'
    case 'runs':
      return step.sessions
        ? `Run ${plural(step.configs, unit)} on ${plural(step.sessions, 'session')}`
        : `Run ${plural(step.configs, unit)}`
    case 'judging':
      return 'Pairwise judging'
  }
}

/** The repos a step works for, shown beside its name: the recipe agent's and the builds'. */
export const stepRepos = (step: StudyStep) => (step.kind === 'tools' || step.kind === 'build' ? named(step.repos) : '')

/** How often it is paid for. */
export function stepTag(step: StudyStep): string {
  switch (step.kind) {
    case 'harness':
    case 'base':
      return 'one-time'
    case 'tools':
    case 'build':
      return 'once per repo'
    case 'prep':
      return 'once per session'
    case 'runs':
    case 'judging':
      return 'every study'
  }
}

const MARKS = { done: '✓', running: '●', waiting: '○', skipped: '–', failed: '✕' } as const

export const stepMark = (step: StudyStep) => MARKS[step.state]

/** A time of day, with its day when it isn't today's: `11:31`, `Nov 18, 23:05`. */
function clock(iso: string, now: number): string {
  const d = new Date(iso)
  const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`
}

const SKIPPED: Record<StudyStep['kind'], string> = {
  harness: 'already on this machine',
  base: 'already on this machine',
  tools: 'already done for this repo',
  build: 'already built',
  prep: 'already prepared',
  runs: 'reused from earlier studies',
  judging: 'already judged',
}

/** Where it stands, in a few words: its time once ended, since when while it runs, or why it was skipped. */
export function stepStatus(step: StudyStep, now: number): string {
  if (step.state === 'skipped') {
    if (step.kind === 'judging' && !step.comparisons) return 'nothing to compare'
    if (step.kind === 'harness' && step.provider === 'modal') return 'already in your Modal workspace'
    if (step.kind === 'build' && step.unbuilt) return 'nothing to add to the base image'
    return SKIPPED[step.kind]
  }
  const parts: string[] = []
  if (step.kind === 'prep' && step.state === 'running') parts.push(`${step.done} of ${step.sessions} done`)
  if (step.kind === 'runs' && step.state === 'running') parts.push(`${step.done} of ${step.runs} done`)
  if (step.kind === 'judging' && step.state === 'running') parts.push(`${step.done} of ${step.comparisons} done`)
  if (step.state === 'running' && step.since) parts.push(`since ${clock(step.since, now)}`)
  if (step.state === 'done' || step.state === 'failed') {
    const took = step.since && step.until ? (Date.parse(step.until) - Date.parse(step.since)) / 1000 : null
    parts.push(took !== null ? duration(took) : step.state)
  }
  if (
    (step.kind === 'prep' || step.kind === 'runs' || step.kind === 'judging') &&
    step.state !== 'waiting' &&
    step.failed
  ) {
    parts.push(`${step.failed} failed`)
  }
  if (step.kind === 'prep' && step.before) parts.push(`${step.before} already prepared`)
  if (step.kind === 'runs' && step.reused) parts.push(`${step.reused} reused from earlier studies`)
  // Counted once judging begins: until the runs end, the pairs it reads aren't settled.
  if (step.kind === 'judging' && step.state !== 'waiting' && step.reused) parts.push(`${step.reused} already judged`)
  return parts.join(' · ')
}

/** What the step does and why: the line on hover. */
export function stepHover(step: StudyStep, bySignals = false): string {
  const unit = bySignals ? 'routing config' : 'model'
  const units = bySignals ? 'routing configs' : 'models'
  switch (step.kind) {
    case 'harness':
      return step.how === 'build'
        ? 'The coding agents runs use (Claude Code, Codex, OpenCode, pi), as one image, built ' +
            (step.provider === 'modal' ? 'in your Modal workspace' : 'here') +
            '. Built once; again only when an update changes their versions.'
        : 'The coding agents runs use (Claude Code, Codex, OpenCode, pi), as one image. Downloaded once; again ' +
            'only when an update changes their versions.'
    case 'base':
      return 'The image every sandbox starts from. Downloaded once; again if the sandbox setup names another base image.'
    case 'tools':
      return step.round > 1
        ? "The first image didn't build, so the agent is fixing its recipe."
        : `An agent reads ${named(step.repos)}'s files to work out which tools and versions its sessions need. ` +
            'Later studies reuse it.'
    case 'build':
      return `Builds ${named(step.repos)}'s sandbox image with those tools, so each session starts with them installed.`
    case 'prep':
      return (
        "Each session's repo set up as it was when it started, plus the reference its runs are graded against. " +
        'Later studies of the same session reuse it.'
      )
    case 'runs':
      return `Each ${unit} run on each session.`
    case 'judging':
      return (
        `A judge model reads two ${units}' runs of the same session side by side and says which did better, for each ` +
        `pair of ${units} on each session. A pair judged in an earlier study that reused both runs isn't judged again.`
      )
  }
}

/** The repos whose image wasn't built, so their sessions use the default one. */
export const defaultImageNote = (repos: string[]) =>
  `It couldn’t be built for ${named(repos)}, so its sessions use the default image and install their own tools. ` +
  'Details are under Sandbox image on the Benchmarks page.'
