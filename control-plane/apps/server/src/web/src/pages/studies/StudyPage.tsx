/**
 * One study: what it is (its configs, baseline and range), how far it has got
 * (sessions picked of wanted, runs done, comparisons judged, spend against
 * the estimate), its results once rated (each candidate against the
 * baseline, quality against cost, the leaderboard), its configs, and the sessions it kept with their references' flags
 * and each config's run and score, marked when it reuses an earlier study's
 * run of the session. A session opens its page, and a run's cell its run's.
 * Read again while it is picking, running or judging. Sessions and configs can
 * be added to it (AL-286) unless it was cancelled or failed; until it is rated
 * again, its ratings are those from before. All of that is its Results tab;
 * its Grading tab is what its grader and judge were told and asked, fixed
 * when it was made (`Rubrics.tsx`).
 */
import { useEffect, useMemo, useState } from 'react'
import { studies as studiesApi, type Study } from '@/lib/api'
import { Alert } from '@/components/ui/misc'
import { Button } from '@/components/ui/button'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Seg } from '@/components/ui/seg'
import { navigate } from '@/router'
import { cn } from '@/lib/utils'
import { Leaderboard, QualityCost, pct, signed } from '../benchmarks/Judging'
import {
  PageHead,
  Pill,
  POLL_MS,
  Reconnecting,
  Section,
  TableCard,
  day,
  money,
  plural,
  rangeText,
  scoreTone,
  td,
  th,
  transient,
} from '../benchmarks/parts'
import {
  Fact,
  PrepProgress,
  RunProgress,
  StudyStatusBadge,
  StudyStepsList,
  addable,
  flagName,
  live,
  runTone,
  shortModel,
} from './parts'
import { AddConfigs } from './AddConfigs'
import { AddSessions } from './AddSessions'
import { againstBaseline, studyView, type AgainstBaseline } from './results'
import { RubricsView } from './Rubrics'

type Tab = 'results' | 'grading'
const TABS: ReadonlyArray<{ value: Tab; label: string }> = [
  { value: 'results', label: 'Results' },
  { value: 'grading', label: 'Grading' },
]

const DROPPED: Record<string, string> = {
  untouched: 'the rule changes none of their turns',
  no_start: 'their start would not resolve in your repos',
}

