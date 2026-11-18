/**
 * Import sessions from a developer's machine (docs/local-session-import.md).
 *
 * The sessions Claude Code, Codex, pi and OpenCode keep on disk can be studied like captured ones, so a deployment
 * the gateway has never seen traffic through still has something to study. This page hands out the one command
 * that uploads them: the client this control plane serves, run by `npx` on the developer's own machine, with the
 * server and a fresh import token filled in.
 *
 * The token is minted when the developer asks for the command, not when the page opens: it is shown once (only its
 * hash is stored), and a page left open should not leave tokens behind. It can upload sessions and their repos,
 * nothing else, and the Keys tab revokes it.
 *
 * Then, for those who can make one, the way to a first study (docs/local-session-import.md, piece 9): New study on
 * Benchmarks V2, opened on the viewer's latest imported sessions (`?new=imported`).
 */
import { useCallback, useEffect, useState } from 'react'
import { imports, sessions as sessionsApi } from '@/lib/api'
import { navigate } from '@/router'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert } from '@/components/ui/misc'

function Command({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="mt-3">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-xs text-muted-fg">{label}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard?.writeText(text)
            setCopied(true)
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded border border-border bg-surface p-3 font-mono text-xs">
        {text}
      </pre>
    </div>
  )
}

/** How many of the viewer's imported sessions New study opens with: a first study's worth, more chosen there. */
export const IMPORTED_CHOSEN = 10

/** The viewer's imported sessions a study can run, newest first: the first page's worth. */
export const importedSessions = () => sessionsApi.list({ imported: '1', runnable: '1', user: 'me' })

/** The way from an import to a study of it: how many the viewer has imported, and New study opened on them. */
function StudyThem() {
  const [count, setCount] = useState<{ n: number; more: boolean } | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const load = useCallback(() => {
    setError(null)
    importedSessions().then(
      (res) => setCount({ n: res.sessions.length, more: res.nextCursor !== null }),
      (err: Error) => setError(err),
    )
  }, [])
  useEffect(load, [load])
  return (
    <Card>
      <CardHeader>
        <CardTitle>Study them</CardTitle>
        <CardDescription>
          Re-run your imported sessions on other models: each runs from its first turn to its last on every model you
          try, and is graded against what the session itself did.
        </CardDescription>
      </CardHeader>
      <CardBody>
        {error ? <Alert>{error.message}</Alert> : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" disabled={!count?.n} onClick={() => navigate('/session-replay?new=imported')}>
            New study of my imported sessions
          </Button>
          <span className="text-[13px] text-muted-fg">
            {count === null
              ? 'Looking for your imported sessions…'
              : count.n === 0
                ? 'None imported yet: run the command above, then check again.'
                : `${count.more ? `${count.n}+` : count.n} imported; it starts with the latest ${Math.min(count.n, IMPORTED_CHOSEN)}.`}
          </span>
          <button type="button" className="text-[13px] text-primary hover:underline" onClick={load}>
            Check again
          </button>
        </div>
      </CardBody>
    </Card>
  )
}

export function Import({ canStudy }: { canStudy: boolean }) {
  const [client, setClient] = useState<{ client: string; server: string } | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    imports.client().then(setClient, (err: Error) => setError(err))
  }, [])

  const command = (dryRun: boolean) =>
    client && token
      ? `npx -y ${client.client} --server ${client.server} --token ${token}${dryRun ? ' --dry-run' : ''}`
      : ''

  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error.message}</Alert>}
      <Card>
        <CardHeader>
          <CardTitle>Import sessions from your machine</CardTitle>
          <CardDescription>
            Upload the sessions Claude Code, Codex, pi and OpenCode have kept on your computer, so studies can re-run
            them as they do the gateway's, and the history of the repos they ran in, read from your own clones, so each
            one starts where it did. Run the command on that computer; it needs Node 22 or later.
          </CardDescription>
        </CardHeader>
        <CardBody>
          {!token ? (
            <Button
              type="button"
              disabled={busy || !client}
              onClick={async () => {
                setBusy(true)
                setError(null)
                try {
                  setToken((await imports.mintToken()).token)
                } catch (err) {
                  setError(err as Error)
                } finally {
                  setBusy(false)
                }
              }}
            >
              Make my import command
            </Button>
          ) : (
            <Panel
              title="Your import command"
              caption="The token in it is shown once and can only upload sessions and their repos. Revoke it on the Keys tab."
            >
              <Command label="First, see what would be sent (nothing is uploaded):" text={command(true)} />
              <Command label="Then upload:" text={command(false)} />
            </Panel>
          )}
          <div className="mt-4 text-xs text-muted-fg">
            Every harness is read by default. Narrow it with <code className="font-mono">--since 14</code> (days),{' '}
            <code className="font-mono">--dir ~/work/repo</code> (only sessions that ran there),{' '}
            <code className="font-mono">--harness claude-code,codex</code> and{' '}
            <code className="font-mono">--limit 20</code>. A repo sends the branches in use while its sessions ran;{' '}
            <code className="font-mono">--no-repos</code> sends the sessions alone. Claude Code deletes its transcripts
            after 30 days unless told otherwise, so older sessions may be gone. Imported sessions appear on the Sessions
            tab, owned by you.
          </div>
        </CardBody>
      </Card>
      {canStudy ? <StudyThem /> : null}
    </div>
  )
}
