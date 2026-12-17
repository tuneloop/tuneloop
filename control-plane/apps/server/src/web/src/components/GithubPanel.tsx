/**
 * Settings → Integrations → GitHub: the organization's private, read-only
 * GitHub App used to sync pull requests and repository history (`docs/internal/artifacts.md` §4).
 */
import { useEffect, useMemo, useState } from 'react'
import { ExternalLink, RefreshCw } from 'lucide-react'
import {
  github as githubApi,
  type GithubConnection,
  type GithubLinkOut,
  type GithubPullsStatus,
  type GithubRepo,
} from '@/lib/api'
import { CopyField } from '@/components/CopyField'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input, NO_AUTOFILL_PROPS } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'

/** What GitHub's redirect back reported. */
const OUTCOMES: Record<string, { tone: 'info' | 'danger'; text: string }> = {
  connected: { tone: 'info', text: 'GitHub is connected.' },
  'not-installed': {
    tone: 'danger',
    text: 'GitHub did not confirm that installation belongs to this App. Install it again from GitHub.',
  },
  expired: { tone: 'danger', text: 'That GitHub setup expired or was started by someone else. Please try again.' },
  failed: { tone: 'danger', text: 'GitHub could not be reached or refused the App. Please try again.' },
  'not-connected': { tone: 'danger', text: 'No GitHub App is registered for this organization yet. Connect first.' },
  forbidden: { tone: 'danger', text: 'Only owners and admins can connect GitHub.' },
}

/**
 * Post a manifest to GitHub, which takes it as an HTML form post rather than JSON.
 * Exported for `GithubSetup.tsx` (public setup-link flow).
 */
