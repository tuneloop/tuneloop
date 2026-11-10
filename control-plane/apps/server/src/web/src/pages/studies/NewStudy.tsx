/**
 * "+ New study" (docs/studies.md): a rule's entries, each a match on the
 * published signals and the models to try for it, and optionally models to
 * try for everything else (the default); a baseline; how many sessions, and
 * from when; and the settings the runs take. Starting it picks the sessions
 * and runs them: there is no second step.
 *
 * The configs, the checks and the estimate are the server's own code
 * (`lib/study-rule.ts`), so what the preview shows is what is made.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studies as studiesApi, type StudyOptions } from '@/lib/api'
import { checkStudyRule, expandStudy, studyEstimate, type StudyEntry, type StudyRule } from '@/lib/study-rule'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input, Select } from '@/components/ui/input'
import { Alert, Field, Label } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import { Tile, TileGrid } from '@/components/ui/tile'
import { cn } from '@/lib/utils'
import { money, plural } from '../benchmarks/parts'
import { SessionRangeField, useSessionRange } from '../benchmarks/session-range'
import { SignalPicker } from '../benchmarks/signal-picker'

type Role = 'simulator' | 'environment' | 'grader'
const ROLES: ReadonlyArray<[Role, string]> = [
  ['simulator', 'Simulated user'],
  ['environment', 'Environment'],
  ['grader', 'Grader'],
]

type Baseline = 'routing' | 'model'
const BASELINES: ReadonlyArray<{ value: Baseline; label: string }> = [
  { value: 'routing', label: 'Published routing' },
  { value: 'model', label: 'One model' },
]

const EMPTY_ENTRY: StudyEntry = { match: {}, candidates: [] }

/** A match as sent: only the signals with a value picked. */
const stated = (match: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(match).filter(([, v]) => v.length))

