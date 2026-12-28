/**
 * `+ Add models` / `+ Add routing configs` dialog on `StudyPage` (AL-286):
 * - Right-sized `max-w-[640px]` modal
 * - `Add: Models | Routing configs` mode toggle aligned with `NewStudy`
 * - 1-click `<Chip>` `CandidateModelPicker` (excluding models already running in
 *   this study) and compact `StudyEstimateBar`
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studies as studiesApi, type Study, type StudyAddOptions } from '@/lib/api'
import { gatewayPath } from '@/lib/gateway-route'
import { isAdmin } from '@/lib/roles'
import {
  checkStudyRule,
  configModels,
  expandStudy,
  priceRatio,
  priceRatios,
  ruleOf,
  runsAlready,
  sameAsBaseline,
  studyEstimate,
  unservedModels,
  type Baseline,
  type RoutingBlock,
  type StudyEfforts,
  type StudyEntry,
  type StudyRule,
} from '@/lib/study-rule'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Field, Label } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { navigate } from '@/router'
import { useSession } from '@/session'
import { Tag } from '../benchmarks/parts'
import { shortLabel } from './parts'
import { isSignalStudy } from './results'
import {
  CandidateModelPicker,
  EMPTY_ENTRY,
  EntriesEditor,
  RuleModelPicker,
  StudyEstimateBar,
  sentence,
} from './study-form'

type StudyMode = 'models' | 'signals'
const STUDY_MODES: ReadonlyArray<{ value: StudyMode; label: string }> = [
  { value: 'models', label: 'Models' },
  { value: 'signals', label: 'Routing configs' },
]

export function AddConfigs({ study, onClose, onAdded }: { study: Study; onClose: () => void; onAdded: () => void }) {
  const { me } = useSession()
  const admin = isAdmin(me?.user.role)
  const studyIsSignals = isSignalStudy(study)
  const [bySignals, setBySignals] = useState(studyIsSignals)
  const [entries, setEntries] = useState<StudyEntry[]>([EMPTY_ENTRY])
  const [fallback, setFallback] = useState<string[]>([])
  const [options, setOptions] = useState<StudyAddOptions | null>(null)
  const [loadError, setLoadError] = useState<Error | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let on = true
    studiesApi
      .addOptions(study.id)
      .then((o) => on && setOptions(o))
      .catch((e) => on && setLoadError(e as Error))
    return () => {
      on = false
    }
  }, [study.id])

  const base = study.configs.find((c) => c.role === 'baseline')
  const candidates = study.configs.filter((c) => c.role === 'candidate')
  const efforts: StudyEfforts = useMemo(
    () => ({
      baseline: study.configs.find((c) => c.role === 'baseline')?.effort ?? null,
      candidates: study.configs.find((c) => c.role === 'candidate')?.effort ?? null,
    }),
    [study.configs],
  )
  const alreadyRunningModels = useMemo(() => {
    const set = new Set<string>()
    for (const c of study.configs) {
      if (!c.model) continue
      if (c.role === 'candidate' || efforts.baseline === efforts.candidates) set.add(c.model)
    }
    return set
  }, [study.configs, efforts])

  const baseline: Baseline = study.baselineModel ? { model: study.baselineModel } : { routing: true }
  const rule: StudyRule = useMemo(
    () => (bySignals ? ruleOf(entries, fallback) : ruleOf([], fallback)),
    [bySignals, entries, fallback],
  )
  const forAll = rule.rules.some((e) => Object.keys(e.match).length === 0)
  const checked = useMemo(
    () => (options ? checkStudyRule(rule, options.signals, options.models) : null),
    [options, rule],
  )
  const planned = useMemo(() => {
    if (!checked || 'error' in checked) return null
    return expandStudy(
      study.baselineModel ? null : ((base?.lists ?? null) as RoutingBlock | null),
      checked.rule,
      efforts,
    ).configs
  }, [checked, efforts, base, study.baselineModel])
  const marked = (planned ?? []).map((c) => ({
    config: c,
    why: sameAsBaseline(c, baseline, efforts.baseline)
      ? 'same as baseline'
      : runsAlready(c, study.configs)
        ? 'already in this study'
        : null,
  }))
  const adding = marked.filter((m) => m.why === null).map((m) => m.config)
  const unserved =
    options && adding.length
      ? unservedModels(
          adding.map((c) => c.routing),
          options.models,
        )
      : null

  const sessions = Math.max(study.sessionsKept, study.sessionsWanted)
  const mix = study.meanSessionUsd === null ? options?.planning.rangeMix : study.sessionMix
  const ratios = options && mix ? priceRatios(mix, options.planning.prices) : {}
  const estimate =
    options && adding.length
      ? studyEstimate({
          ...options.planning,
          meanSessionUsd: study.meanSessionUsd ?? options.sessions.meanCostUsd,
          sessions,
          priceRatios: adding.map((c) => priceRatio(configModels(c.model, c.routing), ratios)),
        })
      : null
  const total = candidates.length + adding.length
  const runs = sessions * (study.configs.length + adding.length)

  const why = loadError
    ? null
    : !options
      ? 'Loading…'
      : options.configsRefused
        ? options.configsRefused
        : options.unready
          ? options.unready
          : bySignals && options.unreadySignals
            ? options.unreadySignals
            : !bySignals && !fallback.length
              ? 'Pick at least one model to add.'
              : checked && 'error' in checked
                ? sentence(checked.error)
                : unserved
                  ? sentence(unserved)
                  : !adding.length
                    ? marked.every((m) => m.why === 'same as baseline')
                      ? 'Every selection matches the baseline — nothing new to add.'
                      : 'Every selection is already in this study.'
                    : total > options.limits.configs
                      ? `${total} candidates exceeds the limit of ${options.limits.configs} per study.`
                      : runs > options.limits.runs
                        ? `${runs} runs exceeds the limit of ${options.limits.runs} per study.`
                        : null

  async function submit() {
    if (why || !checked || 'error' in checked) return
    setBusy(true)
    setError(null)
    try {
      await studiesApi.addConfigs(study.id, { rule: checked.rule })
      onAdded()
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const refused =
    error instanceof ApiError && Array.isArray(error.payload.errors)
      ? (error.payload.errors as Array<{ message?: string }>)
      : []
  const isSignalsAny = studyIsSignals || bySignals
  const signalsUnconfigured = Boolean(bySignals && options?.unreadySignals)
  const remainingSlots = Math.max(1, (options?.limits.configs ?? 8) - candidates.length)

  return (
    <Dialog
      title={isSignalsAny ? 'Add routing configs' : 'Add models'}
      onClose={onClose}
      className="max-w-[640px]"
      footer={
        <>
          {why && !signalsUnconfigured ? <span className="mr-auto text-[12.5px] text-muted-fg">{why}</span> : null}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy || Boolean(why)}>
            {busy ? 'Adding…' : isSignalsAny ? 'Add routing configs' : 'Add models'}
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
        {options?.configsRefused ? <Alert tone="info">{options.configsRefused}</Alert> : null}

        <div className="flex flex-wrap items-end justify-between gap-3">
          <p className="max-w-[410px] text-[13px] text-muted-fg">
            Runs across every session in this study at effort{' '}
            <span className="font-mono text-fg">{efforts.candidates ?? 'harness default'}</span>, then updates ratings.
          </p>
          <Field label="Add">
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
                    ? 'Load or define signals, select a classifier model, and publish your gateway config before adding routing configs.'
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
                  Add models instead
                </Button>
              </div>
            </div>
          </Alert>
        ) : (
          <>
            {!bySignals ? (
              <Field label={fallback.length > 0 ? `Models to add (${fallback.length} selected)` : 'Models to add'}>
                <CandidateModelPicker
                  models={options?.models ?? []}
                  value={fallback}
                  onChange={setFallback}
                  excluded={alreadyRunningModels}
                  max={remainingSlots}
                  emptyMessage={
                    options ? 'Every connected model is already included in this study.' : 'Loading connected models…'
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
                    signals={options?.signals ?? []}
                    models={options?.models ?? []}
                  />
                </div>

                {forAll ? (
                  <p className="text-[12px] text-muted-fg">
                    A rule above already matches all signals, so no separate default model is needed.
                  </p>
                ) : (
                  <Field label="Default model (unmatched turns)">
                    <RuleModelPicker
                      models={options?.models ?? []}
                      value={fallback}
                      onChange={setFallback}
                      placeholder="Pick default model"
                    />
                  </Field>
                )}

                {marked.length > 0 ? (
                  <div className="flex flex-col gap-1 rounded-control border border-border bg-muted/20 px-3 py-2">
                    <div className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
                      {adding.length} new routing {adding.length === 1 ? 'config' : 'configs'}
                    </div>
                    <ul className="flex max-h-[96px] flex-col gap-0.5 overflow-y-auto text-[12.5px]">
                      {marked.map(({ config, why: dropWhy }) => (
                        <li
                          key={config.label}
                          className={cn('font-mono text-[12px]', dropWhy && 'text-subtle line-through')}
                        >
                          {shortLabel(config.label)}
                          {dropWhy ? <span className="ml-1.5 font-sans no-underline">({dropWhy})</span> : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            )}

            <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted-fg">
              <span>In study:</span>
              {study.configs.map((c) => (
                <Tag key={c.id} className="font-mono text-[11.5px]">
                  {c.role === 'baseline' ? (
                    <>
                      <span className="font-sans font-semibold text-fg">Baseline</span> · {shortLabel(c.label)}
                    </>
                  ) : (
                    shortLabel(c.label)
                  )}
                </Tag>
              ))}
            </div>

            <StudyEstimateBar
              estimate={estimate}
              sessions={sessions}
              configs={adding.length}
              force={study.force}
              bySignals={isSignalsAny}
            />
          </>
        )}
      </div>
    </Dialog>
  )
}
