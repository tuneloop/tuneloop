/**
 * Onboarding Step 1: Import local transcripts (`docs/internal/onboarding.md` §3.2).
 *
 * Shows a ready-to-copy `npx` command immediately (pre-minted on the Welcome
 * screen and cached in `sessionStorage` keyed by `userId` so reloads don't
 * mint extra tokens), reassures local-Docker users that transcripts and repos
 * stay on their machine, and polls `/api/onboarding/status` to show live
 * progress without jumping away mid-upload.
 */
import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { onboarding as onboardingApi, type OnboardingStateResponse } from '@/lib/api'
import { prepareImportCommand, readCachedImportCommand, type ImportCommandInfo } from '@/lib/onboarding-import-token'
import { importStepState, isLocalDockerInstall } from '@/lib/onboarding-sessions'
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'
import { CommandBlock } from './parts'

const POLL_MS = 2_000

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
  const [cmdInfo, setCmdInfo] = useState<ImportCommandInfo | null>(() => readCachedImportCommand(userId))
  const [minting, setMinting] = useState(false)
  const [cmdError, setCmdError] = useState<Error | null>(null)
  const [flagsOpen, setFlagsOpen] = useState(false)

  useEffect(() => {
    let live = true
    const cached = readCachedImportCommand(userId)
    if (cached) {
      setCmdInfo(cached)
      return
    }
    setMinting(true)
    setCmdError(null)
    prepareImportCommand(userId)
      .then((next) => {
        if (live) setCmdInfo(next)
      })
      .catch((err: unknown) => {
        if (live) setCmdError(err as Error)
      })
      .finally(() => {
        if (live) setMinting(false)
      })
    return () => {
      live = false
    }
  }, [userId])

  const regenerate = useCallback(async () => {
    setMinting(true)
    setCmdError(null)
    try {
      const next = await prepareImportCommand(userId, { forceNew: true })
      setCmdInfo(next)
    } catch (err) {
      setCmdError(err as Error)
    } finally {
      setMinting(false)
    }
  }, [userId])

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

  const localDocker = isLocalDockerInstall(window.location.hostname, status?.offersDocker === true)
  const imports = status?.imports ?? {
    uploadsTotal: 0,
    uploadsPending: 0,
    sessionsImported: 0,
    runnableSessions: 0,
    reposImported: 0,
    lastUploadAt: null,
  }
  const parsedServerNow = status?.serverNow ? Date.parse(status.serverNow) : Number.NaN
  const nowMs = Number.isFinite(parsedServerNow) ? parsedServerNow : undefined
  const state = importStepState(imports, nowMs)
  const canContinue = state === 'ready'

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="font-heading text-[24px] font-semibold tracking-[-0.01em] text-fg">
          Import transcripts from your machine
        </h1>
        <p className="max-w-[680px] text-[14px] leading-relaxed text-muted-fg">
          {localDocker
            ? 'Reads Claude Code, Codex, opencode, pi, and Antigravity transcripts and git repos on this machine and stores them in your local Docker volumes. Nothing leaves your machine.'
            : `Reads Claude Code, Codex, opencode, pi, and Antigravity transcripts and git repos on your machine and uploads them to this Tuneloop instance (${window.location.origin}).`}
        </p>
      </div>

      <Card>
        <CardBody className="flex flex-col gap-5 p-6">
          {cmdError ? (
            <Alert>
              Could not prepare the import command: {cmdError.message}{' '}
              <button type="button" className="ml-1 font-medium underline" onClick={() => void regenerate()}>
                Try again
              </button>
            </Alert>
          ) : !cmdInfo ? (
            <div className="rounded-control border border-border bg-muted/30 px-4 py-4 text-[13px] text-muted-fg">
              Preparing your import command…
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <CommandBlock label="Run this in your terminal (requires Node 22+):" text={uploadCmd} />
              <div className="flex justify-end">
                <button
                  type="button"
                  className="text-[12px] text-muted-fg underline hover:text-primary"
                  disabled={minting}
                  onClick={() => void regenerate()}
                >
                  {minting ? 'Minting…' : 'Regenerate token'}
                </button>
              </div>
            </div>
          )}

          {cmdInfo && (
            <div className="border-t border-border pt-3.5 text-[12.5px]">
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
                    {imports.uploadsPending > 0
                      ? `Processing uploaded transcripts (${imports.uploadsPending} remaining, ${imports.sessionsImported} parsed)…`
                      : `Imported ${imports.sessionsImported} session${imports.sessionsImported === 1 ? '' : 's'} — waiting for git repository bundles…`}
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
          point your coding agents at our gateway to capture sessions going forward
        </button>
        .
      </div>
    </div>
  )
}
