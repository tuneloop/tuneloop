/**
 * Study session page (`/benchmarks?study=<id>&session=<id>`):
 * Leads with the `Runs` comparison table across models/routing configs,
 * followed by the original session's reference diff and collapsible replay
 * fidelity notes.
 */
import { useEffect, useState } from 'react'
import { studies as studiesApi, type Study } from '@/lib/api'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { HARNESS_LABEL } from '../benchmarks/sides'
import {
  OnThisPage,
  PageHead,
  Pill,
  POLL_MS,
  Reconnecting,
  ScoreBar,
  Section,
  SessionLink,
  TableSkeleton,
  day,
  duration,
  money,
  plural,
  td,
  th,
  transient,
} from '../benchmarks/parts'
import { getCachedStudy, setCachedStudy } from './cache'
import { RunProgress, live, prepStatusLabel, runStatusLabel, runTone, shortLabel, studyUnitNoun } from './parts'
import { Reference } from './Reference'
import { isSignalStudy } from './results'

export function SessionPage({
  study: studyId,
  session: sessionId,
  onHome,
  onStudy,
  onRun,
}: {
  study: string
  session: string
  onHome: () => void
  onStudy: () => void
  onRun: (run: string) => void
}) {
  const [study, setStudy] = useState<Study | null>(() => getCachedStudy(studyId))
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    setStudy(getCachedStudy(studyId))
    let on = true
    let timer: number | undefined
    const load = () =>
      studiesApi
        .get(studyId)
        .then((res) => {
          if (!on) return
          setCachedStudy(res.study)
          setStudy(res.study)
          setError(null)
          if (live(res.study.status)) timer = window.setTimeout(load, POLL_MS)
        })
        .catch((e) => {
          if (!on) return
          setError(e as Error)
          if (transient(e)) timer = window.setTimeout(load, POLL_MS)
        })
    void load()
    return () => {
      on = false
      window.clearTimeout(timer)
    }
  }, [studyId])

  const trail = [{ label: 'Benchmarks', go: onHome }, ...(study ? [{ label: study.label, go: onStudy }] : [])]
  const s = study?.sessions.find((x) => x.sessionId === sessionId)
  if (!study || !s) {
    return (
      <div className="flex flex-col gap-4">
        <PageHead
          trail={trail}
          title={study ? 'Session not found in this study' : error ? 'Could not load study' : 'Loading session…'}
        />
        {error ? <Alert>{error.message}</Alert> : !study ? <TableSkeleton rows={4} cols={6} /> : null}
      </div>
    )
  }

  const bySignals = isSignalStudy(study)
  const canOpen = s.openable !== false

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={
            canOpen ? (
              <span className="line-clamp-2" title={s.firstPrompt ?? undefined}>
                {s.title || s.sessionId}
              </span>
            ) : (
              <span className="italic text-muted-fg">Teammate session</span>
            )
          }
          chips={error && transient(error) ? <Reconnecting /> : null}
          facts={[
            HARNESS_LABEL[s.harness] ?? s.harness,
            s.repo ?? 'No repository',
            s.startedAt ? `Started ${day(s.startedAt)}` : null,
            bySignals
              ? `${s.touched ?? 0} of ${s.turns ?? 0} turns re-routed`
              : s.turns
                ? plural(s.turns, 'turn')
                : null,
            `Prep: ${prepStatusLabel(s.prep)}`,
          ]}
          actions={
            canOpen ? (
              <SessionLink id={s.sessionId} className="text-[13px] font-medium">
                View original session →
              </SessionLink>
            ) : null
          }
        />
        {canOpen ? (
          <OnThisPage
            sections={[
              ['bmRuns', 'Runs'],
              ['bmReference', 'Original changes'],
            ]}
          />
        ) : null}
      </div>

      {!canOpen ? (
        <Alert tone="info">
          Prompts, original file diffs, and replay transcripts for this session are only visible to its owner, their
          team lead, or an organization admin. Aggregate run scores and costs remain visible below.
        </Alert>
      ) : null}

      {canOpen && s.prepError ? <Alert>Session preparation failed: {s.prepError}</Alert> : null}

      <Card id="bmRuns" className="scroll-mt-4 overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[16px]">Runs</CardTitle>
          <CardDescription>
            {canOpen
              ? 'Baseline first · click any row to inspect its rubric grade, pairwise comparisons, replay timeline, and diff'
              : 'Baseline first · scores, durations, and spend across each configuration'}
          </CardDescription>
        </CardHeader>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13.5px]">
            <thead>
              <tr>
                <th className={th}>{studyUnitNoun(bySignals)}</th>
                <th className={th}>Status</th>
                <th className={th}>Score</th>
                <th className={th}>Summary</th>
                <th className={cn(th, 'text-right')}>Duration</th>
                <th className={cn(th, 'text-right')}>Agent spend</th>
                <th className={cn(th, 'text-right')}>Eval spend</th>
              </tr>
            </thead>
            <tbody>
              {study.configs.map((c, i) => {
                const run = s.runs[c.id]
                const evalCost = run ? run.costs.support + run.costs.grade : null
                const clickable = Boolean(canOpen && run)
                return (
                  <tr
                    key={c.id}
                    className={cn(
                      'align-top [&:last-child>td]:border-b-0',
                      clickable && 'cursor-pointer hover:bg-muted',
                    )}
                    onClick={clickable ? () => onRun(run!.id) : undefined}
                  >
                    <td className={td}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {bySignals && c.role === 'candidate' ? (
                          <span className="font-mono text-[12px] font-semibold text-muted-fg">#{i}</span>
                        ) : null}
                        <span className="font-mono text-[13px] font-medium">{shortLabel(c.label)}</span>
                        {c.role === 'baseline' ? <Badge>Baseline</Badge> : null}
                      </div>
                    </td>
                    <td className={td}>
                      {run ? (
                        <>
                          <Pill tone={runTone(run.status)}>{runStatusLabel(run.status)}</Pill>
                          {run.reusedFrom ? (
                            <div className="mt-1 text-[11.5px] text-muted-fg">
                              Reused from {run.reusedFrom.studyLabel}
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-subtle">—</span>
                      )}
                    </td>
                    <td className={td} title={run?.verdict ?? undefined}>
                      {run?.score != null ? <ScoreBar score={run.score} /> : <span className="text-subtle">—</span>}
                    </td>
                    <td className={cn(td, 'max-w-[420px] text-[12.5px]', run?.status === 'error' && 'text-danger')}>
                      {run?.progress ? (
                        <RunProgress progress={run.progress} />
                      ) : canOpen && run?.reason ? (
                        run.reason
                      ) : (
                        <span className="text-subtle">—</span>
                      )}
                    </td>
                    <td className={cn(td, 'whitespace-nowrap text-right font-mono text-[12.5px]')}>
                      {run ? duration(run.seconds) : <span className="text-subtle">—</span>}
                    </td>
                    <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>
                      {run ? money(run.costs.agent) : <span className="text-subtle">—</span>}
                    </td>
                    <td
                      className={cn(td, 'whitespace-nowrap text-right font-mono')}
                      title={
                        run
                          ? `Grading: ${money(run.costs.grade)} · Simulated user & environment: ${money(run.costs.support)}`
                          : undefined
                      }
                    >
                      {evalCost !== null ? money(evalCost) : <span className="text-subtle">—</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {canOpen ? (
        <Section
          id="bmReference"
          title="Original session changes"
          sub="File changes replayed from the original session — used as the grading reference for each run"
        >
          <Reference study={study.id} session={s} />
        </Section>
      ) : null}
    </div>
  )
}
