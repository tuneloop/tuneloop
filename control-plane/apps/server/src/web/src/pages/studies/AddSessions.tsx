/**
 * "+ Add sessions" on a study's page (AL-286): sessions chosen by hand, from
 * any time, and how many more to pick at random from the study's own range.
 * Each runs under every config the study has, the baseline included; then the
 * study is judged and rated again with the rest. A session an earlier study
 * already ran a config of the same way reuses that run, unless the study runs
 * every config again, so the runs shown are the most it makes.
 */
import { useEffect, useState } from 'react'
import { ApiError, studies as studiesApi, type SessionListItem, type Study, type StudyAddOptions } from '@/lib/api'
import { meanSessionCost, studyEstimate } from '@/lib/study-rule'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Alert, Field, Label } from '@/components/ui/misc'
import { money, plural } from '../benchmarks/parts'
import { SessionChooser } from './SessionChooser'
import { EstimateTiles } from './study-form'

export function AddSessions({ study, onClose, onAdded }: { study: Study; onClose: () => void; onAdded: () => void }) {
  const [chosen, setChosen] = useState<SessionListItem[]>([])
  const [sessions, setSessions] = useState('5')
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

  // Those picked at random, besides the chosen.
  const wanted = Math.round(Number(sessions))
  const random = wanted > 0 ? wanted : 0
  const total = chosen.length + random
  const configs = study.configs.length // the baseline too
  const estimate =
    options && total > 0
      ? studyEstimate({
          meanSessionUsd: meanSessionCost({
            chosenUsd: chosen.map((s) => s.costUsd),
            atRandom: random,
            rangeMeanUsd: options.sessions.meanCostUsd,
          }),
          sessions: total,
          configs,
          gradeUsd: options.planning.gradeUsd,
          replayUsd: options.planning.replayUsd,
        })
      : null
  const runs = (study.sessionsWanted + total) * configs

  const why = loadError
    ? null
    : !options
      ? 'Loading…'
      : options.unready
        ? options.unready
        : !(wanted >= 0)
          ? 'Ask for 0 or more sessions at random.'
          : total < 1
            ? 'Choose a session, or ask for some at random.'
            : runs > options.limits.runs
              ? `${runs} runs: a study runs at most ${options.limits.runs}.`
              : null

  async function submit() {
    if (why) return
    setBusy(true)
    setError(null)
    try {
      await studiesApi.addSessions(study.id, { chosen: chosen.map((s) => s.id), sessions: random })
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

  return (
    <Dialog
      title="Add sessions"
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
          New sessions run under every config in this study, the baseline included, then are judged and rated with the
          rest.
        </p>

        <div className="flex flex-col gap-2">
          <Label>Sessions</Label>
          <SessionChooser value={chosen} onChange={setChosen} />
        </div>
        <Field label={chosen.length ? 'And at random' : 'At random'}>
          <Input
            type="number"
            min={0}
            className="w-[100px] font-mono"
            value={sessions}
            onChange={(e) => setSessions(e.target.value)}
          />
        </Field>
        <div className="-mt-2 text-[13px] text-muted-fg">
          {options ? (
            <>
              <b className="font-mono text-fg">{options.sessionsLeft}</b>{' '}
              {options.sessionsLeft === 1 ? 'session' : 'sessions'} in this study&rsquo;s range it hasn&rsquo;t looked
              at yet
              {options.sessions.meanCostUsd !== null ? (
                <> · {money(options.sessions.meanCostUsd)} each on average</>
              ) : null}
              . Those at random are picked from the ones its configs change.
            </>
          ) : (
            'Loading the sessions in its range…'
          )}
        </div>

        <EstimateTiles estimate={estimate} configs={configs} force={study.force} />
      </div>
    </Dialog>
  )
}
