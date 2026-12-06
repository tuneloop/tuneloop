/**
 * `+ Add sessions` dialog on `StudyPage` (AL-286):
 * Defaults random session count to `0` from the start so hand-picking specific
 * sessions never queues unexpected extra random sessions.
 */
import { useEffect, useState } from 'react'
import { ApiError, studies as studiesApi, type SessionListItem, type Study, type StudyAddOptions } from '@/lib/api'
import { meanSessionCost, studyEstimate } from '@/lib/study-rule'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Alert, Field, Label } from '@/components/ui/misc'
import { money, plural } from '../benchmarks/parts'
import { isSignalStudy } from './results'
import { SessionChooser } from './SessionChooser'
import { EstimateTiles } from './study-form'

export function AddSessions({ study, onClose, onAdded }: { study: Study; onClose: () => void; onAdded: () => void }) {
  const bySignals = isSignalStudy(study)
  const [chosen, setChosen] = useState<SessionListItem[]>([])
  const [sessions, setSessions] = useState('0')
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

  const wanted = Math.round(Number(sessions))
  const random = wanted > 0 ? wanted : 0
  const total = chosen.length + random
  const configs = study.configs.length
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
          ? 'Random session count must be 0 or greater.'
          : total < 1
            ? 'Choose at least one session, or set random sessions above 0.'
            : runs > options.limits.runs
              ? `${runs} runs exceeds the limit of ${options.limits.runs} per study.`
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
        {loadError ? <Alert>Could not load study options: {loadError.message}</Alert> : null}
        <p className="text-[13px] text-muted-fg">
          New sessions run across every {bySignals ? 'routing config' : 'model'} in this study (including the baseline),
          then ratings update automatically.
        </p>

        <div className="flex flex-col gap-3 rounded-control border border-border p-3.5">
          <div className="flex flex-col gap-1.5">
            <Label>Sessions to add</Label>
            <SessionChooser value={chosen} onChange={setChosen} />
          </div>
          <div className="border-t border-border pt-3">
            <Field label={chosen.length ? 'Additional random sessions' : 'Random sessions'}>
              <Input
                type="number"
                min={0}
                className="w-[96px] font-mono"
                value={sessions}
                onChange={(e) => setSessions(e.target.value)}
              />
            </Field>
          </div>
          <div className="text-[12.5px] text-muted-fg">
            {random === 0 ? (
              '0 random sessions — only the sessions you pick above will be added.'
            ) : options ? (
              <>
                <b className="font-mono text-fg">{options.sessionsLeft}</b>{' '}
                {options.sessionsLeft === 1 ? 'session' : 'sessions'} remaining in this study&rsquo;s range
                {options.sessions.meanCostUsd !== null ? <> · {money(options.sessions.meanCostUsd)} avg spend</> : null}
                .
              </>
            ) : (
              'Checking remaining sessions in range…'
            )}
          </div>
        </div>

        <EstimateTiles estimate={estimate} configs={configs} force={study.force} bySignals={bySignals} />
      </div>
    </Dialog>
  )
}
