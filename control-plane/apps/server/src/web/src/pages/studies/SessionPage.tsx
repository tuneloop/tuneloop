/**
 * One kept session of a study: what it is (its title, harness, repo,
 * start, how many of its turns the rule touches), a link to the original in
 * the Sessions view, its reference (what the session's own calls changed,
 * replayed, with its flags, in a frame that scrolls on its own), and its run
 * under each config, the baseline first, each opening its run page. Links to
 * both sit under its header, as a run's page has them. Read again while the
 * study is picking or running; a running run says what it is doing where an
 * ended one says why it stopped.
 */
import { useEffect, useState } from 'react'
import { studies as studiesApi, type Study } from '@/lib/api'
import { Alert } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import {
  OnThisPage,
  PageHead,
  Pill,
  POLL_MS,
  Reconnecting,
  Section,
  TableCard,
  day,
  duration,
  money,
  sessionHref,
  td,
  th,
  transient,
} from '../benchmarks/parts'
import { RunProgress, live, runTone } from './parts'
import { Reference } from './Reference'

export function SessionPage({
  study: studyId,
  session: sessionId,
  onBenchmarks,
  onStudy,
  onRun,
}: {
  study: string
  session: string
  onBenchmarks: () => void
  onStudy: () => void
  onRun: (run: string) => void
}) {
  const [study, setStudy] = useState<Study | null>(null)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    let on = true
    let timer: number | undefined
    const load = () =>
      studiesApi
        .get(studyId)
        .then((res) => {
          if (!on) return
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

  const trail = [{ label: 'Benchmarks V2', go: onBenchmarks }, ...(study ? [{ label: study.label, go: onStudy }] : [])]
  const s = study?.sessions.find((x) => x.sessionId === sessionId)
  if (!study || !s) {
    return (
      <div className="flex flex-col gap-4">
        <PageHead
          trail={trail}
          title={study ? 'This study did not keep that session' : error ? 'Could not load this study' : 'Loading…'}
        />
        {error ? <Alert>{error.message}</Alert> : null}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={
            <span className="line-clamp-2" title={s.firstPrompt ?? undefined}>
              {s.title || s.sessionId}
            </span>
          }
          chips={error && transient(error) ? <Reconnecting /> : null}
          facts={[
            s.harness,
            s.repo ?? 'no repo',
            s.startedAt ? `started ${day(s.startedAt)}` : null,
            `${s.touched ?? 0} of ${s.turns ?? 0} turns touched`,
            s.prep === 'queued' ? 'waiting for a prep' : `prep ${s.prep}`,
          ]}
          actions={
            <a href={sessionHref(s.sessionId)} className="text-[13px] text-primary hover:underline">
              The original session →
            </a>
          }
        />
        <OnThisPage
          sections={[
            ['bmReference', 'Reference'],
            ['bmRuns', 'Runs'],
          ]}
        />
      </div>
      {s.prepError ? <Alert>Its prep failed: {s.prepError}</Alert> : null}

      <Section
        id="bmReference"
        title="Reference"
        sub="what the session's own calls changed, replayed from where it started: what its runs are graded against"
      >
        <Reference study={study.id} session={s} />
      </Section>

      <Section id="bmRuns" title="Runs" sub="one per config, the baseline first">
        <TableCard>
          <table className="w-full border-collapse text-[13.5px]">
            <thead>
              <tr>
                <th className={th}>Config</th>
                <th className={th}>Status</th>
                <th className={cn(th, 'text-right')}>Score</th>
                <th className={th}>Why it stopped</th>
                <th className={cn(th, 'text-right')}>Agent runs</th>
                <th className={cn(th, 'text-right')}>Time</th>
                <th className={cn(th, 'text-right')}>Agent</th>
                <th className={cn(th, 'text-right')}>Support</th>
                <th className={cn(th, 'text-right')}>Grading</th>
              </tr>
            </thead>
            <tbody>
              {study.configs.map((c, i) => {
                const run = s.runs[c.id]
                return (
                  <tr
                    key={c.id}
                    className={cn('align-top [&:last-child>td]:border-b-0', run && 'cursor-pointer hover:bg-muted')}
                    onClick={run ? () => onRun(run.id) : undefined}
                  >
                    <td className={td}>
                      <span className="mr-2 font-medium">{c.role === 'baseline' ? 'Baseline' : `#${i}`}</span>
                      <span className={cn(c.role === 'baseline' && 'text-muted-fg')}>{c.label}</span>
                    </td>
                    <td className={td}>
                      {run ? (
                        <>
                          <Pill tone={runTone(run.status)}>{run.status}</Pill>
                          {run.reusedFrom ? (
                            <div className="mt-1 text-[12px] text-muted-fg">
                              reused from {run.reusedFrom.studyLabel}
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-subtle">—</span>
                      )}
                    </td>
                    <td className={cn(td, 'text-right font-mono')} title={run?.verdict ?? undefined}>
                      {run?.score != null ? Math.round(run.score * 100) : ''}
                    </td>
                    <td className={cn(td, 'max-w-[420px] text-[12.5px]', run?.status === 'error' && 'text-danger')}>
                      {run?.progress ? <RunProgress progress={run.progress} /> : (run?.reason ?? '')}
                    </td>
                    <td className={cn(td, 'text-right font-mono')}>{run ? run.agentRuns : ''}</td>
                    <td className={cn(td, 'whitespace-nowrap text-right font-mono text-[12.5px]')}>
                      {run ? duration(run.seconds) : ''}
                    </td>
                    <td className={cn(td, 'text-right font-mono')}>{run ? money(run.costs.agent) : ''}</td>
                    <td className={cn(td, 'text-right font-mono')}>{run ? money(run.costs.support) : ''}</td>
                    <td className={cn(td, 'text-right font-mono')}>{run ? money(run.costs.grade) : ''}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </TableCard>
      </Section>
    </div>
  )
}
