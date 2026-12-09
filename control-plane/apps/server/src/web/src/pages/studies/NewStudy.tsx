/**
 * `+ New study` dialog (`docs/studies.md`):
 * - Top-level `Compare models | Route by signals` mode toggle (preventing out-of-viewport field mutations)
 * - Sensible pre-filled default study name
 * - Hand-picked sessions first, with `Random sessions` defaulting to `0` from the start
 * - Progressive disclosure for `Advanced settings` (effort, support models, parallelism, cache) and `Grading`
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
  sameAsBaseline,
  studyEstimate,
  unservedModels,
  usualModel,
  type StudyBase,
  type StudyEffort,
  type StudyEfforts,
  type StudyEntry,
  type StudyRule,
} from '@/lib/study-rule'
import { checkRubrics, editsOf, same, type RubricEdits } from '@/lib/study-rubrics'
import { ModelInput } from '@/components/ModelInput'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field, Label } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { SearchSelect } from '@/components/ui/search-select'
import { Seg } from '@/components/ui/seg'
import { isAdmin } from '@/lib/roles'
import { cn } from '@/lib/utils'
import { useSession } from '@/session'
import { money, plural } from '../benchmarks/parts'
import { SessionRangeField, useSessionRange } from '../benchmarks/session-range'
import { SessionChooser } from './SessionChooser'
import { RubricsEditor } from './Rubrics'
import { shortLabel, shortModel } from './parts'
import { EMPTY_ENTRY, EntriesEditor, EstimateTiles, sentence } from './study-form'

type Role = 'simulator' | 'environment' | 'grader'
const ROLES: ReadonlyArray<[Role, string]> = [
  ['simulator', 'Simulated user'],
  ['environment', 'Environment'],
  ['grader', 'Grader'],
]

const PICK_A_MODEL = { placeholder: 'Pick a model', search: 'Search models', noun: 'models' } as const

type StudyMode = 'models' | 'signals'
const STUDY_MODES: ReadonlyArray<{ value: StudyMode; label: string }> = [
  { value: 'models', label: 'Compare models' },
  { value: 'signals', label: 'Route by signals' },
]

type Baseline = 'routing' | 'model'
const BASELINES: ReadonlyArray<{ value: Baseline; label: string }> = [
  { value: 'routing', label: 'Current routing' },
  { value: 'model', label: 'Single model' },
]

const EFFORT_CHOICES: ReadonlyArray<{ value: '' | StudyEffort; label: string }> = [
  ...STUDY_EFFORTS.map((e) => ({ value: e, label: e })),
  { value: '', label: 'Harness default' },
]
const DEFAULT_EFFORT: StudyEffort = 'high'

interface BaseText {
  default: string
  rules: Array<{ match: Record<string, string[]>; models: string }>
}

const textOf = (base: StudyBase): BaseText => ({
  default: base.default.join(', '),
  rules: base.rules.map((r) => ({ match: r.match, models: r.models.join(', ') })),
})

function suggestedStudyName(sessions: SessionListItem[], bySignals: boolean): string {
  const dayLabel = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (sessions.length === 1) {
    const raw = (sessions[0]!.title ?? sessions[0]!.firstPrompt ?? '').replace(/\s+/g, ' ').trim()
    if (raw) {
      const clipped = raw.length > 44 ? `${raw.slice(0, 44)}…` : raw
      return `${clipped} · ${dayLabel}`
    }
  }
  return `${bySignals ? 'Routing study' : 'Model comparison'} · ${dayLabel}`
}

export function NewStudy({
  onClose,
  onCreated,
  initialChosen = [],
}: {
  onClose: () => void
  onCreated: (id: string) => void
  initialChosen?: SessionListItem[]
}) {
  const { me } = useSession()
  const admin = isAdmin(me?.user.role)
  const [bySignals, setBySignals] = useState(false)
  const [name, setName] = useState(() => suggestedStudyName(initialChosen, false))
  const [nameTouched, setNameTouched] = useState(false)
  const [baseText, setBaseText] = useState<BaseText | null>(null)
  const [entries, setEntries] = useState<StudyEntry[]>([EMPTY_ENTRY])
  const [fallback, setFallback] = useState<string[]>([])
  const [baselineKind, setBaselineKind] = useState<Baseline>('routing')
  const [baselineModel, setBaselineModel] = useState('')
  const [effortOf, setEffortOf] = useState<Record<keyof StudyEfforts, '' | StudyEffort>>({
    baseline: DEFAULT_EFFORT,
    candidates: DEFAULT_EFFORT,
  })
  const efforts: StudyEfforts = useMemo(
    () => ({ baseline: effortOf.baseline || null, candidates: effortOf.candidates || null }),
    [effortOf],
  )
  const [baselinePicked, setBaselinePicked] = useState(false)
  const [chosen, setChosen] = useState<SessionListItem[]>(initialChosen)
  // Always default random session sampling to 0 to prevent unexpected extra runs.
  const [sessions, setSessions] = useState('0')
  const sessionRange = useSessionRange('30')
  const [parallel, setParallel] = useState('')
  const [support, setSupport] = useState<Record<Role, string>>({ grader: '', simulator: '', environment: '' })
  const [force, setForce] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [rubrics, setRubrics] = useState<RubricEdits | null>(null)
  const [gradingOpen, setGradingOpen] = useState(false)
  const [options, setOptions] = useState<{ key: string; data: StudyOptions } | null>(null)
  const [loadError, setLoadError] = useState<Error | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!nameTouched) setName(suggestedStudyName(chosen, bySignals))
  }, [chosen, bySignals, nameTouched])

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
        setParallel((p) => p || String(o.defaults.parallel))
        setSupport((s) => (s.grader || !o.defaults.support ? s : o.defaults.support))
        setBaselineModel((m) => m || o.models[0] || '')
        setBaseText((b) => b ?? (o.base ? textOf(o.base) : null))
        setRubrics((r) => r ?? (o.defaults.rubrics ? editsOf(o.defaults.rubrics) : null))
      })
      .catch((e) => on && setLoadError(e as Error))
    return () => {
      on = false
    }
  }, [rangeKey, badRange])

  const data = options?.data ?? null
  const current = options?.key === rangeKey && !loadError

  useEffect(() => {
    if (baselinePicked || !data) return
    const usual = usualModel(chosen, data.models)
    if (usual) setBaselineModel(usual)
  }, [chosen, data, baselinePicked])

  const hasPublishedRouting = Boolean(data?.base)
  const baseline: Baseline = bySignals && hasPublishedRouting ? baselineKind : 'model'
  const rule: StudyRule = useMemo(
    () => (bySignals ? ruleOf(entries, fallback) : ruleOf([], fallback)),
    [bySignals, entries, fallback],
  )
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
    if (!checked || 'error' in checked) return null
    return expandStudy(base, checked.rule, efforts).configs
  }, [base, checked, efforts])

  const unserved = useMemo(
    () =>
      data && planned
        ? unservedModels(
            [...(baseline === 'routing' && base ? [base] : []), ...planned.map((c) => c.routing)],
            data.models,
          )
        : null,
    [data, base, planned, baseline],
  )
  const against = baseline === 'routing' ? { routing: true as const } : { model: baselineModel }
  const runsOn = planned ? planned.filter((c) => !sameAsBaseline(c, against, efforts.baseline)) : []
  const wanted = Math.round(Number(sessions))
  const randomCount = wanted > 0 ? wanted : 0
  const total = chosen.length + randomCount
  const configs = runsOn.length + 1
  const estimate =
    data && total > 0
      ? studyEstimate({
          meanSessionUsd: meanSessionCost({
            chosenUsd: chosen.map((s) => s.costUsd),
            atRandom: randomCount,
            rangeMeanUsd: data.sessions.meanCostUsd,
          }),
          sessions: total,
          configs,
          gradeUsd: data.planning.gradeUsd,
          replayUsd: data.planning.replayUsd,
        })
      : null
  const parallelN = Math.round(Number(parallel))
  const defaultRubrics = data?.defaults.rubrics ?? null
  const rubricsWhy = rubrics ? checkRubrics(rubrics) : null
  const edited = rubrics && defaultRubrics && !same(rubrics, editsOf(defaultRubrics)) ? rubrics : null

  const why = !name.trim()
    ? 'Enter a study name.'
    : randomCount > 0 && badRange
      ? 'End date must be after start date.'
      : loadError
        ? null
        : !current || !data
          ? 'Loading…'
          : data.unready
            ? data.unready
            : bySignals && data.unreadySignals
              ? data.unreadySignals
              : !bySignals && !fallback.length
                ? 'Pick at least one candidate model to try.'
                : checked && 'error' in checked
                  ? sentence(checked.error)
                  : unserved
                    ? sentence(unserved)
                    : baseline === 'model' && !baselineModel
                      ? 'Pick a baseline model.'
                      : !runsOn.length
                        ? baseline === 'routing'
                          ? 'Every combination matches the baseline routing — pick different candidate models.'
                          : 'Every candidate matches the baseline model — pick another model or change effort.'
                        : runsOn.length > data.limits.configs
                          ? `${runsOn.length} candidates exceeds the limit of ${data.limits.configs} per study.`
                          : !(wanted >= 0)
                            ? 'Random session count must be 0 or greater.'
                            : total < 1
                              ? 'Choose at least one session, or set random sessions above 0.'
                              : total * configs > data.limits.runs
                                ? `${total * configs} runs exceeds the limit of ${data.limits.runs} per study.`
                                : !(parallelN >= 1)
                                  ? 'Parallel runs must be at least 1.'
                                  : rubricsWhy

  async function submit() {
    if (why || !checked || 'error' in checked || (baseline === 'routing' && !base)) return
    setBusy(true)
    setError(null)
    try {
      const { study } = await studiesApi.create({
        label: name.trim(),
        rule: checked.rule,
        ...(baseline === 'routing'
          ? { base: base!, baseline: { routing: true } }
          : { baseline: { model: baselineModel } }),
        sessions: randomCount,
        chosen: chosen.map((s) => s.id),
        ...(randomCount > 0 ? sessionRange.range : {}),
        settings: { parallel: parallelN, ...support },
        ...(edited ? { rubrics: edited } : {}),
        effort: efforts,
        force,
      })
      onCreated(study.id)
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const models = (data?.models ?? []).map((m) => ({ value: m, label: m }))
  const choices = useMemo(() => (data?.models ?? []).map((ref) => ({ ref })), [data])
  const servable = useMemo(() => new Set(data?.models ?? []), [data])
  const refused =
    error instanceof ApiError && Array.isArray(error.payload.errors)
      ? (error.payload.errors as Array<{ message?: string }>)
      : []

  const effortSummary =
    effortOf.baseline === effortOf.candidates
      ? effortOf.baseline || 'harness default'
      : `baseline ${effortOf.baseline || 'default'} / candidates ${effortOf.candidates || 'default'}`
  const supportSummary =
    support.grader && support.grader === support.simulator && support.grader === support.environment
      ? shortModel(support.grader)
      : support.grader
        ? 'custom models'
        : 'default'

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
        {loadError ? <Alert>Could not load study options: {loadError.message}</Alert> : null}

        <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label="Study name">
            <Input
              value={name}
              onChange={(e) => {
                setNameTouched(true)
                setName(e.target.value)
              }}
              placeholder="e.g. Sonnet 4.6 vs Opus 4.6"
              autoFocus
            />
          </Field>
          <Field label="What to benchmark">
            <Seg
              options={STUDY_MODES}
              value={bySignals ? 'signals' : 'models'}
              onChange={(m) => {
                if (m === 'signals' && data?.unreadySignals) return
                setBySignals(m === 'signals')
              }}
            />
          </Field>
        </div>

        {data?.unreadySignals && !bySignals ? (
          <p className="-mt-3 text-[12px] text-muted-fg">Signal routing unavailable: {data.unreadySignals}</p>
        ) : null}

        {bySignals ? (
          <div className="flex flex-col gap-3 rounded-control border border-border p-3.5">
            <div className="flex flex-col gap-0.5">
              <div className="text-[13px] font-semibold text-fg">Signal routing rules</div>
              <p className="text-[12px] text-muted-fg">
                Route matching turns to candidate models. Picking multiple models on an entry expands into one routing
                config per combination.
              </p>
            </div>
            <EntriesEditor entries={entries} onChange={setEntries} signals={data?.signals ?? []} models={models} />
          </div>
        ) : null}

        <Field label={bySignals ? 'Everything else (default model)' : 'Models to try'}>
          <MultiSelect
            all="Pick models"
            noun="models"
            search="Search models"
            options={models}
            value={fallback}
            onChange={setFallback}
          />
          <p className="mt-1 text-[12px] text-muted-fg">
            {!bySignals
              ? 'Each selected model replays every session from start to finish and is graded against the original session.'
              : forAll
                ? 'A rule above already matches all signals, so leave this empty.'
                : 'Default model for turns no rule above matches (including background prompts like session titles).'}
          </p>
        </Field>

        <Field label="Baseline">
          <div className="flex flex-wrap items-center gap-3">
            {bySignals && hasPublishedRouting ? (
              <Seg options={BASELINES} value={baselineKind} onChange={setBaselineKind} />
            ) : null}
            {baseline === 'model' ? (
              <SearchSelect
                aria-label="Baseline model"
                className="w-[300px]"
                {...PICK_A_MODEL}
                options={models}
                value={baselineModel}
                onChange={(m) => {
                  setBaselinePicked(true)
                  setBaselineModel(m)
                }}
              />
            ) : null}
          </div>
          {baseline === 'model' ? (
            <p className="mt-1 text-[12px] text-muted-fg">
              Every candidate is compared and rated against this baseline model (prefilled from your selected sessions).
            </p>
          ) : baseText ? (
            <div className="mt-2 flex flex-col gap-2">
              <p className="text-[12px] text-muted-fg">
                Replays your published routing configuration. Replay runs use organization API keys and can&rsquo;t call
                pass-through subscription models — replace any highlighted below.
              </p>
              <div className="flex flex-col gap-2.5 rounded-control border border-border px-3 py-3">
                {baseText.rules.map((r, i) => (
                  <BaseList
                    key={i}
                    label={entryName(r.match)}
                    value={r.models}
                    onChange={(ms) =>
                      setBaseText(
                        (b) => b && { ...b, rules: b.rules.map((x, j) => (j === i ? { ...x, models: ms } : x)) },
                      )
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
        </Field>

        <div className="flex flex-col gap-3 rounded-control border border-border p-3.5">
          <div className="flex flex-col gap-1.5">
            <Label>Sessions to replay</Label>
            <SessionChooser value={chosen} onChange={setChosen} />
          </div>
          <div className="flex flex-wrap items-end gap-4 border-t border-border pt-3">
            <Field label={chosen.length ? 'Additional random sessions' : 'Random sessions'}>
              <Input
                type="number"
                min={0}
                className="w-[96px] font-mono"
                value={sessions}
                onChange={(e) => setSessions(e.target.value)}
              />
            </Field>
            {randomCount > 0 ? <SessionRangeField state={sessionRange} /> : null}
          </div>
          <div className="text-[12.5px] text-muted-fg">
            {randomCount === 0 ? (
              '0 random sessions — only the sessions you pick above will run. Increase above 0 to also sample sessions from a time window.'
            ) : current && data ? (
              <>
                <b className="font-mono text-fg">{data.sessions.pickable}</b> eligible{' '}
                {data.sessions.pickable === 1 ? 'session' : 'sessions'} in this window
                {data.sessions.meanCostUsd !== null ? <> · {money(data.sessions.meanCostUsd)} avg spend</> : null}.{' '}
                {bySignals
                  ? 'Random picks only keep sessions where a candidate re-routes at least one turn.'
                  : 'Random sessions are sampled from this window.'}
              </>
            ) : (
              'Checking eligible sessions in window…'
            )}
          </div>
        </div>

        {/* Progressive disclosure: Advanced settings */}
        <div className="flex flex-col gap-3 rounded-control border border-border px-3.5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              className="flex items-center gap-2 text-left text-[13px] font-medium text-fg"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <span aria-hidden>{advancedOpen ? '▾' : '▸'}</span>
              Advanced settings
            </button>
            <span className="text-[12px] text-muted-fg">
              Effort: <span className="font-mono text-fg">{effortSummary}</span> · Eval:{' '}
              <span className="font-mono text-fg">{supportSummary}</span> · {parallel || '—'} parallel
              {force ? ' · Cache off' : ''}
            </span>
          </div>
          {advancedOpen ? (
            <div className="flex flex-col gap-4 border-t border-border pt-3">
              <div className="flex flex-col gap-2">
                <Label>Reasoning effort</Label>
                <p className="-mt-1 text-[12px] text-muted-fg">
                  Starting effort passed to the coding agent on every turn (rounded by the gateway to each model’s
                  supported rungs).
                </p>
                <div className="flex flex-wrap items-end gap-4">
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

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                {ROLES.map(([role, label]) => (
                  <div key={role} className="flex flex-col gap-1.5">
                    <Label htmlFor={`study-${role}`}>{label}</Label>
                    <SearchSelect
                      id={`study-${role}`}
                      {...PICK_A_MODEL}
                      options={models}
                      value={support[role]}
                      onChange={(m) => setSupport((s) => ({ ...s, [role]: m }))}
                    />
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

              {admin ? (
                <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-muted-fg">
                  <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                  Re-run from scratch (do not reuse matching runs from earlier studies)
                </label>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Progressive disclosure: Grading & judging criteria */}
        {defaultRubrics && rubrics ? (
          <div className="flex flex-col gap-3 rounded-control border border-border px-3.5 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                className="flex items-center gap-2 text-left text-[13px] font-medium text-fg"
                aria-expanded={gradingOpen}
                onClick={() => setGradingOpen((open) => !open)}
              >
                <span aria-hidden>{gradingOpen ? '▾' : '▸'}</span>
                Grading & judging criteria
              </button>
              <Badge tone={edited ? 'warn' : 'muted'}>{edited ? 'Customized' : 'Default'}</Badge>
            </div>
            {gradingOpen ? (
              <div className="flex flex-col gap-3 border-t border-border pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[12px] text-muted-fg">
                    Applies to this study only and locks once started. Earlier runs are reused only when grading
                    criteria match.
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!edited}
                    onClick={() => setRubrics(editsOf(defaultRubrics))}
                  >
                    Reset to default
                  </Button>
                </div>
                <RubricsEditor value={rubrics} defaults={defaultRubrics} onChange={setRubrics} />
                {rubricsWhy ? <p className="text-[12.5px] text-danger">{rubricsWhy}</p> : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {planned ? (
          <div className="flex flex-col gap-1.5">
            <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
              {bySignals ? 'Routing configs in this study' : 'Models in this study'}
            </div>
            <ul className="flex flex-col gap-1 text-[13px]">
              <li>
                <Badge>Baseline</Badge>{' '}
                <span className="ml-1 font-mono text-[12.5px] text-muted-fg">
                  {effortLabel(
                    baseline === 'routing' ? 'Current routing' : shortModel(baselineModel) || 'pick a model',
                    efforts.baseline,
                  )}
                </span>
              </li>
              {planned.map((c) => {
                const dropped = sameAsBaseline(c, against, efforts.baseline)
                return (
                  <li key={c.label} className={cn('font-mono text-[12.5px]', dropped && 'text-subtle line-through')}>
                    {shortLabel(c.label)}
                    {dropped ? <span className="ml-1.5 font-sans no-underline">(same as baseline)</span> : null}
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}

        <EstimateTiles estimate={estimate} configs={configs} force={force} bySignals={bySignals} />
      </div>
    </Dialog>
  )
}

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
            Organization API keys can&rsquo;t serve <span className="font-mono">{unserved.join(', ')}</span>
          </p>
        ) : null}
      </div>
    </div>
  )
}
