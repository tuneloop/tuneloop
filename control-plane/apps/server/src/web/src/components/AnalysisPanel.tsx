/**
 * Settings → Analysis: LLM-based enrichment (docs/artifacts.md §13). Once a
 * session has been idle 30 minutes, a model is asked which Jira tickets its work
 * was for, its owner's open tickets among them, and pull requests it read during
 * a review are linked as reviewed.
 *
 * Off until an admin turns it on. Turning it on offers a model, the first of
 * ours the published configuration serves (`defaultModel`), which can be
 * changed, and a backfill of the last 30 days; without it, only sessions from
 * then on are enriched. Once on, the model can be changed; turning it off stops
 * enrichment, and what it found stays.
 */
import { useEffect, useState } from 'react'
import { analysis as analysisApi, ApiError, type AnalysisShown } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Field } from '@/components/ui/misc'
import { SearchSelect } from '@/components/ui/search-select'
import { Switch } from '@/components/ui/switch'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

export function AnalysisPanel() {
  const [shown, setShown] = useState<AnalysisShown | undefined>(undefined)
  /** Switched on, not yet saved. */
  const [turningOn, setTurningOn] = useState(false)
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

  const save = () =>
    act(async () => {
      const res = await analysisApi.save({ model, backfill: turningOn && backfill })
      setShown(res)
      setModel(res.setup?.model ?? model)
      setTurningOn(false)
      setBackfill(false)
    })

  const turnOff = () =>
    act(async () => {
      await analysisApi.turnOff()
      const res = await analysisApi.get()
      setShown(res)
      setModel(res.defaultModel ?? '')
    })

  function flip(on: boolean) {
    if (!shown) return
    if (shown.setup) {
      if (!on) void turnOff()
      return
    }
    setTurningOn(on)
    setError(null)
    if (!on) {
      setModel(shown.defaultModel ?? '')
      setBackfill(false)
    }
  }

  const on = Boolean(shown?.setup) || turningOn
  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)
  const options = (shown?.models ?? []).map((m) => ({ value: m, label: m }))
  // A model it was set to that the configuration no longer serves: shown, so the pick isn't blank.
  if (shown?.setup && !shown.models.includes(shown.setup.model)) {
    options.unshift({ value: shown.setup.model, label: `${shown.setup.model} (no longer served)` })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Analysis</CardTitle>
        <CardDescription>
          Once a session has been idle for 30 minutes, a model reads it to find which Jira tickets its work was for,
          including its owner’s open tickets, and pull requests it read during a review are linked as reviewed. Its
          spend shows on Usage under an Analysis key.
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
            <label className="flex items-center gap-3 text-[14px]">
              <Switch checked={on} onChange={flip} disabled={busy} aria-label="Turn on LLM-based enrichment" />
              Turn on LLM-based enrichment
            </label>

            {shown.setup && !turningOn ? (
              <p className="text-[13px] text-muted-fg">
                Sessions active since {day(shown.setup.enrichFrom)} are enriched. Turning it off stops enrichment; what
                it found stays.
              </p>
            ) : null}

            {on ? (
              <div className="flex flex-col gap-4">
                <Field
                  label="Analysis model"
                  error={fieldError('model')}
                  hint={
                    !shown.models.length
                      ? 'None to pick: publish a configuration with a provider that has a credential of its own.'
                      : turningOn && shown.defaultModel && model === shown.defaultModel
                        ? 'Picked for you from the models your configuration serves. You can change it.'
                        : 'Asked through the gateway, from the models your configuration serves on a credential of its own.'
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
                {turningOn ? (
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
