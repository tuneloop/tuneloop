/**
 * One result: a model's replay of a task, in a harness (enterprise's
 * `replay/result.ts`, in the control plane's look; docs/task-replay.md §11).
 * Its score and costs; why it stopped; the grade (the gates, the rubric's
 * criteria with their evidence, the counted items, how the synthetic
 * environment bore on the run, the analysis); the replay as one timeline (each
 * message the user sent, what the candidate did, where the environment
 * answered a call, the simulated user's decision after each run); the changes;
 * each agent run, and the settings; the judge's comparisons with other sides
 * on the same task, each from this side's view.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, cells as cellsApi, type CellResult } from '@/lib/api'
import { Alert } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { Comparisons, Grade, ScoreBadge, Tile } from './grade-parts'
import { SideName } from './Judging'
import { HARNESS_NAMES } from './RunDialog'
import { Changes, Replay, Settings, replaySub, type ReplayRun } from './replay-parts'
import { OnThisPage, PageHead, ScoreBar, Section, Tag, TypeChip, duration, money, plural, transient } from './parts'

type Any = Record<string, unknown>
const obj = (x: unknown): Any => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Any) : {})
const arr = (x: unknown): Any[] => (Array.isArray(x) ? (x.filter((v) => v && typeof v === 'object') as Any[]) : [])
const str = (x: unknown) => (typeof x === 'string' ? x : '')

export function ResultPage({
  id,
  onBenchmarks,
  onDataset,
  onTask,
}: {
  id: string
  onBenchmarks: () => void
  onDataset: (id: string, at?: string) => void
  onTask: (task: string, dataset: string) => void
}) {
  const [r, setR] = useState<CellResult | null>(null)
  const [missing, setMissing] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const run = useMemo<ReplayRun | null>(
    () =>
      r && {
        detail: r.detail,
        blobs: r.blobs,
        harness: r.harness,
        model: r.model,
        blob: (name) => cellsApi.blob(r.cellId, name),
        transcript: () => cellsApi.transcript(r.cellId),
      },
    [r],
  )

  useEffect(() => {
    let live = true
    setR(null)
    setMissing(false)
    setFailure(null)
    cellsApi
      .get(id)
      .then((c) => live && setR(c))
      .catch((e) => {
        if (!live) return
        if (e instanceof ApiError && e.status === 404) setMissing(true)
        else setFailure(e as Error)
      })
    return () => {
      live = false
    }
  }, [id])

  const trail = [
    { label: 'Benchmarks', go: onBenchmarks },
    ...(r
      ? [
          { label: r.datasetName, go: () => onDataset(r.datasetId) },
          { label: 'Tasks', go: () => onDataset(r.datasetId, 'bmTasks') },
          { label: r.title, go: () => onTask(r.taskId, r.datasetId) },
        ]
      : []),
  ]
  if (!r || !run) {
    return (
      <div className="flex flex-col gap-4">
        <PageHead
          trail={trail}
          title={missing ? 'No such result' : failure ? 'Could not load this result' : 'Loading…'}
        />
        {failure ? (
          <Alert>
            {failure.message}
            {transient(failure) ? ' — reload to try again.' : ''}
          </Alert>
        ) : null}
      </div>
    )
  }

  const d = r.detail
  const runs = arr(d.runs)
  const grade = obj(d.grade)
  const others = (Array.isArray(d.models_called) ? (d.models_called as string[]) : []).filter((m) => m !== r.model)
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={
            <>
              <span className="font-mono text-[19px]">{r.model}</span> on {r.title}
            </>
          }
          chips={
            <>
              <TypeChip type={r.taskType} />
              {r.complexity ? <Tag>{r.complexity}</Tag> : null}
            </>
          }
          facts={[HARNESS_NAMES[r.harness], r.repo, `run ${r.runLabel}`]}
          actions={r.score !== null ? <ScoreBadge score={r.score} verdict={r.verdict} /> : null}
        />
        <OnThisPage
          sections={[
            ['bmGrade', 'Grade'],
            ...(r.comparisons.length ? ([['bmJudge', 'Judge']] as Array<[string, string]>) : []),
            ['bmReplay', 'Replay'],
            ['bmChanges', 'Changes'],
            ['bmRuns', 'Runs and settings'],
          ]}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Tile k="Score">{r.status === 'ok' ? <ScoreBar score={r.score} /> : '—'}</Tile>
        <Tile k="Verdict">{r.verdict ?? (r.status === 'ok' ? '—' : r.status)}</Tile>
        <Tile k="Time">{duration(r.seconds)}</Tile>
        <Tile k="Agent runs">{String(runs.length)}</Tile>
        <Tile k="Cost" sub={`grading ${money(r.costs.grade)} · replay agents ${money(r.costs.replay)}`}>
          {money(r.costs.agent)}
        </Tile>
      </div>

      {r.stoppedReason || r.error ? (
        <div
          className={cn(
            'rounded-panel border px-3 py-2 text-[13px]',
            r.status === 'error' ? 'border-danger text-danger' : 'border-border',
          )}
        >
          {r.status === 'error' ? (r.error ?? r.stoppedReason) : r.stoppedReason}
        </div>
      ) : null}
      {others.length ? (
        <div className="rounded-panel border border-border px-3 py-2 text-[13px]">
          Some calls went to <span className="font-mono">{others.join(', ')}</span>, not{' '}
          <span className="font-mono">{r.model}</span>.
        </div>
      ) : null}

      <Section
        id="bmGrade"
        title="Grade"
        sub={
          [
            str(grade.rubric) && `${str(grade.rubric)} rubric`,
            str(grade.model),
            grade.turns ? `${grade.turns} turns` : '',
          ]
            .filter(Boolean)
            .join(' · ') || undefined
        }
      >
        <Grade grade={grade} checks={r.checks} />
      </Section>

      {r.comparisons.length ? (
        <Section id="bmJudge" title="Judge" sub={plural(r.comparisons.length, 'comparison')}>
          <Comparisons list={r.comparisons} against={(c) => <SideName side={c.other} />} />
        </Section>
      ) : null}

      <Section id="bmReplay" title="Replay" sub={replaySub(d)}>
        <Replay run={run} />
      </Section>

      <Section id="bmChanges" title="Changes">
        <Changes run={run} />
      </Section>

      <Section id="bmRuns" title="Runs and settings">
        <Settings run={run} />
      </Section>
    </div>
  )
}
