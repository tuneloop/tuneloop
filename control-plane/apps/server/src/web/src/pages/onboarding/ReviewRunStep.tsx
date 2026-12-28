/**
 * Onboarding Step 4: Consolidated Review & Run Study (`docs/internal/onboarding.md` §3.5).
 *
 * Pre-selects sandbox infrastructure (Local Docker when offered), support/judge
 * models (`pickSupportAndJudgeModels`), and default judging rubrics so the
 * admin can start their first study in one click (`Run Study`), while keeping
 * Modal credentials, judge/prep models, and rubric criteria editable inline.
 */
import { useEffect, useMemo, useState } from 'react'
import { Info } from 'lucide-react'
import {
  sandbox as sandboxApi,
  studies as studiesApi,
  type SandboxProvider,
  type SandboxShown,
  type SessionListItem,
  type StudyOptions,
} from '@/lib/api'
import { countHint, countOnPick } from '@/components/sandbox-count'
import { pickSupportAndJudgeModels } from '@/lib/onboarding-models'
import { checkRubrics, editsOf, same, type RubricEdits } from '@/lib/study-rubrics'
import {
  REPLAY_FACTOR,
  STUDY_EFFORTS,
  meanSessionCost,
  plannedMix,
  priceRatio,
  priceRatios,
  studyEstimate,
  type StudyEffort,
} from '@/lib/study-rule'
import { moneyRange } from '@/pages/benchmarks/parts'
import { RubricsEditor } from '@/pages/studies/Rubrics'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { SearchSelect } from '@/components/ui/search-select'
import { Seg } from '@/components/ui/seg'

const PROVIDER_NAMES: Record<SandboxProvider, string> = {
  docker: 'Local Docker',
  modal: 'Modal',
  kubernetes: 'Kubernetes',
}

function defaultStudyName(sessions: SessionListItem[]): string {
  const dayLabel = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (sessions.length === 1) {
    const raw = (sessions[0]!.title ?? sessions[0]!.firstPrompt ?? '').replace(/\s+/g, ' ').trim()
    if (raw) {
      const clipped = raw.length > 44 ? `${raw.slice(0, 44)}…` : raw
      return `${clipped} · ${dayLabel}`
    }
  }
  return `First model study · ${dayLabel}`
}

