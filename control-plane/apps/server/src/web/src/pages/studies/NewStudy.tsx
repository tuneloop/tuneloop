/**
 * `+ New study` dialog (`docs/internal/studies.md`, `docs/internal/benchmarks-ux.md`):
 * - Right-sized `max-w-[680px]` modal (expanding to `860px` only while editing rubrics)
 * - `Compare: Models | Routing configs` top-level mode toggle
 * - `Sessions -> Baseline -> Models` flow, with inline session picker when starting
 *   from 0 sessions and opt-in `+ Sample random sessions`
 * - Smart ranked `resolveBaseline` + 1-click `<Chip>` `CandidateModelPicker`
 * - Single unified `More options` disclosure (effort, parallel runs, eval models,
 *   cache, and customizable grading & judging criteria) + 1-line `StudyEstimateBar`
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { ApiError, studies as studiesApi, type SessionListItem, type StudyOptions } from '@/lib/api'
import { gatewayPath } from '@/lib/gateway-route'
import { modelList } from '@/lib/model-suggest'
import { resolveBaseline } from '@/lib/onboarding-models'
import { isAdmin } from '@/lib/roles'
import { formatSessionSpend } from '@/lib/session-format'
import {
  STUDY_EFFORTS,
  checkStudyRule,
  configModels,
  entryName,
  expandStudy,
  meanSessionCost,
  plannedMix,
  priceRatio,
  priceRatios,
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
import { cn } from '@/lib/utils'
import { ModelInput } from '@/components/ModelInput'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field, Label } from '@/components/ui/misc'
import { SearchSelect } from '@/components/ui/search-select'
import { Seg } from '@/components/ui/seg'
import { navigate } from '@/router'
import { useSession } from '@/session'
import { money } from '../benchmarks/parts'
import { SessionRangeControls, useSessionRange } from '../benchmarks/session-range'
import { RubricsEditor } from './Rubrics'
import { SessionChooser } from './SessionChooser'
import { shortLabel, shortModel } from './parts'
import {
  CandidateModelPicker,
  EMPTY_ENTRY,
  EntriesEditor,
  RuleModelPicker,
  SkipLongSessionsRow,
  StudyEstimateBar,
  sentence,
} from './study-form'
import {
  baseHasUnservedModels,
  defaultRandomSampleCount,
  formatModelChoices,
  initialMaxMessagesState,
  pruneBaselineCollision,
  resolveMaxMessages,
  suggestedStudyName,
} from './study-modal'

type Role = 'simulator' | 'environment' | 'grader'
const ROLES: ReadonlyArray<[Role, string]> = [
  ['simulator', 'Simulated user'],
  ['environment', 'Environment'],
  ['grader', 'Grader'],
]

const PICK_A_MODEL = { placeholder: 'Pick a model', search: 'Search models', noun: 'models' } as const

type StudyMode = 'models' | 'signals'
const STUDY_MODES: ReadonlyArray<{ value: StudyMode; label: string }> = [
  { value: 'models', label: 'Models' },
  { value: 'signals', label: 'Routing configs' },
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
  const [name, setName] = useState(() => suggestedStudyName({ sessions: initialChosen, bySignals: false }))
  const [nameTouched, setNameTouched] = useState(false)
  const [baseText, setBaseText] = useState<BaseText | null>(null)
  const [baseEditOpen, setBaseEditOpen] = useState(false)
  const [entries, setEntries] = useState<StudyEntry[]>([EMPTY_ENTRY])
  const [fallback, setFallback] = useState<string[]>([])
  const [baselineKind, setBaselineKind] = useState<Baseline>('routing')
  const [baselineModel, setBaselineModel] = useState('')
  const [baselinePicked, setBaselinePicked] = useState(false)

  const [effortOf, setEffortOf] = useState<Record<keyof StudyEfforts, '' | StudyEffort>>({
    baseline: DEFAULT_EFFORT,
    candidates: DEFAULT_EFFORT,
  })
  const [splitEffort, setSplitEffort] = useState(false)
  const efforts: StudyEfforts = useMemo(
    () => ({ baseline: effortOf.baseline || null, candidates: effortOf.candidates || null }),
    [effortOf],
  )
  const sameEffort = effortOf.baseline === effortOf.candidates

  const [chosen, setChosen] = useState<SessionListItem[]>(initialChosen)
  const [chooserOpen, setChooserOpen] = useState(() => initialChosen.length === 0)
  const [randomOpen, setRandomOpen] = useState(false)
  const [sessions, setSessions] = useState('0')
  const [skipLong, setSkipLong] = useState(() => initialMaxMessagesState().skipLong)
  const [maxMessages, setMaxMessages] = useState(() => initialMaxMessagesState().maxMessages)
  const sessionRange = useSessionRange('30')

  const [parallel, setParallel] = useState('')
  const [support, setSupport] = useState<Record<Role, string>>({ grader: '', simulator: '', environment: '' })
  const [force, setForce] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [rubrics, setRubrics] = useState<RubricEdits | null>(null)
  const [gradingOpen, setGradingOpen] = useState(false)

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
        setParallel((p) => p || String(o.defaults.parallel))
        setSupport((s) => (s.grader || !o.defaults.support ? s : o.defaults.support))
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

  const resolvedBaseline = useMemo(() => (data ? resolveBaseline(chosen, data.models) : null), [chosen, data])
  const matchedSessionModel = useMemo(() => (data ? usualModel(chosen, data.models) : null), [chosen, data])

  useEffect(() => {
    if (baselinePicked || !resolvedBaseline?.defaultBaseline) return
    setBaselineModel(resolvedBaseline.defaultBaseline)
  }, [baselinePicked, resolvedBaseline])

  useEffect(() => {
    if (bySignals || !sameEffort || !baselineModel) return
    setFallback((prev) => {
      const next = pruneBaselineCollision(prev, baselineModel, true)
      return next.length === prev.length ? prev : next
    })
  }, [bySignals, sameEffort, baselineModel])

  useEffect(() => {
    if (!nameTouched) {
      setName(
        suggestedStudyName({
          sessions: chosen,
          bySignals,
          candidates: fallback,
          baselineModel,
        }),
      )
    }
  }, [chosen, bySignals, fallback, baselineModel, nameTouched])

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
  const baseNeedsSwap = useMemo(() => baseHasUnservedModels(base, data?.models ?? []), [base, data])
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
  const maxMessagesCheck = resolveMaxMessages({ randomCount, skipLong, rawMaxMessages: maxMessages })
  const showRandom = randomOpen || randomCount > 0
  const total = chosen.length + randomCount
  const configs = runsOn.length + 1
  const ratios = data
    ? priceRatios(
        plannedMix({
          chosen,
          atRandom: randomCount,
          rangeMeanUsd: data.sessions.meanCostUsd,
          rangeMix: data.planning.rangeMix,
        }),
        data.planning.prices,
      )
    : {}
  const estimate =
    data && total > 0 && runsOn.length > 0
      ? studyEstimate({
          meanSessionUsd: meanSessionCost({
            chosenUsd: chosen.map((s) => s.costUsd),
            atRandom: randomCount,
            rangeMeanUsd: data.sessions.meanCostUsd,
          }),
          sessions: total,
          ...data.planning,
          priceRatios: [
            baseline === 'routing' ? 1 : priceRatio([baselineModel], ratios),
            ...runsOn.map((c) => priceRatio(configModels(c.model, c.routing), ratios)),
          ],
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
              : !(wanted >= 0)
                ? 'Random session count must be 0 or greater.'
                : 'invalid' in maxMessagesCheck
                  ? 'Message limit must be an integer of 1 or greater.'
                  : total < 1
                    ? 'Choose at least one session.'
                    : baseline === 'model' && !baselineModel
                      ? 'Pick a baseline model.'
                      : !bySignals && !fallback.length
                        ? 'Pick at least one model to try.'
                        : checked && 'error' in checked
                          ? sentence(checked.error)
                          : unserved
                            ? sentence(unserved)
                            : !runsOn.length
                              ? baseline === 'routing'
                                ? 'Every combination matches the baseline routing — pick different candidate models.'
                                : 'Every candidate matches the baseline model — pick another model or change effort.'
                              : runsOn.length > data.limits.configs
                                ? `${runsOn.length} candidates exceeds the limit of ${data.limits.configs} per study.`
                                : total * configs > data.limits.runs
                                  ? `${total * configs} runs exceeds the limit of ${data.limits.runs} per study.`
                                  : !(parallelN >= 1)
                                    ? 'Parallel runs must be at least 1.'
                                    : rubricsWhy

  async function submit() {
    if (why || !checked || 'error' in checked || (baseline === 'routing' && !base) || 'invalid' in maxMessagesCheck) {
      return
    }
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
        ...(randomCount > 0 ? { maxMessages: maxMessagesCheck.value } : {}),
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

  function enableRandomSample() {
    setRandomOpen(true)
    if (!(Math.round(Number(sessions)) > 0)) {
      setSessions(String(defaultRandomSampleCount(data?.sessions.pickable)))
    }
    if (chosen.length === 0) setChooserOpen(false)
  }

  function clearRandomSample() {
    setSessions('0')
    setRandomOpen(false)
    if (chosen.length === 0) setChooserOpen(true)
  }

  const formattedModels = useMemo(() => formatModelChoices(data?.models ?? []), [data])
  const modelSelectOptions = useMemo(
    () => formattedModels.map((c) => ({ value: c.ref, label: c.label })),
    [formattedModels],
  )
  const choices = useMemo(() => (data?.models ?? []).map((ref) => ({ ref })), [data])
  const servable = useMemo(() => new Set(data?.models ?? []), [data])
  const excludedCandidates = useMemo(
    () => (sameEffort && baselineModel ? new Set([baselineModel]) : undefined),
    [sameEffort, baselineModel],
  )

  const chosenKnownCosts = chosen.map((s) => s.costUsd).filter((c): c is number => c !== null)
  const chosenKnownUsd = chosenKnownCosts.length ? chosenKnownCosts.reduce((a, b) => a + b, 0) : null

  const refused =
    error instanceof ApiError && Array.isArray(error.payload.errors)
      ? (error.payload.errors as Array<{ message?: string }>)
      : []

  const effortSummary = sameEffort
    ? effortOf.baseline || 'harness default'
    : `${effortOf.baseline || 'default'} vs ${effortOf.candidates || 'default'}`
  const isSplitEffort = splitEffort || !sameEffort
  const signalsUnconfigured = Boolean(bySignals && data?.unreadySignals)

  return (
    <Dialog
      title="New study"
      onClose={onClose}
      className={moreOpen && gradingOpen ? 'max-w-[860px]' : 'max-w-[680px]'}
      footer={
        <>
          {why && !signalsUnconfigured ? <span className="mr-auto text-[12.5px] text-muted-fg">{why}</span> : null}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy || Boolean(why)}>
            {busy ? 'Starting…' : 'Start study'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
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
        {current && data?.unready ? <Alert tone="info">{data.unready}</Alert> : null}

        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label="Study name">
            <Input
              value={name}
              onChange={(e) => {
                setNameTouched(true)
                setName(e.target.value)
              }}
              placeholder="e.g. gpt-5.4 vs claude-sonnet-4-6"
            />
          </Field>
          <Field label="Compare">
            <Seg
              options={STUDY_MODES}
              value={bySignals ? 'signals' : 'models'}
              onChange={(m) => setBySignals(m === 'signals')}
            />
          </Field>
        </div>

        {signalsUnconfigured ? (
          <Alert tone="info">
            <div className="flex flex-col gap-2.5">
              <div>
                <div className="font-medium text-fg">
                  Signal routing needs published signals and a classifier model.
                </div>
                <p className="mt-0.5 text-[12.5px] text-muted-fg">
                  {admin
                    ? 'Load or define signals, select a classifier model, and publish your gateway config before comparing routing configs.'
                    : 'Ask an organization admin to configure and publish signals and a classifier in Gateway → Signals.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {admin ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      onClose()
                      navigate(gatewayPath('signals'))
                    }}
                  >
                    Open Gateway → Signals →
                  </Button>
                ) : null}
                <Button type="button" size="sm" variant="outline" onClick={() => setBySignals(false)}>
                  Compare models instead
                </Button>
              </div>
            </div>
          </Alert>
        ) : (
          <>
            {/* 1. Sessions */}
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Label>Sessions</Label>
                  {total > 0 ? (
                    <span className="text-[12px] text-muted-fg">
                      {chosen.length > 0 && randomCount > 0
                        ? `${chosen.length} selected + ${randomCount} random`
                        : chosen.length > 0
                          ? `${chosen.length} selected`
                          : `${randomCount} random`}
                      {chosenKnownUsd !== null && chosen.length > 0 ? ` · ${formatSessionSpend(chosenKnownUsd)}` : ''}
                    </span>
                  ) : null}
                </div>
                {!showRandom ? (
                  <button
                    type="button"
                    onClick={enableRandomSample}
                    className="text-[12.5px] font-medium text-primary hover:underline"
                  >
                    + Sample random sessions
                  </button>
                ) : null}
              </div>

              <SessionChooser value={chosen} onChange={setChosen} open={chooserOpen} onOpenChange={setChooserOpen} />

              {showRandom ? (
                <div className="flex flex-col gap-2 rounded-control border border-border bg-muted/25 px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-[13px]">
                    <span className="text-muted-fg">Sample</span>
                    <Input
                      aria-label="Random session count"
                      type="number"
                      min={1}
                      className="h-8 w-[76px] font-mono text-[13px]"
                      value={sessions}
                      onChange={(e) => setSessions(e.target.value)}
                    />
                    <span className="text-muted-fg">random sessions from</span>
                    <SessionRangeControls state={sessionRange} />
                    <button
                      type="button"
                      onClick={clearRandomSample}
                      className="ml-auto text-[12px] text-muted-fg hover:text-danger"
                    >
                      Remove
                    </button>
                  </div>
                  <SkipLongSessionsRow
                    skipLong={skipLong}
                    onSkipLongChange={setSkipLong}
                    maxMessages={maxMessages}
                    onMaxMessagesChange={setMaxMessages}
                  />
                  <div className="text-[12px] text-muted-fg">
                    {current && data ? (
                      <>
                        <b className="font-mono text-fg">{data.sessions.pickable}</b> eligible in window
                        {data.sessions.meanCostUsd !== null ? (
                          <> · {money(data.sessions.meanCostUsd)} avg spend</>
                        ) : null}
                        {bySignals ? ' · keeps sessions re-routed by a candidate' : null}
                      </>
                    ) : (
                      'Checking eligible sessions…'
                    )}
                  </div>
                </div>
              ) : null}
            </div>

            {/* 2. Baseline */}
            <Field label={bySignals && hasPublishedRouting ? 'Baseline' : 'Baseline model'}>
              <div className="flex flex-wrap items-center gap-2.5">
                {bySignals && hasPublishedRouting ? (
                  <Seg options={BASELINES} value={baselineKind} onChange={setBaselineKind} />
                ) : null}
                {baseline === 'model' ? (
                  <>
                    <SearchSelect
                      aria-label="Baseline model"
                      className="w-full sm:w-[290px]"
                      {...PICK_A_MODEL}
                      options={modelSelectOptions}
                      value={baselineModel}
                      onChange={(m) => {
                        setBaselinePicked(true)
                        setBaselineModel(m)
                      }}
                    />
                    {matchedSessionModel && baselineModel === matchedSessionModel ? (
                      <Badge tone="primary">Original session model</Badge>
                    ) : null}
                  </>
                ) : (
                  <>
                    <span className="text-[12.5px] text-muted-fg">Published routing</span>
                    {baseNeedsSwap ? (
                      <Badge tone="warn">Replace subscription models</Badge>
                    ) : baseText ? (
                      <button
                        type="button"
                        onClick={() => setBaseEditOpen((v) => !v)}
                        className="text-[12.5px] font-medium text-primary hover:underline"
                      >
                        {baseEditOpen ? 'Hide baseline models' : 'Customize baseline models'}
                      </button>
                    ) : null}
                  </>
                )}
              </div>

              {baseline === 'routing' && baseText && (baseNeedsSwap || baseEditOpen) ? (
                <div className="mt-1.5 flex flex-col gap-2 rounded-control border border-border bg-muted/20 px-3 py-2.5">
                  {baseNeedsSwap ? (
                    <p className="text-[12px] text-muted-fg">
                      Replay runs use organization API keys and can&rsquo;t call pass-through subscription models —
                      replace any highlighted below.
                    </p>
                  ) : null}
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
                    label="Default"
                    value={baseText.default}
                    onChange={(text) => setBaseText((b) => b && { ...b, default: text })}
                    choices={choices}
                    servable={servable}
                  />
                </div>
              ) : null}
            </Field>

            {/* 3. Models to try / Signal routing rules */}
            {!bySignals ? (
              <Field label={fallback.length > 0 ? `Models to try (${fallback.length} selected)` : 'Models to try'}>
                <CandidateModelPicker
                  models={data?.models ?? []}
                  value={fallback}
                  onChange={setFallback}
                  excluded={excludedCandidates}
                  emptyMessage={
                    baselineModel ? (
                      <>
                        No other connected models besides <span className="font-mono">{shortModel(baselineModel)}</span>
                        .{' '}
                        {admin ? (
                          <button
                            type="button"
                            onClick={() => {
                              onClose()
                              navigate(gatewayPath('providers'))
                            }}
                            className="font-medium text-primary hover:underline"
                          >
                            Connect more models in Gateway → Providers
                          </button>
                        ) : (
                          'Ask an admin to enable more models in Gateway → Providers'
                        )}
                        , or compare different reasoning efforts under More options.
                      </>
                    ) : (
                      'Loading connected models…'
                    )
                  }
                />
              </Field>
            ) : (
              <>
                <div className="flex flex-col gap-2">
                  <Label>Signal routing rules</Label>
                  <EntriesEditor
                    entries={entries}
                    onChange={setEntries}
                    signals={data?.signals ?? []}
                    models={data?.models ?? []}
                  />
                </div>

                {forAll ? (
                  <p className="text-[12px] text-muted-fg">
                    A rule above already matches all signals, so no separate default model is needed.
                  </p>
                ) : (
                  <Field label="Default model (unmatched turns)">
                    <RuleModelPicker
                      models={data?.models ?? []}
                      value={fallback}
                      onChange={setFallback}
                      placeholder="Pick default model"
                    />
                  </Field>
                )}

                {planned && planned.length > 0 ? (
                  <div className="flex flex-col gap-1 rounded-control border border-border bg-muted/20 px-3 py-2">
                    <div className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
                      {runsOn.length} candidate routing {runsOn.length === 1 ? 'config' : 'configs'}
                    </div>
                    <ul className="flex max-h-[96px] flex-col gap-0.5 overflow-y-auto text-[12.5px]">
                      {planned.map((c) => {
                        const dropped = sameAsBaseline(c, against, efforts.baseline)
                        return (
                          <li
                            key={c.label}
                            className={cn('font-mono text-[12px]', dropped && 'text-subtle line-through')}
                          >
                            {shortLabel(c.label)}
                            {dropped ? <span className="ml-1.5 font-sans no-underline">(same as baseline)</span> : null}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                ) : null}
              </>
            )}

            {/* 4. Unified More options disclosure */}
            <div className="flex flex-col gap-3 rounded-control border border-border px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 text-left text-[13px] font-medium text-fg"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((v) => !v)}
                >
                  {moreOpen ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
                  More options
                </button>
                <span className="text-[12px] text-muted-fg">
                  Effort: <span className="font-mono text-fg">{effortSummary}</span> · {parallel || '—'} parallel ·{' '}
                  {edited ? <span className="text-warn">Custom rubric</span> : 'Default rubric'}
                  {force ? <span className="text-warn"> · No cache</span> : null}
                </span>
              </div>

              {moreOpen ? (
                <div className="flex flex-col gap-3.5 border-t border-border pt-3">
                  <div className="flex flex-wrap items-end justify-between gap-4">
                    {!isSplitEffort ? (
                      <div className="flex flex-wrap items-end gap-3">
                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="study-effort-shared">Reasoning effort</Label>
                          <Select
                            id="study-effort-shared"
                            className="w-[160px]"
                            value={effortOf.candidates}
                            onChange={(e) => {
                              const val = e.target.value as '' | StudyEffort
                              setEffortOf({ baseline: val, candidates: val })
                            }}
                          >
                            {EFFORT_CHOICES.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </Select>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSplitEffort(true)}
                          className="pb-2 text-[12px] font-medium text-primary hover:underline"
                        >
                          Differ by baseline / candidates
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-end gap-3">
                        {(
                          [
                            ['baseline', 'Baseline effort'],
                            ['candidates', 'Candidates effort'],
                          ] as const
                        ).map(([who, label]) => (
                          <div key={who} className="flex flex-col gap-1.5">
                            <Label htmlFor={`study-effort-${who}`}>{label}</Label>
                            <Select
                              id={`study-effort-${who}`}
                              className="w-[148px]"
                              value={effortOf[who]}
                              onChange={(e) =>
                                setEffortOf((s) => ({ ...s, [who]: e.target.value as '' | StudyEffort }))
                              }
                            >
                              {EFFORT_CHOICES.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </Select>
                          </div>
                        ))}
                        <button
                          type="button"
                          onClick={() => {
                            setSplitEffort(false)
                            setEffortOf((s) => ({ baseline: s.candidates, candidates: s.candidates }))
                          }}
                          className="pb-2 text-[12px] font-medium text-primary hover:underline"
                        >
                          Use same effort
                        </button>
                      </div>
                    )}

                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="study-parallel">Parallel runs</Label>
                      <Input
                        id="study-parallel"
                        className="w-[88px] font-mono"
                        inputMode="numeric"
                        value={parallel}
                        onChange={(e) => setParallel(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    {ROLES.map(([role, label]) => (
                      <div key={role} className="flex flex-col gap-1.5">
                        <Label htmlFor={`study-${role}`}>{label}</Label>
                        <SearchSelect
                          id={`study-${role}`}
                          {...PICK_A_MODEL}
                          options={modelSelectOptions}
                          value={support[role]}
                          onChange={(m) => setSupport((s) => ({ ...s, [role]: m }))}
                        />
                      </div>
                    ))}
                  </div>

                  {admin ? (
                    <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-muted-fg">
                      <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                      Re-run from scratch (do not reuse matching runs from earlier studies)
                    </label>
                  ) : null}

                  {defaultRubrics && rubrics ? (
                    <div className="flex flex-col gap-2.5 border-t border-border pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setGradingOpen((open) => !open)}
                          className="text-[13px] font-medium text-primary hover:underline"
                        >
                          {gradingOpen ? 'Hide grading & judging criteria' : 'Customize grading & judging criteria →'}
                        </button>
                        <div className="flex items-center gap-2">
                          <Badge tone={edited ? 'warn' : 'muted'}>{edited ? 'Customized' : 'Default'}</Badge>
                          {edited ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => setRubrics(editsOf(defaultRubrics))}
                            >
                              Reset to default
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      {gradingOpen ? (
                        <div className="flex flex-col gap-3">
                          <p className="text-[12px] text-muted-fg">
                            Applies to this study only and locks once started. Earlier runs are reused only when grading
                            criteria match.
                          </p>
                          <RubricsEditor value={rubrics} defaults={defaultRubrics} onChange={setRubrics} />
                          {rubricsWhy ? <p className="text-[12.5px] text-danger">{rubricsWhy}</p> : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <StudyEstimateBar
              estimate={estimate}
              sessions={total}
              configs={configs}
              force={force}
              bySignals={bySignals}
            />
          </>
        )}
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
    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[170px_1fr] sm:items-start sm:gap-3">
      <div className="truncate pt-2 text-[12.5px] text-muted-fg" title={label}>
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
