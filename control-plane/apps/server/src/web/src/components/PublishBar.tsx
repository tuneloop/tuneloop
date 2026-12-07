/**
 * Sticky publish banner across `Providers`, `Signals`, `Routing`, and `Versions`
 * whenever the configuration draft differs from the active published version.
 */
import { useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { ApiError, config, type ConfigSection, type ValidationError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input, NO_AUTOFILL_PROPS } from '@/components/ui/input'
import { Badge } from '@/components/ui/misc'
import { useConfig } from '@/config-state'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'

const SECTION_LABEL: Record<ConfigSection, string> = {
  providers: 'Providers',
  signals: 'Signals',
  routing: 'Routing',
}

/** "Providers", "Providers and Routing", "Providers, Signals and Routing". */
export function sectionList(sections: ConfigSection[]): string {
  const names = sections.map((s) => SECTION_LABEL[s])
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

type Outcome =
  | { kind: 'published'; version: number; warnings: string[] }
  | { kind: 'refused'; errors: ValidationError[] }
  | { kind: 'failed'; message: string }

export function PublishBar() {
  const { me } = useSession()
  const { draft, reload } = useConfig()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  if (!draft) return null
  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  const sections = draft.unpublished
  const running = draft.versions.find((v) => v.active)

  async function act(action: () => Promise<Outcome | null>) {
    setBusy(true)
    setOutcome(null)
    try {
      const next = await action()
      setOutcome(next)
      await reload()
    } catch (err) {
      setOutcome(failure(err))
    } finally {
      setBusy(false)
    }
  }

  const publish = () =>
    act(async () => {
      const label = note.trim() || sectionList(sections)
      const published = await config.publish(label)
      setNote('')
      return { kind: 'published', version: published.version, warnings: published.warnings }
    })

  const discard = () =>
    act(async () => {
      await config.rollback(running!.version)
      setNote('')
      return null
    })

  if (sections.length === 0) {
    if (outcome?.kind !== 'published' || running?.version !== outcome.version) return null
    return (
      <Bar tone="done" onDismiss={() => setOutcome(null)}>
        <span>
          <strong>Published v{outcome.version}.</strong> Gateways pick up the new configuration within ~30 seconds.
        </span>
        {outcome.warnings.length > 0 && <Warnings warnings={outcome.warnings} />}
      </Bar>
    )
  }

  return (
    <Bar tone={outcome?.kind === 'refused' || outcome?.kind === 'failed' ? 'refused' : 'pending'}>
      <div className="flex flex-wrap items-center gap-3">
        <span>
          {running ? (
            <>
              <strong>Unpublished changes</strong> in {sectionList(sections)}.{' '}
              <span className="text-muted-fg">
                Currently active: v{running.version}.{!canEdit && ' Ask an owner or admin to publish.'}
              </span>
            </>
          ) : (
            <>
              <strong>Configuration not published yet</strong> — changes ready in {sectionList(sections)}.{' '}
              <span className="text-muted-fg">
                Publish so coding agents and benchmark studies can use the gateway.
                {!canEdit && ' Ask an owner or admin to publish.'}
              </span>
            </>
          )}
        </span>
        {canEdit && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Input
              {...NO_AUTOFILL_PROPS}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={120}
              disabled={busy}
              placeholder="Optional version note…"
              aria-label="Optional version note"
              className="h-8 w-48 text-[12.5px] sm:w-56"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void publish()
                }
              }}
            />
            {running?.restorable && (
              <ConfirmButton
                idle="Discard"
                armed="Discard changes?"
                title={`Discard draft changes and revert to v${running.version}`}
                disabled={busy}
                onConfirm={() => void discard()}
              />
            )}
            <Button size="sm" disabled={busy} onClick={() => void publish()}>
              {busy ? 'Publishing…' : 'Publish'}
            </Button>
          </div>
        )}
      </div>
      {outcome?.kind === 'refused' && <Refusals errors={outcome.errors} />}
      {outcome?.kind === 'failed' && <p className="mt-2 text-danger">{outcome.message}</p>}
    </Bar>
  )
}

function failure(err: unknown): Outcome {
  if (err instanceof ApiError && err.status === 422) {
    const refusals = err.payload.errors
    if (Array.isArray(refusals) && refusals.length > 0)
      return { kind: 'refused', errors: refusals as ValidationError[] }
  }
  if (err instanceof ApiError && err.status === 503) {
    return {
      kind: 'failed',
      message: `${err.message} — nothing was published because the gateway validator could not be reached.`,
    }
  }
  return { kind: 'failed', message: (err as Error).message }
}

function Bar({
  tone,
  onDismiss,
  children,
}: {
  tone: 'pending' | 'refused' | 'done'
  onDismiss?: () => void
  children: ReactNode
}) {
  return (
    <div
      role="status"
      className={cn(
        'sticky top-0 z-20 flex items-start gap-3 rounded-control border border-border border-l-[3px] bg-surface px-4 py-3 text-[13px] shadow-[0_1px_3px_rgba(16,24,40,0.06)]',
        tone === 'pending' && 'border-l-warn',
        tone === 'refused' && 'border-l-danger',
        tone === 'done' && 'border-l-primary',
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      {onDismiss && (
        <button onClick={onDismiss} aria-label="Dismiss" className="text-muted-fg transition-colors hover:text-fg">
          <X size={16} aria-hidden />
        </button>
      )}
    </div>
  )
}

function formatErrorKind(kind: string): string {
  return kind.replace(/_/g, ' ')
}

function Refusals({ errors }: { errors: ValidationError[] }) {
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
      <div className="font-medium text-danger">Cannot publish — fix the following validation issues:</div>
      {errors.map((error, i) => (
        <div key={i} className="flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="danger">{formatErrorKind(error.kind)}</Badge>
            {Object.entries(error)
              .filter(([k]) => k !== 'kind' && k !== 'message')
              .map(([k, v]) => (
                <span key={k} className="font-mono text-xs text-muted-fg">
                  {k}={String(v)}
                </span>
              ))}
          </div>
          <p>{error.message}</p>
        </div>
      ))}
    </div>
  )
}

function Warnings({ warnings }: { warnings: string[] }) {
  return (
    <div className="mt-2">
      <div className="font-medium">Published with warnings:</div>
      <ul className="mt-1 flex list-disc flex-col gap-1 pl-4">
        {warnings.map((warning, i) => (
          <li key={i}>{warning}</li>
        ))}
      </ul>
    </div>
  )
}
