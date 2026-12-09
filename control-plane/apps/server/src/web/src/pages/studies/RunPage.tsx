/**
 * Study run page (`/benchmarks?study=<id>&run=<srun id>`):
 * - Sibling config switcher bar to flip between models/configs on the same session in 1 click
 * - Clean 5-tile KPI strip (`Score`, `Duration`, `Messages sent`, `Agent spend`, `Eval spend`)
 * - Proper queued / starting / cancelled placeholders in `Grade` and `Replay`
 * - Friendly rubric titles (`RUBRIC_TITLES`) and de-jargoned pairwise comparisons
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studyRuns as runsApi, type StudyRunResult } from '@/lib/api'
import { RUBRIC_TITLES, type RubricName } from '@/lib/study-rubrics'
import { Alert, Badge } from '@/components/ui/misc'
import { Tile } from '@/components/ui/tile'
import { cn } from '@/lib/utils'
import { Comparisons, Grade, ScoreBadge } from '../benchmarks/grade-parts'
import { HARNESS_LABEL } from '../benchmarks/sides'
import {
  OnThisPage,
  PageHead,
  Pill,
  POLL_MS,
  Reconnecting,
  Section,
  SessionLink,
  TableSkeleton,
  day,
  duration,
  money,
  plural,
  scoreTone,
  transient,
} from '../benchmarks/parts'
import { Changes, Replay, SettingsFacts, replayTail, type ReplayRun } from '../benchmarks/replay-parts'
import { deleteCachedRun, getCachedRun, setCachedRun } from './cache'
import { LiveCalls } from './LiveCalls'
import { RunProgress, runStatusLabel, runTone, shortLabel, shortModel } from './parts'

type Any = Record<string, unknown>
const obj = (x: unknown): Any => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Any) : {})
const str = (x: unknown) => (typeof x === 'string' ? x : '')
const capFirst = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

function labelsOf(r: StudyRunResult, rubric: string): Record<string, string[]> | undefined {
  const graded = r.settings.rubrics?.grading
  const by = graded && (rubric === 'session' || rubric === 'session_answer') ? graded[rubric] : null
  return by ? Object.fromEntries(by.criteria.map((c) => [c.name, c.labels.map((l) => l.label)])) : undefined
}

function rubricTitle(raw: string): string {
  if (raw === 'session' || raw === 'session_answer') return RUBRIC_TITLES[raw as RubricName]
  return raw ? `${raw.replace(/_/g, ' ')} rubric` : ''
}

export function RunPage({
  id,
  studyId,
  onHome,
  onStudy,
  onSession,
  onRun,
}: {
  id: string
  studyId?: string | null
  onHome: () => void
  onStudy: (study: string) => void
  onSession: (study: string, session: string) => void
  onRun: (study: string, run: string) => void
}) {
  const [r, setR] = useState<StudyRunResult | null>(() => getCachedRun(id, studyId))
  const [missing, setMissing] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const run = useMemo<ReplayRun | null>(
    () =>
      r && {
        detail: r.detail,
        blobs: r.blobs,
        harness: r.harness,
        model: r.config.servedAs,
        blob: (name) => runsApi.blob(r.id, name),
        transcript: () => runsApi.transcript(r.id),
      },
    [r],
  )

  useEffect(() => {
    let active = true
    let timer: number | undefined
    setR(getCachedRun(id, studyId))
    setMissing(false)
    setFailure(null)
    const load = () =>
      runsApi
        .get(id, studyId)
        .then((res) => {
          if (!active) return
          setCachedRun(res.run, studyId)
          setR(res.run)
          setFailure(null)
          if (res.run.status === 'queued' || res.run.status === 'running') timer = window.setTimeout(load, POLL_MS)
        })
        .catch((e) => {
          if (!active) return
          if (e instanceof ApiError && e.status === 404) {
            deleteCachedRun(id, studyId)
            setR(null)
            setMissing(true)
          } else {
            setFailure(e as Error)
            if (transient(e)) timer = window.setTimeout(load, POLL_MS)
          }
        })
    void load()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [id, studyId])

  const session = r?.title || r?.sessionId || ''
  const trail = [
    { label: 'Benchmarks', go: onHome },
    ...(r
      ? [
          { label: r.studyLabel, go: () => onStudy(r.studyId) },
          {
            label: session.length > 60 ? `${session.slice(0, 60)}…` : session,
            go: () => onSession(r.studyId, r.sessionId),
          },
        ]
      : []),
  ]
  if (!r || !run) {
    return (
      <div className="flex flex-col gap-4">
        <PageHead trail={trail} title={missing ? 'Run not found' : failure ? 'Could not load run' : 'Loading run…'} />
        {failure ? (
          <Alert>
            {failure.message}
            {transient(failure) ? ' — reload to try again.' : ''}
          </Alert>
        ) : missing ? null : (
          <TableSkeleton rows={5} cols={5} />
        )}
      </div>
    )
  }

  const sent = Array.isArray(r.detail.runs) ? r.detail.runs.length : 0
  const isLive = r.status === 'queued' || r.status === 'running'
  const hasTranscript = r.blobs.includes('transcript')
  const grade = obj(r.detail.grade)
  const rubricKey = str(grade.rubric)

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={shortLabel(r.config.label)}
          chips={
            <>
              <Pill tone={runTone(r.status)}>{runStatusLabel(r.status)}</Pill>
              {r.config.role === 'baseline' ? <Badge>Baseline</Badge> : null}
              {failure && transient(failure) ? <Reconnecting /> : null}
            </>
          }
          actions={
            <div className="flex items-center gap-3">
              <SessionLink id={r.sessionId} className="text-[13px] font-medium">
                Original session →
              </SessionLink>
              {r.score !== null ? <ScoreBadge score={r.score} verdict={r.verdict} /> : null}
            </div>
          }
          facts={[
            HARNESS_LABEL[r.harness] ?? r.harness,
            r.repo ?? 'No repository',
            r.config.servedAs && !r.config.servedAs.startsWith('tuneloop-') ? (
              <span key="served" className="font-mono text-[12px]">
                {shortModel(r.config.servedAs)}
              </span>
            ) : null,
          ]}
        />

        {r.siblings && r.siblings.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1.5 rounded-panel border border-border bg-surface px-3 py-2 text-[12.5px] shadow-card">
            <span className="mr-1 text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
              Same session:
            </span>
            {r.siblings.map((sib) => {
              const active = sib.configId === r.config.id
              const name = sib.role === 'baseline' ? `Baseline (${shortLabel(sib.label)})` : shortLabel(sib.label)
              return (
                <button
                  key={sib.configId}
                  type="button"
                  disabled={active || !sib.runId}
                  onClick={() => sib.runId && onRun(r.studyId, sib.runId)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-control border px-2.5 py-1 transition-colors',
                    active
                      ? 'border-primary bg-tint-success/50 font-medium text-fg'
                      : sib.runId
                        ? 'border-border bg-surface text-muted-fg hover:border-primary/50 hover:text-fg'
                        : 'cursor-not-allowed border-border/60 text-subtle',
                  )}
                >
                  <span className="max-w-[200px] truncate font-mono text-[12px]">{name}</span>
                  {sib.score !== null ? (
                    <Pill tone={scoreTone(sib.score)}>{Math.round(sib.score * 100)}</Pill>
                  ) : sib.status ? (
                    <Pill tone={runTone(sib.status)}>{runStatusLabel(sib.status)}</Pill>
                  ) : null}
                </button>
              )
            })}
          </div>
        ) : null}

        <OnThisPage
          sections={[
            ['bmGrade', 'Grade'],
            ...(r.comparisons.length ? ([['bmJudge', 'Pairwise comparisons']] as Array<[string, string]>) : []),
            ['bmReplay', 'Replay'],
            ['bmChanges', 'Changes'],
            ['bmSettings', 'Settings'],
          ]}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Tile
          label="Score"
          value={r.score !== null ? String(Math.round(r.score * 100)) : '—'}
          sub={r.verdict ? capFirst(r.verdict) : r.status === 'ok' ? 'Pending grade' : runStatusLabel(r.status)}
        />
        <Tile
          label="Duration"
          value={duration(r.seconds)}
          sub={r.finishedAt ? `Completed ${day(r.finishedAt)}` : runStatusLabel(r.status)}
        />
        <Tile
          label="Messages sent"
          value={isLive ? '—' : String(sent)}
          sub={isLive ? 'Counted once run finishes' : 'Prompts & follow-up replies'}
        />
        <Tile label="Agent spend" value={money(r.costs.agent)} sub="Model calls during replay" />
        <Tile
          label="Eval spend"
          value={money(r.costs.support + r.costs.grade)}
          sub={`Grading ${money(r.costs.grade)} · Sim & env ${money(r.costs.support)}`}
        />
      </div>

      {r.progress ? (
        <div className="flex items-baseline gap-2 rounded-panel border border-border bg-surface px-3.5 py-2.5 shadow-card">
          <span className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">Live status</span>
          <RunProgress progress={r.progress} />
        </div>
      ) : null}

      {r.stoppedReason || r.error ? (
        <div
          className={cn(
            'rounded-panel border bg-surface px-3.5 py-2.5 text-[13px]',
            r.status === 'error' ? 'border-danger text-danger' : 'border-border text-muted-fg',
          )}
        >
          {r.status === 'error' ? (r.error ?? r.stoppedReason) : r.stoppedReason}
        </div>
      ) : null}

      <Section
        id="bmGrade"
        title="Grade"
        sub={
          [
            rubricKey ? rubricTitle(rubricKey) : 'Evaluated against reference changes & developer decisions',
            str(grade.model) ? shortModel(str(grade.model)) : '',
            grade.turns ? `${String(grade.turns)} grader turns` : '',
          ]
            .filter(Boolean)
            .join(' · ') || undefined
        }
      >
        {r.status === 'queued' && !grade.answer ? (
          <p className="text-[13px] text-muted-fg">Queued — grading runs automatically once replay finishes.</p>
        ) : r.status === 'running' && !grade.answer ? (
          <p className="text-[13px] text-muted-fg">Running — grading begins as soon as the agent finishes.</p>
        ) : r.status === 'cancelled' && !grade.answer ? (
          <p className="text-[13px] text-muted-fg">Run was cancelled before grading.</p>
        ) : (
          <Grade grade={grade} checks={r.checks} decisions={r.decisions} labels={labelsOf(r, rubricKey)} />
        )}
      </Section>

      {r.comparisons.length ? (
        <Section id="bmJudge" title="Pairwise comparisons" sub={plural(r.comparisons.length, 'comparison')}>
          <Comparisons
            list={r.comparisons}
            against={(c) => (
              <button
                type="button"
                className="font-mono text-[12.5px] text-left text-primary hover:underline"
                onClick={() => onRun(c.study.id, c.other.run)}
              >
                {shortLabel(c.other.label)}
                {c.study.id !== r.studyId ? (
                  <span className="font-sans text-muted-fg"> · in {c.study.label}</span>
                ) : null}
              </button>
            )}
          />
        </Section>
      ) : null}

      {r.recentCalls ? (
        <Section id="bmReplay" title="Replay" sub="Live stream of model calls, newest last">
          <LiveCalls calls={r.recentCalls} total={r.progress?.modelCalls ?? null} />
          <div className="text-[12px] text-muted-fg">
            The full interactive transcript with tool outputs appears once the run finishes.
          </div>
        </Section>
      ) : r.status === 'queued' ? (
        <Section id="bmReplay" title="Replay">
          <p className="text-[13px] text-muted-fg">Queued — replay timeline will appear once this run starts.</p>
        </Section>
      ) : r.status === 'running' && !hasTranscript ? (
        <Section id="bmReplay" title="Replay">
          <p className="text-[13px] text-muted-fg">Starting sandbox — live model calls will stream here shortly.</p>
        </Section>
      ) : r.status === 'cancelled' && !hasTranscript ? (
        <Section id="bmReplay" title="Replay">
          <p className="text-[13px] text-muted-fg">Run was cancelled before a transcript was recorded.</p>
        </Section>
      ) : (
        <Section
          id="bmReplay"
          title="Replay"
          sub={[`${plural(sent, 'message')} sent`, ...replayTail(r.detail)].join(' · ')}
        >
          <Replay run={run} />
        </Section>
      )}

      <Section id="bmChanges" title="Changes">
        {isLive ? (
          <p className="text-[13px] text-muted-fg">Agent file changes are collected once the run finishes.</p>
        ) : (
          <Changes run={run} />
        )}
      </Section>

      <Section id="bmSettings" title="Settings">
        <SettingsFacts run={run} />
      </Section>
    </div>
  )
}
