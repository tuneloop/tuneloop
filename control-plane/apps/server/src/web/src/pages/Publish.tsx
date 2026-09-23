/**
 * Validate, publish, and roll back.
 *
 * The two refusals are kept apart on screen because they have different
 * audiences: a **422** is the validator saying this configuration is wrong, and
 * the person reading it can fix it here; a **503** is the validator being
 * unreachable, which nobody on this page can do anything about. Collapsing them
 * would have somebody edit a configuration that was never wrong.
 */
import { useEffect, useRef, useState } from 'react'
import { Check, ClipboardPaste, Copy } from 'lucide-react'
import { ApiError, config, type AliasReport, type ValidationError } from '@/lib/api'
import { ImportYaml } from '@/components/ImportYaml'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { Panel } from '@/components/ui/panel'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'

export function Publish() {
  const { me } = useSession()
  const { draft, vocabulary, reload } = useConfig()
  const { run, busy } = useMutate()
  const [errors, setErrors] = useState<ValidationError[] | null>(null)
  const [outcome, setOutcome] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  // What the gateway's compiler made of the draft, from the last check or
  // publish: the bare-name table, what it warned about, and the snapshot.
  const [aliases, setAliases] = useState<AliasReport[] | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [snapshot, setSnapshot] = useState<Record<string, unknown> | null>(null)
  const [importing, setImporting] = useState(false)

  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  if (!draft) return <div className="text-sm text-muted-fg">Loading…</div>
  // What the last card shows and what Copy puts on the clipboard: one string,
  // so the two can never disagree.
  const configText = JSON.stringify(snapshot ?? draft.compiled, null, 2)

  function clear() {
    setErrors(null)
    setOutcome(null)
    setUnavailable(null)
    setAliases(null)
    setWarnings([])
    setSnapshot(null)
  }

  async function check() {
    clear()
    try {
      const report = await config.validate()
      if (report.ok) {
        setOutcome('This configuration is acceptable. Nothing has been published.')
        setAliases(report.aliases)
        setWarnings(report.warnings)
        setSnapshot(report.compiled)
      } else setErrors(report.errors)
    } catch (err) {
      handle(err)
    }
  }

  async function publish() {
    clear()
    try {
      const published = await config.publish(label.trim() || null)
      setOutcome(`Published version ${published.version}. Gateways pick it up within about 30 seconds.`)
      setAliases(published.aliases)
      setWarnings(published.warnings)
      setLabel('')
      await reload()
    } catch (err) {
      handle(err)
    }
  }

  function handle(err: unknown) {
    if (err instanceof ApiError && err.status === 422) {
      const refusals = err.payload.errors
      if (Array.isArray(refusals) && refusals.length > 0) setErrors(refusals as ValidationError[])
      else setOutcome(err.message)
      return
    }
    // A 503 is the validator being unreachable, which is nobody's fault on this
    // page and must not read as "your configuration is wrong".
    if (err instanceof ApiError && err.status === 503) {
      setUnavailable(err.message)
      return
    }
    setOutcome((err as Error).message)
  }

  return (
    <div className="flex flex-col gap-6">
      {canEdit && vocabulary && !importing && (
        <div className="flex justify-end">
          <Button variant="outline" onClick={() => setImporting(true)}>
            <ClipboardPaste size={16} aria-hidden />
            Paste YAML
          </Button>
        </div>
      )}
      {canEdit && vocabulary && importing && <ImportYaml onClose={() => setImporting(false)} />}

      {unavailable && (
        <Alert>
          {unavailable} — nothing was published. This is the gateway being unreachable, not a problem
          with your configuration.
        </Alert>
      )}
      {outcome && <Alert tone="info">{outcome}</Alert>}
      {errors && errors.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>This configuration was refused</CardTitle>
            <CardDescription>
              Checked by the gateway itself, with the same functions it loads with. Nothing was
              published.
            </CardDescription>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            {errors.map((error, i) => (
              <Panel key={i} tone="danger">
                <div className="flex items-center gap-2">
                  <Badge tone="danger">{error.kind}</Badge>
                  {Object.entries(error)
                    .filter(([k]) => k !== 'kind' && k !== 'message')
                    .map(([k, v]) => (
                      <span key={k} className="font-mono text-xs text-muted-fg">
                        {k}={String(v)}
                      </span>
                    ))}
                </div>
                <p className="mt-1 text-sm">{error.message}</p>
              </Panel>
            ))}
          </CardBody>
        </Card>
      )}

      {warnings.length > 0 && (
        <Panel>
          <div className="text-sm font-medium">Accepted, and probably not what you meant</div>
          <ul className="mt-2 flex list-disc flex-col gap-1 pl-4 text-sm">
            {warnings.map((warning, i) => (
              <li key={i}>{warning}</li>
            ))}
          </ul>
        </Panel>
      )}

      {aliases && aliases.length > 0 && <AliasTable aliases={aliases} />}

      <Card>
        <CardHeader>
          <CardTitle>Publish</CardTitle>
          <CardDescription>
            Publishing compiles these rows into a document, has the gateway expand each provider
            from its type and validate the result, writes that as an immutable version, and points
            this organization at it.
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-wrap items-end gap-3">
          <div className="min-w-48 flex-1">
            <Input
              placeholder="Label (optional) — e.g. 'add bedrock fallback'"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              disabled={!canEdit}
            />
          </div>
          <Button variant="outline" onClick={() => void check()} disabled={busy}>
            Check without publishing
          </Button>
          <Button onClick={() => void publish()} disabled={!canEdit || busy}>
            Publish
          </Button>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Versions</CardTitle>
        </CardHeader>
        <div className="divide-y divide-border">
          {draft.versions.length === 0 && (
            <div className="px-5 py-4 text-sm text-muted-fg">
              Nothing published yet. The gateway answers 503 for this organization until something
              is.
            </div>
          )}
          {draft.versions.map((version) => (
            <div key={version.version} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <span className="font-mono text-sm">v{version.version}</span>
              {version.active && <Badge tone="primary">active</Badge>}
              <span className="text-sm">{version.label ?? <span className="text-muted-fg">no label</span>}</span>
              <span className="ml-auto text-xs text-muted-fg">
                {new Date(version.publishedAt).toLocaleString()}
              </span>
              {/* The column is there on every row, the active one included, so
                  the timestamps line up whether or not a row has the button. */}
              {canEdit && (
                <div className="flex w-32 justify-end">
                  {!version.active && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void run(() => config.rollback(version.version))}
                    >
                      Roll back to this
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <CardHeader className="flex-row items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <CardTitle>{snapshot ? 'Snapshot' : 'Current configuration'}</CardTitle>
            {snapshot && (
              <CardDescription>
                What publishing would store: every provider expanded from its type, and the bare-name
                table. This is the whole snapshot.
              </CardDescription>
            )}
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
      className={state === 'copied' ? 'border-primary text-primary' : state === 'failed' ? 'border-danger text-danger' : undefined}
    >
      {state === 'copied' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}
    </Button>
  )
}

/**
 * The bare-name table the gateway's compiler produced: which provider each
 * bare model name reaches, and what it falls to. Computed there, from the
 * enabled models and the providers' order, and shown here because a bare name
 * decides which account is billed.
 */
function AliasTable({ aliases }: { aliases: AliasReport[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Bare model names</CardTitle>
        <CardDescription>
          A client asking for a bare name reaches the first option, and falls to the next only on a
          429, 529, 503 or an unreachable upstream.
        </CardDescription>
      </CardHeader>
      <div className="divide-y divide-border">
        {aliases.map((alias) => (
          <div key={alias.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5">
            <span className="min-w-44 font-mono text-sm">{alias.id}</span>
            <span className="text-muted-fg">→</span>
            {alias.options.map((option, i) => (
              <span key={option} className="flex items-center gap-1">
                <span className="font-mono text-xs">{option}</span>
                {i === 0 && alias.source === 'generated' && (
                  <Badge>owner · position {alias.owner_position}</Badge>
                )}
                {i > 0 && alias.fallback && <Badge tone="primary">fallback: {alias.fallback}</Badge>}
                {i === 0 && alias.source === 'hand_written' && <Badge tone="warn">hand-written</Badge>}
              </span>
            ))}
          </div>
        ))}
      </div>
    </Card>
  )
}
