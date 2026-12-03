/**
 * Settings → Analysis: two switches, each asking a model of its own through the
 * gateway on a key of its own, so each one's spend shows on Usage apart.
 *
 * - **LLM-based enrichment** (docs/artifacts.md §13): once a session has been
 *   idle 30 minutes, the model is asked which Jira tickets its work was for, its
 *   owner's open tickets among them, and pull requests it read during a review
 *   are linked as reviewed.
 * - **LLM-based defect origin tracking** (docs/metrics.md §6): the model checks
 *   the pull request blame names as a closed bug's origin, and investigates the
 *   ones blame can't settle. Bugs already traced with blame alone are traced
 *   again, once.
 *
 * Both off until an admin turns one on. Switching one on offers a model, the
 * first of ours the published configuration serves (`defaultModel`), which can
 * be changed (and, for enrichment, a backfill of the last 30 days). Switching
 * one off saves at once and revokes its key; the other stays as it is. What
 * either found stays.
 */
import { useEffect, useState } from 'react'
import { analysis as analysisApi, ApiError, type AnalysisShown, type AnalysisUse } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Field } from '@/components/ui/misc'
import { SearchSelect } from '@/components/ui/search-select'
import { Switch } from '@/components/ui/switch'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

const COPY: Record<
  AnalysisUse,
  { label: string; about: string; status: (since: string) => string; model: string; modelHint: string }
> = {
  sessions: {
    label: 'Turn on LLM-based enrichment',
    about:
      'Once a session has been idle for 30 minutes, the model reads it to find which Jira tickets its work was for, including its owner’s open tickets, and pull requests it read during a review are linked as reviewed.',
    status: (since) =>
      `Sessions active since ${day(since)} are enriched. Turning it off stops enrichment; what it found stays.`,
    model: 'Enrichment model',
    modelHint:
      'Asked through the gateway, from the models your configuration serves on a credential of its own. Its spend shows on Usage under the Analysis key.',
  },
  defects: {
    label: 'Turn on LLM-based defect origin tracking',
    about:
      'For each closed bug, the model checks the pull request that blame points to, and investigates the bugs blame can’t settle, such as a fix that only adds lines. A bug costs one model call when blame settles it, and up to nine when it doesn’t. Bugs already traced are traced again once.',
    status: (since) => `On since ${day(since)}. Turning it off keeps what it found.`,
    model: 'Defect tracking model',
    modelHint:
      'Asked through the gateway, from the models your configuration serves on a credential of its own. It reads code to find where a bug came from, so a stronger model pays off here. Its spend shows on Usage under the Defect tracking key.',
  },
}

export function AnalysisPanel() {
  const [shown, setShown] = useState<AnalysisShown | undefined>(undefined)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    analysisApi
      .get()
      .then(setShown)
      .catch((e) => setError(e as Error))
  }, [])

  return (
    <Card>
      <CardHeader>
        <CardTitle>Analysis</CardTitle>
        <CardDescription>
          Models, asked through the gateway, for the analysis below. Each one’s spend shows on Usage under a key of its
          own.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-6">
        {shown === undefined ? (
          error ? (
            <Alert>{error.message}</Alert>
          ) : (
            <div className="text-sm text-muted-fg">Loading…</div>
          )
        ) : (
          <>
            <AnalysisSwitch use="sessions" shown={shown} onSaved={setShown} />
            <AnalysisSwitch use="defects" shown={shown} onSaved={setShown} />
          </>
        )}
      </CardBody>
    </Card>
  )
}

/** One switch, with its own model. */
function AnalysisSwitch({
  use,
  shown,
  onSaved,
}: {
  use: AnalysisUse
  shown: AnalysisShown
  onSaved: (shown: AnalysisShown) => void
}) {
  const copy = COPY[use]
  const setup = shown[use]
  /** Switched on, not yet saved. */
  const [turningOn, setTurningOn] = useState(false)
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
    setBackfill(false)
  }

  const save = () =>
    act(async () =>
      settle(await analysisApi.save(use, { model, backfill: use === 'sessions' && turningOn && backfill })),
    )

  function flip(on: boolean) {
    setError(null)
    if (setup) {
      // Off at once, revoking its key; the other switch stays as it is.
      if (!on) {
        void act(async () => {
          await analysisApi.turnOff(use)
          settle(await analysisApi.get())
        })
      }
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
  // A model it was set to that the configuration no longer serves: shown, so the pick isn't blank.
  if (setup && !shown.models.includes(setup.model)) {
    options.unshift({ value: setup.model, label: `${setup.model} (no longer served)` })
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <label className="flex items-center gap-3 text-[14px]">
          <Switch checked={Boolean(setup) || turningOn} onChange={flip} disabled={busy} aria-label={copy.label} />
          {copy.label}
        </label>
        <p className="text-[13px] text-muted-fg">
          {copy.about}
          {setup && !turningOn ? ` ${copy.status(setup.since)}` : ''}
        </p>
      </div>
      {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}

      {setup || turningOn ? (
        <div className="flex flex-col gap-4">
          <Field
            label={copy.model}
            error={fieldError}
            hint={
              !shown.models.length
                ? 'None to pick: publish a configuration with a provider that has a credential of its own.'
                : turningOn && shown.defaultModel && model === shown.defaultModel
                  ? 'Picked for you from the models your configuration serves. You can change it.'
                  : copy.modelHint
            }
          >
            <SearchSelect
              aria-label={copy.model}
              placeholder="Pick a model"
              search="Search models"
              noun="models"
              options={options}
              value={model}
              onChange={setModel}
              disabled={!shown.models.length || busy}
            />
          </Field>
          {turningOn && use === 'sessions' ? (
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" checked={backfill} onChange={(e) => setBackfill(e.target.checked)} />
              Also backfill sessions from the last {shown.backfillDays} days
            </label>
          ) : null}
          <div className="flex gap-2">
            {turningOn ? (
              <>
                <Button size="sm" onClick={() => void save()} disabled={busy || !model}>
                  Turn on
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
                Save
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}
