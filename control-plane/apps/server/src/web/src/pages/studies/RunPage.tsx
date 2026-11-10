/**
 * One study run: a kept session re-run under one config, as a task replay's
 * result page shows a cell (`benchmarks/ResultPage`): how it ended and what it
 * cost, the replay as one timeline (each message the simulated user sent,
 * what the candidate did, where the environment answered a call), the
 * candidate's changes, and its agent runs and settings. Grading is a later
 * piece (docs/session-config-replay.md, 5 to 8), so there is no score yet.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studyRuns as runsApi, type StudyRunResult } from '@/lib/api'
import { Alert } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { HARNESS_NAMES } from '../benchmarks/RunDialog'
import { OnThisPage, PageHead, Pill, Section, Tag, duration, money, transient } from '../benchmarks/parts'
import { Changes, Replay, Settings, replaySub, type ReplayRun } from '../benchmarks/replay-parts'
import type { Harness } from '@/lib/api'
import { Fact, runTone } from './parts'

export function RunPage({
  id,
  onBenchmarks,
  onStudy,
  onSession,
}: {
  id: string
  onBenchmarks: () => void
  onStudy: (study: string) => void
  onSession: (study: string, session: string) => void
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

  useEffect(() => {
    let live = true
    setR(null)
    setMissing(false)
    setFailure(null)
    runsApi
      .get(id)
      .then((res) => live && setR(res.run))
      .catch((e) => {
        if (!live) return
        if (e instanceof ApiError && e.status === 404) setMissing(true)
        else setFailure(e as Error)
      })
    return () => {
      live = false
    }
  }, [id])

  const session = r?.title || r?.sessionId || ''
  const trail = [
    { label: 'Benchmarks V2', go: onBenchmarks },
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

  const agentRuns = Array.isArray(r.detail.runs) ? r.detail.runs.length : 0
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
            </>
          }
          facts={[
            HARNESS_NAMES[r.harness as Harness] ?? r.harness,
            r.repo ?? 'no repo',
            <span key="served" className="font-mono text-[12px]">
              {r.config.servedAs}
            </span>,
          ]}
        />
        <OnThisPage
          sections={[
            ['bmReplay', 'Replay'],
            ['bmChanges', 'Changes'],
            ['bmRuns', 'Runs and settings'],
          ]}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact label="Time" value={duration(r.seconds)} sub={r.status} />
        <Fact label="Agent runs" value={String(agentRuns)} sub="the harness, once per message sent" />
        <Fact label="Agent" value={money(r.costs.agent)} sub="the candidate's calls" />
        <Fact label="Support" value={money(r.costs.support)} sub="simulated user and environment" />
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

      <Section id="bmReplay" title="Replay" sub={replaySub(r.detail)}>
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
