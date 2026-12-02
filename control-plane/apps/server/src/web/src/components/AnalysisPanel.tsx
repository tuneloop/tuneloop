/**
 * Settings → Analysis: two switches on one model, asked through the gateway.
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
 * be changed (and, for enrichment, a backfill of the last 30 days); with the
 * other already on, it offers that one's model. Switching one off saves at once
 * and leaves the other; with both off, analysis is off and its key revoked.
 * What either found stays.
 */
import { useEffect, useState } from 'react'
import { analysis as analysisApi, ApiError, type AnalysisShown } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Field } from '@/components/ui/misc'
import { SearchSelect } from '@/components/ui/search-select'
import { Switch } from '@/components/ui/switch'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

type Which = 'sessions' | 'defects'

export function AnalysisPanel() {
  const [shown, setShown] = useState<AnalysisShown | undefined>(undefined)
  /** Switched on, not yet saved. */
  const [turningOn, setTurningOn] = useState<Which | null>(null)
  const [model, setModel] = useState('')
  const [backfill, setBackfill] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    analysisApi
      .get()
      .then((res) => {
        setShown(res)
        setModel(res.setup?.model ?? res.defaultModel ?? '')
      })
      .catch((e) => setError(e as Error))
  }, [])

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
    setShown(res)
    setModel(res.setup?.model ?? res.defaultModel ?? '')
    setTurningOn(null)
    setBackfill(false)
  }

  const save = () =>
    act(async () => {
      settle(
        await analysisApi.save({
          model,
          backfill: turningOn === 'sessions' && backfill,
          ...(turningOn ? { [turningOn]: true } : {}),
        }),
      )
    })

  const isOn = (which: Which) =>
    which === 'sessions' ? Boolean(shown?.setup?.enrichFrom) : Boolean(shown?.setup?.defectsFrom)

  function flip(which: Which, on: boolean) {
    if (!shown) return
    setError(null)
    const setup = shown.setup
    if (isOn(which)) {
      // Off at once; the other switch stays as it is.
      if (!on && setup) {
        void act(async () => settle(await analysisApi.save({ model: setup.model, backfill: false, [which]: false })))
      }
      return
    }
    setTurningOn(on ? which : null)
    if (!on) {
      setModel(setup?.model ?? shown.defaultModel ?? '')
      setBackfill(false)
    }
  }

  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)
  const options = (shown?.models ?? []).map((m) => ({ value: m, label: m }))
  // A model it was set to that the configuration no longer serves: shown, so the pick isn't blank.
  if (shown?.setup && !shown.models.includes(shown.setup.model)) {
    options.unshift({ value: shown.setup.model, label: `${shown.setup.model} (no longer served)` })
  }
  const showModel = Boolean(shown?.setup) || turningOn !== null

  function toggle(which: Which, label: string, about: string, status: string | null) {
    const checked = isOn(which) || turningOn === which
    return (
      <div className="flex flex-col gap-1.5">
        <label className="flex items-center gap-3 text-[14px]">
          <Switch
            checked={checked}
            onChange={(on) => flip(which, on)}
            disabled={busy || (turningOn !== null && turningOn !== which)}
            aria-label={label}
          />
          {label}
        </label>
        <p className="text-[13px] text-muted-fg">
          {about}
          {status && turningOn !== which ? ` ${status}` : ''}
        </p>
      </div>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Analysis</CardTitle>
        <CardDescription>
          A model, asked through the gateway, for the analysis below. Its spend shows on Usage under an Analysis key.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}
        {shown === undefined ? (
          error ? null : (
            <div className="text-sm text-muted-fg">Loading…</div>
          )
        ) : (
          <>
            {toggle(
              'sessions',
              'Turn on LLM-based enrichment',
              'Once a session has been idle for 30 minutes, the model reads it to find which Jira tickets its work was for, including its owner’s open tickets, and pull requests it read during a review are linked as reviewed.',
              shown.setup?.enrichFrom
                ? `Sessions active since ${day(shown.setup.enrichFrom)} are enriched. Turning it off stops enrichment; what it found stays.`
                : null,
            )}
            {toggle(
              'defects',
              'Turn on LLM-based defect origin tracking',
              'For each closed bug, the model checks the pull request that blame points to, and investigates the bugs blame can’t settle, such as a fix that only adds lines. A bug costs one model call when blame settles it, and up to nine when it doesn’t. Bugs already traced are traced again once.',
              shown.setup?.defectsFrom
                ? `On since ${day(shown.setup.defectsFrom)}. Turning it off keeps what it found.`
                : null,
            )}

            {showModel ? (
              <div className="flex flex-col gap-4">
                <Field
                  label="Analysis model"
                  error={fieldError('model')}
                  hint={
                    !shown.models.length
                      ? 'None to pick: publish a configuration with a provider that has a credential of its own.'
                      : turningOn && !shown.setup && shown.defaultModel && model === shown.defaultModel
                        ? 'Picked for you from the models your configuration serves. You can change it.'
                        : 'Asked through the gateway, from the models your configuration serves on a credential of its own. Both switches use it.'
                  }
                >
                  <SearchSelect
                    aria-label="Analysis model"
                    placeholder="Pick a model"
                    search="Search models"
                    noun="models"
                    options={options}
                    value={model}
                    onChange={setModel}
                    disabled={!shown.models.length || busy}
                  />
                </Field>
                {turningOn === 'sessions' ? (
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
                      <Button size="sm" variant="ghost" onClick={() => flip(turningOn, false)} disabled={busy}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void save()}
                      disabled={busy || !model || model === shown.setup?.model}
                    >
                      Save
                    </Button>
                  )}
                </div>
              </div>
            ) : null}
          </>
        )}
      </CardBody>
    </Card>
  )
}
