/**
 * Settings → GitHub: the organization's GitHub App, which task mining reads
 * repo history through (docs/session-analytics.md, E4).
 *
 * Connecting is GitHub's manifest flow. This posts a manifest to GitHub, the
 * admin creates the App there and installs it on the repos to read, and GitHub
 * brings them back here (`?github=…` says how it went). The App is the
 * organization's own, read-only and private; disconnecting forgets it here,
 * and it stays on GitHub until someone deletes it there.
 *
 * The installation is looked up as the App on every visit, installed or not,
 * and on Check again: GitHub's redirect goes to whoever installed it, and with
 * no webhook nothing here hears of an uninstall or a reinstall (a new id).
 * Repos are listed only once that is done, so never for an id gone stale.
 *
 * Once installed, it also says when pull requests were last read from GitHub,
 * which the PR poll does every few minutes (docs/artifacts.md §4), and what went
 * wrong with the last read, if anything.
 */
import { useEffect, useRef, useState } from 'react'
import {
  github as githubApi,
  type GithubConnection,
  type GithubLinkOut,
  type GithubPullsStatus,
  type GithubRepo,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'

/** What GitHub's redirect back said, in words. */
const OUTCOMES: Record<string, { tone: 'info' | 'danger'; text: string }> = {
  connected: { tone: 'info', text: 'GitHub is connected.' },
  'not-installed': {
    tone: 'danger',
    text: 'GitHub did not confirm that installation is this App’s. Install it again from GitHub.',
  },
  expired: { tone: 'danger', text: 'That GitHub setup has expired or was started by someone else. Start again.' },
  failed: { tone: 'danger', text: 'GitHub could not be reached, or refused the App. Start again.' },
  'not-connected': { tone: 'danger', text: 'No App is registered for this organization yet. Connect first.' },
  forbidden: { tone: 'danger', text: 'Only owners and admins can connect GitHub.' },
}

/**
 * Post a manifest to GitHub, which takes it as a form, not as JSON. This
 * leaves the page.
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

export function GithubPanel() {
  const [connection, setConnection] = useState<GithubConnection | null | undefined>(undefined)
  const [linkOut, setLinkOut] = useState<GithubLinkOut | null>(null)
  const [pulls, setPulls] = useState<GithubPullsStatus | null>(null)
  const [githubOrg, setGithubOrg] = useState('')
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  /** The installation has been looked up as the App since the page loaded (or it was tried). */
  const [checked, setChecked] = useState(false)
  /** Bumped by every check, so the repo list reads them again. */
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
        // Installed, uninstalled or reinstalled since, by someone else.
        if (res.github) void check()
      })
      .catch((e) => setError(e as Error))
    // Shown once; a reload should not repeat it.
    if (outcome) window.history.replaceState({}, '', window.location.pathname)
  }, [outcome])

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
          Task mining reads your repos’ history through a GitHub App of your own: read-only, private to your GitHub
          account, and installed on the repos you choose.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {shown ? <Alert tone={shown.tone}>{shown.text}</Alert> : null}
        {error ? <Alert>{error.message}</Alert> : null}
        {connection === undefined ? (
          error ? null : (
            <div className="text-sm text-muted-fg">Loading…</div>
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
              {connection.installed ? (
                <Badge tone="primary">installed</Badge>
              ) : (
                <Badge tone="warn">not installed</Badge>
              )}
              <Button className="ml-auto" size="sm" variant="danger" onClick={() => void disconnect()} disabled={busy}>
                Disconnect
              </Button>
            </div>
            {connection.installed && pulls ? <PullsStatus pulls={pulls} /> : null}
            {connection.installed ? (
              checked ? (
                <RepoList key={round} onCheck={() => void check()} checking={checking} />
              ) : (
                <div className="text-sm text-muted-fg">Checking the installation…</div>
              )
            ) : (
              <div className="flex flex-col gap-2 text-[13px] text-muted-fg">
                <p>
                  Registered, not installed yet.{' '}
                  <a className="text-primary hover:underline" href={installUrl(connection.appSlug)}>
                    Install it
                  </a>{' '}
                  on {connection.ownerLogin}, or send this link to a GitHub owner of {connection.ownerLogin} who can.
                  Check again once it is installed.
                </p>
                <CopyLink url={installUrl(connection.appSlug)} />
                <div>
                  <Button size="sm" variant="outline" onClick={() => void check()} disabled={checking}>
                    {checking ? 'Checking…' : 'Check again'}
                  </Button>
                </div>
              </div>
            )}
            <p className="text-[12.5px] text-muted-fg">
              Disconnecting forgets the App here. Delete it on GitHub too, under the account’s Developer settings.
            </p>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Field
                  label="GitHub organization"
                  hint="Where the App is registered and installed: you need to be an owner of it. Leave it empty for your personal account."
                >
                  <Input value={githubOrg} onChange={(e) => setGithubOrg(e.target.value)} placeholder="e.g. acme" />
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
 * A setup link, for an admin who is not an owner of the GitHub organization
 * to send to someone who is. Its token is shown once, when made; a link
 * already out shows only its dates.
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
    <div className="flex flex-col gap-2 border-t border-border pt-4 text-[13px] text-muted-fg">
      <p>
        Not an owner of that GitHub organization? Send a setup link to someone who is. They can open it without an
        account here, and connect GitHub for you.
      </p>
      {error ? <Alert>{error.message}</Alert> : null}
      {made ? (
        <>
          <CopyLink url={made.url} />
          <p>Works once, until {day(made.expiresAt)}. It is shown only now: copy it before leaving this page.</p>
        </>
      ) : out ? (
        <p>
          A setup link is out, made {day(out.createdAt)}, working until {day(out.expiresAt)}. Making a new one replaces
          it.
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={() => void make()} disabled={busy}>
          {out || made ? 'Make a new setup link' : 'Make a setup link'}
        </Button>
        {out || made ? (
          <Button size="sm" variant="ghost" onClick={() => void revoke()} disabled={busy}>
            Revoke it
          </Button>
        ) : null}
      </div>
    </div>
  )
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** When pull requests were last read from GitHub, and what went wrong, if anything. */
function PullsStatus({ pulls }: { pulls: GithubPullsStatus }) {
  return (
    <div className="flex flex-col gap-2 text-[13px] text-muted-fg">
      <p>
        {pulls.polledAt
          ? `Pull requests last updated from GitHub ${when(pulls.polledAt)}. This happens every few minutes.`
          : 'Pull requests haven’t been read from GitHub yet. This happens within a few minutes of installing the App.'}
      </p>
      {pulls.error ? <Alert>Some pull requests couldn’t be updated: {pulls.error}</Alert> : null}
    </div>
  )
}

/** Where an App is installed: GitHub's page for it, for anyone who can. */
const installUrl = (slug: string) => `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`

/**
 * A link to copy, in a read-only field. The clipboard needs a secure context
 * (https, or localhost); elsewhere Copy selects the text instead, for the
 * keyboard to copy.
 */
function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false)
  const field = useRef<HTMLInputElement>(null)

  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      field.current?.select()
    }
  }

  return (
    <div className="flex max-w-[560px] items-center gap-2">
      <Input
        ref={field}
        readOnly
        value={url}
        className="font-mono text-[12.5px]"
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button size="sm" variant="outline" onClick={() => void copy()}>
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  )
}

