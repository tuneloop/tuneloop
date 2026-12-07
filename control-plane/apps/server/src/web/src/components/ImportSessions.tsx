/**
 * Import session transcripts from a developer's machine (`docs/local-session-import.md`),
 * aligned with Onboarding Step 1 (`ImportStep.tsx`):
 *
 * - Auto-prepares the `npx` import command on open (cached in `sessionStorage`
 *   keyed by `userId` so reopening the dialog does not mint duplicate tokens),
 *   with a one-click `Regenerate token` action.
 * - Leads with the upload command and tucks `--dry-run` and CLI filter flags
 *   into a collapsible disclosure.
 * - Polls `/api/import/status` every 2s while open to display live upload/parse
 *   progress and notify the `Sessions` list as new transcripts finish parsing.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { imports as importsApi, type UserImportStatusResponse } from '@/lib/api'
import { prepareImportCommand, readCachedImportCommand, type ImportCommandInfo } from '@/lib/onboarding-import-token'
import { isLocalDockerInstall } from '@/lib/onboarding-sessions'
import { CommandBlock } from '@/pages/onboarding/parts'
import { Alert, Badge } from '@/components/ui/misc'
import { useSession } from '@/session'

const POLL_MS = 2_000

export function ImportSessions({ onImported }: { onImported?: () => void } = {}) {
  const { me } = useSession()
  const userId = me?.user.id ?? 'viewer'
  const [cmdInfo, setCmdInfo] = useState<ImportCommandInfo | null>(() => readCachedImportCommand(userId))
  const [minting, setMinting] = useState(false)
  const [cmdError, setCmdError] = useState<Error | null>(null)
  const [flagsOpen, setFlagsOpen] = useState(false)
  const [status, setStatus] = useState<UserImportStatusResponse | null>(null)
  const baselineRef = useRef<number | null>(null)
  const lastNotifiedRef = useRef<number | null>(null)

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

  useEffect(() => {
    let live = true
    let timer: number | undefined

    const poll = () => {
      importsApi
        .status()
        .then((res) => {
          if (!live) return
          if (baselineRef.current === null) {
            baselineRef.current = res.sessionsImported
            lastNotifiedRef.current = res.sessionsImported
          } else if (res.sessionsImported !== lastNotifiedRef.current) {
            lastNotifiedRef.current = res.sessionsImported
            onImported?.()
          }
          setStatus(res)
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

    poll()
    window.addEventListener('focus', onFocus)
    return () => {
      live = false
      window.clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [onImported])

  const uploadCmd = cmdInfo ? `npx -y ${cmdInfo.client} --server ${cmdInfo.server} --token ${cmdInfo.token}` : ''
  const dryRunCmd = uploadCmd ? `${uploadCmd} --dry-run` : ''
  const localDocker = isLocalDockerInstall(window.location.hostname, status?.offersDocker === true)
  const newlyImported =
    status && baselineRef.current !== null ? Math.max(0, status.sessionsImported - baselineRef.current) : 0

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13.5px] leading-relaxed text-muted-fg">
        {localDocker
          ? 'Reads Claude Code, Codex, opencode, and pi transcripts and git repositories on this machine and stores them in your local Docker volumes. Nothing leaves your machine.'
          : `Reads Claude Code, Codex, opencode, and pi transcripts and git repositories on your machine and uploads them to this Tuneloop instance (${window.location.origin}).`}
      </p>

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
        <div className="flex flex-col gap-1.5">
          <CommandBlock label="Run this in your terminal (requires Node 22+):" text={uploadCmd} />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted-fg">
            <span>This token can only upload sessions and repositories. Revoke it anytime under Gateway → Keys.</span>
            <button
              type="button"
              className="underline hover:text-primary"
              disabled={minting}
              onClick={() => void regenerate()}
            >
              {minting ? 'Minting…' : 'Regenerate token'}
            </button>
          </div>
        </div>
      )}

      {cmdInfo ? (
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
                <code className="font-mono text-fg">--harness claude-code,codex</code>,{' '}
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
          ) : (
            <>
              <span className="size-2 animate-pulse rounded-full bg-muted-fg" aria-hidden />
              <span className="text-muted-fg">
                Waiting for you to run the import command…
                {status && status.sessionsImported > 0 ? ` (${status.sessionsImported} previously imported)` : ''}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
