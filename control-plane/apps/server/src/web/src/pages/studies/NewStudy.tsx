/**
 * "+ New study" (docs/studies.md): a rule's entries, each a match on the
 * published signals and the models to try for it, and the models to try for
 * Everything else (the default); each config is exactly one model per entry
 * plus one for Everything else. Then a baseline, and with a current-routing
 * one the base routing it runs, starting as the published lists, to swap out
 * models the Mining key can't be served; its sessions, chosen by hand from
 * any time and run whether or not the rule touches them (AL-258), and how
 * many more to pick at random from when; the effort the baseline and the
 * candidates start their harness at (AL-270), `high` for both unless changed;
 * and the settings the runs take. Starting it picks the sessions and runs
 * them: there is no second step. A session an earlier study already ran a
 * config of the same way reuses that run unless re-running is asked for, and
 * which will isn't known until sessions are picked, so the runs shown are the
 * most it makes.
 *
 * The configs, the checks and the estimate are the server's own code
 * (`lib/study-rule.ts`), so what the preview shows is what is made.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studies as studiesApi, type SessionListItem, type StudyOptions } from '@/lib/api'
import { modelList } from '@/lib/model-suggest'
import {
  STUDY_EFFORTS,
  checkStudyRule,
  effortLabel,
  entryName,
  expandStudy,
  meanSessionCost,
  ruleOf,
  studyEstimate,
  unservedModels,
  type StudyBase,
  type StudyEffort,
  type StudyEfforts,
  type StudyEntry,
  type StudyRule,
} from '@/lib/study-rule'
import { ModelInput } from '@/components/ModelInput'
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
import { SessionChooser } from './SessionChooser'

type Role = 'simulator' | 'environment' | 'grader'
const ROLES: ReadonlyArray<[Role, string]> = [
  ['simulator', 'Simulated user'],
  ['environment', 'Environment'],
  ['grader', 'Grader'],
]

type Baseline = 'routing' | 'model'
const BASELINES: ReadonlyArray<{ value: Baseline; label: string }> = [
  { value: 'routing', label: 'Base routing' },
  { value: 'model', label: 'One model' },
]

const EMPTY_ENTRY: StudyEntry = { match: {}, candidates: [] }

/** Every rung, and the harness's own default (no effort passed: ''). */
const EFFORT_CHOICES: ReadonlyArray<{ value: '' | StudyEffort; label: string }> = [
  ...STUDY_EFFORTS.map((e) => ({ value: e, label: e })),
  { value: '', label: 'Harness default' },
]
/** Both start here, so the baseline and the candidates are asked alike unless changed (AL-270). */
const DEFAULT_EFFORT: StudyEffort = 'high'

/** The base's lists as edited: each a comma-separated field, in fallback order, as the Routing page's are. */
interface BaseText {
  default: string
  rules: Array<{ match: Record<string, string[]>; models: string }>
}

const textOf = (base: StudyBase): BaseText => ({
  default: base.default.join(', '),
  rules: base.rules.map((r) => ({ match: r.match, models: r.models.join(', ') })),
})

