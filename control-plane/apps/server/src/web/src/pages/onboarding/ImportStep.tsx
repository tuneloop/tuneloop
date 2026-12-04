/**
 * Onboarding Step 1: Welcome & import local transcripts (`docs/onboarding.md` §3.2).
 *
 * Shows a ready-to-copy `npx` command immediately (caching the one-time import
 * token in `sessionStorage` keyed by `userId` so reloads don't mint extra
 * tokens), reassures local-Docker users that transcripts and repos stay on
 * their machine, and polls `/api/onboarding/status` to show live progress
 * without jumping away mid-upload.
 */
import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { imports as importsApi, onboarding as onboardingApi, type OnboardingStateResponse } from '@/lib/api'
import { dockerImportCommand, importStepState } from '@/lib/onboarding-sessions'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'
import { CommandBlock, isLoopbackHost } from './parts'

const POLL_MS = 2_000

interface CachedToken {
  client: string
  server: string
  token: string
}

function cacheKey(userId: string): string {
  return `tl_onboarding_import_token_${userId}`
}

function readCached(userId: string): CachedToken | null {
  try {
    const raw = window.sessionStorage.getItem(cacheKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CachedToken>
    if (parsed.client && parsed.server && parsed.token) return parsed as CachedToken
    return null
  } catch {
    return null
  }
}

function writeCached(userId: string, value: CachedToken): void {
  try {
    window.sessionStorage.setItem(cacheKey(userId), JSON.stringify(value))
  } catch {
    // Ignore private-mode storage errors; in-memory state still holds the token.
  }
}

export function ImportStep({
  userId,
  status,
  onStatusChange,
  onContinue,
  onSwitchToGateway,
}: {
  userId: string
  status: OnboardingStateResponse | null
  onStatusChange: (next: OnboardingStateResponse) => void
  onContinue: () => void
  onSwitchToGateway: () => void
}) {
  const [cmdInfo, setCmdInfo] = useState<CachedToken | null>(() => readCached(userId))
  const [minting, setMinting] = useState(false)
  const [cmdError, setCmdError] = useState<Error | null>(null)
  const [flagsOpen, setFlagsOpen] = useState(false)
  const [dockerOpen, setDockerOpen] = useState(false)

  const mint = useCallback(
    async (forceNew = false) => {
      if (!forceNew) {
        const cached = readCached(userId)
        if (cached) {
          setCmdInfo(cached)
          return
        }
      }
      setMinting(true)
      setCmdError(null)
      try {
        const [client, minted] = await Promise.all([importsApi.client(), importsApi.mintToken()])
        const next: CachedToken = { client: client.client, server: client.server, token: minted.token }
        writeCached(userId, next)
        setCmdInfo(next)
      } catch (err) {
        setCmdError(err as Error)
      } finally {
        setMinting(false)
      }
    },
    [userId],
  )

  useEffect(() => {
    void mint(false)
  }, [mint])

  // Poll onboarding status lightly while Step 1 is mounted, and immediately on tab focus.
  useEffect(() => {
    let live = true
    let timer: number | undefined

    const poll = () => {
      onboardingApi
        .status()
        .then((res) => {
          if (!live) return
          onStatusChange(res)
        })
        .catch(() => {})
        .finally(() => {
          if (live) timer = window.setTimeout(poll, POLL_MS)
        })
    }

    const onFocus = () => {
      window.clearTimeout(timer)
      poll()
    }

    timer = window.setTimeout(poll, POLL_MS)
    window.addEventListener('focus', onFocus)
    return () => {
      live = false
      window.clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [onStatusChange])

  const uploadCmd = cmdInfo ? `npx -y ${cmdInfo.client} --server ${cmdInfo.server} --token ${cmdInfo.token}` : ''
  const dryRunCmd = uploadCmd ? `${uploadCmd} --dry-run` : ''
  const dockerCmd = cmdInfo ? dockerImportCommand(cmdInfo.client, cmdInfo.server, cmdInfo.token) : ''

  const localInstall = isLoopbackHost(window.location.hostname)
  const imports = status?.imports ?? {
    uploadsTotal: 0,
    uploadsPending: 0,
    sessionsImported: 0,
    runnableSessions: 0,
    reposImported: 0,
  }
  const state = importStepState(imports)
  const canContinue = state === 'ready'

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="font-heading text-[26px] font-semibold tracking-[-0.015em] text-fg">Welcome to Tuneloop</h1>
        <p className="max-w-[680px] text-[14.5px] leading-relaxed text-muted-fg">
          Tuneloop replays your coding agent sessions with different models, so you can see how models perform on your
          own workloads.
        </p>
      </div>

      <Card>
        <CardBody className="flex flex-col gap-5 p-6">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-heading text-[17px] font-semibold text-fg">Import transcripts from your machine</h2>
              <p className="mt-1 text-[13px] leading-relaxed text-muted-fg">
                {localInstall
                  ? 'Reads Claude Code, Codex, opencode, and pi transcripts and git repos on this machine and stores them in your local Docker volumes. Nothing leaves your machine.'
                  : `Reads Claude Code, Codex, opencode, and pi transcripts and git repos on your machine and uploads them to this Tuneloop instance (${window.location.origin}).`}
              </p>
            </div>
            {cmdInfo && (
              <button
                type="button"
                className="text-[12px] text-muted-fg underline hover:text-primary"
                disabled={minting}
                onClick={() => void mint(true)}
              >
                {minting ? 'Minting…' : 'Regenerate token'}
              </button>
            )}
          </div>

          {cmdError ? (
            <Alert>
              Could not prepare the import command: {cmdError.message}{' '}
              <button type="button" className="ml-1 font-medium underline" onClick={() => void mint(true)}>
                Try again
              </button>
            </Alert>
          ) : !cmdInfo ? (
            <div className="rounded-control border border-border bg-muted/30 px-4 py-4 text-[13px] text-muted-fg">
              Preparing your import command…
            </div>
          ) : (
            <CommandBlock label="Run this in your terminal (requires Node 22+):" text={uploadCmd} />
          )}

          {cmdInfo && (
            <div className="flex flex-col gap-2.5 border-t border-border pt-3.5 text-[12.5px]">
              <div>
                <button
                  type="button"
                  onClick={() => setFlagsOpen((v) => !v)}
                  className="inline-flex items-center gap-1 font-medium text-muted-fg hover:text-fg"
                >
                  {flagsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  Preview or narrow what gets imported
                </button>
                {flagsOpen && (
                  <div className="mt-2.5 flex flex-col gap-3 pl-4 text-muted-fg">
                    <CommandBlock label="Dry-run preview (uploads nothing):" text={dryRunCmd} />
                    <p className="leading-relaxed">
                      Filter with <code className="font-mono text-fg">--since 14</code> (days),{' '}
                      <code className="font-mono text-fg">--dir ~/work/repo</code>,{' '}
                      <code className="font-mono text-fg">--harness claude-code,codex</code>, or{' '}
                      <code className="font-mono text-fg">--limit 20</code>.
                    </p>
                  </div>
                )}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => setDockerOpen((v) => !v)}
                  className="inline-flex items-center gap-1 font-medium text-muted-fg hover:text-fg"
                >
                  {dockerOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  Don’t have Node 22+ on this machine?
                </button>
                {dockerOpen && (
                  <div className="mt-2.5 pl-4">
                    <CommandBlock label="Run the importer inside a one-off Docker container:" text={dockerCmd} />
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-muted/30 px-4 py-3">
            <div className="flex items-center gap-2.5 text-[13px]">
              {state === 'waiting' && (
                <>
                  <span className="size-2 animate-pulse rounded-full bg-muted-fg" aria-hidden />
                  <span className="text-muted-fg">Waiting for you to run the import command…</span>
                </>
              )}
              {state === 'uploading' && (
                <>
                  <Badge tone="warn">Importing</Badge>
                  <span>
                    Processing uploaded transcripts ({imports.uploadsPending} remaining, {imports.sessionsImported}{' '}
                    parsed)…
                  </span>
                </>
              )}
              {state === 'no_runnable' && (
                <>
                  <Badge tone="warn">Needs git repo</Badge>
                  <span>
                    Imported {imports.sessionsImported} session{imports.sessionsImported === 1 ? '' : 's'}, but{' '}
                    {imports.reposImported === 0
                      ? 'no git repository bundle was uploaded. Replays need sessions run inside a git repository (avoid --no-repos).'
                      : 'none are from a supported coding agent harness.'}
                  </span>
                </>
              )}
              {state === 'ready' && (
                <>
                  <Badge tone="primary">Ready</Badge>
                  <span>
                    <span className="font-semibold">{imports.runnableSessions}</span> runnable session
                    {imports.runnableSessions === 1 ? '' : 's'} across{' '}
                    <span className="font-semibold">{imports.reposImported}</span> repo
                    {imports.reposImported === 1 ? '' : 's'}
                    {imports.uploadsPending > 0 ? ` (${imports.uploadsPending} still processing…)` : ''}
                  </span>
                </>
              )}
            </div>

            <Button type="button" disabled={!canContinue} onClick={onContinue}>
              Continue →
            </Button>
          </div>
        </CardBody>
      </Card>

      <div className="text-[13px] text-muted-fg">
        Or{' '}
        <button
          type="button"
          onClick={onSwitchToGateway}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          point your coding agents at our gateway to start capturing sessions going forward
        </button>
        .
      </div>
    </div>
  )
}
