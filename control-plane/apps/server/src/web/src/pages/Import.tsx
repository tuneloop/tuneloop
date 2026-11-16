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
 */
import { useEffect, useState } from 'react'
import { imports } from '@/lib/api'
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

export function Import() {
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
    </div>
  )
}
