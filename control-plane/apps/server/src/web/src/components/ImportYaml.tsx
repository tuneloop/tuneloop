/**
 * The paste box.
 *
 * `docs/control-plane.md` deleted `router.config.yaml` along with the idea that
 * a repository owns a deployment's configuration. It did not delete the
 * *format*: that is still what the gateway reads and what
 * `router publish --config` accepts. This is the same document arriving
 * through a browser, for the case the forms are slowest at -- naming eleven
 * models, or moving a tier.
 *
 * Shown on both configuration pages because a document may carry either
 * section or both, and a person who has one in the clipboard should not have
 * to work out which page owns it.
 *
 * Two things this has to say plainly, because both are surprising:
 *
 * - **A section arrives whole.** A `providers:` block is the provider list,
 *   so anything missing from it is being removed. A section the document does
 *   not mention is untouched.
 * - **Credentials are not in the document and are not lost by it.** They live
 *   on the provider row, matched by id, and a re-import keeps them.
 *
 * Preview before apply, and the preview is a real write that is rolled back --
 * so what it reports is what applying would do, not a second opinion about it.
 */
import { useState } from 'react'
import { ApiError, config, type ImportResult } from '@/lib/api'
import { useConfig } from '@/config-state'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { Textarea } from '@/components/ui/input'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'

/** A refusal, in the words of whichever stage produced it. */
function Refusal({ error }: { error: ApiError }) {
  const stage = error.payload.stage as string | undefined
  const location = error.payload.location as { line: number; column: number } | null | undefined
  const errors = error.payload.errors as Array<{ kind: string; message: string }> | undefined

  return (
    <div className="mt-4 flex flex-col gap-2">
      <Alert>
        {stage === 'parse' && location
          ? `Line ${location.line}, column ${location.column}: ${error.message}`
          : error.message}
      </Alert>
      {/* The validator's refusals are the gateway's own words and are rendered
          verbatim: several of them are the only place the reason is written. */}
      {errors?.map((refusal, index) => (
        <Alert key={index}>
          <span className="font-mono text-xs">{refusal.kind}</span> — {refusal.message}
        </Alert>
      ))}
    </div>
  )
}

function Applied({ result }: { result: ImportResult }) {
  const providers = result.applied?.providers
  const routing = result.applied?.routing
  return (
    <Panel className="mt-4 text-sm">
      <div className="font-medium">
        {result.dryRun ? 'This document would be accepted' : 'Imported'}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        {providers && providers.created.length > 0 && (
          <Badge tone="primary">{providers.created.length} provider(s) added</Badge>
        )}
        {providers && providers.updated.length > 0 && (
          <Badge>{providers.updated.length} updated</Badge>
        )}
        {providers && providers.removed.length > 0 && (
          <Badge tone="warn">{providers.removed.length} removed</Badge>
        )}
        {providers && providers.credentialsKept.length > 0 && (
          <Badge>{providers.credentialsKept.length} credential(s) kept</Badge>
        )}
        {result.applied?.aliases != null && (
          <Badge>{result.applied.aliases} hand-written alias(es)</Badge>
        )}
        {routing && (
          <Badge tone="primary">
            {routing.tiers} tier(s), {routing.rules} rule(s)
          </Badge>
        )}
      </div>
      {result.warnings && result.warnings.length > 0 && (
        <ul className="mt-3 flex list-disc flex-col gap-1 pl-4 text-xs text-muted-fg">
          {result.warnings.map((warning, index) => (
            <li key={index}>{warning}</li>
          ))}
        </ul>
      )}
      {result.validation && !result.validation.ok && (
        <div className="mt-3 flex flex-col gap-2">
          <div className="text-xs font-medium">
            The gateway will not accept this yet — the draft is saved, Publish is what it blocks:
          </div>
          {result.validation.errors.map((refusal, index) => (
            <Alert key={index}>
              <span className="font-mono text-xs">{refusal.kind}</span> — {refusal.message}
            </Alert>
          ))}
        </div>
      )}
      {!result.dryRun && (
        <div className="mt-3 text-xs text-muted-fg">
          This changed the draft, not what is running. Publish to put it in front of the gateway.
        </div>
      )}
    </Panel>
  )
}

export function ImportYaml() {
  const { reload } = useConfig()
  const [open, setOpen] = useState(false)
  const [source, setSource] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | Error | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)

  async function run(dryRun: boolean) {
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const answer = await config.import(source, dryRun)
      setResult(answer)
      if (!dryRun) {
        await reload()
        setSource('')
      }
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <Card>
        <CardBody className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Paste a configuration</div>
            <div className="text-xs text-muted-fg">
              The same YAML the gateway reads and <code className="font-mono">router publish</code>{' '}
              accepts — providers, models, routing, or all of it.
            </div>
          </div>
          <Button variant="outline" onClick={() => setOpen(true)}>
            Paste YAML
          </Button>
        </CardBody>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Paste a configuration</CardTitle>
        <CardDescription>
          A <code className="font-mono">providers:</code>, <code className="font-mono">aliases:</code> or{' '}
          <code className="font-mono">routing:</code> block replaces that section entirely — anything
          missing from it is removed. A section the document does not mention is left alone.
          Credentials are never in a document and are never lost by one: they stay on the provider,
          matched by <code className="font-mono">id</code>.
        </CardDescription>
      </CardHeader>
      <CardBody>
        <Textarea
          value={source}
          onChange={(event) => setSource(event.target.value)}
          spellCheck={false}
          rows={16}
          placeholder={'providers:\n  - id: anthropic\n    type: anthropic-subscription\n    models: [claude-opus-5, claude-sonnet-5]\n'}
        />
        <div className="mt-1 text-xs text-muted-fg">
          A file written before provider types is converted: each provider is recognised as its
          type, its models mapped onto the catalog's, and the routing section renamed to match — the
          preview says what changed. An <code className="font-mono">api_key_env:</code> line is
          removed and reported; set the credential on the provider afterwards.
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy || !source.trim()} onClick={() => void run(true)}>
            Preview
          </Button>
          <Button disabled={busy || !source.trim()} onClick={() => void run(false)}>
            Import
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setOpen(false)
              setError(null)
              setResult(null)
            }}
          >
            Close
          </Button>
        </div>

        {error &&
          (error instanceof ApiError ? <Refusal error={error} /> : <Alert>{error.message}</Alert>)}
        {result && <Applied result={result} />}
      </CardBody>
    </Card>
  )
}
