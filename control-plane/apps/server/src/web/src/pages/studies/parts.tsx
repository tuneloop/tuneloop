/** What the study pages share: status badges, progress indicators, fidelity notes, and steps. */
import type { StudyPrepProgress, StudyRunProgress, StudyStatus, StudySteps } from '@/lib/api'
import { Badge } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { TableCard, td } from '../benchmarks/parts'
import { prepLine, prepShort, progressLine, progressShort, quietFor, quietNote } from './progress'
import { defaultImageNote, stepHover, stepLabel, stepMark, stepRepos, stepStatus, stepTag } from './steps'

/** Whether a study is still picking, running or judging: its pages read it again. */
export const live = (status: StudyStatus) => status === 'selecting' || status === 'running' || status === 'judging'

const STUDY_STATUS_LABELS: Record<StudyStatus, string> = {
  selecting: 'Picking sessions',
  running: 'Running',
  judging: 'Judging',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

export function StudyStatusBadge({ status }: { status: StudyStatus }) {
  const tone = {
    selecting: 'warn',
    running: 'warn',
    judging: 'warn',
    done: 'primary',
    failed: 'danger',
    cancelled: 'muted',
  } as const
  return <Badge tone={tone[status]}>{STUDY_STATUS_LABELS[status]}</Badge>
}

/** Human-readable label for a session prep state. */
export function prepStatusLabel(prep: string): string {
  if (prep === 'ok') return 'Ready'
  if (prep === 'running') return 'Preparing'
  if (prep === 'queued') return 'Queued'
  if (prep === 'failed') return 'Failed'
  return prep
}

/** Human-readable label for a study run state. */
export function runStatusLabel(status: string): string {
  if (status === 'ok') return 'Done'
  if (status === 'running') return 'Running'
  if (status === 'queued') return 'Queued'
  if (status === 'error' || status === 'failed') return 'Failed'
  if (status === 'cancelled') return 'Cancelled'
  if (status === 'reused') return 'Reused'
  return status
}

/** How a run's or a prep's status reads: ok, error, running, or anything else (queued, cancelled). */
export const runTone = (status: string): 'good' | 'mid' | 'bad' | 'none' =>
  status === 'ok' ? 'good' : status === 'error' || status === 'failed' ? 'bad' : status === 'running' ? 'mid' : 'none'

/** Context-aware noun for what a study evaluates (`Model` vs `Routing config`). */
export const studyUnitNoun = (bySignals: boolean) => (bySignals ? 'Routing config' : 'Model')
export const studyUnitPlural = (bySignals: boolean, n: number) =>
  n === 1 ? (bySignals ? '1 routing config' : '1 model') : `${n} ${bySignals ? 'routing configs' : 'models'}`
export const candidatePlural = (bySignals: boolean, n: number) =>
  n === 1
    ? bySignals
      ? '1 candidate routing config'
      : '1 candidate model'
    : `${n} ${bySignals ? 'candidate routing configs' : 'candidate models'}`

/**
 * What a running run is doing (AL-268), in full, or short for a cell of the study's table with the full line on
 * hover; and, once its worker has gone quiet, how long since it was heard from, in the warning's colour.
 */
export function RunProgress({ progress, short = false }: { progress: StudyRunProgress; short?: boolean }) {
  const now = Date.now()
  const quiet = quietFor(progress, now)
  const line = progressLine(progress, now)
  const full = quiet !== null ? `${line} · ${quietNote(quiet, 'run', false)}` : line
  return (
    <div className="text-[12px] text-muted-fg" title={short ? full : undefined}>
      {short ? progressShort(progress) : line}
      {quiet !== null ? <span className="text-warn"> · {quietNote(quiet, 'run', short)}</span> : null}
    </div>
  )
}

/**
 * The step a running prep is on (AL-274), short for a cell of the study's table with the full line on hover.
 */
export function PrepProgress({ progress }: { progress: StudyPrepProgress }) {
  const now = Date.now()
  const quiet = quietFor(progress, now)
  const line = prepLine(progress, now)
  return (
    <div
      className="text-[12px] text-muted-fg"
      title={quiet !== null ? `${line} ${quietNote(quiet, 'prep', false)}` : line}
    >
      {prepShort(progress, now)}
      {quiet !== null ? <span className="text-warn"> · {quietNote(quiet, 'prep', true)}</span> : null}
    </div>
  )
}

/**
 * Plain-English labels for session replay fidelity notes (`snapshot.verdict`).
 */
export const FLAGS: Record<string, { short: string; long: string }> = {
  misfit: { short: 'Start mismatch', long: "Some reads or edits didn't match the starting repository commit" },
  diverged: { short: 'Diverged steps', long: 'Some commands behaved differently when replayed' },
  unlanded: { short: 'Uncommitted changes', long: 'Changed lines were not found in a later commit' },
  uncovered: { short: 'Missing branch commits', long: 'GitHub branch changes during the session were not captured' },
  unreplayable: { short: 'Skipped calls', long: 'Unsupported tool calls were omitted from replay' },
  still_wrong: { short: 'Incomplete file state', long: 'Some edited files differed from expected end state' },
  start_missing: { short: 'Missing start commit', long: 'Starting commit was not found in the repository bundle' },
  missing_ref: {
    short: 'Missing git ref',
    long: 'Git refs referenced during the session were absent from the snapshot',
  },
  unmirrored_repo: { short: 'Unbundled repo', long: 'Git commands ran in a repository not included in the snapshot' },
}

export const flagName = (kind: string, size: 'short' | 'long' = 'short') => FLAGS[kind]?.[size] ?? kind

/** A model id without its provider, as a label reads it: `claude-opus-5-5`. */
export const shortModel = (model: string) => model.slice(model.indexOf('/') + 1)

/**
 * A config's label with its models' providers left out:
 * `coding:plan: claude-sonnet-5-5 · default: claude-opus-5-5`.
 */
export const shortLabel = (label: string) => label.replace(/\b[a-z0-9][a-z0-9-]*\//g, '')

/** Whether a study can be added to (AL-286): any that wasn't cancelled and didn't fail. */
export const addable = (status: StudyStatus) => status !== 'cancelled' && status !== 'failed'

/** A figure in a page's head: Sessions, Runs, Spent; Time, Cost. */
export function Fact({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-panel border border-border bg-surface px-4 py-3 shadow-card">
      <div className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">{label}</div>
      <div className="mt-0.5 font-mono text-[18px] font-semibold">{value}</div>
      <div className="text-[12px] text-muted-fg">{sub}</div>
    </div>
  )
}

const MARK_TONE = {
  done: 'text-primary',
  running: 'text-warn',
  waiting: 'text-subtle',
  skipped: 'text-subtle',
  failed: 'text-danger',
} as const

/**
 * A study's steps (AL-295), in order: each with its mark, its name (and repo, for the image's), what it costs, and
 * its time or why it was skipped; what it does on hover.
 */
export function StudyStepsList({ steps, bySignals = false }: { steps: StudySteps; bySignals?: boolean }) {
  const now = Date.now()
  return (
    <div className="flex flex-col gap-2">
      <TableCard>
        <table className="w-full border-collapse text-[13.5px]">
          <tbody>
            {steps.steps.map((step, i) => (
              <tr key={i} title={stepHover(step, bySignals)} className="[&:last-child>td]:border-b-0">
                <td className={cn(td, 'w-8 text-center', MARK_TONE[step.state])}>{stepMark(step)}</td>
                <td className={cn(td, step.state === 'skipped' && 'text-muted-fg')}>
                  {stepLabel(step, bySignals)}
                  {stepRepos(step) ? <span className="text-muted-fg"> · {stepRepos(step)}</span> : null}
                </td>
                <td className={cn(td, 'whitespace-nowrap text-[12px] text-muted-fg')}>{stepTag(step)}</td>
                <td className={cn(td, 'text-muted-fg')}>{stepStatus(step, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
      {steps.defaultImage.length ? (
        <p className="text-[13px] text-muted-fg">{defaultImageNote(steps.defaultImage)}</p>
      ) : null}
    </div>
  )
}