export function postManifest(action: string, manifest: Record<string, unknown>): void {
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
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const installUrl = (slug: string) => `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`

export function GithubPanel({ onAttentionChange }: { onAttentionChange?: (needsAttention: boolean) => void }) {
  const [connection, setConnection] = useState<GithubConnection | null | undefined>(undefined)
  const [linkOut, setLinkOut] = useState<GithubLinkOut | null>(null)
  const [pulls, setPulls] = useState<GithubPullsStatus | null>(null)
  const [repoTotal, setRepoTotal] = useState<number | null>(null)
  const [githubOrg, setGithubOrg] = useState('')
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(false)
  const [round, setRound] = useState(0)
  const [outcome] = useState(() => new URLSearchParams(window.location.search).get('github'))

  async function check() {
    setChecking(true)
    setError(null)
    try {
      const shown = await githubApi.check()
      setConnection(shown.github)
      setLinkOut(shown.link)
      setPulls(shown.pulls)
    } catch (e) {
      setError(e as Error)
    } finally {
      setChecking(false)
      setChecked(true)
      setRound((n) => n + 1)
    }
  }

  useEffect(() => {
    githubApi
      .get()
      .then((res) => {
        setConnection(res.github)
        setLinkOut(res.link)
        setPulls(res.pulls)
        if (res.github) void check()
      })
      .catch((e) => setError(e as Error))
    if (outcome) window.history.replaceState({}, '', '/settings/integrations')
  }, [outcome])

  useEffect(() => {
    if (connection === undefined) return
    const needsAttention = Boolean(connection && (!connection.installed || Boolean(pulls?.error) || repoTotal === 0))
    onAttentionChange?.(needsAttention)
  }, [connection, pulls, repoTotal, onAttentionChange])

  async function connect() {
    setBusy(true)
    setError(null)
    try {
      const { action, manifest } = await githubApi.setup(githubOrg.trim() || null)
      postManifest(action, manifest)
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
      setRepoTotal(null)
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  const headerBadge =
    connection === undefined ? null : !connection ? (
      <Badge tone="muted">Not connected</Badge>
    ) : !connection.installed ? (
      <Badge tone="warn">Install pending</Badge>
    ) : pulls?.error ? (
      <Badge tone="warn">Sync issue</Badge>
    ) : repoTotal === 0 ? (
      <Badge tone="warn">No repositories</Badge>
    ) : (
      <Badge tone="primary">Connected</Badge>
    )

  const shown = outcome ? OUTCOMES[outcome] : undefined

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2.5">
          <CardTitle>GitHub</CardTitle>
          {headerBadge}
        </div>
        <CardDescription>
          Sync pull requests and repository history for Artifacts, Metrics, and Benchmark sandboxes through a private,
          read-only GitHub App installed on the repositories you choose.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {shown ? <Alert tone={shown.tone}>{shown.text}</Alert> : null}
        {error ? <Alert>{error.message}</Alert> : null}

        {connection === undefined ? (
          error ? null : (
            <div className="flex flex-col gap-2.5" aria-busy="true">
              <div className="h-9 animate-pulse rounded-control bg-muted" />
              <div className="h-20 animate-pulse rounded-control bg-muted" />
            </div>
          )
        ) : connection ? (
          <>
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

              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => void check()} disabled={checking || busy}>
                  <RefreshCw size={13} aria-hidden className={checking ? 'animate-spin' : undefined} />
                  {checking ? 'Checking…' : 'Refresh'}
                </Button>
                {connection.installed && (
                  <a
                    href={installUrl(connection.appSlug)}
                    target="_blank"
                    rel="noopener"
                    className="inline-flex h-8 items-center gap-1.5 rounded-btn border border-border bg-surface px-3 text-[12px] font-medium text-fg transition-colors hover:border-primary hover:text-primary"
                  >
                    Manage repositories
                    <ExternalLink size={12.5} aria-hidden />
                  </a>
                )}
                <ConfirmButton
                  idle="Disconnect"
                  armed="Disconnect GitHub?"
                  danger
                  disabled={busy}
                  title="Removes the GitHub App connection from Tuneloop."
                  onConfirm={() => void disconnect()}
                />
              </div>
            </div>

            {connection.installed && pulls ? <PullsStatus pulls={pulls} /> : null}

            {connection.installed ? (
              checked ? (
                <RepoList
                  key={round}
                  appSlug={connection.appSlug}
                  onCheck={() => void check()}
                  checking={checking}
                  onLoadedTotal={setRepoTotal}
                />
              ) : (
                <div className="flex flex-col gap-2" aria-busy="true">
                  <div className="h-4 w-44 animate-pulse rounded-control bg-muted" />
                  <div className="h-24 animate-pulse rounded-control bg-muted" />
                </div>
              )
            ) : (
              <div className="flex flex-col gap-2.5 text-[13px] text-muted-fg">
                <p>
                  The GitHub App is registered, but not installed yet.{' '}
                  <a className="font-medium text-primary hover:underline" href={installUrl(connection.appSlug)}>
                    Install it on {connection.ownerLogin}
                  </a>
                  , or share the link below with a GitHub owner of {connection.ownerLogin} who can approve the
                  installation, then click Refresh.
                </p>
                <CopyField value={installUrl(connection.appSlug)} ariaLabel="GitHub App installation link" />
              </div>
            )}

            <p className="text-[12.5px] text-muted-fg">
              Disconnecting removes the App credentials from Tuneloop. To delete the App itself, remove it under
              GitHub&apos;s Developer settings.
            </p>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Field
                  label="GitHub organization"
                  hint="Organization where the App will be registered and installed (requires GitHub owner access). Leave blank to use your personal GitHub account."
                >
                  <Input
                    {...NO_AUTOFILL_PROPS}
                    value={githubOrg}
                    onChange={(e) => setGithubOrg(e.target.value)}
                    placeholder="e.g. acme"
                  />
                </Field>
              </div>
              <Button onClick={() => void connect()} disabled={busy}>
                Connect GitHub
              </Button>
            </div>
            <SetupLink out={linkOut} onChange={setLinkOut} />
          </>
        )}
      </CardBody>
    </Card>
  )
}

/**
 * One-time setup link for an admin who is not a GitHub organization owner to
 * share with someone who is.
 */
function SetupLink({ out, onChange }: { out: GithubLinkOut | null; onChange: (out: GithubLinkOut | null) => void }) {
  const [made, setMade] = useState<{ url: string; expiresAt: string } | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

  async function make() {
    setBusy(true)
    setError(null)
    try {
      const link = await githubApi.createLink()
      setMade(link)
      onChange({ createdAt: new Date().toISOString(), expiresAt: link.expiresAt })
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  async function revoke() {
    setBusy(true)
    setError(null)
    try {
      await githubApi.revokeLink()
      setMade(null)
      onChange(null)
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2.5 border-t border-border pt-4 text-[13px] text-muted-fg">
      <p>
        Not an owner of that GitHub organization? Generate a one-time setup link for a GitHub organization owner — they
        can connect GitHub without needing a Tuneloop account.
      </p>
      {error ? <Alert>{error.message}</Alert> : null}
      {made ? (
        <>
          <CopyField value={made.url} ariaLabel="GitHub setup link" />
          <p className="text-[12.5px]">
            Shown once · valid until {day(made.expiresAt)}. Copy it before leaving this page.
          </p>
        </>
      ) : out ? (
        <p className="text-[12.5px]">
          Active one-time setup link (created {day(out.createdAt)} · expires {day(out.expiresAt)}). Generating a new
          link invalidates this one.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => void make()} disabled={busy}>
          {out || made ? 'Replace setup link' : 'Create setup link'}
        </Button>
        {out || made ? (
          <ConfirmButton
            idle="Revoke"
            armed="Revoke link?"
            disabled={busy}
            title="Invalidates the active GitHub setup link."
            onConfirm={() => void revoke()}
          />
        ) : null}
      </div>
    </div>
  )
}

function PullsStatus({ pulls }: { pulls: GithubPullsStatus }) {
  return (
    <div className="flex flex-col gap-2 text-[13px] text-muted-fg">
      <p>
        {pulls.polledAt
          ? `Pull requests last synced ${when(pulls.polledAt)} (updates automatically every few minutes).`
          : 'Initial pull-request sync is queued and runs automatically within a few minutes of installation.'}
      </p>
      {pulls.error ? <Alert>Some pull requests could not be synced: {pulls.error}</Alert> : null}
    </div>
  )
}

function RepoList({
  appSlug,
  onCheck,
  checking,
  onLoadedTotal,
}: {
  appSlug: string
  onCheck: () => void
  checking: boolean
  onLoadedTotal: (total: number) => void
}) {
  const [listed, setListed] = useState<{ repos: GithubRepo[]; total: number } | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [filter, setFilter] = useState('')

  useEffect(() => {
    githubApi
      .repos()
      .then((res) => {
        setListed(res)
        onLoadedTotal(res.total)
      })
      .catch((e) => setError(e as Error))
  }, [onLoadedTotal])

  const filtered = useMemo(() => {
    if (!listed) return []
    const needle = filter.trim().toLowerCase()
    if (!needle) return listed.repos
    return listed.repos.filter((r) => r.fullName.toLowerCase().includes(needle))
  }, [listed, filter])

  if (error) {
    return (
      <div className="flex flex-col gap-2">
        <Alert>{error.message}</Alert>
        <div>
          <Button size="sm" variant="outline" onClick={onCheck} disabled={checking}>
            {checking ? 'Checking…' : 'Retry'}
          </Button>
        </div>
      </div>
    )
  }

  if (!listed) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <div className="h-4 w-44 animate-pulse rounded-control bg-muted" />
        <div className="h-24 animate-pulse rounded-control bg-muted" />
      </div>
    )
  }

  if (listed.total === 0) {
    return (
      <Alert tone="info">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            No repositories are enabled on this installation yet. Grant access to the repositories you want synced.
          </span>
          <a
            href={installUrl(appSlug)}
            target="_blank"
            rel="noopener"
            className="inline-flex h-8 items-center gap-1.5 rounded-btn border border-border bg-surface px-3 text-[12px] font-medium text-fg transition-colors hover:border-primary hover:text-primary"
          >
            Select repositories on GitHub
            <ExternalLink size={12.5} aria-hidden />
          </a>
        </div>
      </Alert>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[12px] font-medium uppercase tracking-[0.06em] text-muted-fg">
          {listed.repos.length < listed.total
            ? `Showing ${listed.repos.length} of ${listed.total} accessible repositories`
            : `${listed.total} accessible ${listed.total === 1 ? 'repository' : 'repositories'}`}
        </div>
        {listed.repos.length > 8 && (
          <Input
            {...NO_AUTOFILL_PROPS}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter repositories…"
            aria-label="Filter repositories"
            className="h-8 max-w-[240px] text-[13px]"
          />
        )}
      </div>

      {filtered.length > 0 ? (
        <ul className="max-h-64 overflow-y-auto rounded-control border border-border bg-surface">
          {filtered.map((r) => (
            <li
              key={r.fullName}
              className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-[13px] last:border-b-0"
            >
              <a
                className="truncate font-mono text-primary hover:underline"
                href={`https://github.com/${r.fullName}`}
                target="_blank"
                rel="noopener"
              >
                {r.fullName}
              </a>
              <span className="text-[12px] text-muted-fg">{r.defaultBranch}</span>
              <span className="ml-auto flex gap-1.5">
                {r.private ? <Badge>Private</Badge> : null}
                {r.archived ? <Badge tone="warn">Archived</Badge> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-fg">No repositories match &ldquo;{filter.trim()}&rdquo;.</p>
      )}
    </div>
  )
}
