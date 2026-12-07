/**
 * Gateway keys (`tl_sk_…`) and local session import tokens (`tl_imp_…`), plus
 * copy-paste setup instructions for connecting coding agents.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, Terminal } from 'lucide-react'
import { keys as keysApi, type GatewayKey, type MintedKey } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Panel } from '@/components/ui/panel'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, NO_AUTOFILL_PROPS, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { useConfig } from '@/config-state'
import { buildHarnessConfig, type GatewayHarness } from '@/lib/onboarding-gateway'
import { CommandBlock } from '@/pages/onboarding/parts'
import { useSession } from '@/session'

const EXPIRY_CHOICES: Array<{ value: string; label: string; days: number | null }> = [
  { value: 'never', label: 'Never', days: null },
  { value: '30', label: '30 days', days: 30 },
  { value: '90', label: '90 days', days: 90 },
  { value: '365', label: '365 days', days: 365 },
]

const HARNESS_OPTIONS: ReadonlyArray<{ value: GatewayHarness; label: string }> = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'opencode' },
  { value: 'pi', label: 'pi' },
]

function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export function Keys() {
  const { me } = useSession()
  const { draft, vocabulary } = useConfig()
  const [rows, setRows] = useState<GatewayKey[]>([])
  const [loading, setLoading] = useState(true)
  const [reconcileSeconds, setReconcileSeconds] = useState(30)
  const [gatewayOrigin, setGatewayOrigin] = useState<string>('')
  const [error, setError] = useState<Error | null>(null)
  const [minted, setMinted] = useState<MintedKey | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showRevoked, setShowRevoked] = useState(false)
  const [connectOpen, setConnectOpen] = useState(false)
  const [harness, setHarness] = useState<GatewayHarness>('claude-code')

  const canManage = me?.user.role === 'owner' || me?.user.role === 'admin'

  const load = useCallback(async () => {
    try {
      const answer = await keysApi.list()
      setRows(answer.keys)
      setReconcileSeconds(answer.reconcileSeconds)
      if (answer.gatewayOrigin) setGatewayOrigin(answer.gatewayOrigin)
    } catch (err) {
      setError(err as Error)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  const revokedCount = useMemo(() => rows.filter((k) => k.state === 'revoked').length, [rows])
  const visibleRows = useMemo(
    () => (showRevoked ? rows : rows.filter((k) => k.state !== 'revoked')),
    [rows, showRevoked],
  )
  const activeGatewayCount = useMemo(
    () => rows.filter((k) => k.kind === 'gateway' && k.state === 'active').length,
    [rows],
  )

  const resolvedOrigin =
    gatewayOrigin || (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:4318')
  const snippet = useMemo(
    () =>
      buildHarnessConfig(harness, {
        gatewayOrigin: resolvedOrigin,
        apiKey: minted?.key ?? '',
        draft,
        vocabulary,
      }),
    [harness, resolvedOrigin, minted?.key, draft, vocabulary],
  )

  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error.message}</Alert>}

      {me && (
        <Card>
          <CardHeader>
            <CardTitle>Create a gateway key</CardTitle>
            <CardDescription>
              Shown once on creation — only a cryptographic hash is stored. New keys become active on the gateway within{' '}
              {reconcileSeconds} seconds, and requests made with them are attributed to you.
            </CardDescription>
          </CardHeader>
          <CardBody>
            <form
              className="flex flex-col gap-2"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                const name = String(form.get('name') ?? '')
                const choice = String(form.get('expiry') ?? 'never')
                const days = EXPIRY_CHOICES.find((c) => c.value === choice)?.days ?? null
                void run(async () => {
                  setMinted(null)
                  setCopied(false)
                  const created = await keysApi.create(name, days)
                  setMinted(created)
                  setConnectOpen(true)
                })
                event.currentTarget.reset()
              }}
            >
              <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
                <div className="flex-1">
                  <Field label="Key name">
                    <Input
                      {...NO_AUTOFILL_PROPS}
                      name="name"
                      required
                      maxLength={64}
                      placeholder="e.g. MacBook Pro, CI, staging"
                    />
                  </Field>
                </div>
                <div className="sm:w-40">
                  <Field label="Expires">
                    <Select name="expiry" defaultValue="never">
                      {EXPIRY_CHOICES.map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                <Button type="submit" disabled={busy}>
                  Create key
                </Button>
              </div>
              <p className="text-xs text-muted-fg">Labels this key&rsquo;s traffic on the Usage sub-tab.</p>
            </form>

            {minted && (
              <Panel
                className="mt-4"
                title={`Gateway key for ${minted.name}`}
                caption="Shown once. Copy and store it now — it cannot be retrieved later."
              >
                <div className="mt-2 flex gap-2">
                  <Input readOnly value={minted.key} className="font-mono" onFocus={(e) => e.currentTarget.select()} />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      void navigator.clipboard?.writeText(minted.key)
                      setCopied(true)
                    }}
                  >
                    {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <div className="mt-2 text-xs text-muted-fg">
                  Accepted via <code className="font-mono">x-tuneloop-key</code>,{' '}
                  <code className="font-mono">x-api-key</code>, or{' '}
                  <code className="font-mono">Authorization: Bearer</code>.
                </div>
              </Panel>
            )}
          </CardBody>
        </Card>
      )}

      <Card>
        <button
          type="button"
          aria-expanded={connectOpen}
          onClick={() => setConnectOpen((v) => !v)}
          className="flex w-full flex-wrap items-center gap-2.5 px-5 py-3.5 text-left transition-colors hover:bg-muted/30"
        >
          {connectOpen ? (
            <ChevronDown size={15} className="shrink-0 text-muted-fg" aria-hidden />
          ) : (
            <ChevronRight size={15} className="shrink-0 text-muted-fg" aria-hidden />
          )}
          <Terminal size={15} className="shrink-0 text-muted-fg" aria-hidden />
          <span className="text-[13.5px] font-semibold text-fg">Connect your coding agent</span>
          {minted && <Badge tone="primary">Pre-filled with {minted.name}</Badge>}
          <span className="hidden text-[12.5px] text-muted-fg sm:inline">
            Setup commands for Claude Code, Codex, opencode, and pi
          </span>
          <span className="ml-auto text-[12.5px] font-medium text-muted-fg">{connectOpen ? 'Hide' : 'Show setup'}</span>
        </button>
        {connectOpen && (
          <CardBody className="flex flex-col gap-4 border-t border-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Seg options={HARNESS_OPTIONS} value={harness} onChange={setHarness} tone="primary" />
              {!minted && (
                <span className="text-xs text-muted-fg">
                  Replace <span className="font-mono">&lt;your-gateway-key&gt;</span> with your saved key, or create a
                  new key above.
                </span>
              )}
            </div>
            <div className="flex flex-col gap-3">
              {snippet.blocks.map((block) => (
                <CommandBlock key={block.label} label={block.label} text={block.text} />
              ))}
            </div>
            {snippet.footnote && <p className="text-xs text-muted-fg">{snippet.footnote}</p>}
          </CardBody>
        )}
      </Card>

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>Keys &amp; tokens</CardTitle>
            <CardDescription>
              {loading
                ? 'Loading keys…'
                : rows.length === 0
                  ? 'No keys yet. Create a gateway key above so coding agents can connect.'
                  : `${activeGatewayCount} active gateway ${activeGatewayCount === 1 ? 'key' : 'keys'}${revokedCount > 0 ? ` · ${revokedCount} revoked` : ''}. Per-key traffic appears on Usage.`}
            </CardDescription>
          </div>
          {revokedCount > 0 && (
            <Button size="sm" variant="outline" onClick={() => setShowRevoked((v) => !v)}>
              {showRevoked ? 'Hide revoked' : `Show ${revokedCount} revoked`}
            </Button>
          )}
        </CardHeader>

        {loading ? (
          <CardBody className="pt-0">
            <div className="h-24 animate-pulse rounded-control bg-muted/50" />
          </CardBody>
        ) : visibleRows.length === 0 ? (
          <div className="border-t border-border px-5 py-6 text-sm text-muted-fg">
            {rows.length === 0
              ? 'No gateway keys created yet.'
              : 'No active keys. Create a new key above or click "Show revoked" to view past keys.'}
          </div>
        ) : (
          <div className="max-h-[440px] overflow-auto border-t border-border">
            <table className="w-full text-left text-[13px]">
              <thead className="sticky top-0 bg-surface text-[12px] text-muted-fg">
                <tr className="border-b border-border">
                  <th className="px-5 py-2.5 font-medium">Name &amp; prefix</th>
                  <th className="px-3 py-2.5 font-medium">Type</th>
                  <th className="px-3 py-2.5 font-medium">Owner</th>
                  <th className="px-3 py-2.5 font-medium">Created</th>
                  <th className="px-3 py-2.5 font-medium">Expires</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-5 py-2.5 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visibleRows.map((key) => (
                  <tr key={key.id} className="align-middle">
                    <td className="px-5 py-2.5">
                      <div className="font-medium text-fg">{key.name}</div>
                      <div className="font-mono text-xs text-muted-fg">{key.prefix}…</div>
                    </td>
                    <td className="px-3 py-2.5">
                      {key.kind === 'import' ? (
                        <Badge
                          tone="muted"
                          title="Used only by the local session importer — not accepted for gateway model requests"
                        >
                          Import token
                        </Badge>
                      ) : (
                        <Badge tone="primary">Gateway key</Badge>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-muted-fg">{key.user.name || key.user.email || 'Removed member'}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-muted-fg">{formatShortDate(key.createdAt)}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-muted-fg">
                      {key.revokedAt
                        ? `Revoked ${formatShortDate(key.revokedAt)}`
                        : key.expiresAt
                          ? formatShortDate(key.expiresAt)
                          : 'Never'}
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge tone={key.state === 'active' ? 'primary' : key.state === 'revoked' ? 'warn' : 'muted'}>
                        {key.state === 'active' ? 'Active' : key.state === 'revoked' ? 'Revoked' : 'Expired'}
                      </Badge>
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      {(canManage || key.user.id === me?.user.id) && key.state !== 'revoked' && (
                        <ConfirmButton
                          idle="Revoke"
                          armed="Revoke key?"
                          danger
                          disabled={busy}
                          onConfirm={() => void run(() => keysApi.revoke(key.id))}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {showRevoked && revokedCount > 0 && (
          <CardBody className="border-t border-border py-3 text-xs text-muted-fg">
            Revoked keys remain listed for historical usage attribution; the gateway stops accepting a key within{' '}
            {reconcileSeconds} seconds of revocation.
          </CardBody>
        )}
      </Card>
    </div>
  )
}