export function StudyPage({
  id,
  welcome = false,
  onDismissWelcome,
  onBack,
  onSession,
  onRun,
}: {
  id: string
  welcome?: boolean
  onDismissWelcome?: () => void
  onBack: () => void
  onSession: (session: string) => void
  onRun: (run: string) => void
}) {
  const [study, setStudy] = useState<Study | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [cancelError, setCancelError] = useState<Error | null>(null)
  const [reload, setReload] = useState(0)
  const [adding, setAdding] = useState<'sessions' | 'configs' | null>(null)
  const [tab, setTab] = useState<Tab>('results')

  useEffect(() => {
    let on = true
    let timer: number | undefined
    const load = () =>
      studiesApi
        .get(id)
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
  }, [id, reload])

  async function cancel() {
    setCancelError(null)
    try {
      await studiesApi.cancel(id)
      setReload((n) => n + 1)
    } catch (e) {
      setCancelError(e as Error)
    }
  }

  /** Added to: it is picking again, so read it again, and go on polling. */
  function added() {
    setAdding(null)
    setReload((n) => n + 1)
  }

  const v = useMemo(() => (study ? studyView(study) : null), [study])
  if (!study || !v) {
    return error ? <Alert>{error.message}</Alert> : <div className="text-sm text-muted-fg">Loading…</div>
  }
  const candidates = study.configs.filter((c) => c.role === 'candidate')
  const rated = Object.keys(v.combined).length > 0
  const dropped = Object.entries(study.dropped)
  // A study made while the mining service had written no defaults has none until its replay loop starts.
  const rubrics = study.settings.rubrics
  const showing: Tab = rubrics ? tab : 'results'
  return (
    <div className="flex flex-col gap-6">
      <PageHead
        trail={[{ label: 'Benchmarks', go: onBack }]}
        title={study.label}
        chips={
          <>
            <StudyStatusBadge status={study.status} />
            {error && transient(error) ? <Reconnecting /> : null}
          </>
        }
        facts={[
          plural(candidates.length, 'config'),
          study.baselineModel ? `baseline ${shortModel(study.baselineModel)}` : 'baseline: the base routing',
          // The range is the random picks' alone: a study of chosen sessions only has none to show.
          study.sessionsWanted > study.sessionsChosen ? rangeText(study.since, study.until) : 'chosen sessions only',
          ...(study.force ? ['every run made again'] : []),
          `created ${day(study.createdAt)}`,
        ]}
        actions={
          <>
            {addable(study.status) ? (
              <>
                <Button size="sm" variant="outline" onClick={() => setAdding('sessions')}>
                  + Add sessions
                </Button>
                <Button size="sm" variant="outline" onClick={() => setAdding('configs')}>
                  + Add configs
                </Button>
              </>
            ) : null}
            {live(study.status) ? (
              <ConfirmButton idle="Cancel study" armed="Cancel it?" onConfirm={() => void cancel()} danger />
            ) : null}
          </>
        }
      />
      {adding === 'sessions' ? <AddSessions study={study} onClose={() => setAdding(null)} onAdded={added} /> : null}
      {adding === 'configs' ? <AddConfigs study={study} onClose={() => setAdding(null)} onAdded={added} /> : null}
      {welcome ? (
        <Alert tone="info">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex max-w-[760px] flex-col gap-1">
              <span className="font-semibold">Your first study is running</span>
              <span>
                Tuneloop is preparing an isolated repository environment, replaying your session under each model, and
                grading the results side by side. This runs in the background — while it finishes, you can also{' '}
                <button
                  type="button"
                  onClick={() => navigate('/gateway/keys')}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  connect your coding agents to the Gateway
                </button>{' '}
                to capture future sessions automatically.
              </span>
            </div>
            {onDismissWelcome && (
              <button
                type="button"
                onClick={onDismissWelcome}
                className="shrink-0 text-[12px] text-muted-fg hover:text-fg"
              >
                Dismiss
              </button>
            )}
          </div>
        </Alert>
      ) : null}
      {cancelError ? <Alert>{cancelError.message}</Alert> : null}
      {study.error ? <Alert>{study.error}</Alert> : null}
      {study.shortReason ? (
        <div className="rounded-control border border-border bg-muted px-4 py-2.5 text-[13px] text-muted-fg">
          Short: {study.shortReason}.
        </div>
      ) : null}
      {rubrics ? (
        <div>
          <Seg options={TABS} value={showing} onChange={setTab} />
        </div>
      ) : null}

      {showing === 'grading' && rubrics ? <RubricsView rubrics={rubrics} /> : null}
      {showing === 'results' ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <Fact
              label="Sessions"
              value={`${study.sessionsKept} / ${study.sessionsWanted}`}
              sub={[
                study.sessionsChosen ? `${study.sessionsChosen} chosen` : null,
                `${study.sessionsLabelled} labelled`,
              ]
                .filter(Boolean)
                .join(' · ')}
            />
            <Fact
              label="Runs"
              value={`${study.runsDone} / ${study.runs}`}
              sub={
                [
                  study.runsFailed ? `${study.runsFailed} failed` : null,
                  study.runsReused ? `${study.runsReused} reused` : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || 'done / queued'
              }
            />
            <Fact
              label="Spent"
              value={money(study.spentUsd)}
              sub={study.estimate.totalUsd !== null ? `of ~${money(study.estimate.totalUsd)}` : 'no estimate yet'}
            />
            <Fact
              label="Judged"
              value={`${study.judging.judged} / ${study.judging.comparisons}`}
              sub={
                study.judging.failed
                  ? `${study.judging.failed} failed · ${money(study.judging.costUsd)}`
                  : study.judging.comparisons
                    ? `${money(study.judging.costUsd)} judging`
                    : study.status === 'judging' || study.status === 'done'
                      ? 'nothing to compare'
                      : 'once its runs end'
              }
            />
            {/* A study with no draft (models alone, against one model) routes nothing, so it labels nothing. */}
            {study.configs.some((c) => c.draftId) ? (
              <Fact label="Labelling" value={money(study.selectCostUsd)} sub="picking its sessions" />
            ) : (
              <Fact label="Labelling" value="—" sub="none: each config is one model" />
            )}
          </div>

          {rated || study.results.stats.length ? (
            <>
              <Section
                title="Against the baseline"
                sub={
                  rated
                    ? // Rated before sessions or configs were added: rated again once they have run.
                      `combined rating, the baseline at 1000, with the 90% interval${live(study.status) ? ' · from before what was just added' : ''}`
                    : 'not rated yet'
                }
              >
                <Against rows={againstBaseline(study)} />
              </Section>
              <Section title="Quality against cost" sub="combined rating against agent cost per session">
                <QualityCost v={v} />
              </Section>
              <Section title="Leaderboard" sub="sortable · click a header">
                <Leaderboard v={v} />
              </Section>
            </>
          ) : null}

          <Section title="Configs" sub={plural(candidates.length, 'candidate') + ' and the baseline'}>
            <TableCard>
              <table className="w-full border-collapse text-[13.5px]">
                <thead>
                  <tr>
                    <th className={th}>Config</th>
                    <th className={th}>Served as</th>
                  </tr>
                </thead>
                <tbody>
                  {study.configs.map((c, i) => (
                    <tr key={c.id} className="[&:last-child>td]:border-b-0">
                      <td className={td}>
                        {/* The number the sessions table heads this config's runs with. */}
                        <span className="mr-2 font-medium">{c.role === 'baseline' ? 'Baseline' : `#${i}`}</span>
                        <span className={cn(c.role === 'baseline' && 'text-muted-fg')}>{c.label}</span>
                      </td>
                      <td className={cn(td, 'font-mono text-[12.5px] text-muted-fg')}>{c.servedAs}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableCard>
          </Section>

          <Section title="Steps" sub="in order · a one-time step is skipped once it’s done on this machine">
            <StudyStepsList steps={study.steps} />
          </Section>

          <Section
            title="Sessions"
            sub={
              dropped.length
                ? dropped.map(([why, n]) => `${plural(n, 'session')} dropped: ${DROPPED[why] ?? why}`).join(' · ')
                : undefined
            }
          >
            {!study.sessions.length ? (
              <p className="text-[13px] italic text-muted-fg">
                {study.status === 'selecting' ? 'Picking sessions…' : 'No session kept.'}
              </p>
            ) : (
              <TableCard>
                <table className="w-full border-collapse text-[13.5px]">
                  <thead>
                    <tr>
                      <th className={th}>Session</th>
                      <th className={th}>Harness</th>
                      <th className={th}>Repo</th>
                      <th className={th}>Started</th>
                      <th className={cn(th, 'text-right')}>Touched</th>
                      <th className={th}>Preparing</th>
                      <th className={th}>Reference</th>
                      {study.configs.map((c) => (
                        <th key={c.id} className={th} title={c.label}>
                          {c.role === 'baseline' ? 'Baseline' : `#${study.configs.indexOf(c)}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {study.sessions.map((s) => (
                      <tr key={s.sessionId} className="[&:last-child>td]:border-b-0">
                        <td className={cn(td, 'max-w-[320px]')}>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onSession(s.sessionId)}
                              className="block min-w-0 truncate text-left text-primary hover:underline"
                              title={s.firstPrompt ?? s.title ?? s.sessionId}
                            >
                              {s.title || s.sessionId}
                            </button>
                            {s.chosen ? (
                              <span
                                className="shrink-0 text-[11px] text-subtle"
                                title="Chosen by hand: run whether or not the rule touches it"
                              >
                                chosen
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className={td}>{s.harness}</td>
                        <td className={cn(td, 'text-muted-fg')}>{s.repo ?? '—'}</td>
                        <td className={cn(td, 'whitespace-nowrap text-muted-fg')}>{day(s.startedAt)}</td>
                        <td className={cn(td, 'text-right font-mono')}>
                          {s.touched ?? 0} / {s.turns ?? 0}
                          {s.turns ? (
                            <span className="text-muted-fg"> · {Math.round((100 * (s.touched ?? 0)) / s.turns)}%</span>
                          ) : null}
                        </td>
                        <td className={td} title={s.prepError ?? undefined}>
                          <Pill tone={runTone(s.prep === 'failed' ? 'error' : s.prep)}>{s.prep}</Pill>
                          {s.prepProgress ? <PrepProgress progress={s.prepProgress} /> : null}
                        </td>
                        <td className={td}>
                          <ReferenceMark reference={s.reference} />
                        </td>
                        {study.configs.map((c) => {
                          const run = s.runs[c.id]
                          return (
                            <td key={c.id} className={td}>
                              {run ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => onRun(run.id)}
                                    title={
                                      [
                                        run.verdict,
                                        run.reason,
                                        run.reusedFrom ? `reused from ${run.reusedFrom.studyLabel}` : null,
                                      ]
                                        .filter(Boolean)
                                        .join(' · ') || undefined
                                    }
                                    className="inline-flex items-center gap-1 hover:opacity-80"
                                  >
                                    {run.score !== null ? (
                                      <Pill tone={scoreTone(run.score)}>{Math.round(run.score * 100)}</Pill>
                                    ) : (
                                      <Pill tone={runTone(run.status)}>{run.status}</Pill>
                                    )}
                                    {run.reusedFrom ? (
                                      <span className="text-[11px] text-subtle" aria-label="reused">
                                        ↺
                                      </span>
                                    ) : null}
                                  </button>
                                  {run.progress ? <RunProgress progress={run.progress} short /> : null}
                                </>
                              ) : (
                                <span className="text-subtle">—</span>
                              )}
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableCard>
            )}
          </Section>
        </>
      ) : null}
    </div>
  )
}

/** A kept session's reference, as the table marks it: its flags, else how much it changed. */
function ReferenceMark({ reference: ref }: { reference: Study['sessions'][number]['reference'] }) {
  if (!ref) return <span className="text-subtle">—</span>
  if (!ref.flags.length) {
    return (
      <span className="whitespace-nowrap text-[12.5px] text-muted-fg" title={ref.empty ?? undefined}>
        {ref.empty
          ? 'no changes'
          : plural(ref.files, 'file') + (ref.checkouts > 1 ? ` in ${ref.checkouts} checkouts` : '')}
      </span>
    )
  }
  return (
    <span className="flex flex-wrap gap-1">
      {ref.flags.map((f) => (
        <span key={f.kind} title={f.why}>
          <Pill tone="mid">{flagName(f.kind)}</Pill>
        </span>
      ))}
    </span>
  )
}

const CALL: Record<AgainstBaseline['call'], [string, 'good' | 'mid' | 'bad' | 'none']> = {
  better: ['better', 'good'],
  worse: ['worse', 'bad'],
  unclear: ['no clear difference', 'mid'],
  unrated: ['not rated', 'none'],
}

/** Each candidate against the baseline: its rating's distance with the interval, and its agent's cost beside it. */
function Against({ rows }: { rows: AgainstBaseline[] }) {
  return (
    <TableCard>
      <table className="w-full border-collapse text-[13.5px]">
        <thead>
          <tr>
            <th className={th}>Config</th>
            <th className={th}>Against the baseline</th>
            <th className={cn(th, 'text-right')}>Rating</th>
            <th className={cn(th, 'text-right')}>90% interval</th>
            <th className={cn(th, 'text-right')}>Agent cost / session</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const [text, tone] = CALL[r.call]
            return (
              <tr key={r.config} className="[&:last-child>td]:border-b-0">
                <td className={td}>{r.name}</td>
                <td className={td}>
                  <Pill tone={tone}>{text}</Pill>
                </td>
                <td className={cn(td, 'text-right font-mono')}>{r.gap !== null ? signed(r.gap) : '—'}</td>
                <td className={cn(td, 'text-right font-mono text-muted-fg')}>
                  {r.low !== null && r.high !== null ? `[${signed(r.low)}, ${signed(r.high)}]` : '—'}
                </td>
                <td className={cn(td, 'text-right font-mono')}>
                  {r.savings === null
                    ? '—'
                    : r.savings >= 0
                      ? `${pct(r.savings)} cheaper`
                      : `${pct(-r.savings)} dearer`}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </TableCard>
  )
}
