/**
 * Published configuration history, confirmed rollback, and collapsible JSON
 * inspection of the compiled draft document.
 */
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Copy } from 'lucide-react'
import { config } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Alert, Badge } from '@/components/ui/misc'
import { sectionList } from '@/components/PublishBar'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  return (
    date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) +
    ' · ' +
    date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  )
}

export function Versions() {
  const { me } = useSession()
  const { draft } = useConfig()
  const { run, busy, error } = useMutate()
  const [jsonOpen, setJsonOpen] = useState(false)

  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  if (!draft) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading versions">
        <div className="h-44 animate-pulse rounded-panel border border-border bg-surface" />
        <div className="h-14 animate-pulse rounded-panel border border-border bg-surface" />
      </div>
    )
  }

  const configText = JSON.stringify(draft.compiled, null, 2)
  const unpublished = draft.unpublished

  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error.message}</Alert>}

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>Published versions</CardTitle>
            {!canEdit && <Badge>View only</Badge>}
          </div>
          <CardDescription>
            Every publish creates an immutable snapshot. Rolling back activates an earlier version immediately and
            restores the draft to match it.
          </CardDescription>
        </CardHeader>
        <div className="max-h-[420px] divide-y divide-border overflow-y-auto border-t border-border">
          {draft.versions.length === 0 && (
            <div className="px-5 py-6 text-sm text-muted-fg">
              No versions published yet. Gateway requests will fail until you publish your first configuration.
            </div>
          )}
          {draft.versions.map((version) => (
            <div
              key={version.version}
              className={cn('flex flex-wrap items-center gap-3 px-5 py-3', version.active && 'bg-tint-success/25')}
            >
              <span className="w-12 font-mono text-sm font-semibold">v{version.version}</span>
              {version.active && <Badge tone="primary">Active</Badge>}
              <span className="min-w-0 flex-1 truncate text-sm">
                {version.label ?? <span className="text-muted-fg">No note</span>}
              </span>
              <span className="text-xs text-muted-fg">{formatTimestamp(version.publishedAt)}</span>
              {canEdit && (
                <div className="flex w-52 justify-end">
                  {!version.active &&
                    (!version.restorable ? (
                      <span
                        className="text-xs text-muted-fg"
                        title="Published before source rows were archived for rollback"
                      >
                        Not restorable
                      </span>
                    ) : (
                      <ConfirmButton
                        idle="Roll back"
                        armed={
                          unpublished.length > 0
                            ? `Discard changes & activate v${version.version}?`
                            : `Activate v${version.version}?`
                        }
                        title={
                          unpublished.length > 0
                            ? `Discards unpublished changes in ${sectionList(unpublished)} and activates v${version.version}`
                            : `Switch live gateway traffic to v${version.version}`
                        }
                        disabled={busy}
                        onConfirm={() => void run(() => config.rollback(version.version))}
                      />
                    ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <div className="flex flex-wrap items-center gap-3 px-5 py-3.5">
          <button
            type="button"
            aria-expanded={jsonOpen}
            onClick={() => setJsonOpen((v) => !v)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left text-[13.5px] font-semibold text-fg transition-colors hover:text-primary"
          >
            {jsonOpen ? (
              <ChevronDown size={15} className="shrink-0 text-muted-fg" aria-hidden />
            ) : (
              <ChevronRight size={15} className="shrink-0 text-muted-fg" aria-hidden />
            )}
            <span>Inspect compiled configuration (JSON)</span>
            <span className="hidden font-normal text-[12.5px] text-muted-fg sm:inline">
              — Redacted snapshot compiled from current draft
            </span>
          </button>
          <CopyButton text={configText} />
        </div>
        {jsonOpen && (
          <CardBody className="border-t border-border pt-4">
            <pre className="max-h-96 overflow-auto rounded-control bg-muted p-3 font-mono text-xs leading-relaxed">
              {configText}
            </pre>
          </CardBody>
        )}
      </Card>
    </div>
  )
}

const COPIED_MS = 2000

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  async function copy() {
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(text)
      setState('copied')
    } catch {
      setState('failed')
    }
    timer.current = setTimeout(() => setState('idle'), COPIED_MS)
  }

  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => void copy()}
      aria-live="polite"
      className={
        state === 'copied'
          ? 'border-primary text-primary'
          : state === 'failed'
            ? 'border-danger text-danger'
            : undefined
      }
    >
      {state === 'copied' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy JSON'}
    </Button>
  )
}
