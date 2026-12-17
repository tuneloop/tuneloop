/**
 * Settings → Analysis: optional background AI passes routed through the
 * organization's gateway (`docs/internal/artifacts.md` §13, `docs/internal/metrics.md` §6).
 *
 * Each feature mints and manages its own dedicated gateway key (`Analysis` and
 * `Defect tracking`) so its spend is tracked separately in `Gateway → Usage`.
 */
import { useEffect, useState } from 'react'
import {
  analysis as analysisApi,
  ApiError,
  github as githubApi,
  jira as jiraApi,
  type AnalysisShown,
  type AnalysisUse,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { SearchSelect } from '@/components/ui/search-select'
import { Switch } from '@/components/ui/switch'
import { navigate } from '@/router'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

const COPY: Record<
  AnalysisUse,
  {
    title: string
    about: string
    keyName: string
    modelLabel: string
    strongerModelNote?: string
  }
> = {
  sessions: {
    title: 'Session enrichment',
    about:
      'After a session has been idle for 30 minutes, identifies which Jira tickets the session worked on and links pull requests read during code review.',
    keyName: 'Analysis',
    modelLabel: 'Enrichment model',
  },
  defects: {
    title: 'AI defect origin tracking',
    about:
      'Verifies which pull request introduced each resolved Jira bug and investigates complex or additive fixes that git history alone cannot link (1–9 model calls per bug). Existing resolved bugs are re-analyzed once when enabled.',
    keyName: 'Defect tracking',
    modelLabel: 'Defect tracking model',
    strongerModelNote: 'Reads repository diffs to trace root causes, so a capable coding model is recommended.',
  },
}

interface IntegrationsSummary {
  githubConnected: boolean
  jiraConnected: boolean
}

export function AnalysisPanel() {
  const [shown, setShown] = useState<AnalysisShown | undefined>(undefined)
  const [integrations, setIntegrations] = useState<IntegrationsSummary | null>(null)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    analysisApi
      .get()
      .then(setShown)
      .catch((e) => setError(e as Error))

    void Promise.allSettled([githubApi.get(), jiraApi.get()]).then(([gh, jr]) => {
      setIntegrations({
        githubConnected: gh.status === 'fulfilled' && Boolean(gh.value.github?.installed),
        jiraConnected: jr.status === 'fulfilled' && Boolean(jr.value.jira),
      })
    })
  }, [])

  const neitherConnected = integrations !== null && !integrations.githubConnected && !integrations.jiraConnected

  return (
    <Card>
      <CardHeader>
        <CardTitle>Analysis</CardTitle>
        <CardDescription>
          Optional background AI analysis routed through your gateway. Each feature uses its own gateway key so spend
          can be tracked separately in{' '}
          <button
            type="button"
            onClick={() => navigate('/gateway/usage')}
            className="font-medium text-primary hover:underline"
          >
            Gateway → Usage
          </button>
          .
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-6">
        {neitherConnected && (
          <Alert tone="info">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                Neither GitHub nor Jira is connected yet. Connect them in Settings → Integrations so background analysis
                has pull requests and tickets to link.
              </span>
              <Button size="sm" variant="outline" onClick={() => navigate('/settings/integrations')}>
                Open Integrations →
              </Button>
            </div>
          </Alert>
        )}

        {shown === undefined ? (
          error ? (
            <Alert>{error.message}</Alert>
          ) : (
            <div className="flex flex-col gap-4" aria-busy="true">
              <div className="h-20 animate-pulse rounded-control bg-muted" />
              <div className="h-20 animate-pulse rounded-control bg-muted" />
            </div>
          )
        ) : (
          <>
            <AnalysisFeatureSection use="sessions" shown={shown} integrations={integrations} onSaved={setShown} />
            <div className="border-t border-border pt-6">
              <AnalysisFeatureSection use="defects" shown={shown} integrations={integrations} onSaved={setShown} />
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

function AnalysisFeatureSection({
  use,
  shown,
  integrations,
  onSaved,
}: {
  use: AnalysisUse
  shown: AnalysisShown
  integrations: IntegrationsSummary | null
  onSaved: (shown: AnalysisShown) => void
}) {
  const copy = COPY[use]
  const setup = shown[use]
  const [turningOn, setTurningOn] = useState(false)
  const [confirmingOff, setConfirmingOff] = useState(false)
  const [model, setModel] = useState(setup?.model ?? shown.defaultModel ?? '')
  const [backfill, setBackfill] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  async function act(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  function settle(res: AnalysisShown) {
    onSaved(res)
    setModel(res[use]?.model ?? res.defaultModel ?? '')
    setTurningOn(false)
    setConfirmingOff(false)
    setBackfill(false)
  }

  const save = () =>
    act(async () =>
      settle(await analysisApi.save(use, { model, backfill: use === 'sessions' && turningOn && backfill })),
    )

  const confirmTurnOff = () =>
    act(async () => {
      await analysisApi.turnOff(use)
      settle(await analysisApi.get())
    })

  function flip(on: boolean) {
    setError(null)
    if (setup) {
      setConfirmingOff(!on)
      return
    }
    setTurningOn(on)
    if (!on) {
      setModel(shown.defaultModel ?? '')
      setBackfill(false)
    }
  }

  const fieldError = error instanceof ApiError ? error.field('model') : undefined
  const options = shown.models.map((m) => ({ value: m, label: m }))
  if (setup && !shown.models.includes(setup.model)) {
    options.unshift({ value: setup.model, label: `${setup.model} (no longer served)` })
  }

  const missingDefectPrereqs =
    use === 'defects' && integrations !== null && (!integrations.githubConnected || !integrations.jiraConnected)
  const missingSessionPrereqs =
    use === 'sessions' &&
    integrations !== null &&
    (integrations.githubConnected || integrations.jiraConnected) &&
    (!integrations.githubConnected || !integrations.jiraConnected)

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-3 font-heading text-[15.5px] font-semibold text-fg">
            <Switch
              checked={(Boolean(setup) && !confirmingOff) || turningOn}
              onChange={flip}
              disabled={busy}
              aria-label={copy.title}
            />
            <span>{copy.title}</span>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {missingDefectPrereqs && <Badge tone="warn">Requires GitHub &amp; Jira</Badge>}
            {setup ? <Badge tone="primary">Active · since {day(setup.since)}</Badge> : <Badge tone="muted">Off</Badge>}
          </div>
        </div>
        <p className="text-[13px] leading-relaxed text-muted-fg">{copy.about}</p>

        {missingDefectPrereqs && (
          <p className="text-[12.5px] text-muted-fg">
            {!integrations.githubConnected && !integrations.jiraConnected
              ? 'GitHub and Jira are not connected yet.'
              : !integrations.githubConnected
                ? 'GitHub is not connected yet.'
                : 'Jira is not connected yet.'}{' '}
            <button
              type="button"
              onClick={() => navigate('/settings/integrations')}
              className="text-primary hover:underline"
            >
              Connect in Integrations →
            </button>
          </p>
        )}

        {missingSessionPrereqs && (
          <p className="text-[12.5px] text-muted-fg">
            {!integrations.jiraConnected
              ? 'Jira is not connected yet — review pull requests will link, and Jira tickets will link once Jira is connected in '
              : 'GitHub is not connected yet — Jira tickets will link, and reviewed pull requests will link once GitHub is connected in '}
            <button
              type="button"
              onClick={() => navigate('/settings/integrations')}
              className="text-primary hover:underline"
            >
              Integrations
            </button>
            .
          </p>
        )}
      </div>

      {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}

      {confirmingOff && setup && (
        <Alert tone="info">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>
              Turn off {copy.title.toLowerCase()}? Existing links and results are preserved, and the{' '}
              <span className="font-mono text-[12px]">{copy.keyName}</span> gateway key will be revoked.
            </span>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="danger" onClick={() => void confirmTurnOff()} disabled={busy}>
                Turn off
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmingOff(false)} disabled={busy}>
                Keep on
              </Button>
            </div>
          </div>
        </Alert>
      )}

      {(setup && !confirmingOff) || turningOn ? (
        <div className="flex flex-col gap-4 rounded-control border border-border bg-bg/40 p-4">
          {!shown.models.length ? (
            <Alert tone="info">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span>
                  No eligible models available. Connect an API provider with stored credentials and publish your
                  configuration in Gateway → Providers.
                </span>
                <Button size="sm" variant="outline" onClick={() => navigate('/gateway/providers')}>
                  Open Providers →
                </Button>
              </div>
            </Alert>
          ) : (
            <Field
              label={copy.modelLabel}
              error={fieldError}
              hint={
                turningOn && shown.defaultModel && model === shown.defaultModel
                  ? `Pre-selected from your published gateway models. Spend appears under the "${copy.keyName}" key in Gateway → Usage.`
                  : `Uses a model from any gateway provider with stored API credentials.${copy.strongerModelNote ? ` ${copy.strongerModelNote}` : ''} Spend appears under the "${copy.keyName}" key in Gateway → Usage.`
              }
            >
              <SearchSelect
                aria-label={copy.modelLabel}
                placeholder="Select a model"
                search="Search models…"
                noun="models"
                options={options}
                value={model}
                onChange={setModel}
                disabled={!shown.models.length || busy}
              />
            </Field>
          )}

          {turningOn && use === 'sessions' ? (
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" checked={backfill} onChange={(e) => setBackfill(e.target.checked)} />
              Also backfill sessions from the last {shown.backfillDays} days
            </label>
          ) : null}

          <div className="flex items-center gap-2">
            {turningOn ? (
              <>
                <Button size="sm" onClick={() => void save()} disabled={busy || !model || !shown.models.length}>
                  Enable {copy.title.toLowerCase()}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => flip(false)} disabled={busy}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void save()}
                disabled={busy || !model || model === setup?.model}
              >
                Save model
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}