export function ReviewRunStep({
  chosenSessions,
  candidates,
  baselineModel,
  onBack,
  onStudyCreated,
}: {
  chosenSessions: SessionListItem[]
  candidates: string[]
  baselineModel: string
  onBack: () => void
  onStudyCreated: (studyId: string) => Promise<void>
}) {
  const [label, setLabel] = useState(() => defaultStudyName(chosenSessions))
  const [sandbox, setSandbox] = useState<SandboxShown | null>(null)
  const [options, setOptions] = useState<StudyOptions | null>(null)
  const [loadError, setLoadError] = useState<Error | null>(null)

  const [sandboxOpen, setSandboxOpen] = useState(false)
  const [provider, setProvider] = useState<SandboxProvider>('docker')
  const [modalTokenId, setModalTokenId] = useState('')
  const [modalTokenSecret, setModalTokenSecret] = useState('')
  const [maxSandboxes, setMaxSandboxes] = useState('1')

  const [evalOpen, setEvalOpen] = useState(false)
  const [miningInfoOpen, setMiningInfoOpen] = useState(false)
  const [miningModel, setMiningModel] = useState('')
  const [judges, setJudges] = useState<string[]>([])
  const [effort, setEffort] = useState<'' | StudyEffort>('high')
  const [rubrics, setRubrics] = useState<RubricEdits | null>(null)
  const [rubricsOpen, setRubricsOpen] = useState(false)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    let live = true
    Promise.all([sandboxApi.get(), studiesApi.options({})])
      .then(([sb, opts]) => {
        if (!live) return
        setSandbox(sb)
        setOptions(opts)

        const initialProvider: SandboxProvider =
          sb.setup?.provider ?? (sb.offered.includes('docker') ? 'docker' : (sb.offered[0] ?? 'modal'))
        setProvider(initialProvider)
        setMaxSandboxes(String(sb.setup?.maxSandboxes ?? sb.defaultMaxSandboxes[initialProvider]))
        setModalTokenId(sb.setup?.modalTokenId ?? '')
        if (initialProvider === 'modal' && !sb.setup?.hasModalSecret) setSandboxOpen(true)

        const auto = pickSupportAndJudgeModels(sb.miningModels)
        setMiningModel(
          sb.setup?.miningModel && sb.miningModels.includes(sb.setup.miningModel)
            ? sb.setup.miningModel
            : auto.miningModel,
        )
        setJudges(
          sb.setup?.judges.length && sb.setup.judges.every((j) => sb.miningModels.includes(j))
            ? sb.setup.judges
            : auto.judges,
        )
        if (opts.defaults.rubrics) setRubrics(editsOf(opts.defaults.rubrics))
      })
      .catch((err: unknown) => {
        if (live) setLoadError(err as Error)
      })
    return () => {
      live = false
    }
  }, [])

  const distinctCandidates = useMemo(() => candidates.filter((m) => m !== baselineModel), [candidates, baselineModel])
  const totalConfigs = distinctCandidates.length + 1
  const totalRuns = chosenSessions.length * totalConfigs

  const estimate = useMemo(() => {
    if (!chosenSessions.length) return null
    const ratios = priceRatios(
      plannedMix({ chosen: chosenSessions, atRandom: 0, rangeMeanUsd: null, rangeMix: null }),
      options?.planning.prices ?? {},
    )
    return studyEstimate({
      meanSessionUsd: meanSessionCost({
        chosenUsd: chosenSessions.map((s) => s.costUsd),
        atRandom: 0,
        rangeMeanUsd: options?.sessions.meanCostUsd ?? null,
      }),
      sessions: chosenSessions.length,
      priceRatios: [baselineModel, ...distinctCandidates].map((m) => priceRatio([m], ratios)),
      replayFactor: options?.planning.replayFactor ?? REPLAY_FACTOR,
      gradeUsd: options?.planning.gradeUsd ?? null,
      replayUsd: options?.planning.replayUsd ?? null,
    })
  }, [chosenSessions, baselineModel, distinctCandidates, options])

  function pickSandboxProvider(next: SandboxProvider) {
    if (sandbox) {
      setMaxSandboxes(countOnPick(maxSandboxes, provider, next, sandbox.defaultMaxSandboxes))
    }
    setProvider(next)
  }

  const defaultRubrics = options?.defaults.rubrics ?? null
  const rubricsWhy = rubrics ? checkRubrics(rubrics) : null
  const editedRubrics = rubrics && defaultRubrics && !same(rubrics, editsOf(defaultRubrics)) ? rubrics : null

  const keepsModalSecret = Boolean(sandbox?.setup?.hasModalSecret && sandbox.setup.modalTokenId === modalTokenId.trim())
  const maxN = Math.round(Number(maxSandboxes))

  const whyDisabled = !label.trim()
    ? 'Name the study.'
    : !sandbox
      ? 'Loading setup…'
      : !miningModel
        ? 'Pick a session prep & grading model.'
        : !(maxN >= 1 && maxN <= 100)
          ? 'Sandboxes at once must be between 1 and 100.'
          : provider === 'modal' && !modalTokenId.trim()
            ? 'Enter your Modal token ID.'
            : provider === 'modal' && !keepsModalSecret && !modalTokenSecret.trim()
              ? 'Enter your Modal token secret.'
              : rubricsWhy

  async function runStudy() {
    if (whyDisabled) return
    setBusy(true)
    setError(null)
    try {
      await sandboxApi.save({
        provider,
        ...(provider === 'modal'
          ? {
              modalTokenId: modalTokenId.trim(),
              ...(modalTokenSecret.trim() ? { modalTokenSecret: modalTokenSecret.trim() } : {}),
            }
          : {}),
        maxSandboxes: maxN,
        miningModel,
        judges,
      })

      const parallel = Math.min(maxN, 20)
      const effortValue = effort || null
      const { study } = await studiesApi.create({
        label: label.trim(),
        rule: { rules: [], default: distinctCandidates },
        baseline: { model: baselineModel },
        sessions: 0,
        chosen: chosenSessions.map((s) => s.id),
        settings: {
          parallel,
          grader: miningModel,
          simulator: miningModel,
          environment: miningModel,
        },
        ...(editedRubrics ? { rubrics: editedRubrics } : {}),
        effort: { baseline: effortValue, candidates: effortValue },
        force: false,
      })
      await onStudyCreated(study.id)
    } catch (err) {
      setError(err as Error)
      setBusy(false)
    }
  }

  const servableOptions = (sandbox?.miningModels ?? []).map((m) => ({ value: m, label: m }))
  const judgeSummary = judges.length ? judges.join(', ') : miningModel || 'auto-selected'

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="font-heading text-[24px] font-semibold tracking-[-0.01em] text-fg">Review & run study</h1>
        <p className="text-[14px] text-muted-fg">
          Confirm where sessions replay and how runs are evaluated, then start your first study.
        </p>
      </div>

      {loadError && <Alert>{loadError.message}</Alert>}
      {error && <Alert>{error.message}</Alert>}

      <Card>
        <CardBody className="flex flex-col gap-5 p-6">
          <Field label="Study name">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="First model study" />
          </Field>

          <div className="grid gap-3 rounded-control border border-border bg-muted/25 p-4 sm:grid-cols-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">Scope</span>
              <span className="font-heading text-[16px] font-semibold text-fg">
                {totalRuns} run{totalRuns === 1 ? '' : 's'}
              </span>
              <span className="text-[12px] text-muted-fg">
                {chosenSessions.length} session{chosenSessions.length === 1 ? '' : 's'} × {totalConfigs} models (
                {distinctCandidates.length} + baseline)
              </span>
            </div>

            <div className="flex flex-col gap-0.5">
              <span className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
                Estimated API spend
              </span>
              <span className="font-heading text-[16px] font-semibold text-fg">
                {estimate?.lowUsd != null && estimate.highUsd != null
                  ? `${moneyRange(estimate.lowUsd, estimate.highUsd)}${estimate.supportUsd == null ? '+' : ''}`
                  : 'Per-token usage'}
              </span>
              <span className="text-[12px] text-muted-fg">Billed to your connected provider keys</span>
            </div>

            <div className="flex flex-col gap-0.5">
              <span className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
                Expected runtime
              </span>
              <span className="font-heading text-[16px] font-semibold text-fg">
                {provider === 'docker' ? '~10–15 min first run' : '~5–10 min'}
              </span>
              <span className="text-[12px] text-muted-fg">
                {provider === 'docker'
                  ? 'Pulls ~3.2 GB of sandbox images once; keep ~10 GB Docker disk free'
                  : `Up to ${maxN} sandboxes in parallel`}
              </span>
            </div>
          </div>

          {/* Sandbox infrastructure */}
          <div className="flex flex-col gap-3 rounded-control border border-border p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span className="font-heading text-[15px] font-semibold text-fg">Replay sandboxes</span>
                  <Badge tone="primary">{PROVIDER_NAMES[provider]}</Badge>
                </div>
                <p className="max-w-[620px] text-[13px] leading-relaxed text-muted-fg">
                  Session replay runs in isolated sandboxes without network access.{' '}
                  {provider === 'docker'
                    ? 'By default, sandbox containers run on your local machine (1 at a time to protect memory).'
                    : provider === 'modal'
                      ? 'Sandboxes run remotely in your Modal workspace.'
                      : 'Sandboxes run as isolated pods in this cluster.'}
                </p>
              </div>
              {sandbox && (
                <Button type="button" size="sm" variant="outline" onClick={() => setSandboxOpen((v) => !v)}>
                  {sandboxOpen
                    ? 'Done'
                    : provider === 'docker' && sandbox.offered.includes('modal')
                      ? 'Set up Modal instead'
                      : 'Change'}
                </Button>
              )}
            </div>

            {sandboxOpen && sandbox && (
              <div className="flex flex-col gap-4 border-t border-border pt-3.5">
                <div className="flex flex-wrap items-end justify-between gap-4">
                  <Field label="Sandbox provider">
                    <Seg
                      options={sandbox.offered.map((p) => ({ value: p, label: PROVIDER_NAMES[p] }))}
                      value={provider}
                      onChange={pickSandboxProvider}
                    />
                  </Field>
                  <Field label="Sandboxes at once" hint={countHint(provider)}>
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      step={1}
                      className="w-[110px]"
                      value={maxSandboxes}
                      onChange={(e) => setMaxSandboxes(e.target.value)}
                    />
                  </Field>
                </div>

                {provider === 'modal' && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Modal token ID" hint="From your Modal workspace API tokens.">
                      <Input
                        value={modalTokenId}
                        onChange={(e) => setModalTokenId(e.target.value)}
                        placeholder="ak-…"
                        autoComplete="off"
                      />
                    </Field>
                    <Field
                      label="Modal token secret"
                      hint={keepsModalSecret ? 'Stored; leave blank to keep it.' : 'Encrypted and never shown again.'}
                    >
                      <Input
                        type="password"
                        value={modalTokenSecret}
                        onChange={(e) => setModalTokenSecret(e.target.value)}
                        placeholder={keepsModalSecret ? 'Leave empty to keep stored secret' : 'as-…'}
                        autoComplete="new-password"
                      />
                    </Field>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Evaluation & Prep */}
          <div className="flex flex-col gap-3 rounded-control border border-border p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span className="font-heading text-[15px] font-semibold text-fg">Judging & evaluation</span>
                  <Badge>{editedRubrics ? 'Customized' : 'Default rubrics'}</Badge>
                  <button
                    type="button"
                    aria-label="About preparation and grading models"
                    title="What the preparation model does"
                    onClick={() => setMiningInfoOpen((v) => !v)}
                    className="inline-flex items-center text-muted-fg hover:text-fg"
                  >
                    <Info size={15} />
                  </button>
                </div>
                <p className="max-w-[620px] text-[13px] leading-relaxed text-muted-fg">
                  This study uses default judging rubrics and auto-selected judge models (
                  <span className="font-mono text-fg">{judgeSummary}</span>) from your configured providers.
                </p>
                {miningInfoOpen && (
                  <p className="mt-1 rounded-control border border-border bg-muted/35 px-3 py-2 text-[12.5px] leading-relaxed text-muted-fg">
                    Also uses <span className="font-mono text-fg">{miningModel || 'your selected model'}</span> as the
                    preparation & grading model: it inspects each session’s starting repository, scripts simulated
                    follow-up user replies during replay, and grades each run against the rubric.
                  </p>
                )}
              </div>
              <Button type="button" size="sm" variant="outline" onClick={() => setEvalOpen((v) => !v)}>
                {evalOpen ? 'Done' : 'View & edit'}
              </Button>
            </div>

            {evalOpen && (
              <div className="flex flex-col gap-4 border-t border-border pt-3.5">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label="Judge panel"
                    hint="Draws one judge per pairwise comparison. Including multiple model families reduces self-preference bias."
                  >
                    <MultiSelect
                      all="Preparation model judges"
                      noun="models"
                      search="Search models"
                      options={servableOptions}
                      value={judges}
                      onChange={setJudges}
                    />
                  </Field>
                  <Field
                    label="Preparation & grading model"
                    hint="Prepares each session sandbox, plays follow-up user messages, and grades runs."
                  >
                    <SearchSelect
                      aria-label="Preparation and grading model"
                      placeholder="Pick a model"
                      search="Search models"
                      noun="models"
                      options={servableOptions}
                      value={miningModel}
                      onChange={setMiningModel}
                    />
                  </Field>
                </div>

                <div className="max-w-[240px]">
                  <Field label="Reasoning effort" hint="Applied equally to baseline and candidate runs.">
                    <Select value={effort} onChange={(e) => setEffort(e.target.value as '' | StudyEffort)}>
                      {STUDY_EFFORTS.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                      <option value="">Harness default</option>
                    </Select>
                  </Field>
                </div>

                {defaultRubrics && rubrics && (
                  <div className="flex flex-col gap-2.5 border-t border-border pt-3">
                    <div className="flex items-center justify-between">
                      <button
                        type="button"
                        onClick={() => setRubricsOpen((v) => !v)}
                        className="text-[13px] font-medium text-primary hover:underline"
                      >
                        {rubricsOpen ? 'Hide judging & grading criteria' : 'Edit judging & grading criteria →'}
                      </button>
                      {editedRubrics && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setRubrics(editsOf(defaultRubrics))}
                        >
                          Reset to default
                        </Button>
                      )}
                    </div>
                    {rubricsOpen && (
                      <>
                        <RubricsEditor value={rubrics} defaults={defaultRubrics} onChange={setRubrics} />
                        {rubricsWhy && <p className="text-[12.5px] text-danger">{rubricsWhy}</p>}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <Button type="button" variant="ghost" onClick={onBack} disabled={busy}>
              ← Back
            </Button>
            <div className="flex items-center gap-3">
              {whyDisabled && <span className="text-[12.5px] text-danger">{whyDisabled}</span>}
              <Button type="button" disabled={Boolean(whyDisabled) || busy} onClick={() => void runStudy()}>
                {busy ? 'Starting study…' : 'Run Study'}
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>
    </div>
  )
}
