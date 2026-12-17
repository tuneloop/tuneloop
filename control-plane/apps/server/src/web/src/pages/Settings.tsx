/**
 * The Settings tab and its subtabs:
 * - Admins & owners: `Organization · Teams · Integrations · Analysis | Your account`
 * - Members & team leads: `Your account | Organization · Teams`
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { account, ApiError, github as githubApi, jira as jiraApi, org as orgApi } from '@/lib/api'
import { AnalysisPanel } from '@/components/AnalysisPanel'
import { GithubPanel } from '@/components/GithubPanel'
import { JiraPanel } from '@/components/JiraPanel'
import { TeamsPanel } from '@/components/TeamsPanel'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, NO_AUTOFILL_PROPS } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { isAdmin, ROLE_DESCRIPTIONS, ROLE_LABELS } from '@/lib/roles'
import { settingsPath, settingsTabsForRole, type SettingsTab } from '@/lib/settings-route'
import { Members } from '@/pages/Members'
import { navigate } from '@/router'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'

export function Settings({ tab }: { tab: SettingsTab }) {
  const { me } = useSession()
  const [ghAttention, setGhAttention] = useState(false)
  const [jiraAttention, setJiraAttention] = useState(false)

  const role = me?.user.role
  const adminViewer = isAdmin(role)

  // Lightweight background check so the Integrations subtab dot reflects
  // sync errors or unfinished installs even before clicking Integrations.
  useEffect(() => {
    if (!adminViewer) return
    let live = true
    void Promise.allSettled([githubApi.get(), jiraApi.get()]).then(([gh, jr]) => {
      if (!live) return
      if (gh.status === 'fulfilled') {
        const g = gh.value.github
        setGhAttention(Boolean(g && (!g.installed || Boolean(gh.value.pulls?.error))))
      }
      if (jr.status === 'fulfilled') {
        setJiraAttention(Boolean(jr.value.jira?.pollError))
      }
    })
    return () => {
      live = false
    }
  }, [adminViewer])

  if (!me?.org) return null

  const integrationsAttention = ghAttention || jiraAttention

  return (
    <div className="flex flex-col gap-5">
      <SubtabNav tab={tab} adminViewer={adminViewer} integrationsAttention={integrationsAttention} />

      {tab === 'teams' ? (
        <TeamsPanel />
      ) : tab === 'integrations' && adminViewer ? (
        <div className="flex flex-col gap-5">
          <GithubPanel onAttentionChange={setGhAttention} />
          <JiraPanel onAttentionChange={setJiraAttention} />
        </div>
      ) : tab === 'analysis' && adminViewer ? (
        <AnalysisPanel />
      ) : tab === 'account' ? (
        <AccountView />
      ) : (
        <OrganizationView />
      )}
    </div>
  )
}

function SubtabNav({
  tab,
  adminViewer,
  integrationsAttention,
}: {
  tab: SettingsTab
  adminViewer: boolean
  integrationsAttention: boolean
}) {
  const { me } = useSession()
  const tabs = settingsTabsForRole(me?.user.role)

  return (
    <nav className="flex flex-wrap items-center gap-1" aria-label="Settings">
      {tabs.map(({ tab: to, label }, idx) => {
        // Separate personal `Your account` from org-wide tabs on both layouts:
        // admins: `Organization · Teams · Integrations · Analysis | Your account`
        // members: `Your account | Organization · Teams`
        const dividerBefore = (adminViewer && to === 'account') || (!adminViewer && idx === 1)
        return (
          <span key={to} className="contents">
            {dividerBefore && <span aria-hidden className="mx-1.5 h-5 w-px bg-border" />}
            <button
              type="button"
              onClick={() => navigate(settingsPath(to))}
              aria-current={tab === to ? 'page' : undefined}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-control border px-3.5 py-1.5 font-heading text-[14px] transition-colors',
                tab === to
                  ? 'border-border bg-surface font-semibold text-fg shadow-[0_1px_2px_rgba(16,24,40,0.05)]'
                  : 'border-transparent font-medium text-muted-fg hover:text-fg',
              )}
            >
              {label}
              {to === 'integrations' && integrationsAttention && (
                <span
                  aria-label="integration needs attention"
                  className="size-[7px] rounded-full bg-warn"
                  title="An integration has a sync issue or pending installation"
                />
              )}
            </button>
          </span>
        )
      })}
    </nav>
  )
}

function OrganizationView() {
  const { me, refresh } = useSession()
  const [orgName, setOrgName] = useState(me?.org?.name ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [savedNote, setSavedNote] = useState<string | null>(null)
  const [summary, setSummary] = useState<{ active: number; pending: number; teams: number } | null>(null)

  useEffect(() => {
    if (me?.org?.name !== undefined) setOrgName(me.org.name)
  }, [me?.org?.name])

  if (!me?.org) return null
  const org = me.org
  const isOwner = me.user.role === 'owner'
  const adminViewer = isAdmin(me.user.role)
  const dirty = orgName.trim() !== org.name

  async function saveOrgName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = orgName.trim()
    if (!trimmed || trimmed === org.name) return
    setBusy(true)
    setError(null)
    setSavedNote(null)
    try {
      await orgApi.rename(trimmed)
      await refresh()
      setSavedNote('Saved.')
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <CardTitle>Organization</CardTitle>
              {!adminViewer && <Badge tone="muted">View only</Badge>}
            </div>
            <CardDescription>Workspace details and organization-wide status.</CardDescription>
          </div>
          {adminViewer && (
            <Button type="button" size="sm" variant="outline" onClick={() => navigate('/onboarding')}>
              Open setup guide →
            </Button>
          )}
        </CardHeader>
        <CardBody className="flex flex-col gap-4">
          {error && <Alert>{error.message}</Alert>}

          {isOwner ? (
            <form className="flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={(e) => void saveOrgName(e)}>
              <div className="max-w-[440px] flex-1">
                <Field label="Organization name">
                  <Input
                    {...NO_AUTOFILL_PROPS}
                    name="organizationName"
                    value={orgName}
                    onChange={(e) => {
                      setOrgName(e.target.value)
                      if (savedNote) setSavedNote(null)
                    }}
                    required
                  />
                </Field>
              </div>
              <div className="flex items-center gap-2.5">
                <Button type="submit" variant="outline" disabled={busy || !dirty || !orgName.trim()}>
                  Save
                </Button>
                {savedNote && !dirty && <span className="text-xs text-primary">{savedNote}</span>}
              </div>
            </form>
          ) : (
            <div className="flex flex-col gap-1">
              <div className="text-[12px] font-semibold text-muted-fg">Organization name</div>
              <div className="text-[15px] font-medium text-fg">{org.name}</div>
              {adminViewer && <p className="text-xs text-muted-fg">Only organization owners can change this name.</p>}
            </div>
          )}

          <div className="flex flex-wrap items-start gap-8 border-t border-border pt-4">
            <div>
              <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Gateway configuration</div>
              <div className="mt-1.5 flex items-center gap-2">
                {org.activeConfigVersion === null ? (
                  <>
                    <Badge tone="warn">Not published</Badge>
                    {adminViewer && (
                      <button
                        type="button"
                        onClick={() => navigate('/gateway/providers')}
                        className="text-[12.5px] font-medium text-primary hover:underline"
                      >
                        Set up Gateway →
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <Badge tone="primary">Version {org.activeConfigVersion}</Badge>
                    {adminViewer && (
                      <button
                        type="button"
                        onClick={() => navigate('/gateway/versions')}
                        className="text-[12.5px] font-medium text-primary hover:underline"
                      >
                        Versions →
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            <div>
              <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Teams</div>
              <div className="mt-1.5 flex items-center gap-2">
                {summary !== null && (
                  <span className="text-[13.5px] font-medium text-fg">
                    {summary.teams} {summary.teams === 1 ? 'team' : 'teams'}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => navigate('/settings/teams')}
                  className="text-[12.5px] font-medium text-primary hover:underline"
                >
                  {adminViewer ? 'Manage teams →' : 'View teams →'}
                </button>
              </div>
            </div>
          </div>
        </CardBody>
      </Card>

      <Members onCountChange={setSummary} />
    </div>
  )
}

function AccountView() {
  const { me, refresh } = useSession()
  const [name, setName] = useState(me?.user.name ?? '')
  const [nameBusy, setNameBusy] = useState(false)
  const [nameError, setNameError] = useState<Error | null>(null)
  const [nameNote, setNameNote] = useState<string | null>(null)

  useEffect(() => {
    setName(me?.user.name ?? '')
  }, [me?.user.name])

  if (!me) return null
  const savedName = me.user.name ?? ''
  const nameDirty = name.trim() !== savedName

  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed || trimmed === savedName) return
    setNameBusy(true)
    setNameError(null)
    setNameNote(null)
    try {
      await account.rename(trimmed)
      await refresh()
      setNameNote('Saved.')
    } catch (err) {
      setNameError(err as Error)
    } finally {
      setNameBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader>
          <CardTitle>Profile &amp; Git identity</CardTitle>
          <CardDescription>Your display name and how pull-request commits are matched to your account.</CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-6">
          <div className="flex flex-wrap items-start gap-6 rounded-control border border-border bg-bg/40 px-4 py-3">
            <div>
              <div className="text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg">Sign-in email</div>
              <div className="mt-1 font-mono text-[13px] text-fg">{me.user.email}</div>
            </div>
            <div>
              <div className="text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg">Team</div>
              <div className="mt-1">
                {me.user.team ? <Badge>{me.user.team.name}</Badge> : <Badge tone="muted">No team</Badge>}
              </div>
            </div>
            <div className="min-w-[220px] flex-1">
              <div className="text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg">Role</div>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <Badge tone="primary">{ROLE_LABELS[me.user.role]}</Badge>
                <span className="text-[12.5px] text-muted-fg">{ROLE_DESCRIPTIONS[me.user.role]}</span>
              </div>
            </div>
          </div>

          {nameError && <Alert>{nameError.message}</Alert>}
          <form className="flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={(e) => void saveName(e)}>
            <div className="max-w-[440px] flex-1">
              <Field label="Display name">
                <Input
                  {...NO_AUTOFILL_PROPS}
                  name="accountDisplayName"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value)
                    if (nameNote) setNameNote(null)
                  }}
                  placeholder="Your name"
                  required
                />
              </Field>
            </div>
            <div className="flex items-center gap-2.5">
              <Button type="submit" variant="outline" disabled={nameBusy || !nameDirty || !name.trim()}>
                Save
              </Button>
              {nameNote && !nameDirty && <span className="text-xs text-primary">{nameNote}</span>}
            </div>
          </form>

          <CommitIdentity signInEmail={me.user.email} />
        </CardBody>
      </Card>

      <PasswordCard />
    </div>
  )
}

/**
 * The email or GitHub username your commits are made under (`docs/internal/artifacts.md` §6).
 */
