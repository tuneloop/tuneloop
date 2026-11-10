/**
 * One study: what it is (its rule, baseline and range), how far it has got
 * (sessions picked of wanted, runs done, spend against the estimate), its
 * configs, and the sessions it kept with each config's run. Read again while
 * it is picking or running. Grading, judging and results are later pieces
 * (docs/session-config-replay.md, 5 to 8).
 */
import { useEffect, useState } from 'react'
import { studies as studiesApi, type Study } from '@/lib/api'
import { Alert } from '@/components/ui/misc'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { cn } from '@/lib/utils'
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
  sessionHref,
  td,
  th,
  transient,
} from '../benchmarks/parts'
import { StudyStatusBadge, live, ruleText, shortModel } from './parts'

const DROPPED: Record<string, string> = {
  untouched: 'the rule changes none of their turns',
  no_start: 'their start would not resolve in your repos',
}

const runTone = (status: string): 'good' | 'mid' | 'bad' | 'none' =>
  status === 'ok' ? 'good' : status === 'error' ? 'bad' : status === 'running' ? 'mid' : 'none'

export function StudyPage({ id, onBack }: { id: string; onBack: () => void }) {
  const [study, setStudy] = useState<Study | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [cancelError, setCancelError] = useState<Error | null>(null)
  const [reload, setReload] = useState(0)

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

  if (!study) {
    return error ? <Alert>{error.message}</Alert> : <div className="text-sm text-muted-fg">Loading…</div>
  }
  const candidates = study.configs.filter((c) => c.role === 'candidate')
  const dropped = Object.entries(study.dropped)
  return (
    <div className="flex flex-col gap-6">
      <PageHead
        trail={[{ label: 'Benchmarks V2', go: onBack }]}
        title={study.label}
        chips={
          <>
            <StudyStatusBadge status={study.status} />
            {error && transient(error) ? <Reconnecting /> : null}
          </>
        }
        facts={[
          ruleText(study.rule),
          study.baselineModel ? `baseline ${shortModel(study.baselineModel)}` : 'baseline: the published routing',
          rangeText(study.since, study.until),
          `created ${day(study.createdAt)}`,
        ]}
        actions={
          live(study.status) ? (
            <ConfirmButton idle="Cancel study" armed="Cancel it?" onConfirm={() => void cancel()} danger />
          ) : null
        }
      />
      {cancelError ? <Alert>{cancelError.message}</Alert> : null}
      {study.error ? <Alert>{study.error}</Alert> : null}
      {study.shortReason ? (
        <div className="rounded-control border border-border bg-muted px-4 py-2.5 text-[13px] text-muted-fg">
          Short: {study.shortReason}.
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact
          label="Sessions"
          value={`${study.sessionsKept} / ${study.sessionsWanted}`}
          sub={`${study.sessionsLabelled} labelled`}
        />
        <Fact
          label="Runs"
          value={`${study.runsDone} / ${study.runs}`}
          sub={study.runsFailed ? `${study.runsFailed} failed` : 'done / queued'}
        />
        <Fact
          label="Spent"
          value={money(study.spentUsd)}
          sub={study.estimate.totalUsd !== null ? `of ~${money(study.estimate.totalUsd)}` : 'no estimate yet'}
        />
        <Fact label="Labelling" value={money(study.selectCostUsd)} sub="picking its sessions" />
      </div>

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
                  <th className={th}>Prep</th>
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
                      <a
                        href={sessionHref(s.sessionId)}
                        className="block truncate text-primary hover:underline"
                        title={s.title ?? s.sessionId}
                      >
                        {s.title || s.sessionId}
                      </a>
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
                    </td>
                    {study.configs.map((c) => {
                      const status = s.runs[c.id]
                      return (
                        <td key={c.id} className={td}>
                          {status ? (
                            <Pill tone={runTone(status)}>{status}</Pill>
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
    </div>
  )
}

function Fact({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-panel border border-border bg-surface px-4 py-3 shadow-card">
      <div className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">{label}</div>
      <div className="mt-0.5 font-mono text-[18px] font-semibold">{value}</div>
      <div className="text-[12px] text-muted-fg">{sub}</div>
    </div>
  )
}
