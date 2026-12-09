/**
 * Import sessions from a developer's machine (docs/local-session-import.md).
 *
 * The sessions Claude Code, Codex, pi and OpenCode keep on disk can be studied like captured ones, so a deployment
 * the gateway has never seen traffic through still has something to study. This hands out the one command that
 * uploads them: the client this control plane serves, run by `npx` on the developer's own machine, with the server
 * and a fresh import token filled in.
 *
 * The token is minted when the developer asks for the command, not when this opens: it is shown once (only its hash
 * is stored), and a dialog left open should not leave tokens behind. It can upload sessions and their repos, nothing
 * else, and Gateway → Keys revokes it.
 *
 * No heading of its own: Sessions shows it in a dialog that carries one, and the onboarding walkthrough is to show it
 * as one of its steps.
 */
import { useEffect, useState } from 'react'
import { imports } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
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

export function ImportSessions() {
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
    <div className="flex flex-col gap-5">
      {error && <Alert>{error.message}</Alert>}
      <div className="flex flex-col gap-4">
        <p className="text-[13px] text-muted-fg">
          Upload Claude Code, Codex, Pi, Opencode and Antigravity transcripts on your machine. Run the command below:
          needs Node 22 or later.
        </p>
        <div>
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
              caption="The token in it is shown once and can only upload sessions and their repos. Revoke it under Gateway → Keys."
            >
              <Command label="First, see what would be sent (nothing is uploaded):" text={command(true)} />
              <Command label="Then upload:" text={command(false)} />
            </Panel>
          )}
        </div>
        <div className="text-xs text-muted-fg">
          Every harness is read by default. Narrow it with <code className="font-mono">--since 14</code> (days),{' '}
          <code className="font-mono">--dir ~/work/repo</code> (only sessions that ran there),{' '}
          <code className="font-mono">--harness claude-code,codex,antigravity</code> and{' '}
          <code className="font-mono">--limit 20</code>. A repo sends the branches in use while its sessions ran;{' '}
          <code className="font-mono">--no-repos</code> sends the sessions alone. Claude Code deletes its transcripts
          after 30 days unless told otherwise, so older sessions may be gone. Imported sessions appear in this list,
          owned by you.
        </div>
      </div>
    </div>
  )
}
