/**
 * One study run: a kept session re-run under one config: how it ended, its score
 * and what it cost; its grade against the session's reference and decisions
 * (the gates, the rubric's criteria with their evidence, each decision
 * marked); the judge's comparisons with the other configs' runs of the
 * session, each from this run's side, those of a study that reuses the run
 * named by it; the replay as one timeline (each
 * message the simulated user sent, what the candidate did, where the
 * environment answered a call); the candidate's changes, a patch per place;
 * and its settings. While it is queued or running it is read again, and says
 * what it is doing (AL-268); while it runs, its latest model calls stand in
 * for the replay, which it has only once it ends (AL-297). It never names an
 * agent run (AL-274): it counts the messages sent to the agent instead.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studyRuns as runsApi, type StudyRunResult } from '@/lib/api'
import { Alert } from '@/components/ui/misc'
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
  Tag,
  duration,
  money,
  plural,
  transient,
} from '../benchmarks/parts'
import { Changes, Replay, SettingsFacts, replayTail, type ReplayRun } from '../benchmarks/replay-parts'
import { LiveCalls } from './LiveCalls'
import { Fact, RunProgress, runTone } from './parts'

type Any = Record<string, unknown>
const obj = (x: unknown): Any => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Any) : {})
const str = (x: unknown) => (typeof x === 'string' ? x : '')

/** Each criterion's labels, best first, as the run's study graded it (`rubric`); none for a study made before. */
function labelsOf(r: StudyRunResult, rubric: string): Record<string, string[]> | undefined {
  const graded = r.settings.rubrics?.grading
  const by = graded && (rubric === 'session' || rubric === 'session_answer') ? graded[rubric] : null
  return by ? Object.fromEntries(by.criteria.map((c) => [c.name, c.labels.map((l) => l.label)])) : undefined
}

export function RunPage({
  id,
  onHome,
  onStudy,
  onSession,
  onRun,
}: {
  id: string
  onHome: () => void
  onStudy: (study: string) => void
  onSession: (study: string, session: string) => void
  onRun: (study: string, run: string) => void
}) {
  const [r, setR] = useState<StudyRunResult | null>(null)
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

  // Read again while it is queued or running, for what it is doing (AL-268), until it ends.
  useEffect(() => {
    let live = true
    let timer: number | undefined
    setR(null)
    setMissing(false)
    setFailure(null)
    const load = () =>
      runsApi
        .get(id)
        .then((res) => {
          if (!live) return
          setR(res.run)
          setFailure(null)
          if (res.run.status === 'queued' || res.run.status === 'running') timer = window.setTimeout(load, POLL_MS)
        })
        .catch((e) => {
          if (!live) return
          if (e instanceof ApiError && e.status === 404) setMissing(true)
          else {
            setFailure(e as Error)
            if (transient(e)) timer = window.setTimeout(load, POLL_MS)
          }
        })
    void load()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [id])

  const session = r?.title || r?.sessionId || ''
  const trail = [
    { label: 'Session Replay', go: onHome },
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
        <PageHead trail={trail} title={missing ? 'No such run' : failure ? 'Could not load this run' : 'Loading…'} />
        {failure ? (
          <Alert>
            {failure.message}
            {transient(failure) ? ' — reload to try again.' : ''}
          </Alert>
        ) : null}
      </div>
    )
  }

  // each time the harness ran, it was sent a message: the session's first, a later one, or an answer to its question
  const sent = Array.isArray(r.detail.runs) ? r.detail.runs.length : 0
  // A run's messages and changes are kept only once it ends (`finish_run`): until then, none is not zero.
  const live = r.status === 'queued' || r.status === 'running'
  const grade = obj(r.detail.grade)
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={r.config.label}
          chips={
            <>
              <Pill tone={runTone(r.status)}>{r.status}</Pill>
              {r.config.role === 'baseline' ? <Tag>baseline</Tag> : null}
              {failure && transient(failure) ? <Reconnecting /> : null}
            </>
          }
          actions={r.score !== null ? <ScoreBadge score={r.score} verdict={r.verdict} /> : null}
          facts={[
            HARNESS_LABEL[r.harness] ?? r.harness,
            r.repo ?? 'no repo',
            <span key="served" className="font-mono text-[12px]">
              {r.config.servedAs}
            </span>,
          ]}
        />
        <OnThisPage
          sections={[
            ['bmGrade', 'Grade'],
            ...(r.comparisons.length ? ([['bmJudge', 'Judge']] as Array<[string, string]>) : []),
            ['bmReplay', 'Replay'],
            ['bmChanges', 'Changes'],
            ['bmSettings', 'Settings'],
          ]}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Fact
          label="Score"
          value={r.score !== null ? String(Math.round(r.score * 100)) : '—'}
          sub={r.verdict ?? (r.status === 'ok' ? 'not graded yet' : r.status)}
        />
        <Fact label="Time" value={duration(r.seconds)} sub={r.status} />
        <Fact
          label="Messages sent"
          value={live ? '—' : String(sent)}
          sub={live ? 'counted once the run ends' : 'to the agent, answers to its questions included'}
        />
        <Fact label="Agent" value={money(r.costs.agent)} sub="the candidate's calls" />
        <Fact
          label="Support"
          value={money(r.costs.support + r.costs.grade)}
          sub={`grading ${money(r.costs.grade)} · simulated user and environment ${money(r.costs.support)}`}
        />
      </div>

      {r.progress ? (
        <div className="flex items-baseline gap-2 rounded-panel border border-border px-3 py-2">
          <span className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">Now</span>
          <RunProgress progress={r.progress} />
        </div>
      ) : null}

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

      <Section
        id="bmGrade"
        title="Grade"
        sub={
          [
            'against the session’s reference and decisions',
            str(grade.rubric) && `${str(grade.rubric).replace(/_/g, ' ')} rubric`,
            str(grade.model),
            grade.turns ? `${String(grade.turns)} turns` : '',
          ]
            .filter(Boolean)
            .join(' · ') || undefined
        }
      >
        <Grade grade={grade} checks={r.checks} decisions={r.decisions} labels={labelsOf(r, str(grade.rubric))} />
      </Section>

      {r.comparisons.length ? (
        <Section id="bmJudge" title="Judge" sub={plural(r.comparisons.length, 'comparison')}>
          <Comparisons
            list={r.comparisons}
            against={(c) => (
              <button
                type="button"
                className="text-left text-primary hover:underline"
                onClick={() => onRun(c.study.id, c.other.run)}
              >
                {c.other.label}
                {c.study.id !== r.studyId ? <span className="text-muted-fg"> · in {c.study.label}</span> : null}
              </button>
            )}
          />
        </Section>
      ) : null}

      {r.recentCalls ? (
        <Section id="bmReplay" title="Replay" sub="live: the agent’s model calls so far, newest last">
          <LiveCalls calls={r.recentCalls} total={r.progress?.modelCalls ?? null} />
          <div className="text-[12px] text-muted-fg">
            The full replay, with what each command returned, shows here once the run ends.
          </div>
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
        {live ? (
          <p className="text-[13px] italic text-muted-fg">The agent’s changes are collected once the run ends.</p>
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
