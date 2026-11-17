/** What the study pages share: a study's status, and how its rule reads. */
import type { StudyPrepProgress, StudyRunProgress, StudyStatus } from '@/lib/api'
import { entryName, type StudyRule } from '@/lib/study-rule'
import { Badge } from '@/components/ui/misc'
import { prepLine, prepShort, progressLine, progressShort, quietFor, quietNote } from './progress'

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

/** `coding:plan: opus | sol · everything else: sonnet`, or `tries: sonnet | sol` for a study of models alone. */
export function ruleText(rule: StudyRule): string {
  const models = (rule.default ?? []).map(shortModel).join(' | ')
  if (!rule.rules.length) return models ? `tries: ${models}` : ''
  const parts = rule.rules.map((e) => `${entryName(e.match)}: ${e.candidates.map(shortModel).join(' | ')}`)
  if (models) parts.push(`everything else: ${models}`)
  return parts.join(' · ')
}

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
