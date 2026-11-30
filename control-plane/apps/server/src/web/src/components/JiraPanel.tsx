/**
 * Settings → Jira: the organization's Jira Cloud site (docs/artifacts.md §7).
 * Tickets named in pull requests are read from it every few minutes, so they
 * show with their status, their parent and their epic.
 *
 * Connecting takes the site, a service account's email and an API token, all
 * three each time; the token is kept encrypted and never shown again, so
 * replacing it means typing it again. Saving checks the connection at once, and
 * Check connection does it again on demand.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, jira as jiraApi, type JiraConnection } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'

const TOKENS_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens'

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** What the last check said. */
type Checked = { ok: true; account: string | null } | { ok: false; error: string }

export function JiraPanel() {
  const [connection, setConnection] = useState<JiraConnection | null | undefined>(undefined)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [checked, setChecked] = useState<Checked | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    jiraApi
      .get()
      .then((res) => setConnection(res.jira))
      .catch((e) => setError(e as Error))
  }, [])

  async function check() {
    setBusy(true)
    setChecked(null)
    try {
      const res = await jiraApi.check()
      setChecked({ ok: true, account: res.account })
    } catch (e) {
      setChecked({ ok: false, error: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError(null)
    setChecked(null)
    try {
      const res = await jiraApi.set({
        siteUrl: String(form.get('siteUrl') ?? ''),
        email: String(form.get('email') ?? ''),
        apiToken: String(form.get('apiToken') ?? ''),
      })
      setConnection(res.jira)
      setEditing(false)
      setBusy(false)
      await check()
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  async function disconnect() {
    setBusy(true)
    setError(null)
    setChecked(null)
    try {
      await jiraApi.disconnect()
      setConnection(null)
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)

  return (
    <Card>
      <CardHeader>
        <CardTitle>Jira</CardTitle>
        <CardDescription>
          Tickets named in your pull requests are read from your Jira site, so they show with their status, their parent
          and their epic. Connect it with an account that can see your projects: a service account is best, so it keeps
          working when people leave.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}
        {checked ? (
          checked.ok ? (
            <Alert tone="info">
              Jira accepted the email and token{checked.account ? `, signing in as ${checked.account}` : ''}.
            </Alert>
          ) : (
            <Alert>{checked.error}</Alert>
          )
        ) : null}
        {connection === undefined ? (
          error ? null : (
            <div className="text-sm text-muted-fg">Loading…</div>
          )
        ) : connection && !editing ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <a
                className="font-mono text-[14px] text-primary hover:underline"
                href={connection.siteUrl}
                target="_blank"
                rel="noopener"
              >
                {connection.siteUrl.replace(/^https:\/\//, '')}
              </a>
              <span className="text-[13px] text-muted-fg">as {connection.email}</span>
              <Badge tone="primary">connected</Badge>
              <div className="ml-auto flex gap-2">
                <Button size="sm" variant="outline" onClick={() => void check()} disabled={busy}>
                  Check connection
                </Button>
                <Button size="sm" variant="outline" onClick={() => setEditing(true)} disabled={busy}>
                  Change
                </Button>
                <Button size="sm" variant="danger" onClick={() => void disconnect()} disabled={busy}>
                  Disconnect
                </Button>
              </div>
            </div>
            <p className="text-[13px] text-muted-fg">
              {connection.polledAt
                ? `Tickets last updated from Jira ${when(connection.polledAt)}. This happens every few minutes.`
                : 'Tickets haven’t been read from Jira yet. This happens within a few minutes.'}
            </p>
            {connection.pollError ? <Alert>Tickets couldn’t be updated: {connection.pollError}</Alert> : null}
            <p className="text-[12.5px] text-muted-fg">
              Connected {connection.setBy ? `by ${connection.setBy} ` : ''}on {when(connection.setAt)}. Disconnecting
              stops the updates; tickets already read stay as they were.
            </p>
          </>
        ) : (
          <form className="flex flex-col gap-4" onSubmit={(event) => void save(event)}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Jira site" hint="Your Jira Cloud address." error={fieldError('siteUrl')}>
                <Input
                  name="siteUrl"
                  defaultValue={connection?.siteUrl ?? ''}
                  placeholder="your-team.atlassian.net"
                  required
                />
              </Field>
              <Field
                label="Email"
                hint="The email of the Atlassian account the token belongs to."
                error={fieldError('email')}
              >
                <Input name="email" type="email" defaultValue={connection?.email ?? ''} required />
              </Field>
            </div>
            <Field label="API token" hint="Kept encrypted, and never shown again." error={fieldError('apiToken')}>
              <Input name="apiToken" type="password" autoComplete="off" required />
            </Field>
            <p className="text-[12.5px] text-muted-fg">
              Make a token while signed in as that account, on Atlassian’s{' '}
              <a className="text-primary hover:underline" href={TOKENS_URL} target="_blank" rel="noopener">
                API tokens page
              </a>
              . A token with scopes needs <code>read:jira-work</code> and <code>read:jira-user</code>.
            </p>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy}>
                {connection ? 'Save' : 'Connect Jira'}
              </Button>
              {connection ? (
                <Button type="button" variant="ghost" onClick={() => setEditing(false)} disabled={busy}>
                  Cancel
                </Button>
              ) : null}
            </div>
          </form>
        )}
      </CardBody>
    </Card>
  )
}