function CommitIdentity({ signInEmail }: { signInEmail: string }) {
  const [savedValue, setSavedValue] = useState<string | null | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<Error | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    account
      .commitIdentity()
      .then((res) => {
        setSavedValue(res.commitIdentity)
        setDraft(res.commitIdentity ?? '')
      })
      .catch((e) => setError(e as Error))
  }, [])

  async function save(typed: string) {
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      const res = await account.setCommitIdentity(typed)
      setSavedValue(res.commitIdentity)
      setDraft(res.commitIdentity ?? '')
      setNote(
        res.commitIdentity
          ? `Saved. Pull requests are matched to ${res.commitIdentity.includes('@') ? res.commitIdentity : `@${res.commitIdentity}`}.`
          : 'Reset to your sign-in email.',
      )
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  const normalizedDraft = draft.trim().replace(/^@(?=[^@]+$)/, '')
  const dirty = savedValue !== undefined && normalizedDraft !== (savedValue ?? '')

  return (
    <form
      className="flex flex-col gap-2.5 border-t border-border pt-6"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        void save(draft)
      }}
    >
      {savedValue === undefined ? (
        <div className="h-14 max-w-[440px] animate-pulse rounded-control bg-muted" aria-busy="true" />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] font-semibold text-muted-fg">Commit email or GitHub username</span>
            {savedValue ? (
              <Badge tone="primary">
                {savedValue.includes('@')
                  ? `Matching commits by email: ${savedValue}`
                  : `Matching commits by GitHub: @${savedValue}`}
              </Badge>
            ) : (
              <Badge tone="muted">Matching commits by sign-in email ({signInEmail})</Badge>
            )}
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <div className="flex max-w-[440px] flex-1 flex-col gap-1.5">
              <Input
                {...NO_AUTOFILL_PROPS}
                aria-label="Commit email or GitHub username"
                name="commitIdentity"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value)
                  if (note) setNote(null)
                }}
                placeholder={`e.g. ${signInEmail} or octocat`}
              />
              {error ? (
                <p className="text-xs text-danger">
                  {error instanceof ApiError ? (error.field('commitIdentity') ?? error.message) : error.message}
                </p>
              ) : (
                <p className="text-xs text-muted-fg">
                  Set an alternate git commit email or your GitHub username if your commits do not use {signInEmail}.
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="outline" disabled={busy || !dirty}>
                Save
              </Button>
              {savedValue !== null && (
                <Button type="button" variant="ghost" disabled={busy} onClick={() => void save('')}>
                  Reset to sign-in email
                </Button>
              )}
              {note && !dirty && <span className="text-xs text-primary">{note}</span>}
            </div>
          </div>
        </>
      )}
    </form>
  )
}

