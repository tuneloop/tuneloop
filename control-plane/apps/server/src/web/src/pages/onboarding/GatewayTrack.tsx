/**
 * Secondary onboarding branch: Point coding agents at the Gateway (`docs/internal/onboarding.md` §3.7).
 *
 * Step B1 (`step === 1`): Connect providers (including pass-through subscriptions
 * like Claude Pro/Max and ChatGPT Plus) and auto-publish the gateway config.
 * Step B2 (`step === 2`): Check existing keys via `GET /api/keys` — auto-mint a
 * `Default` `tl_sk_…` key once when the user has no active gateway key yet
 * (keeping the raw value strictly in component memory, never `sessionStorage`),
 * or show the existing key's prefix without re-displaying a stored secret or
 * minting duplicates. Render ready-to-paste setup snippets for Claude Code,
 * Codex, opencode, and pi, and listen non-blockingly for the first captured
 * request.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, RefreshCw } from 'lucide-react'
import {
  config as configApi,
  keys as keysApi,
  onboarding as onboardingApi,
  type OnboardingStateResponse,
} from '@/lib/api'
import { useConfig } from '@/config-state'
import { buildHarnessConfig, cleanGatewayOrigin, type GatewayHarness } from '@/lib/onboarding-gateway'
import { resolveInitialGatewayKey, type InitialGatewayKey } from '@/lib/onboarding-gateway-key'
import { isReady, typeOf } from '@/lib/providers'
import { useSession } from '@/session'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'
import { Seg, type SegOption } from '@/components/ui/seg'
import { ProviderSetupCard } from './ProviderSetupCard'
import { CommandBlock } from './parts'

export type GatewayStep = 1 | 2

interface MintedGatewayKey {
  key: string
  prefix: string
}

interface ExistingGatewayKey {
  name: string
  prefix: string
}

const HARNESS_TABS: ReadonlyArray<SegOption<GatewayHarness>> = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'opencode' },
  { value: 'pi', label: 'pi' },
  { value: 'antigravity', label: 'Antigravity' },
]

export function GatewayTrack({
  step,
  onChangeStep,
  userId,
  status,
  onStatusChange,
  onBackToImport,
  onComplete,
}: {
  step: GatewayStep
  onChangeStep: (next: GatewayStep) => void
  userId: string
  status: OnboardingStateResponse | null
  onStatusChange: (next: OnboardingStateResponse) => void
  onBackToImport: () => void
  onComplete: () => Promise<void>
}) {
  const { refresh } = useSession()
  const { draft, vocabulary, gatewayError, reload } = useConfig()
  const [publishing, setPublishing] = useState(false)
  const [publishError, setPublishError] = useState<string | null>(null)

  const [mintedKey, setMintedKey] = useState<MintedGatewayKey | null>(null)
  const [existingKey, setExistingKey] = useState<ExistingGatewayKey | null>(null)
  const [minting, setMinting] = useState(false)
  const [mintError, setMintError] = useState<string | null>(null)
  const [harness, setHarness] = useState<GatewayHarness>('claude-code')
  const [completing, setCompleting] = useState(false)
  const initPromiseRef = useRef<{ userId: string; promise: Promise<InitialGatewayKey> } | null>(null)

  const readyCount = useMemo(() => {
    if (!draft) return 0
    return draft.rows.providers.filter((p) => {
      const t = vocabulary ? typeOf(vocabulary, p.providerType) : undefined
      return isReady(p, t)
    }).length
  }, [draft, vocabulary])

  const mintGatewayKey = useCallback(async (name: string) => {
    setMinting(true)
    setMintError(null)
    try {
      const res = await keysApi.create(name, null)
      setMintedKey({ key: res.key, prefix: res.prefix })
      setExistingKey(null)
    } catch (err) {
      setMintError(`Could not mint a gateway key: ${(err as Error).message}`)
    } finally {
      setMinting(false)
    }
  }, [])

  // On entering Step B2, check existing active gateway keys: auto-mint Default once if
  // none exist, or show the existing key prefix without re-displaying a stored secret.
  useEffect(() => {
    if (step !== 2 || mintedKey || existingKey) return
    let live = true
    setMinting(true)
    setMintError(null)
    if (!initPromiseRef.current || initPromiseRef.current.userId !== userId) {
      initPromiseRef.current = { userId, promise: resolveInitialGatewayKey(userId) }
    }
    const { promise } = initPromiseRef.current
    promise
      .then((result) => {
        if (!live) return
        if (result.kind === 'minted') {
          setMintedKey({ key: result.key, prefix: result.prefix })
          setExistingKey(null)
        } else {
          setExistingKey({ name: result.name, prefix: result.prefix })
        }
      })
      .catch((err: unknown) => {
        if (initPromiseRef.current?.promise === promise) initPromiseRef.current = null
        if (live) setMintError(`Could not prepare a gateway key: ${(err as Error).message}`)
      })
      .finally(() => {
        if (live) setMinting(false)
      })
    return () => {
      live = false
    }
  }, [step, userId, mintedKey, existingKey])

  // Non-blocking 3s poller on Step B2 to detect the first live request captured.
  useEffect(() => {
    if (step !== 2) return
    let live = true
    const poll = () => {
      onboardingApi
        .status()
        .then((next) => {
          if (live) onStatusChange(next)
        })
        .catch(() => {
          // Non-blocking check; ignore transient poll errors.
        })
    }
    poll()
    const id = window.setInterval(poll, 3000)
    return () => {
      live = false
      window.clearInterval(id)
    }
  }, [step, onStatusChange])

  async function continueToConnect() {
    if (!draft || readyCount === 0) return
    setPublishing(true)
    setPublishError(null)
    try {
      if (draft.unpublished.length > 0 || draft.activeConfigVersion === null) {
        await configApi.publish('Initial gateway setup')
        await Promise.all([reload(), refresh()])
      }
      onChangeStep(2)
    } catch (err) {
      setPublishError(`Could not save model configuration: ${(err as Error).message}`)
    } finally {
      setPublishing(false)
    }
  }

  async function finish() {
    setCompleting(true)
    try {
      await onComplete()
    } finally {
      setCompleting(false)
    }
  }

  if (step === 1) {
    return (
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <h1 className="font-heading text-[26px] font-semibold tracking-[-0.015em]">
            Configure providers for the gateway
          </h1>
          <p className="text-[14px] text-muted-fg">
            Connect the model providers your coding agents should reach through Tuneloop. Live gateway traffic supports
            both per-token API keys and pass-through Claude or ChatGPT subscriptions.
          </p>
        </div>

        {gatewayError && <Alert>{gatewayError}</Alert>}
        {publishError && <Alert>{publishError}</Alert>}

        <Card>
          <CardBody className="flex flex-col gap-4 p-6">
            <div className="flex flex-col gap-0.5">
              <h2 className="text-[15px] font-semibold">Model providers</h2>
              <p className="text-[12.5px] text-muted-fg">
                Add at least one provider. Catalog models are enabled automatically so your agents can call them right
                away.
              </p>
            </div>
            <ProviderSetupCard
              vocabulary={vocabulary}
              existing={draft?.rows.providers ?? []}
              allowSubscriptions={true}
            />
          </CardBody>
        </Card>

        <div className="flex items-center justify-between pt-1">
          <Button type="button" variant="ghost" disabled={publishing} onClick={onBackToImport}>
            ← Back to transcript import
          </Button>
          <Button type="button" disabled={readyCount === 0 || publishing} onClick={() => void continueToConnect()}>
            {publishing ? 'Saving configuration…' : 'Continue →'}
          </Button>
        </div>
      </div>
    )
  }

  const gatewayOrigin = cleanGatewayOrigin(status?.gatewayOrigin ?? 'http://localhost:4318')
  const requestsCaptured = status?.capture.requestsCaptured ?? 0
  const snippet = buildHarnessConfig(harness, {
    gatewayOrigin,
    apiKey: mintedKey?.key ?? '<your-gateway-key>',
    draft,
    vocabulary,
  })

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <h1 className="font-heading text-[26px] font-semibold tracking-[-0.015em]">Connect your coding agent</h1>
        <p className="text-[14px] text-muted-fg">
          Point your coding agent at <code className="font-mono text-fg">{gatewayOrigin}</code> using your gateway key
          below. Completed sessions will appear on the Sessions tab ready to inspect or replay.
        </p>
      </div>

      {mintError && <Alert>{mintError}</Alert>}

      <Card>
        <CardBody className="flex flex-col gap-3 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-[14.5px] font-semibold">Your gateway key</h2>
              {(mintedKey ?? existingKey) && <Badge tone="primary">{(mintedKey ?? existingKey)!.prefix}…</Badge>}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={minting}
              onClick={() => void mintGatewayKey(`Key ${new Date().toISOString().slice(0, 10)}`)}
            >
              <RefreshCw size={13} className="mr-1.5" aria-hidden />
              {minting ? 'Minting…' : 'Mint new key'}
            </Button>
          </div>
          {mintedKey ? (
            <>
              <CommandBlock text={mintedKey.key} />
              <p className="text-[12px] text-muted-fg">
                Shown once — copy it into your shell profile or agent config. You can mint or revoke keys anytime under{' '}
                <span className="font-medium text-fg">Gateway → Keys</span>.
              </p>
            </>
          ) : existingKey ? (
            <p className="text-[13px] leading-relaxed text-muted-fg">
              Active key <span className="font-medium text-fg">{existingKey.name}</span> (
              <code className="font-mono text-fg">{existingKey.prefix}…</code>) already exists. Its full value was shown
              once when created and cannot be recovered — paste your saved key into the snippets below, or click{' '}
              <span className="font-medium text-fg">Mint new key</span> to create a fresh one. Manage keys anytime under{' '}
              <span className="font-medium text-fg">Gateway → Keys</span>.
            </p>
          ) : (
            <p className="text-[13px] text-muted-fg">Preparing your gateway key…</p>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardBody className="flex flex-col gap-4 p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-[15px] font-semibold">Agent configuration</h2>
            <Seg options={HARNESS_TABS} value={harness} onChange={setHarness} />
          </div>

          <div className="flex flex-col gap-3">
            {snippet.blocks.map((block) =>
              block.collapsible ? (
                <details key={block.label} className="group rounded-control border border-border bg-surface/40">
                  <summary className="cursor-pointer select-none px-3.5 py-2.5 text-[12.5px] font-medium text-muted-fg hover:text-fg">
                    {block.label}
                  </summary>
                  <div className="px-3.5 pb-3.5">
                    <CommandBlock text={block.text} />
                  </div>
                </details>
              ) : (
                <CommandBlock key={block.label} label={block.label} text={block.text} />
              ),
            )}
          </div>

          {snippet.footnote && <p className="text-[12.5px] text-muted-fg">{snippet.footnote}</p>}

          <p className="border-t border-border pt-3 text-[12px] text-muted-fg">
            Full agent setup guides, terminal statusline scripts, and model catalog options are in the{' '}
            <a
              href="https://tuneloop.io/docs/integrations/overview"
              target="_blank"
              rel="noreferrer"
              className="text-primary hover:underline"
            >
              Tuneloop integrations docs
            </a>
            .
          </p>
        </CardBody>
      </Card>

      <div
        className={
          requestsCaptured > 0
            ? 'flex items-center gap-2.5 rounded-control border border-primary/40 bg-tint-success px-4 py-3 text-[13px] text-primary'
            : 'flex items-center gap-2.5 rounded-control border border-border bg-surface px-4 py-3 text-[13px] text-muted-fg'
        }
      >
        {requestsCaptured > 0 ? (
          <>
            <Check size={16} className="shrink-0 text-primary" aria-hidden />
            <span className="font-medium">
              Connected! Captured {requestsCaptured} {requestsCaptured === 1 ? 'request' : 'requests'} through the
              gateway.
            </span>
          </>
        ) : (
          <>
            <span className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-primary" aria-hidden />
            <span>
              Listening for your first request at <code className="font-mono">{gatewayOrigin}</code>… (optional — send a
              prompt from your agent to verify now, or continue whenever you’re ready)
            </span>
          </>
        )}
      </div>

      <div className="flex items-center justify-between pt-1">
        <Button type="button" variant="ghost" disabled={completing} onClick={() => onChangeStep(1)}>
          ← Back
        </Button>
        <Button type="button" disabled={completing} onClick={() => void finish()}>
          {completing ? 'Finishing…' : 'Done — Go to Tuneloop'}
        </Button>
      </div>
    </div>
  )
}
