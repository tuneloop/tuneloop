/**
 * `+ Add models` / `+ Add routing configs` dialog on `StudyPage` (AL-286):
 * Top-level mode toggle (`Compare models | Route by signals`), context-aware
 * wording, and duplicate/baseline preview.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studies as studiesApi, type Study, type StudyAddOptions } from '@/lib/api'
import {
  checkStudyRule,
  expandStudy,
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
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import { cn } from '@/lib/utils'
import { plural } from '../benchmarks/parts'
import { shortLabel } from './parts'
import { isSignalStudy } from './results'
import { EMPTY_ENTRY, EntriesEditor, EstimateTiles, sentence } from './study-form'

type StudyMode = 'models' | 'signals'
const STUDY_MODES: ReadonlyArray<{ value: StudyMode; label: string }> = [
  { value: 'models', label: 'Compare models' },
  { value: 'signals', label: 'Route by signals' },
]

export function AddConfigs({ study, onClose, onAdded }: { study: Study; onClose: () => void; onAdded: () => void }) {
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
  const meanSessionUsd =
    study.estimate.runs > 0 && study.estimate.agentsUsd !== null
      ? study.estimate.agentsUsd / study.estimate.runs
      : (options?.sessions.meanCostUsd ?? null)
  const estimate =
    options && adding.length
      ? studyEstimate({
          meanSessionUsd,
          sessions,
          configs: adding.length,
          gradeUsd: options.planning.gradeUsd,
          replayUsd: options.planning.replayUsd,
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
              ? 'Pick at least one candidate model to try.'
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

  const models = (options?.models ?? []).map((m) => ({ value: m, label: m }))
  const refused =
    error instanceof ApiError && Array.isArray(error.payload.errors)
      ? (error.payload.errors as Array<{ message?: string }>)
      : []
  const isSignalsAny = studyIsSignals || bySignals

  return (
    <Dialog
      title={isSignalsAny ? 'Add routing configs' : 'Add models'}
      onClose={onClose}
      footer={
        <>
          {why ? <span className="mr-auto text-[12.5px] text-muted-fg">{why}</span> : null}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy || Boolean(why)}>
            {busy ? 'Adding…' : `Add · ${study.force ? '' : 'up to '}${plural(estimate?.runs ?? 0, 'run')}`}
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

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-[540px] text-[13px] text-muted-fg">
            New {isSignalsAny ? 'routing configs' : 'models'} run across every session in this study at effort{' '}
            <span className="font-mono text-fg">{efforts.candidates ?? 'harness default'}</span>, then ratings update
            automatically.
          </p>
          <Seg
            options={STUDY_MODES}
            value={bySignals ? 'signals' : 'models'}
            onChange={(m) => {
              if (m === 'signals' && options?.unreadySignals) return
              setBySignals(m === 'signals')
            }}
          />
        </div>

        {options?.unreadySignals && !bySignals ? (
          <p className="-mt-3 text-[12px] text-muted-fg">Signal routing unavailable: {options.unreadySignals}</p>
        ) : null}

        {bySignals ? (
          <div className="flex flex-col gap-3 rounded-control border border-border p-3.5">
            <div className="text-[13px] font-semibold text-fg">Signal routing rules</div>
            <EntriesEditor entries={entries} onChange={setEntries} signals={options?.signals ?? []} models={models} />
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
              ? 'Each selected model replays every session in this study from start to finish.'
              : forAll
                ? 'A rule above already matches all signals, so leave this empty.'
                : 'Default model for turns no rule above matches.'}
          </p>
        </Field>

        <div className="flex flex-col gap-1.5">
          <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
            {isSignalsAny ? 'Routing configs in this study' : 'Models in this study'}
          </div>
          <ul className="flex flex-col gap-1 text-[13px]">
            {study.configs.map((c) => (
              <li key={c.id} className="font-mono text-[12.5px] text-muted-fg">
                {c.role === 'baseline' ? (
                  <>
                    <Badge>Baseline</Badge> <span className="ml-1">{shortLabel(c.label)}</span>
                  </>
                ) : (
                  shortLabel(c.label)
                )}
              </li>
            ))}
            {marked.map(({ config, why }) => (
              <li key={config.label} className={cn('font-mono text-[12.5px]', why && 'text-subtle line-through')}>
                {shortLabel(config.label)}
                {why ? <span className="ml-1.5 font-sans no-underline">({why})</span> : null}
              </li>
            ))}
          </ul>
        </div>

        <EstimateTiles estimate={estimate} configs={adding.length} force={study.force} bySignals={isSignalsAny} />
      </div>
    </Dialog>
  )
}