function PasswordCard() {
  const { refresh } = useSession()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [showCurrent, setShowCurrent] = useState(false)
  const [showNew, setShowNew] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [note, setNote] = useState<string | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      await account.password(currentPassword, newPassword)
      await refresh()
      setCurrentPassword('')
      setNewPassword('')
      setShowCurrent(false)
      setShowNew(false)
      setNote('Password updated. All other active sessions have been signed out.')
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  const remaining = Math.max(0, 12 - newPassword.length)
  const newPasswordHint =
    newPassword.length > 0 && remaining > 0
      ? `${remaining} more ${remaining === 1 ? 'character' : 'characters'} needed (minimum 12).`
      : 'At least 12 characters.'

  return (
    <Card>
      <CardHeader>
        <CardTitle>Password &amp; sessions</CardTitle>
        <CardDescription>
          Changing your password signs out every other active session across browsers and devices.
        </CardDescription>
      </CardHeader>
      <CardBody>
        <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
          {error && <Alert>{error.message}</Alert>}
          {note && <Alert tone="info">{note}</Alert>}

          <div className="grid max-w-[680px] gap-4 sm:grid-cols-2">
            <Field label="Current password">
              <div className="relative">
                <Input
                  name="currentPassword"
                  type={showCurrent ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => {
                    setCurrentPassword(e.target.value)
                    if (note) setNote(null)
                  }}
                  className="pr-9"
                />
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={showCurrent ? 'Hide current password' : 'Show current password'}
                  title={showCurrent ? 'Hide' : 'Show'}
                  onClick={() => setShowCurrent((v) => !v)}
                  className="absolute inset-y-0 right-0 grid w-9 place-items-center text-muted-fg transition-colors hover:text-fg"
                >
                  {showCurrent ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                </button>
              </div>
            </Field>

            <Field label="New password" hint={newPasswordHint}>
              <div className="relative">
                <Input
                  name="newPassword"
                  type={showNew ? 'text' : 'password'}
                  required
                  minLength={12}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => {
                    setNewPassword(e.target.value)
                    if (note) setNote(null)
                  }}
                  className="pr-9"
                />
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={showNew ? 'Hide new password' : 'Show new password'}
                  title={showNew ? 'Hide' : 'Show'}
                  onClick={() => setShowNew((v) => !v)}
                  className="absolute inset-y-0 right-0 grid w-9 place-items-center text-muted-fg transition-colors hover:text-fg"
                >
                  {showNew ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                </button>
              </div>
            </Field>
          </div>

          <div>
            <Button type="submit" variant="outline" disabled={busy || !currentPassword || newPassword.length < 12}>
              Change password
            </Button>
          </div>
        </form>
      </CardBody>
    </Card>
  )
}
