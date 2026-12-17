/**
 * Onboarding Step 2: Choose sessions to replay (`docs/internal/onboarding.md` §3.3).
 *
 * Offers presets tuned for single-machine Docker capacity (`1 recent session`
 * recommended, `3 recent sessions`, and `Choose sessions`), while always
 * showing the concrete selected session card(s) inline so presets are never a
 * blind box.
 */
import { useEffect, useState } from 'react'
import { sandbox as sandboxApi, sessions as sessionsApi, type SessionListItem } from '@/lib/api'
import { pickPresetSessions } from '@/lib/onboarding-sessions'
import { SessionChooser } from '@/pages/studies/SessionChooser'
import { money } from '@/pages/benchmarks/parts'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'
import { cn } from '@/lib/utils'

export type SessionPreset = 'recent-1' | 'recent-3' | 'custom'

export function ChooseSessionsStep({
  chosen,
  onChange,
  onBack,
  onContinue,
}: {
  chosen: SessionListItem[]
  onChange: (next: SessionListItem[]) => void
  onBack: () => void
  onContinue: () => void
}) {
  const [preset, setPreset] = useState<SessionPreset>(() => (chosen.length > 1 ? 'custom' : 'recent-1'))
  const [available, setAvailable] = useState<SessionListItem[] | null>(null)
  const [offersDocker, setOffersDocker] = useState(true)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    let live = true
    Promise.all([sessionsApi.list({ imported: '1', runnable: '1' }), sandboxApi.get().catch(() => null)])
      .then(async ([imp, sb]) => {
        const list = imp.sessions.length ? imp.sessions : (await sessionsApi.list({ runnable: '1' })).sessions
        if (!live) return
        setAvailable(list)
        if (sb) setOffersDocker(sb.offered.includes('docker'))
        // Pre-populate with the 1-session preset on initial visit if nothing is chosen yet.
        if (chosen.length === 0 && list.length > 0) {
          onChange(pickPresetSessions(list, 1))
          setPreset('recent-1')
        }
      })
      .catch((err: unknown) => {
        if (live) setError(err as Error)
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function selectPreset(next: SessionPreset) {
    setPreset(next)
    if (!available) return
    if (next === 'recent-1') onChange(pickPresetSessions(available, 1))
    else if (next === 'recent-3') onChange(pickPresetSessions(available, 3))
  }

  function removeChosen(id: string) {
    setPreset('custom')
    onChange(chosen.filter((s) => s.id !== id))
  }

  const canPickThree = (available?.length ?? 0) >= 2

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="font-heading text-[24px] font-semibold tracking-[-0.01em] text-fg">Choose sessions to replay</h1>
        <p className="text-[14px] text-muted-fg">
          Pick one or a few coding sessions to test across candidate models.{' '}
          {offersDocker
            ? 'Starting with 1 session is fastest on local Docker, which runs one sandbox container at a time.'
            : 'Each selected session replays from its starting git commit under every model you choose.'}
        </p>
      </div>

      {error && <Alert>Could not load runnable sessions: {error.message}</Alert>}

      <Card>
        <CardBody className="flex flex-col gap-5 p-6">
          <div className="grid gap-3 sm:grid-cols-3">
            <PresetCard
              selected={preset === 'recent-1'}
              disabled={!available?.length}
              title="Replay 1 recent session"
              badge="Recommended"
              description={
                offersDocker ? 'Fastest first run on local Docker (~10–15 min cold start).' : 'Quickest first check.'
              }
              onClick={() => selectPreset('recent-1')}
            />
            <PresetCard
              selected={preset === 'recent-3'}
              disabled={!canPickThree}
              title="Replay 3 recent sessions"
              description={
                canPickThree
                  ? 'Broader sample across your latest coding tasks.'
                  : 'Import at least 2 runnable sessions to use this preset.'
              }
              onClick={() => selectPreset('recent-3')}
            />
            <PresetCard
              selected={preset === 'custom'}
              disabled={!available?.length}
              title="Choose sessions"
              description="Search by prompt or title and hand-pick which sessions to include."
              onClick={() => selectPreset('custom')}
            />
          </div>

          {preset === 'custom' ? (
            <div className="border-t border-border pt-4">
              <SessionChooser value={chosen} onChange={onChange} defaultOpen />
            </div>
          ) : (
            <div className="flex flex-col gap-2.5 border-t border-border pt-4">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
                  Selected session{chosen.length === 1 ? '' : 's'} ({chosen.length})
                </span>
                <button
                  type="button"
                  onClick={() => selectPreset('custom')}
                  className="text-[12.5px] font-medium text-primary hover:underline"
                >
                  Swap or browse all →
                </button>
              </div>

              {!available ? (
                <div className="py-3 text-[13px] text-muted-fg">Loading sessions…</div>
              ) : chosen.length === 0 ? (
                <div className="py-3 text-[13px] italic text-muted-fg">No sessions selected.</div>
              ) : (
                <ul className="flex flex-col gap-2">
                  {chosen.map((s) => (
                    <SelectedSessionRow
                      key={s.id}
                      session={s}
                      onRemove={chosen.length > 1 ? () => removeChosen(s.id) : undefined}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button type="button" variant="ghost" onClick={onBack}>
              ← Back
            </Button>
            <Button type="button" disabled={chosen.length === 0} onClick={onContinue}>
              Continue →
            </Button>
          </div>
        </CardBody>
      </Card>
    </div>
  )
}

function PresetCard({
  selected,
  disabled,
  title,
  badge,
  description,
  onClick,
}: {
  selected: boolean
  disabled?: boolean
  title: string
  badge?: string
  description: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex flex-col items-start gap-1.5 rounded-control border p-4 text-left transition-colors',
        selected ? 'border-primary bg-tint-success/35' : 'border-border bg-surface hover:bg-muted/50',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <div className="flex w-full items-start justify-between gap-2">
        <span className="font-heading text-[14px] font-semibold leading-snug text-fg">{title}</span>
        {badge ? <Badge tone="primary">{badge}</Badge> : null}
      </div>
      <span className="text-[12.5px] leading-snug text-muted-fg">{description}</span>
    </button>
  )
}

function SelectedSessionRow({ session: s, onRemove }: { session: SessionListItem; onRemove?: () => void }) {
  const title = (s.title ?? s.firstPrompt ?? '').replace(/\s+/g, ' ').trim()
  return (
    <li className="flex items-start justify-between gap-3 rounded-control border border-border bg-muted/35 px-3.5 py-2.5">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="truncate text-[13.5px] font-medium text-fg" title={s.firstPrompt ?? s.title ?? s.id}>
          {title || <span className="italic text-muted-fg">(untitled session)</span>}
        </span>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-fg">
          <Badge>{s.source}</Badge>
          {s.models[0] ? <span className="font-mono">{s.models[0]}</span> : null}
          {s.nToolCalls !== null ? (
            <span>
              · {s.nToolCalls} tool call{s.nToolCalls === 1 ? '' : 's'}
            </span>
          ) : null}
          {s.costUsd !== null ? <span>· {money(s.costUsd)}</span> : null}
          {s.startedAt ? <span>· {s.startedAt.slice(0, 10)}</span> : null}
        </div>
      </div>
      {onRemove && (
        <button type="button" onClick={onRemove} className="shrink-0 text-[12px] text-muted-fg hover:text-danger">
          Remove
        </button>
      )}
    </li>
  )
}