export function NewStudy({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState('')
  const [baseText, setBaseText] = useState<BaseText | null>(null)
  const [entries, setEntries] = useState<StudyEntry[]>([EMPTY_ENTRY])
  const [fallback, setFallback] = useState<string[]>([])
  const [baseline, setBaseline] = useState<Baseline>('routing')
  const [baselineModel, setBaselineModel] = useState('')
  const [effortOf, setEffortOf] = useState<Record<keyof StudyEfforts, '' | StudyEffort>>({
    baseline: DEFAULT_EFFORT,
    candidates: DEFAULT_EFFORT,
  })
  const efforts: StudyEfforts = useMemo(
    () => ({ baseline: effortOf.baseline || null, candidates: effortOf.candidates || null }),
    [effortOf],
  )
  const [chosen, setChosen] = useState<SessionListItem[]>([])
  const [sessions, setSessions] = useState('10')
  const sessionRange = useSessionRange('30')
  const [parallel, setParallel] = useState('')
  const [support, setSupport] = useState<Record<Role, string>>({ grader: '', simulator: '', environment: '' })
  const [force, setForce] = useState(false)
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
        setBaseText((b) => b ?? (o.base ? textOf(o.base) : null))
      })
      .catch((e) => on && setLoadError(e as Error))
    return () => {
      on = false
    }
  }, [rangeKey, badRange])

  const data = options?.data ?? null
  const current = options?.key === rangeKey && !loadError
  // An entry with nothing picked is left out, so a study can change the default alone.
  const rule: StudyRule = useMemo(() => ruleOf(entries, fallback), [entries, fallback])
  // An entry for all signals is Everything else (AL-253), which then needs no models of its own.
  const forAll = rule.rules.some((e) => Object.keys(e.match).length === 0)
  const checked = useMemo(() => (data ? checkStudyRule(rule, data.signals, data.models) : null), [data, rule])
  const base: StudyBase | null = useMemo(
    () =>
      baseText && {
        default: modelList(baseText.default),
        rules: baseText.rules.map((r) => ({ match: r.match, models: modelList(r.models) })),
      },
    [baseText],
  )
  const planned = useMemo(() => {
    if (!base || !checked || 'error' in checked) return null
    return expandStudy(base, checked.rule, efforts).configs
  }, [base, checked, efforts])
  // As the server checks it: every config's lists, and the base's when the baseline runs it.
  const unserved = useMemo(
    () =>
      data && base && planned
        ? unservedModels([...(baseline === 'routing' ? [base] : []), ...planned.map((c) => c.routing)], data.models)
        : null,
    [data, base, planned, baseline],
  )
  const runsOn = planned ? planned.filter((c) => !(baseline === 'routing' && c.sameAsBase)) : []
  // Those picked at random, besides the chosen.
  const wanted = Math.round(Number(sessions))
  const total = chosen.length + (wanted > 0 ? wanted : 0)
  const configs = runsOn.length + 1 // the baseline too
  const estimate =
    data && total > 0
      ? studyEstimate({
          meanSessionUsd: meanSessionCost({
            chosenUsd: chosen.map((s) => s.costUsd),
            atRandom: wanted,
            rangeMeanUsd: data.sessions.meanCostUsd,
          }),
          sessions: total,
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
              ? sentence(checked.error)
              : unserved
                ? sentence(unserved)
                : !runsOn.length
                  ? 'Every combination is the base routing, which is the baseline: try other models.'
                  : runsOn.length > data.limits.configs
                    ? `${runsOn.length} configs: a study runs at most ${data.limits.configs} besides its baseline.`
                    : !(wanted >= 0)
                      ? 'Ask for 0 or more sessions at random.'
                      : total < 1
                        ? 'Choose a session, or ask for some at random.'
                        : total * configs > data.limits.runs
                          ? `${total * configs} runs: a study runs at most ${data.limits.runs}.`
                          : baseline === 'model' && !baselineModel
                            ? 'Pick the baseline’s model.'
                            : !(parallelN >= 1)
                              ? 'Run at least one at a time.'
                              : null

  async function submit() {
    if (why || !checked || 'error' in checked || !base) return
    setBusy(true)
    setError(null)
    try {
      const { study } = await studiesApi.create({
        label: name.trim(),
        rule: checked.rule,
        ...(baseline === 'routing' ? { base, baseline: { routing: true } } : { baseline: { model: baselineModel } }),
        sessions: wanted,
        chosen: chosen.map((s) => s.id),
        ...sessionRange.range,
        settings: { parallel: parallelN, ...support },
        effort: efforts,
        force,
      })
      onCreated(study.id)
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const setEntry = (i: number, next: StudyEntry) => setEntries((es) => es.map((e, j) => (j === i ? next : e)))
  const models = (data?.models ?? []).map((m) => ({ value: m, label: m }))
  const choices = useMemo(() => (data?.models ?? []).map((ref) => ({ ref })), [data])
  const servable = useMemo(() => new Set(data?.models ?? []), [data])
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
            {busy ? 'Starting…' : `Start study · ${force ? '' : 'up to '}${plural(estimate?.runs ?? 0, 'run')}`}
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
          <p className="-mt-2 text-[12px] text-muted-fg">
            Each config is exactly these entries, one model each, plus Everything else. None of the published
            routing&rsquo;s rules are in it.
          </p>
          {entries.map((entry, i) => (
            <div key={i} className="flex flex-col gap-2.5 rounded-control border border-border bg-muted px-3 py-3">
              <div className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
                When
                <button
                  type="button"
                  className="ml-auto text-[12px] font-normal normal-case tracking-normal text-muted-fg hover:text-danger"
                  onClick={() => setEntries((es) => es.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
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
            <MultiSelect all="Pick models" noun="models" options={models} value={fallback} onChange={setFallback} />
            <p className="text-[12px] text-muted-fg">
              {forAll
                ? 'An entry for all signals is Everything else, so leave this empty: every turn no other entry matches goes to that entry’s models.'
                : 'Every turn no entry matches goes here, harness prompts such as titles included.'}{' '}
              Nothing stands behind it: a request its model can&rsquo;t serve fails, as it would if published.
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

        <div className="flex flex-col gap-2">
          <Label>Effort</Label>
          <p className="-mt-1 text-[12px] text-muted-fg">
            What the harness starts every turn at, whatever model the turn routes to; the gateway rounds it to the rungs
            each model has. A candidate at another effort than the baseline touches every turn.
          </p>
          <div className="flex flex-wrap items-end gap-5">
            {(
              [
                ['baseline', 'Baseline'],
                ['candidates', 'Candidates'],
              ] as const
            ).map(([who, label]) => (
              <div key={who} className="flex flex-col gap-1.5">
                <Label htmlFor={`study-effort-${who}`}>{label}</Label>
                <Select
                  id={`study-effort-${who}`}
                  className="w-[180px]"
                  value={effortOf[who]}
                  onChange={(e) => setEffortOf((s) => ({ ...s, [who]: e.target.value as '' | StudyEffort }))}
                >
                  {EFFORT_CHOICES.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </div>
            ))}
          </div>
        </div>

        {baseline === 'routing' && baseText ? (
          <div className="flex flex-col gap-2">
            <Label>Base routing</Label>
            <p className="-mt-1 text-[12px] text-muted-fg">
              What the baseline runs: the published routing. Its runs call on the Mining key, so swap out any model that
              key can&rsquo;t be served, such as a subscription&rsquo;s. The configs don&rsquo;t use it.
            </p>
            <div className="flex flex-col gap-2.5 rounded-control border border-border px-3 py-3">
              {baseText.rules.map((r, i) => (
                <BaseList
                  key={i}
                  label={entryName(r.match)}
                  value={r.models}
                  onChange={(models) =>
                    setBaseText((b) => b && { ...b, rules: b.rules.map((x, j) => (j === i ? { ...x, models } : x)) })
                  }
                  choices={choices}
                  servable={servable}
                />
              ))}
              <BaseList
                label="Everything else"
                value={baseText.default}
                onChange={(text) => setBaseText((b) => b && { ...b, default: text })}
                choices={choices}
                servable={servable}
              />
            </div>
          </div>
        ) : null}

        <div className="flex flex-col gap-2">
          <Label>Sessions</Label>
          <SessionChooser value={chosen} onChange={setChosen} />
        </div>
        <div className="flex flex-wrap items-end gap-5">
          <Field label={chosen.length ? 'And at random' : 'At random'}>
            <Input
              type="number"
              min={0}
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
              Those at random are picked from the ones the rule touches
              {chosen.length ? '; the range is theirs alone' : ''}.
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
        <label className="flex items-center gap-2 text-[12.5px] text-muted-fg">
          <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
          Re-run existing runs: run every config of every session again, reusing none an earlier study made
        </label>

        {planned ? (
          <div className="flex flex-col gap-1.5">
            <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Configs</div>
            <ul className="flex flex-col gap-1 text-[13px]">
              <li>
                <span className="font-medium">Baseline</span>
                <span className="text-muted-fg">
                  {' '}
                  ·{' '}
                  {effortLabel(
                    baseline === 'routing' ? 'the base routing' : baselineModel || 'pick a model',
                    efforts.baseline,
                  )}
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
          <Tile
            label={force ? 'Runs' : 'Runs, at most'}
            value={estimate?.runs ?? 0}
            sub={`sessions × ${plural(configs, 'config')}${force ? '' : ', less those earlier studies made'}`}
          />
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

const sentence = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}.`

/** One of the base's lists: what it is for, its models in fallback order, and those the Mining key can't be served. */
function BaseList({
  label,
  value,
  onChange,
  choices,
  servable,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  choices: Array<{ ref: string }>
  servable: Set<string>
}) {
  const unserved = modelList(value).filter((m) => !servable.has(m))
  return (
    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[180px_1fr] sm:items-start sm:gap-3">
      <div className="truncate pt-2 text-[13px] text-muted-fg" title={label}>
        {label}
      </div>
      <div className="flex flex-col gap-1">
        <ModelInput list value={value} onChange={onChange} choices={choices} />
        {unserved.length ? (
          <p className="text-[12px] text-danger">
            The Mining key can&rsquo;t be served <span className="font-mono">{unserved.join(', ')}</span>
          </p>
        ) : null}
      </div>
    </div>
  )
}
