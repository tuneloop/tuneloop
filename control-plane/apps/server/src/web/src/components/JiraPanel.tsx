/**
 * Settings → Integrations → Jira: the organization's Jira Cloud site
 * (`docs/internal/artifacts.md` §7).
 *
 * Uses `<SecretInput>` + `NO_AUTOFILL_PROPS` so browser password managers do
 * not treat Jira service-account credentials as the user's Tuneloop login.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, jira as jiraApi, type JiraConnection } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input, NO_AUTOFILL_PROPS, SecretInput } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'

const TOKENS_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens'

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

type Checked = { ok: true; account: string | null } | { ok: false; error: string }

export function JiraPanel({ onAttentionChange }: { onAttentionChange?: (needsAttention: boolean) => void }) {
  const [connection, setConnection] = useState<JiraConnection | null | undefined>(undefined)
  const [editing, setEditing] = useState(false)
  const [siteUrl, setSiteUrl] = useState('')
  const [email, setEmail] = useState('')
  const [apiToken, setApiToken] = useState('')
  const [error, setError] = useState<Error | null>(null)
  const [checked, setChecked] = useState<Checked | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    jiraApi
      .get()
      .then((res) => {
        setConnection(res.jira)
        if (res.jira) {
          setSiteUrl(res.jira.siteUrl)
          setEmail(res.jira.email)
        }
      })
      .catch((e) => setError(e as Error))
  }, [])

  useEffect(() => {
    if (connection === undefined) return
    onAttentionChange?.(Boolean(connection?.pollError))
  }, [connection, onAttentionChange])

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
    setBusy(true)
    setError(null)
    setChecked(null)
    try {
      const res = await jiraApi.set({
        siteUrl,
        email,
        apiToken,
      })
      setConnection(res.jira)
      setApiToken('')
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
      setSiteUrl('')
      setEmail('')
      setApiToken('')
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)

  const headerBadge =
    connection === undefined ? null : !connection ? (
      <Badge tone="muted">Not connected</Badge>
    ) : connection.pollError ? (
      <Badge tone="warn">Sync issue</Badge>
    ) : (
      <Badge tone="primary">Connected</Badge>
    )

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2.5">
          <CardTitle>Jira</CardTitle>
          {headerBadge}
        </div>
        <CardDescription>
          Sync Jira ticket titles, statuses, epic hierarchy, story points, and resolved bugs for Artifacts and Metrics.
          Connect with a service account so syncing continues when team members change.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}
        {checked ? (
          checked.ok ? (
            <Alert tone="info">
              Jira connection verified{checked.account ? ` (signed in as ${checked.account})` : ''}.
            </Alert>
          ) : (
            <Alert>{checked.error}</Alert>
          )
        ) : null}

        {connection === undefined ? (
          error ? null : (
            <div className="flex flex-col gap-2.5" aria-busy="true">
              <div className="h-9 animate-pulse rounded-control bg-muted" />
              <div className="h-12 animate-pulse rounded-control bg-muted" />
            </div>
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
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => void check()} disabled={busy}>
                  Check connection
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSiteUrl(connection.siteUrl)
                    setEmail(connection.email)
                    setApiToken('')
                    setEditing(true)
                  }}
                  disabled={busy}
                >
                  Change
                </Button>
                <ConfirmButton
                  idle="Disconnect"
                  armed="Disconnect Jira?"
                  danger
                  disabled={busy}
                  title="Stops Jira ticket syncing and removes the stored API token."
                  onConfirm={() => void disconnect()}
                />
              </div>
            </div>
            <p className="text-[13px] text-muted-fg">
              {connection.polledAt
                ? `Tickets last synced ${when(connection.polledAt)} (updates automatically every few minutes).`
                : 'Initial ticket sync is queued and runs automatically within a few minutes.'}
            </p>
            {connection.pollError ? <Alert>Tickets could not be synced: {connection.pollError}</Alert> : null}
            <p className="text-[12.5px] text-muted-fg">
              Connected {connection.setBy ? `by ${connection.setBy} ` : ''}on {when(connection.setAt)}. Disconnecting
              stops future updates; previously synced tickets are preserved.
            </p>
          </>
        ) : (
          <form className="flex flex-col gap-4" onSubmit={(event) => void save(event)}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Jira Cloud site" hint="Your Atlassian site domain." error={fieldError('siteUrl')}>
                <Input
                  {...NO_AUTOFILL_PROPS}
                  name="jiraSiteUrl"
                  value={siteUrl}
                  onChange={(e) => setSiteUrl(e.target.value)}
                  placeholder="your-team.atlassian.net"
                  required
                />
              </Field>
              <Field
                label="Atlassian account email"
                hint="Email address of the account that owns the API token."
                error={fieldError('email')}
              >
                <Input
                  {...NO_AUTOFILL_PROPS}
                  name="jiraAccountEmail"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="jira-bot@company.com"
                  required
                />
              </Field>
            </div>
            <Field label="API token" hint="Encrypted at rest and never displayed again." error={fieldError('apiToken')}>
              <SecretInput
                name="jiraApiToken"
                value={apiToken}
                onChange={(e) => setApiToken(e.target.value)}
                placeholder="Paste Atlassian API token…"
                required
              />
            </Field>
            <p className="text-[12.5px] text-muted-fg">
              Create a token while signed in as that account on Atlassian&apos;s{' '}
              <a className="text-primary hover:underline" href={TOKENS_URL} target="_blank" rel="noopener">
                API tokens page
              </a>
              . Scoped tokens require <code>read:jira-work</code> and <code>read:jira-user</code>.
            </p>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy || !siteUrl.trim() || !email.trim() || !apiToken.trim()}>
                {connection ? 'Save changes' : 'Connect Jira'}
              </Button>
              {connection ? (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setEditing(false)
                    setApiToken('')
                    setError(null)
                  }}
                  disabled={busy}
                >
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