/** The repos the installation reaches, in a box of bounded height that scrolls. */
function RepoList({ onCheck, checking }: { onCheck: () => void; checking: boolean }) {
  const [listed, setListed] = useState<{ repos: GithubRepo[]; total: number } | null>(null)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    githubApi
      .repos()
      .then(setListed)
      .catch((e) => setError(e as Error))
  }, [])

  if (error) {
    return (
      <div className="flex flex-col gap-2">
        <Alert>{error.message}</Alert>
        <div>
          <Button size="sm" variant="outline" onClick={onCheck} disabled={checking}>
            {checking ? 'Checking…' : 'Check again'}
          </Button>
        </div>
      </div>
    )
  }
  if (!listed) return <div className="text-sm text-muted-fg">Loading its repos…</div>
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">
        Reaches {listed.total} repo{listed.total === 1 ? '' : 's'}
        {listed.repos.length < listed.total ? ` · showing the first ${listed.repos.length}` : ''}
      </div>
      {listed.repos.length ? (
        <ul className="max-h-64 overflow-y-auto rounded-control border border-border bg-surface">
          {listed.repos.map((r) => (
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
                {r.private ? <Badge>private</Badge> : null}
                {r.archived ? <Badge tone="warn">archived</Badge> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] italic text-muted-fg">
          None. Add repos to the installation on GitHub, in the App’s Configure page.
        </p>
      )}
    </div>
  )
}
