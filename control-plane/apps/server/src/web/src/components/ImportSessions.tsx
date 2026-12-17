/**
 * Import session transcripts from a developer's machine (`docs/internal/local-session-import.md`):
 *
 * - Checks `/api/import/client` on open without auto-minting any key. If the
 *   user already generated an import command earlier in this tab (`sessionStorage`),
 *   re-shows it; otherwise mints an import token only on explicit click after
 *   the client lookup has succeeded.
 * - Rotating a token mints a replacement and revokes the previous token's key
 *   when its id is known.
 * - Polls `/api/import/status` every 2s (using a generation counter so window
 *   focus events never fork parallel polling loops) and surfaces both newly
 *   added sessions and deduped/updated re-imports.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { imports as importsApi, keys as keysApi, type UserImportStatusResponse } from '@/lib/api'
import {
  readCachedImportCommand,
  writeCachedImportCommand,
  type ImportCommandInfo,
} from '@/lib/onboarding-import-token'
import { isLocalDockerInstall } from '@/lib/onboarding-sessions'
import { CommandBlock } from '@/pages/onboarding/parts'
import { Button } from '@/components/ui/button'
import { Alert, Badge } from '@/components/ui/misc'
import { useSession } from '@/session'

const POLL_MS = 2_000

interface StatusSnapshot {
  sessionsImported: number
  uploadsTotal: number
  lastUploadAt: string | null
}

export function ImportSessions({ onImported }: { onImported?: () => void } = {}) {
  const { me } = useSession()
  const userId = me?.user.id ?? 'viewer'
  const [clientInfo, setClientInfo] = useState<{ client: string; server: string } | null>(null)
  const [clientLoading, setClientLoading] = useState(true)
  const [clientError, setClientError] = useState<Error | null>(null)
  const [cmdInfo, setCmdInfo] = useState<ImportCommandInfo | null>(() => readCachedImportCommand(userId))
  const [minting, setMinting] = useState(false)
  const [mintError, setMintError] = useState<Error | null>(null)
  const [flagsOpen, setFlagsOpen] = useState(false)
  const [status, setStatus] = useState<UserImportStatusResponse | null>(null)

  const baselineRef = useRef<StatusSnapshot | null>(null)
  const lastNotifiedRef = useRef<StatusSnapshot | null>(null)

  const loadClient = useCallback(() => {
    setClientLoading(true)
    setClientError(null)
    importsApi
      .client()
      .then((res) => {
        setClientInfo({ client: res.client, server: res.server })
        const cached = readCachedImportCommand(userId)
        if (cached) {
          const refreshed: ImportCommandInfo = {
            ...cached,
            client: res.client,
            server: res.server,
          }
          writeCachedImportCommand(userId, refreshed)
          setCmdInfo(refreshed)
        }
      })
      .catch((err: unknown) => {
        setClientError(err as Error)
      })
      .finally(() => {
        setClientLoading(false)
      })
  }, [userId])

  useEffect(() => {
    setCmdInfo(readCachedImportCommand(userId))
    loadClient()
  }, [loadClient, userId])

  const generateOrRotate = useCallback(
    async (revokePrev: boolean) => {
      if (!clientInfo) return
      const prevId = revokePrev ? cmdInfo?.id : undefined
      setMinting(true)
      setMintError(null)
      try {
        const minted = await importsApi.mintToken()
        const next: ImportCommandInfo = {
          id: minted.id,
          client: clientInfo.client,
          server: clientInfo.server,
          token: minted.token,
        }
        writeCachedImportCommand(userId, next)
        setCmdInfo(next)
        if (prevId) {
          await keysApi.revoke(prevId).catch(() => {})
        }
      } catch (err) {
        setMintError(err as Error)
      } finally {
        setMinting(false)
      }
    },
    [clientInfo, cmdInfo?.id, userId],
  )

  useEffect(() => {
    let live = true
    let gen = 0
    let timer: number | undefined

    const poll = () => {
      const myGen = ++gen
      window.clearTimeout(timer)
      importsApi
        .status()
        .then((res) => {
          if (!live || myGen !== gen) return
          const snap: StatusSnapshot = {
            sessionsImported: res.sessionsImported,
            uploadsTotal: res.uploadsTotal,
            lastUploadAt: res.lastUploadAt,
          }
          if (baselineRef.current === null) {
            baselineRef.current = snap
            lastNotifiedRef.current = snap
          } else {
            const last = lastNotifiedRef.current!
            const changed =
              snap.sessionsImported !== last.sessionsImported ||
              snap.uploadsTotal !== last.uploadsTotal ||
              snap.lastUploadAt !== last.lastUploadAt
            if (changed && res.uploadsPending === 0) {
              lastNotifiedRef.current = snap
              onImported?.()
            } else if (snap.sessionsImported !== last.sessionsImported) {
              lastNotifiedRef.current = snap
              onImported?.()
            }
          }
          setStatus(res)
        })
        .catch(() => {})
        .finally(() => {
          if (live && myGen === gen) {
            timer = window.setTimeout(poll, POLL_MS)
          }
        })
    }

    const onFocus = () => {
      poll()
    }

    poll()
    window.addEventListener('focus', onFocus)
    return () => {
      live = false
      gen++
      window.clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [onImported])

  const effectiveCmd =
    cmdInfo && clientInfo ? `npx -y ${clientInfo.client} --server ${clientInfo.server} --token ${cmdInfo.token}` : ''
  const dryRunCmd = effectiveCmd ? `${effectiveCmd} --dry-run` : ''
  const localDocker = isLocalDockerInstall(window.location.hostname, status?.offersDocker === true)

  const base = baselineRef.current
  const newlyImported = status && base ? Math.max(0, status.sessionsImported - base.sessionsImported) : 0
  const uploadActivity = Boolean(
    status &&
    base &&
    (newlyImported > 0 ||
      status.uploadsTotal > base.uploadsTotal ||
      (status.lastUploadAt !== null && status.lastUploadAt !== base.lastUploadAt)),
  )

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13.5px] leading-relaxed text-muted-fg">
        {localDocker
          ? 'Reads Claude Code, Codex, opencode, pi, and Antigravity transcripts and git repositories on this machine and stores them in your local Docker volumes. Nothing leaves your machine.'
          : `Reads Claude Code, Codex, opencode, pi, and Antigravity transcripts and git repositories on your machine and uploads them to this Tuneloop instance (${window.location.origin}).`}
      </p>

      {clientError ? (
        <Alert>
          Could not load the import client: {clientError.message}{' '}
          <button type="button" className="ml-1 font-medium underline" onClick={loadClient}>
            Try again
          </button>
        </Alert>
      ) : null}

      {mintError ? <Alert>Could not create an import token: {mintError.message}</Alert> : null}

      {!clientError && clientLoading && !clientInfo ? (
        <div className="h-14 animate-pulse rounded-control border border-border bg-muted/40" />
      ) : clientInfo && effectiveCmd ? (
        <div className="flex flex-col gap-1.5">
          <CommandBlock label="Run this in your terminal (requires Node 22+):" text={effectiveCmd} />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted-fg">
            <span>
              This token can only upload sessions and repositories. Manage tokens anytime under Gateway → Keys.
            </span>
            <button
              type="button"
              className="underline hover:text-primary disabled:opacity-50"
              disabled={minting}
              title={
                cmdInfo?.id
                  ? 'Mints a replacement token and revokes the current token'
                  : 'Mints a fresh import token (revoke earlier tokens under Gateway → Keys)'
              }
              onClick={() => void generateOrRotate(Boolean(cmdInfo?.id))}
            >
              {minting ? 'Rotating…' : cmdInfo?.id ? 'Rotate token' : 'Mint new token'}
            </button>
          </div>
        </div>
      ) : !clientError ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-surface px-4 py-3.5">
          <div className="flex flex-col gap-0.5 text-[13px]">
            <span className="font-medium text-fg">Create an upload-only import command</span>
            <span className="text-[12px] text-muted-fg">
              Generates a personal <code className="font-mono">npx</code> command with an upload token (revocable under
              Gateway → Keys).
            </span>
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={minting || !clientInfo}
            onClick={() => void generateOrRotate(false)}
          >
            {minting ? 'Generating…' : 'Generate import command'}
          </Button>
        </div>
      ) : null}

      {effectiveCmd ? (
        <div className="border-t border-border pt-3 text-[12.5px]">
          <button
            type="button"
            onClick={() => setFlagsOpen((v) => !v)}
            className="inline-flex items-center gap-1 font-medium text-muted-fg hover:text-fg"
          >
            {flagsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            Preview or narrow what gets imported
          </button>
          {flagsOpen ? (
            <div className="mt-2.5 flex flex-col gap-3 pl-4 text-muted-fg">
              <CommandBlock label="Dry-run preview (uploads nothing):" text={dryRunCmd} />
              <p className="leading-relaxed">
                Narrow with <code className="font-mono text-fg">--since 14</code> (days),{' '}
                <code className="font-mono text-fg">--dir ~/work/repo</code>,{' '}
                <code className="font-mono text-fg">--harness claude-code,codex,antigravity</code>,{' '}
                <code className="font-mono text-fg">--limit 20</code>, or{' '}
                <code className="font-mono text-fg">--no-repos</code> (transcripts only, without git history for
                replay).
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-muted/30 px-4 py-2.5 text-[13px]">
        <div className="flex items-center gap-2.5">
          {status && status.uploadsPending > 0 ? (
            <>
              <Badge tone="warn">Importing</Badge>
              <span>
                Processing uploaded transcripts ({status.uploadsPending} remaining
                {newlyImported > 0 ? `, ${newlyImported} added` : ''})…
              </span>
            </>
          ) : newlyImported > 0 ? (
            <>
              <Badge tone="primary">Imported</Badge>
              <span>
                Added <span className="font-semibold">{newlyImported}</span> new{' '}
                {newlyImported === 1 ? 'session' : 'sessions'} to your list.
              </span>
            </>
          ) : uploadActivity ? (
            <>
              <Badge tone="primary">Up to date</Badge>
              <span>
                Import finished — your {status?.sessionsImported ?? 0} imported{' '}
                {status?.sessionsImported === 1 ? 'session is' : 'sessions are'} up to date.
              </span>
            </>
          ) : (
            <>
              <span className="size-2 animate-pulse rounded-full bg-muted-fg" aria-hidden />
              <span className="text-muted-fg">
                {effectiveCmd ? 'Waiting for you to run the import command…' : 'Ready to import local transcripts.'}
                {status && status.sessionsImported > 0 ? ` (${status.sessionsImported} previously imported)` : ''}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
