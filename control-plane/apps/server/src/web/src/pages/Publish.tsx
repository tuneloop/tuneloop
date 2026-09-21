/**
 * Validate, publish, and roll back.
 *
 * The two refusals are kept apart on screen because they have different
 * audiences: a **422** is the validator saying this configuration is wrong, and
 * the person reading it can fix it here; a **503** is the validator being
 * unreachable, which nobody on this page can do anything about. Collapsing them
 * would have somebody edit a configuration that was never wrong.
 */
import { useState } from 'react'
import { ApiError, config, type ValidationError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { Panel } from '@/components/ui/panel'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'

export function Publish() {
  const { me } = useSession()
  const { draft, reload } = useConfig()
  const { run, busy } = useMutate()
  const [errors, setErrors] = useState<ValidationError[] | null>(null)
  const [outcome, setOutcome] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState<string | null>(null)
  const [label, setLabel] = useState('')

  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  if (!draft) return <div className="text-sm text-muted-fg">Loading…</div>

  function clear() {
    setErrors(null)
    setOutcome(null)
    setUnavailable(null)
  }

  async function check() {
    clear()
    try {
      const report = await config.validate()
      if (report.ok) setOutcome('This configuration is acceptable. Nothing has been published.')
      else setErrors(report.errors)
    } catch (err) {
      handle(err)
    }
  }

  async function publish() {
    clear()
    try {
      const { version } = await config.publish(label.trim() || null)
      setOutcome(`Published version ${version}. Gateways pick it up within about 30 seconds.`)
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

      <Card>
        <CardHeader>
          <CardTitle>Publish</CardTitle>
          <CardDescription>
            Publishing compiles these rows into the document the gateway reads, has the gateway
            validate it, writes it as an immutable version, and points this organization at it.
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
          <CardDescription>
            Immutable. Rolling back is a single pointer move, which is why a bad publish is
            recoverable in one click rather than by re-entering a configuration.
          </CardDescription>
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
              {canEdit && !version.active && (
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
          ))}
        </div>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Compiled document</CardTitle>
          <CardDescription>What the gateway will parse. This is the whole snapshot.</CardDescription>
        </CardHeader>
        <CardBody>
          <pre className="max-h-96 overflow-auto rounded-control bg-muted p-3 text-xs">
            {JSON.stringify(draft.compiled, null, 2)}
          </pre>
        </CardBody>
      </Card>
    </div>
  )
}
