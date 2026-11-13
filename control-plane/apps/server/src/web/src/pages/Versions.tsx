/**
 * What has been published, and rolling back to it.
 *
 * Publishing itself is the bar across the top of the Gateway tab. This is the
 * history: every version, which one the gateway is running, and the document
 * the draft compiles to.
 *
 * **Rolling back restores the draft too.** A version's rows were kept when it
 * was published, and rolling back writes them back as well as moving the
 * pointer -- so the draft is what is running again, rather than one Publish
 * from undoing the rollback. Whatever the draft held unpublished is discarded,
 * which is why the button asks first when there is any.
 */
import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { config } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Alert, Badge } from '@/components/ui/misc'
import { sectionList } from '@/components/PublishBar'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'

export function Versions() {
  const { me } = useSession()
  const { draft } = useConfig()
  const { run, busy, error } = useMutate()

  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  if (!draft) return <div className="text-sm text-muted-fg">Loading…</div>
  // What the last card shows and what Copy puts on the clipboard: one string,
  // so the two can never disagree.
  const configText = JSON.stringify(draft.compiled, null, 2)
  const unpublished = draft.unpublished

  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error.message}</Alert>}

      <Card>
        <CardHeader>
          <CardTitle>Versions</CardTitle>
          <CardDescription>
            Each publish is a new version, and none is ever changed. Rolling back runs an earlier one again and puts the
            draft back to what it was published from.
          </CardDescription>
        </CardHeader>
        <div className="divide-y divide-border">
          {draft.versions.length === 0 && (
            <div className="px-5 py-4 text-sm text-muted-fg">
              Nothing published yet. The gateway answers 503 for this organization until something is.
            </div>
          )}
          {draft.versions.map((version) => (
            <div key={version.version} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <span className="font-mono text-sm">v{version.version}</span>
              {version.active && <Badge tone="primary">running</Badge>}
              <span className="text-sm">{version.label ?? <span className="text-muted-fg">no label</span>}</span>
              <span className="ml-auto text-xs text-muted-fg">{new Date(version.publishedAt).toLocaleString()}</span>
              {/* The column is there on every row, the running one included, so
                  the timestamps line up whether or not a row has the button. */}
              {canEdit && (
                <div className="flex w-52 justify-end">
                  {!version.active &&
                    (!version.restorable ? (
                      <span
                        className="text-xs text-muted-fg"
                        title="Published before the control plane kept what each version was made from"
                      >
                        Can't be restored
                      </span>
                    ) : unpublished.length > 0 ? (
                      <ConfirmButton
                        idle="Roll back to this"
                        armed="Discard changes and roll back?"
                        title={`Roll back to this: discards the unpublished changes in ${sectionList(unpublished)}`}
                        disabled={busy}
                        onConfirm={() => void run(() => config.rollback(version.version))}
                      />
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void run(() => config.rollback(version.version))}
                      >
                        Roll back to this
                      </Button>
                    ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <CardHeader className="flex-row items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <CardTitle>Draft document</CardTitle>
            <CardDescription>
              What the draft compiles to, and what Publish hands the gateway to expand and validate. Credentials are
              redacted.
            </CardDescription>
          </div>
          <CopyButton text={configText} />
        </CardHeader>
        <CardBody>
          <pre className="max-h-96 overflow-auto rounded-control bg-muted p-3 text-xs">{configText}</pre>
        </CardBody>
      </Card>
    </div>
  )
}

/** How long "Copied" stays up before the button goes back to "Copy". */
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
      // No clipboard permission, or a non-secure origin: say so rather than
      // pretending it worked.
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
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}
    </Button>
  )
}
