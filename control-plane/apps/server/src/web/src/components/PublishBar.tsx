/**
 * The bar across the Gateway tab that says the draft is not what is running.
 *
 * Every form on Providers, Signals and Routing writes the draft as soon as it
 * is saved; nothing reaches a gateway until somebody publishes. The server
 * compares the draft with the rows the running version was published from and
 * names the sections that differ, so this shows up when there is something to
 * publish and goes away when there is not -- including when an edit is undone.
 *
 * Publish is the same compile, validate and write as ever. The two refusals stay
 * apart, as they always have: a **422** is the validator saying the
 * configuration is wrong, which somebody here can fix; a **503** is the
 * validator being unreachable, which nobody here can, and which must not read
 * as "your configuration is wrong".
 *
 * Discard is a rollback to the running version, which restores its rows. It is
 * offered only when that version kept them.
 */
import { useState } from 'react'
import { X } from 'lucide-react'
import { ApiError, config, type ConfigSection, type ValidationError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ConfirmButton } from '@/components/ui/confirm-button'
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
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  if (!draft) return null
  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  const sections = draft.unpublished
  const running = draft.versions.find((v) => v.active)

  async function act(action: () => Promise<Outcome | null>) {
    setBusy(true)
    setOutcome(null)
    try {
      setOutcome(await action())
      await reload()
    } catch (err) {
      setOutcome(failure(err))
    } finally {
      setBusy(false)
    }
  }

  const publish = () =>
    act(async () => {
      // The label says which screens the version changed; the version list
      // shows it beside the number.
      const published = await config.publish(sectionList(sections))
      return { kind: 'published', version: published.version, warnings: published.warnings }
    })
  const discard = () =>
    act(async () => {
      await config.rollback(running!.version)
      return null
    })

  if (sections.length === 0) {
    // Nothing to publish; what is left to say is how the last publish went --
    // while that version is still the one running, and not after a rollback.
    if (outcome?.kind !== 'published' || running?.version !== outcome.version) return null
    return (
      <Bar tone="done" onDismiss={() => setOutcome(null)}>
        <span>
          <strong>Published v{outcome.version}.</strong> Gateways pick it up within about 30 seconds.
        </span>
        {outcome.warnings.length > 0 && <Warnings warnings={outcome.warnings} />}
      </Bar>
    )
  }

  return (
    <Bar tone={outcome?.kind === 'refused' || outcome?.kind === 'failed' ? 'refused' : 'pending'}>
      <div className="flex flex-wrap items-center gap-3">
        <span>
          <strong>Unpublished changes</strong> in {sectionList(sections)}.{' '}
          <span className="text-muted-fg">
            {running ? `The gateway is running v${running.version}.` : 'Nothing has been published yet.'}
            {!canEdit && ' An owner or admin can publish them.'}
          </span>
        </span>
        {canEdit && (
          <div className="ml-auto flex items-center gap-2">
            {running?.restorable && (
              <ConfirmButton
                idle="Discard"
                armed="Discard changes?"
                title={`Discard: put the draft back to v${running.version}`}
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
      message: `${err.message} — nothing was published. This is the gateway being unreachable, not a problem with the configuration.`,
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
  children: React.ReactNode
}) {
  return (
    // Sticky, so it is still there at the bottom of a long Routing page.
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

/** The validator's own words, verbatim: several are the only place the reason is written. */
function Refusals({ errors }: { errors: ValidationError[] }) {
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
      <div className="font-medium">The gateway refused this configuration. Nothing was published.</div>
      {errors.map((error, i) => (
        <div key={i} className="flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="danger">{error.kind}</Badge>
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
      <div className="font-medium">Accepted, and probably not what you meant:</div>
      <ul className="mt-1 flex list-disc flex-col gap-1 pl-4">
        {warnings.map((warning, i) => (
          <li key={i}>{warning}</li>
        ))}
      </ul>
    </div>
  )
}