export function NewStudy({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState('')
  const [entries, setEntries] = useState<StudyEntry[]>([EMPTY_ENTRY])
  const [fallback, setFallback] = useState<string[]>([])
  const [baseline, setBaseline] = useState<Baseline>('routing')
  const [baselineModel, setBaselineModel] = useState('')
  const [sessions, setSessions] = useState('10')
  const sessionRange = useSessionRange('30')
  const [parallel, setParallel] = useState('')
  const [support, setSupport] = useState<Record<Role, string>>({ grader: '', simulator: '', environment: '' })
  const [options, setOptions] = useState<{ key: string; data: StudyOptions } | null>(null)
  const [loadError, setLoadError] = useState<Error | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  const { key: rangeKey, bad: badRange } = sessionRange
  useEffect(() => {
    if (badRange) return
    let on = true
    setLoadError(null)
    studiesApi
      .options(JSON.parse(rangeKey) as { since?: string; until?: string })
      .then((o) => {
        if (!on) return
        setOptions({ key: rangeKey, data: o })
        // The defaults once, from the first answer; a later range leaves what was picked.
        setParallel((p) => p || String(o.defaults.parallel))
        setSupport((s) => (s.grader || !o.defaults.support ? s : o.defaults.support))
        setBaselineModel((m) => m || o.models[0] || '')
      })
      .catch((e) => on && setLoadError(e as Error))
    return () => {
      on = false
    }
  }, [rangeKey, badRange])

  const data = options?.data ?? null
  const current = options?.key === rangeKey && !loadError
  const rule: StudyRule = useMemo(
    () => ({
      rules: entries.map((e) => ({ match: stated(e.match), candidates: e.candidates })),
      default: fallback.length ? fallback : null,
    }),
    [entries, fallback],
  )
  const checked = useMemo(() => (data ? checkStudyRule(rule, data.signals, data.models) : null), [data, rule])
  const planned = useMemo(() => {
    if (!data?.base || !checked || 'error' in checked) return null
    return expandStudy(data.base, checked.rule).configs
  }, [data, checked])
  const runsOn = planned ? planned.filter((c) => !(baseline === 'routing' && c.sameAsBase)) : []
  const wanted = Math.round(Number(sessions))
  const configs = runsOn.length + 1 // the baseline too
  const estimate =
    data && wanted > 0
      ? studyEstimate({
          meanSessionUsd: data.sessions.meanCostUsd,
          sessions: wanted,
          configs,
          gradeUsd: data.planning.gradeUsd,
          replayUsd: data.planning.replayUsd,
        })
      : null
  const parallelN = Math.round(Number(parallel))

  const why = !name.trim()
    ? 'Name the study.'
    : badRange
      ? 'The range ends before it starts.'
      : loadError
        ? null
        : !current || !data
          ? 'Loading…'
          : data.unready
            ? data.unready
            : checked && 'error' in checked
              ? `${checked.error[0]!.toUpperCase()}${checked.error.slice(1)}.`
              : !runsOn.length
                ? 'Every combination is the published routing, which is the baseline: try other models.'
                : runsOn.length > data.limits.configs
                  ? `${runsOn.length} configs: a study runs at most ${data.limits.configs} besides its baseline.`
                  : !(wanted >= 1)
                    ? 'Ask for at least one session.'
                    : wanted * configs > data.limits.runs
                      ? `${wanted * configs} runs: a study runs at most ${data.limits.runs}.`
                      : baseline === 'model' && !baselineModel
                        ? 'Pick the baseline’s model.'
                        : !(parallelN >= 1)
                          ? 'Run at least one at a time.'
                          : null

  async function submit() {
    if (why || !checked || 'error' in checked) return
    setBusy(true)
    setError(null)
    try {
      const { study } = await studiesApi.create({
        label: name.trim(),
        rule: checked.rule,
        baseline: baseline === 'routing' ? { routing: true } : { model: baselineModel },
        sessions: wanted,
        ...sessionRange.range,
        settings: { parallel: parallelN, ...support },
      })
      onCreated(study.id)
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const setEntry = (i: number, next: StudyEntry) => setEntries((es) => es.map((e, j) => (j === i ? next : e)))
  const models = (data?.models ?? []).map((m) => ({ value: m, label: m }))
  const refused =
    error instanceof ApiError && Array.isArray(error.payload.errors)
      ? (error.payload.errors as Array<{ message?: string }>)
      : []

  return (
    <Dialog
      title="New study"
      onClose={onClose}
      footer={
        <>
          {why ? <span className="mr-auto text-[12.5px] text-muted-fg">{why}</span> : null}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy || Boolean(why)}>
            {busy ? 'Starting…' : `Start study · ${plural(estimate?.runs ?? 0, 'run')}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {error ? (
          <Alert>
            {error.message}
            {refused.length ? (
              <ul className="mt-1 list-disc pl-5">
                {refused.map((r, i) => (
                  <li key={i}>{r.message}</li>
                ))}
              </ul>
            ) : null}
          </Alert>
        ) : null}
        {loadError ? <Alert>Could not load what a study can be made with: {loadError.message}</Alert> : null}

        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Plans on Sonnet?" autoFocus />
        </Field>

        <div className="flex flex-col gap-3">
          <Label>Rule</Label>
          {entries.map((entry, i) => (
            <div key={i} className="flex flex-col gap-2.5 rounded-control border border-border bg-muted px-3 py-3">
              <div className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
                When
                {entries.length > 1 ? (
                  <button
                    type="button"
                    className="ml-auto text-[12px] font-normal normal-case tracking-normal text-muted-fg hover:text-danger"
                    onClick={() => setEntries((es) => es.filter((_, j) => j !== i))}
                  >
                    Remove
                  </button>
                ) : null}
              </div>
              <SignalPicker
                signals={data?.signals ?? []}
                value={entry.match}
                onChange={(signal, values) => setEntry(i, { ...entry, match: { ...entry.match, [signal]: values } })}
              />
              <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Try</div>
              <MultiSelect
                all="Pick models"
                noun="models"
                options={models}
                value={entry.candidates}
                onChange={(candidates) => setEntry(i, { ...entry, candidates })}
              />
            </div>
          ))}
          <button
            type="button"
            className="self-start text-[13px] text-primary hover:underline"
            onClick={() => setEntries((es) => [...es, EMPTY_ENTRY])}
          >
            + Add entry
          </button>
          <div className="flex flex-col gap-2 rounded-control border border-dashed border-border px-3 py-3">
            <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
              Everything else <span className="font-normal normal-case tracking-normal">(the default list)</span>
            </div>
            <MultiSelect
              all="The published default"
              noun="models"
              options={models}
              value={fallback}
              onChange={setFallback}
            />
            <p className="text-[12px] text-muted-fg">
              Each goes first, with the published default behind it for the requests it can&rsquo;t serve.
            </p>
          </div>
        </div>

        <Field label="Baseline">
          <div className="flex flex-wrap items-center gap-3">
            <Seg options={BASELINES} value={baseline} onChange={setBaseline} />
            {baseline === 'model' ? (
              <Select
                aria-label="Baseline model"
                className="w-[280px]"
                value={baselineModel}
                onChange={(e) => setBaselineModel(e.target.value)}
              >
                {(data?.models ?? []).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            ) : null}
          </div>
        </Field>

        <div className="flex flex-wrap items-end gap-5">
          <Field label="Sessions">
            <Input
              type="number"
              min={1}
              className="w-[100px] font-mono"
              value={sessions}
              onChange={(e) => setSessions(e.target.value)}
            />
          </Field>
          <SessionRangeField state={sessionRange} />
        </div>
        <div className="-mt-2 text-[13px] text-muted-fg">
          {current && data ? (
            <>
              <b className="font-mono text-fg">{data.sessions.pickable}</b>{' '}
              {data.sessions.pickable === 1 ? 'session' : 'sessions'} started in this range
              {data.sessions.meanCostUsd !== null ? <> · {money(data.sessions.meanCostUsd)} each on average</> : null}.
              Sessions are picked at random from those the rule touches.
            </>
          ) : (
            'Loading the sessions in this range…'
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
          {ROLES.map(([role, label]) => (
            <div key={role} className="flex flex-col gap-1.5">
              <Label htmlFor={`study-${role}`}>{label}</Label>
              <Select
                id={`study-${role}`}
                value={support[role]}
                onChange={(e) => setSupport((s) => ({ ...s, [role]: e.target.value }))}
              >
                {(data?.models ?? []).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            </div>
          ))}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="study-parallel">Parallel runs</Label>
            <Input
              id="study-parallel"
              inputMode="numeric"
              value={parallel}
              onChange={(e) => setParallel(e.target.value)}
            />
          </div>
        </div>

        {planned ? (
          <div className="flex flex-col gap-1.5">
            <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Configs</div>
            <ul className="flex flex-col gap-1 text-[13px]">
              <li>
                <span className="font-medium">Baseline</span>
                <span className="text-muted-fg">
                  {' '}
                  · {baseline === 'routing' ? 'the published routing' : baselineModel || 'pick a model'}
                </span>
              </li>
              {planned.map((c) => {
                const dropped = baseline === 'routing' && c.sameAsBase
                return (
                  <li key={c.label} className={cn(dropped && 'text-subtle line-through')}>
                    {c.label}
                    {dropped ? <span className="ml-1.5 no-underline"> (same as baseline)</span> : null}
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}

        <TileGrid>
          <Tile label="Runs" value={estimate?.runs ?? 0} sub={`sessions × ${plural(configs, 'config')}`} />
          <Tile
            label="Agents"
            value={estimate?.agentsUsd != null ? money(estimate.agentsUsd) : '—'}
            sub="a mean session’s cost, per run"
          />
          <Tile
            label="Support and grading"
            value={estimate?.supportUsd != null ? money(estimate.supportUsd) : '—'}
            sub={estimate?.supportUsd != null ? 'replay’s means per run' : 'no replays to go by yet'}
          />
          <Tile
            label="Total"
            tone="primary"
            value={estimate?.totalUsd != null ? `~${money(estimate.totalUsd)}` : '—'}
            sub={
              estimate?.supportUsd == null && estimate?.agentsUsd != null ? 'the agents alone, for now' : 'estimated'
            }
          />
        </TileGrid>
      </div>
    </Dialog>
  )
}
