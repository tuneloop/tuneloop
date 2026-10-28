/**
 * Settings → GitHub: the organization's GitHub App, which task mining reads
 * repo history through (docs/session-analytics.md, E4).
 *
 * Connecting is GitHub's manifest flow. This posts a manifest to GitHub, the
 * admin creates the App there and installs it on the repos to read, and GitHub
 * brings them back here (`?github=…` says how it went). The App is the
 * organization's own, read-only and private; disconnecting forgets it here,
 * and it stays on GitHub until someone deletes it there.
 */
import { useEffect, useState } from 'react'
import { github as githubApi, type GithubConnection } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'

/** What GitHub's redirect back said, in words. */
const OUTCOMES: Record<string, { tone: 'info' | 'danger'; text: string }> = {
  connected: { tone: 'info', text: 'GitHub is connected.' },
  'not-installed': { tone: 'danger', text: 'GitHub did not confirm that installation is this App’s. Install it again from GitHub.' },
  expired: { tone: 'danger', text: 'That GitHub setup has expired or was started by someone else. Start again.' },
  failed: { tone: 'danger', text: 'GitHub could not be reached, or refused the App. Start again.' },
  'not-connected': { tone: 'danger', text: 'No App is registered for this organization yet. Connect first.' },
  forbidden: { tone: 'danger', text: 'Only owners and admins can connect GitHub.' },
}

export function GithubPanel() {
  const [connection, setConnection] = useState<GithubConnection | null | undefined>(undefined)
  const [githubOrg, setGithubOrg] = useState('')
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [outcome] = useState(() => new URLSearchParams(window.location.search).get('github'))

  useEffect(() => {
    githubApi
      .get()
      .then((res) => setConnection(res.github))
      .catch((e) => setError(e as Error))
    // Shown once; a reload should not repeat it.
    if (outcome) window.history.replaceState({}, '', window.location.pathname)
  }, [outcome])

  async function connect() {
    setBusy(true)
    setError(null)
    try {
      const { action, manifest } = await githubApi.setup(githubOrg.trim() || null)
      // GitHub takes the manifest as a form post, so this leaves the page.
      const form = document.createElement('form')
      form.method = 'post'
      form.action = action
      const field = document.createElement('input')
      field.type = 'hidden'
      field.name = 'manifest'
      field.value = JSON.stringify(manifest)
      form.appendChild(field)
      document.body.appendChild(form)
      form.submit()
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  async function disconnect() {
    setBusy(true)
    setError(null)
    try {
      await githubApi.disconnect()
      setConnection(null)
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  const shown = outcome ? OUTCOMES[outcome] : undefined
  return (
    <Card>
      <CardHeader>
        <CardTitle>GitHub</CardTitle>
        <CardDescription>
          Task mining reads your repos’ history through a GitHub App of your own: read-only, private to your
          GitHub account, and installed on the repos you choose.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {shown ? <Alert tone={shown.tone}>{shown.text}</Alert> : null}
        {error ? <Alert>{error.message}</Alert> : null}
        {connection === undefined ? (
          error ? null : <div className="text-sm text-muted-fg">Loading…</div>
        ) : connection ? (
          <div className="flex flex-wrap items-center gap-3">
            <a
              className="font-mono text-[14px] text-primary hover:underline"
              href={`https://github.com/apps/${connection.appSlug}`}
              target="_blank"
              rel="noopener"
            >
              {connection.appSlug}
            </a>
            <span className="text-[13px] text-muted-fg">on {connection.ownerLogin}</span>
            {connection.installed ? (
              <Badge tone="primary">installed</Badge>
            ) : (
              <>
                <Badge tone="warn">not installed</Badge>
                <a
                  className="text-[13px] text-primary hover:underline"
                  href={`https://github.com/apps/${connection.appSlug}/installations/new`}
                >
                  Install it
                </a>
              </>
            )}
            <Button className="ml-auto" size="sm" variant="danger" onClick={() => void disconnect()} disabled={busy}>
              Disconnect
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
            <div className="flex-1">
              <Field
                label="GitHub organization"
                hint="Where the App is registered and installed. Leave it empty for your personal account."
              >
                <Input value={githubOrg} onChange={(e) => setGithubOrg(e.target.value)} placeholder="e.g. acme" />
              </Field>
            </div>
            <Button onClick={() => void connect()} disabled={busy}>
              Connect GitHub
            </Button>
          </div>
        )}
        {connection ? (
          <p className="text-[12.5px] text-muted-fg">
            Disconnecting forgets the App here. Delete it on GitHub too, under the account’s Developer settings.
          </p>
        ) : null}
      </CardBody>
    </Card>
  )
}
