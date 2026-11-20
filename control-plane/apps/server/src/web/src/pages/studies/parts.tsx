/** What the study pages share: a study's status, and how its configs read. */
import type { StudyPrepProgress, StudyRunProgress, StudyStatus, StudySteps } from '@/lib/api'
import { Badge } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { TableCard, td } from '../benchmarks/parts'
import { prepLine, prepShort, progressLine, progressShort, quietFor, quietNote } from './progress'
import { defaultImageNote, stepHover, stepLabel, stepMark, stepRepos, stepStatus, stepTag } from './steps'

/** Whether a study is still picking, running or judging: its pages read it again. */
export const live = (status: StudyStatus) => status === 'selecting' || status === 'running' || status === 'judging'

export function StudyStatusBadge({ status }: { status: StudyStatus }) {
  const tone = {
    selecting: 'warn',
    running: 'warn',
    judging: 'warn',
    done: 'primary',
    failed: 'danger',
    cancelled: 'muted',
  } as const
  return <Badge tone={tone[status]}>{status === 'selecting' ? 'picking sessions' : status}</Badge>
}

/** How a run's or a prep's status reads: ok, error, running, or anything else (queued, cancelled). */
export const runTone = (status: string): 'good' | 'mid' | 'bad' | 'none' =>
  status === 'ok' ? 'good' : status === 'error' ? 'bad' : status === 'running' ? 'mid' : 'none'

/**
 * What a running run is doing (AL-268), in full, or short for a cell of the study's table with the full line on
 * hover; and, once its worker has gone quiet, how long since it was heard from, in the warning's colour. Read at
 * each render, which the pages' polling brings every few seconds.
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
 * The step a running prep is on (AL-274), short for a cell of the study's table with the full line on hover; and,
 * once its worker has gone quiet, how long since it was heard from, in the warning's colour.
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
 * What each flag on a session's reference says (`snapshot.verdict`): a gate
 * that would drop a task, recorded and never acted on. Short, as the study
 * page marks a session, and long, as the session page heads its detail.
 */
export const FLAGS: Record<string, { short: string; long: string }> = {
  misfit: { short: 'misfit', long: "Reads or edits that don't fit where the session started" },
  diverged: { short: 'diverged', long: 'Steps that diverged in its checkouts' },
  unlanded: { short: 'unlanded', long: 'Changed lines no later commit holds' },
  uncovered: { short: 'uncovered', long: 'Lines its branches on GitHub changed that it lacks' },
  unreplayable: { short: 'calls left out', long: "Calls the replay can't take, left out" },
  still_wrong: { short: 'still wrong', long: 'Files it works on that are still wrong' },
  start_missing: { short: 'no start', long: "Its start commit isn't in the sandbox" },
  missing_ref: { short: 'missing ref', long: 'Refs its git commands name that its snapshot lacks' },
  unmirrored_repo: { short: 'unmirrored repo', long: 'Repos it ran git in that no mirror holds' },
}

export const flagName = (kind: string, size: 'short' | 'long' = 'short') => FLAGS[kind]?.[size] ?? kind

/** A model id without its provider, as a label reads it: `claude-opus-5-5`. */
export const shortModel = (model: string) => model.slice(model.indexOf('/') + 1)

/**
 * A config's label with its models' providers left out, as a list reads it:
 * `coding:plan: claude-sonnet-5-5 · default: claude-opus-5-5`.
 */
export const shortLabel = (label: string) => label.replace(/\b[a-z0-9][a-z0-9-]*\//g, '')

/** Whether a study can be added to (AL-286): any that wasn't cancelled and didn't fail. */
export const addable = (status: StudyStatus) => status !== 'cancelled' && status !== 'failed'

/** A figure in a page's head: Sessions, Runs, Spent; Time, Agent runs, Cost. */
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
 * its time or why it was skipped; what it does on hover. Read at each render, which the page's polling brings.
 */
export function StudyStepsList({ steps }: { steps: StudySteps }) {
  const now = Date.now()
  return (
    <div className="flex flex-col gap-2">
      <TableCard>
        <table className="w-full border-collapse text-[13.5px]">
          <tbody>
            {steps.steps.map((step, i) => (
              <tr key={i} title={stepHover(step)} className="[&:last-child>td]:border-b-0">
                <td className={cn(td, 'w-8 text-center', MARK_TONE[step.state])}>{stepMark(step)}</td>
                <td className={cn(td, step.state === 'skipped' && 'text-muted-fg')}>
                  {stepLabel(step)}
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
