/**
 * `+ Add sessions` dialog on `StudyPage` (AL-286):
 * - Right-sized `max-w-[620px]` modal
 * - Auto-opens `SessionChooser` immediately (disabling sessions already in
 *   `study.sessions` as `In study`), with random session sampling tucked behind
 *   `+ Sample random sessions` naming the study's actual range
 * - Uses the single-line `StudyEstimateBar`
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, studies as studiesApi, type SessionListItem, type Study, type StudyAddOptions } from '@/lib/api'
import { formatSessionSpend } from '@/lib/session-format'
import { configModels, meanSessionCost, plannedMix, priceRatio, priceRatios, studyEstimate } from '@/lib/study-rule'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Alert, Label } from '@/components/ui/misc'
import { money, rangeText } from '../benchmarks/parts'
import { isSignalStudy } from './results'
import { SessionChooser } from './SessionChooser'
import { SkipLongSessionsRow, StudyEstimateBar } from './study-form'
import {
  defaultRandomSampleCount,
  initialMaxMessagesState,
  remainingRandomSessions,
  resolveMaxMessages,
} from './study-modal'

export function AddSessions({ study, onClose, onAdded }: { study: Study; onClose: () => void; onAdded: () => void }) {
  const bySignals = isSignalStudy(study)
  const initialMax = useMemo(() => initialMaxMessagesState(study), [study])
  const [chosen, setChosen] = useState<SessionListItem[]>([])
  const [chooserOpen, setChooserOpen] = useState(true)
  const [randomOpen, setRandomOpen] = useState(false)
  const [sessions, setSessions] = useState('0')
  const [skipLong, setSkipLong] = useState(initialMax.skipLong)
  const [maxMessages, setMaxMessages] = useState(initialMax.maxMessages)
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

  const existingSessionIds = useMemo(() => new Set(study.sessions.map((s) => s.sessionId)), [study.sessions])
  const windowClause = useMemo(() => rangeText(study.since, study.until).replace(/^Sessions /, ''), [study])
  const totalPossibleRandom = options ? options.sessionsLeft + (options.tooLongTurns?.length ?? 0) : 0
  const noRandomLeft = options !== null && totalPossibleRandom <= 0

  const wanted = Math.round(Number(sessions))
  const random = wanted > 0 ? wanted : 0
  const maxMessagesCheck = resolveMaxMessages({ randomCount: random, skipLong, rawMaxMessages: maxMessages })
  const eligibleLeft = options
    ? remainingRandomSessions({
        sessionsLeft: options.sessionsLeft,
        tooLongTurns: options.tooLongTurns,
        maxMessages: !skipLong ? null : 'invalid' in maxMessagesCheck ? 0 : maxMessagesCheck.value,
      })
    : null
  const showRandom = randomOpen || random > 0
  const total = chosen.length + random
  const configs = study.configs.length
  const ratios = options
    ? priceRatios(
        plannedMix({
          chosen,
          atRandom: random,
          rangeMeanUsd: options.sessions.meanCostUsd,
          rangeMix: options.planning.rangeMix,
        }),
        options.planning.prices,
      )
    : {}
  const estimate =
    options && total > 0
      ? studyEstimate({
          meanSessionUsd: meanSessionCost({
            chosenUsd: chosen.map((s) => s.costUsd),
            atRandom: random,
            rangeMeanUsd: options.sessions.meanCostUsd,
          }),
          sessions: total,
          ...options.planning,
          priceRatios: study.configs.map((c) =>
            priceRatio(configModels(c.model, c.role === 'candidate' ? c.lists : null), ratios),
          ),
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
          : 'invalid' in maxMessagesCheck
            ? 'Message limit must be an integer of 1 or greater.'
            : random > 0 && (eligibleLeft ?? 0) <= 0
              ? (options.tooLongTurns?.length ?? 0) > 0 && skipLong
                ? 'No unstudied sessions within this message limit remain — raise or uncheck the limit to include skipped sessions.'
                : 'No unstudied sessions remain in this study’s range.'
              : total < 1
                ? 'Choose at least one session.'
                : runs > options.limits.runs
                  ? `${runs} runs exceeds the limit of ${options.limits.runs} per study.`
                  : null

  async function submit() {
    if (why || 'invalid' in maxMessagesCheck) return
    setBusy(true)
    setError(null)
    try {
      await studiesApi.addSessions(study.id, {
        chosen: chosen.map((s) => s.id),
        sessions: random,
        ...(random > 0 ? { maxMessages: maxMessagesCheck.value } : {}),
      })
      onAdded()
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  function enableRandomSample() {
    if (noRandomLeft) return
    setRandomOpen(true)
    if (!(Math.round(Number(sessions)) > 0)) {
      setSessions(String(defaultRandomSampleCount(eligibleLeft || totalPossibleRandom)))
    }
    if (chosen.length === 0) setChooserOpen(false)
  }

  function clearRandomSample() {
    setSessions('0')
    setRandomOpen(false)
    if (chosen.length === 0) setChooserOpen(true)
  }

  const chosenKnownCosts = chosen.map((s) => s.costUsd).filter((c): c is number => c !== null)
  const chosenKnownUsd = chosenKnownCosts.length ? chosenKnownCosts.reduce((a, b) => a + b, 0) : null

  const refused =
    error instanceof ApiError && Array.isArray(error.payload.errors)
      ? (error.payload.errors as Array<{ message?: string }>)
      : []

  return (
    <Dialog
      title="Add sessions"
      onClose={onClose}
      className="max-w-[620px]"
      footer={
        <>
          {why ? <span className="mr-auto text-[12.5px] text-muted-fg">{why}</span> : null}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy || Boolean(why)}>
            {busy ? 'Adding…' : 'Add sessions'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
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
          then update ratings.
        </p>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Label>Sessions</Label>
              {total > 0 ? (
                <span className="text-[12px] text-muted-fg">
                  {chosen.length > 0 && random > 0
                    ? `${chosen.length} selected + ${random} random`
                    : chosen.length > 0
                      ? `${chosen.length} selected`
                      : `${random} random`}
                  {chosenKnownUsd !== null && chosen.length > 0 ? ` · ${formatSessionSpend(chosenKnownUsd)}` : ''}
                </span>
              ) : null}
            </div>
            {!showRandom ? (
              noRandomLeft ? (
                <span
                  className="text-[12px] text-subtle"
                  title="Every eligible session in this study's range is already included"
                >
                  0 random sessions remaining
                </span>
              ) : (
                <button
                  type="button"
                  onClick={enableRandomSample}
                  className="text-[12.5px] font-medium text-primary hover:underline"
                >
                  + Sample random sessions
                </button>
              )
            ) : null}
          </div>

          <SessionChooser
            value={chosen}
            onChange={setChosen}
            open={chooserOpen}
            onOpenChange={setChooserOpen}
            excludedIds={existingSessionIds}
          />

          {showRandom ? (
            <div className="flex flex-col gap-2 rounded-control border border-border bg-muted/25 px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-2 text-[13px]">
                <span className="text-muted-fg">Sample</span>
                <Input
                  aria-label="Random session count"
                  type="number"
                  min={1}
                  max={(eligibleLeft ?? options?.sessionsLeft) || undefined}
                  className="h-8 w-[76px] font-mono text-[13px]"
                  value={sessions}
                  onChange={(e) => setSessions(e.target.value)}
                />
                <span className="text-muted-fg">random sessions ({windowClause})</span>
                <button
                  type="button"
                  onClick={clearRandomSample}
                  className="ml-auto text-[12px] text-muted-fg hover:text-danger"
                >
                  Remove
                </button>
              </div>
              <SkipLongSessionsRow
                skipLong={skipLong}
                onSkipLongChange={setSkipLong}
                maxMessages={maxMessages}
                onMaxMessagesChange={setMaxMessages}
              />
              <div className="text-[12px] text-muted-fg">
                {options && eligibleLeft !== null ? (
                  <>
                    <b className="font-mono text-fg">{eligibleLeft}</b> unstudied{' '}
                    {eligibleLeft === 1 ? 'session' : 'sessions'} remaining in range
                    {options.sessions.meanCostUsd !== null ? (
                      <> · {money(options.sessions.meanCostUsd)} avg spend</>
                    ) : null}
                    {bySignals ? ' · keeps sessions re-routed by a candidate' : null}
                  </>
                ) : (
                  'Checking remaining sessions…'
                )}
              </div>
            </div>
          ) : null}
        </div>

        <StudyEstimateBar
          estimate={estimate}
          sessions={total}
          configs={configs}
          force={study.force}
          bySignals={bySignals}
        />
      </div>
    </Dialog>
  )
}
