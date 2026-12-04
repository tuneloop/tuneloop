/**
 * Onboarding Step 3: Set up models to try (`docs/onboarding.md` §3.4).
 *
 * Lets the admin search models across the catalog, connect per-token provider
 * keys (auto-enabling their catalog models), choose 1–8 candidate models, and
 * confirm the comparison baseline (nudging gently, with a one-click skip, if
 * the model the selected sessions originally ran on isn't served). Publishes
 * the gateway configuration automatically on Continue.
 */
import { useEffect, useMemo, useState } from 'react'
import { config as configApi, type SessionListItem } from '@/lib/api'
import { useConfig } from '@/config-state'
import { resolveBaseline, searchUnconfiguredCatalogModels, servableModelsFromDraft } from '@/lib/onboarding-models'
import { MAX_STUDY_CONFIGS } from '@/lib/study-rule'
import { useSession } from '@/session'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Chip } from '@/components/ui/chip'
import { Input } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { SearchSelect } from '@/components/ui/search-select'
import { ProviderSetupCard, providerTypeLabel } from './ProviderSetupCard'

export function ModelsStep({
  chosenSessions,
  candidates,
  onChangeCandidates,
  baselineModel,
  onChangeBaseline,
  onBack,
  onContinue,
}: {
  chosenSessions: SessionListItem[]
  candidates: string[]
  onChangeCandidates: (next: string[]) => void
  baselineModel: string
  onChangeBaseline: (next: string) => void
  onBack: () => void
  onContinue: () => void
}) {
  const { refresh } = useSession()
  const { draft, vocabulary, gatewayError, reload } = useConfig()
  const [search, setSearch] = useState('')
  const [requestedTypeId, setRequestedTypeId] = useState<string | null>(null)
  const [baselineManuallySet, setBaselineManuallySet] = useState(false)
  const [nudgeDismissed, setNudgeDismissed] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [publishError, setPublishError] = useState<Error | null>(null)

  const servable = useMemo(() => (draft ? servableModelsFromDraft(draft, vocabulary) : []), [draft, vocabulary])
  const servableSet = useMemo(() => new Set(servable), [servable])

  const baselineInfo = useMemo(() => resolveBaseline(chosenSessions, servable), [chosenSessions, servable])

  // Keep baseline & candidate selections valid as providers are added or removed.
  useEffect(() => {
    if (candidates.some((c) => !servableSet.has(c))) {
      onChangeCandidates(candidates.filter((c) => servableSet.has(c)))
    }
    if (!servable.length) {
      if (baselineModel) onChangeBaseline('')
      return
    }
    if (!baselineManuallySet || !servableSet.has(baselineModel)) {
      const next = baselineInfo.defaultBaseline ?? servable[0] ?? ''
      if (next !== baselineModel) onChangeBaseline(next)
    }
  }, [
    servable,
    servableSet,
    baselineInfo.defaultBaseline,
    baselineManuallySet,
    baselineModel,
    candidates,
    onChangeBaseline,
    onChangeCandidates,
  ])

  const connectedTypeIds = useMemo(
    () => new Set((draft?.rows.providers ?? []).filter((p) => p.credentialSet).map((p) => p.providerType)),
    [draft],
  )
  const unconfiguredMatches = useMemo(
    () => searchUnconfiguredCatalogModels(search, vocabulary, connectedTypeIds, true),
    [search, vocabulary, connectedTypeIds],
  )

  const filteredServable = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return servable
    return servable.filter((m) => m.toLowerCase().includes(q))
  }, [servable, search])

  const distinctCandidates = candidates.filter((m) => m !== baselineModel)
  const tooMany = distinctCandidates.length > MAX_STUDY_CONFIGS

  const whyDisabled = !servable.length
    ? 'Connect at least one model provider above.'
    : !baselineModel
      ? 'Choose a baseline model.'
      : distinctCandidates.length === 0
        ? candidates.length > 0
          ? 'Pick at least one model different from the baseline to compare against it.'
          : 'Pick at least one model to try.'
        : tooMany
          ? `Pick at most ${MAX_STUDY_CONFIGS} models besides the baseline.`
          : null

  function toggleCandidate(model: string) {
    onChangeCandidates(candidates.includes(model) ? candidates.filter((m) => m !== model) : [...candidates, model])
  }

  async function handleContinue() {
    if (whyDisabled || !draft) return
    setPublishing(true)
    setPublishError(null)
    try {
      if (draft.unpublished.length > 0 || draft.activeConfigVersion === null) {
        await configApi.publish('Initial onboarding setup')
        await Promise.all([reload(), refresh()])
      }
      onContinue()
    } catch (err) {
      setPublishError(err as Error)
    } finally {
      setPublishing(false)
    }
  }

  const showBaselineNudge =
    servable.length > 0 && !nudgeDismissed && baselineInfo.originalModel !== null && baselineInfo.matched === null

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="font-heading text-[24px] font-semibold tracking-[-0.01em] text-fg">Set up models to try</h1>
        <p className="text-[14px] text-muted-fg">
          Connect one or more API providers and pick the models you want to benchmark on your selected session
          {chosenSessions.length === 1 ? '' : 's'}.
        </p>
      </div>

      {gatewayError && <Alert>{gatewayError}</Alert>}
      {publishError && <Alert>{publishError.message}</Alert>}

      <Card>
        <CardBody className="flex flex-col gap-5 p-6">
          <Field
            label="Search models"
            hint="Session replay calls models in the background and requires an API key billed per token (Claude Pro/Max and ChatGPT Plus subscriptions cannot run replays)."
          >
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search models (e.g. claude-sonnet-5, gpt-6-sol, gemini-4-carbon, deepseek-v4-pro)…"
            />
          </Field>

          {unconfiguredMatches.length > 0 && (
            <div className="flex flex-col gap-2 rounded-control border border-border bg-muted/25 p-3.5">
              <span className="text-[12px] font-semibold text-muted-fg">
                Available in catalog — click a provider to connect its API key:
              </span>
              <ul className="flex flex-col gap-1.5 text-[13px]">
                {unconfiguredMatches.map(({ model, providerTypes }) => (
                  <li key={model} className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-medium">{model}</span>
                    <span className="flex flex-wrap gap-1.5">
                      {providerTypes.map((pt) => (
                        <Button
                          key={pt.id}
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setRequestedTypeId(pt.id)
                            setSearch('')
                          }}
                        >
                          Connect {providerTypeLabel(pt.id)}
                        </Button>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <ProviderSetupCard
            vocabulary={vocabulary}
            existing={draft?.rows.providers ?? []}
            allowSubscriptions={false}
            requestedTypeId={requestedTypeId}
            onClearRequestedType={() => setRequestedTypeId(null)}
          />

          {servable.length > 0 && (
            <div className="flex flex-col gap-5 border-t border-border pt-5">
              {showBaselineNudge && (
                <Alert tone="info">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Your selected session{chosenSessions.length === 1 ? '' : 's'} originally ran on{' '}
                      <code className="font-mono font-semibold">{baselineInfo.originalModel}</code>. Connect a provider
                      that serves it above to compare directly against it, or continue with{' '}
                      <code className="font-mono font-semibold">{baselineModel}</code> as your baseline.
                    </span>
                    <button
                      type="button"
                      onClick={() => setNudgeDismissed(true)}
                      className="shrink-0 text-[12px] font-medium text-primary hover:underline"
                    >
                      Keep {baselineModel}
                    </button>
                  </div>
                </Alert>
              )}

              <Field
                label="Baseline model (what candidates are compared against)"
                hint={
                  baselineInfo.matched && baselineModel === baselineInfo.matched
                    ? 'Matched automatically from the model your selected session originally ran on.'
                    : 'Your selected session replays once under the baseline and once under each model you try.'
                }
              >
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-[280px] flex-1">
                    <SearchSelect
                      aria-label="Baseline model"
                      placeholder="Pick a baseline model"
                      search="Search connected models"
                      noun="models"
                      options={servable.map((m) => ({ value: m, label: m }))}
                      value={baselineModel}
                      onChange={(next) => {
                        setBaselineManuallySet(true)
                        onChangeBaseline(next)
                      }}
                    />
                  </div>
                  {baselineInfo.matched && baselineModel === baselineInfo.matched && (
                    <Badge tone="primary">Original session model</Badge>
                  )}
                </div>
              </Field>

              <Field
                label={`Models to try (${distinctCandidates.length} selected)`}
                hint={`Click 1 to ${MAX_STUDY_CONFIGS} models to benchmark against ${baselineModel || 'your baseline'}.`}
                error={tooMany ? `Select at most ${MAX_STUDY_CONFIGS} candidate models.` : undefined}
              >
                {filteredServable.length === 0 ? (
                  <p className="py-2 text-[13px] italic text-muted-fg">
                    No connected models match “{search}”. Clear the search or connect another provider above.
                  </p>
                ) : (
                  <div className="flex max-h-[240px] flex-wrap gap-1.5 overflow-y-auto rounded-control border border-border bg-muted/15 p-3">
                    {filteredServable
                      .filter((m) => m !== baselineModel)
                      .map((m) => (
                        <Chip key={m} selected={candidates.includes(m)} onClick={() => toggleCandidate(m)}>
                          <span className="font-mono">{m}</span>
                        </Chip>
                      ))}
                  </div>
                )}
              </Field>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <Button type="button" variant="ghost" onClick={onBack} disabled={publishing}>
              ← Back
            </Button>
            <div className="flex items-center gap-3">
              {whyDisabled && <span className="text-[12.5px] text-muted-fg">{whyDisabled}</span>}
              <Button type="button" disabled={Boolean(whyDisabled) || publishing} onClick={() => void handleContinue()}>
                {publishing ? 'Saving providers…' : 'Continue →'}
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>
    </div>
  )
}
