/**
 * "+ Add configs" on a study's page (AL-286). As New study's rule: models to
 * try, each a config of its own, or, under "Route by signals", entries that
 * send the turns a signal matches to other models, every combination a config
 * (several models on an entry are a shortcut for trying each). It adds what
 * that makes, less the configs the study runs already and any that is its
 * baseline; the preview marks those. Each new config runs every session the
 * study has, at its candidates' effort and with its support models, then is
 * judged against every other config, and the study rated again.
 *
 * The server refuses configs for a study whose runs were made at older prep or
 * grade versions than the mining service runs now (`configsRefused`): their runs
 * couldn't be compared with the new ones fairly.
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
import { Alert, Field } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { cn } from '@/lib/utils'
import { plural } from '../benchmarks/parts'
import { EMPTY_ENTRY, EntriesEditor, EstimateTiles, sentence } from './study-form'

export function AddConfigs({ study, onClose, onAdded }: { study: Study; onClose: () => void; onAdded: () => void }) {
  const [bySignals, setBySignals] = useState(false)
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
  // What the study's configs already run at: the baseline's effort, and every candidate's.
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
  // An entry for all signals is Everything else (AL-253), which then needs no models of its own.
  const forAll = rule.rules.some((e) => Object.keys(e.match).length === 0)
  const checked = useMemo(
    () => (options ? checkStudyRule(rule, options.signals, options.models) : null),
    [options, rule],
  )
  // Compared with the base routing's lists, when that is the baseline: a combination with the same is the baseline.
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

  // Every session it holds, or wants, runs each new config.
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
              ? 'Pick the models to try.'
              : checked && 'error' in checked
                ? sentence(checked.error)
                : unserved
                  ? sentence(unserved)
                  : !adding.length
                    ? marked.every((m) => m.why === 'same as baseline')
                      ? 'Every config here is the baseline: nothing to add.'
                      : 'Every config here is one the study already runs.'
                    : total > options.limits.configs
                      ? `${total} configs: a study runs at most ${options.limits.configs} besides its baseline.`
                      : runs > options.limits.runs
                        ? `${runs} runs: a study runs at most ${options.limits.runs}.`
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

  return (
    <Dialog
      title="Add configs"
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
        {loadError ? <Alert>Could not load what this study can be added to with: {loadError.message}</Alert> : null}
        <p className="text-[13px] text-muted-fg">
          Each new config runs every session this study has, at the candidates&rsquo; effort (
          {efforts.candidates ?? 'harness default'}), with the same simulated user, environment and grader. It&rsquo;s
          judged against every other config, and the study is rated again.
        </p>

        <Field label={bySignals ? 'Everything else' : 'Models to try'}>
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
              ? 'Each runs every session from its first turn to its last, as the one model for every turn, and is graded against what the session itself did.'
              : forAll
                ? 'An entry for all signals is Everything else, so leave this empty: every turn no other entry matches goes to that entry’s models.'
                : 'The default list: every turn no entry below matches goes here, harness prompts such as titles included. Nothing stands behind it: a request its model can’t serve fails, as it would if published.'}
          </p>
        </Field>

        <div className="flex flex-col gap-3 rounded-control border border-border px-3 py-3">
          <button
            type="button"
            className="flex items-center gap-2 text-left text-[13px] font-medium disabled:cursor-not-allowed"
            aria-expanded={bySignals}
            disabled={!bySignals && Boolean(options?.unreadySignals)}
            onClick={() => setBySignals((open) => !open)}
          >
            <span aria-hidden>{bySignals ? '▾' : '▸'}</span>
            Route by signals
          </button>
          <p className="-mt-2 text-[12px] text-muted-fg">
            {!bySignals && options?.unreadySignals
              ? options.unreadySignals
              : 'Entries that send the turns a signal matches to other models. Each config is exactly these entries, one model each, plus Everything else; none of the published routing’s rules are in it.'}
          </p>
          {bySignals ? (
            <EntriesEditor entries={entries} onChange={setEntries} signals={options?.signals ?? []} models={models} />
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Configs</div>
          <ul className="flex flex-col gap-1 text-[13px]">
            {study.configs.map((c) => (
              <li key={c.id} className="text-muted-fg">
                {c.role === 'baseline' ? (
                  <>
                    <span className="font-medium">Baseline</span> · {c.label}
                  </>
                ) : (
                  c.label
                )}
              </li>
            ))}
            {marked.map(({ config, why }) => (
              <li key={config.label} className={cn(why && 'text-subtle line-through')}>
                {config.label}
                {why ? <span className="ml-1.5 no-underline"> ({why})</span> : null}
              </li>
            ))}
          </ul>
        </div>

        <EstimateTiles estimate={estimate} configs={adding.length} force={study.force} />
      </div>
    </Dialog>
  )
}
