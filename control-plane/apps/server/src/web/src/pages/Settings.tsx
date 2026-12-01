/**
 * Organization settings and your own account.
 *
 * The configuration version is shown read-only and says "not published yet"
 * when there is none, because that is precisely what the gateway answers 503
 * for -- and somebody looking at a gateway refusing their key needs this
 * screen to tell them why in the same words.
 *
 * Your account includes the email or GitHub username your commits are made
 * under, which pull requests are matched to you by (docs/artifacts.md §6).
 */
import { useEffect, useState, type FormEvent } from 'react'
import { account, ApiError, org as orgApi } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { AnalysisPanel } from '@/components/AnalysisPanel'
import { GithubPanel } from '@/components/GithubPanel'
import { JiraPanel } from '@/components/JiraPanel'
import { TeamsPanel } from '@/components/TeamsPanel'
import { isAdmin } from '@/lib/roles'
import { Members } from '@/pages/Members'
import { useSession } from '@/session'

export function Settings() {
  const { me, refresh } = useSession()
  const [error, setError] = useState<Error | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Bumped when the Teams card changes a team, so the member list's pickers follow.
  const [teamsVersion, setTeamsVersion] = useState(0)

  if (!me?.org) return null
  const isOwner = me.user.role === 'owner'

  async function run(label: string, action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      await action()
      await refresh()
      setNote(label)
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error.message}</Alert>}
      {note && <Alert tone="info">{note}</Alert>}

      <Card>
        <CardHeader>
          <CardTitle>Organization</CardTitle>
          <CardDescription>
            <span className="font-mono text-xs">{me.org.id}</span>
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-4">
          <form
            className="flex flex-col gap-4 sm:flex-row sm:items-end"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault()
              const name = String(new FormData(event.currentTarget).get('name') ?? '')
              void run('Organization renamed.', () => orgApi.rename(name))
            }}
          >
            <div className="flex-1">
              <Field
                label="Name"
                hint={
                  isOwner
                    ? 'The URL slug is not changed by a rename — invitation links keep working.'
                    : 'Only an owner can rename the organization.'
                }
              >
                <Input name="name" defaultValue={me.org.name} disabled={!isOwner} required />
              </Field>
            </div>
            {isOwner && (
              <Button type="submit" disabled={busy}>
                Rename
              </Button>
            )}
          </form>

          <div className="flex flex-wrap items-start gap-8 border-t border-border pt-4">
            <div>
              <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Slug</div>
              <div className="mt-1 font-mono text-[14px]">{me.org.slug}</div>
            </div>
            <div>
              <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Published configuration</div>
              <div className="mt-1">
                {me.org.activeConfigVersion === null ? (
                  <Badge tone="warn">not published yet</Badge>
                ) : (
                  <Badge tone="primary">version {me.org.activeConfigVersion}</Badge>
                )}
              </div>
            </div>
            <div>
              <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Routing</div>
              <div className="mt-1">
                <Badge>{me.org.routingSource}</Badge>
              </div>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* The organization, its GitHub, Jira and analysis, then the people in it, then you. */}
      {isAdmin(me.user.role) ? <GithubPanel /> : null}
      {isAdmin(me.user.role) ? <JiraPanel /> : null}
      {isAdmin(me.user.role) ? <AnalysisPanel /> : null}
      {isAdmin(me.user.role) ? <TeamsPanel onChange={() => setTeamsVersion((n) => n + 1)} /> : null}
      <Members teamsVersion={teamsVersion} />

      <Card>
        <CardHeader>
          <CardTitle>Your account</CardTitle>
          <CardDescription>{me.user.email}</CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-6">
          <form
            className="flex flex-col gap-4 sm:flex-row sm:items-end"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault()
              const name = String(new FormData(event.currentTarget).get('name') ?? '')
              void run('Name updated.', () => account.rename(name))
            }}
          >
            <div className="flex-1">
              <Field label="Name">
                <Input name="name" defaultValue={me.user.name ?? ''} required />
              </Field>
            </div>
            <Button type="submit" variant="outline" disabled={busy}>
              Save
            </Button>
          </form>

          <CommitIdentity signInEmail={me.user.email} />

          <form
            className="flex flex-col gap-4 border-t border-border pt-6"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              void run('Password changed. Every other session was signed out.', () =>
                account.password(String(form.get('currentPassword') ?? ''), String(form.get('newPassword') ?? '')),
              )
              event.currentTarget.reset()
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Current password">
                <Input name="currentPassword" type="password" required autoComplete="current-password" />
              </Field>
              <Field label="New password" hint="At least 12 characters.">
                <Input name="newPassword" type="password" required autoComplete="new-password" />
              </Field>
            </div>
            <div>
              <Button type="submit" variant="outline" disabled={busy}>
                Change password
              </Button>
            </div>
            <p className="text-xs text-muted-fg">
              Changing your password signs out every other session you hold, including other devices.
            </p>
          </form>
        </CardBody>
      </Card>
    </div>
  )
}

/**
 * The email or GitHub username your commits are made under. Pull requests are
 * matched to you by their commits' email, which is your sign-in email unless
 * this says otherwise. Your own only: nobody else sets it for you.
 */
function CommitIdentity({ signInEmail }: { signInEmail: string }) {
  const [value, setValue] = useState<string | null | undefined>(undefined)
  const [error, setError] = useState<Error | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    account
      .commitIdentity()
      .then((res) => setValue(res.commitIdentity))
      .catch((e) => setError(e as Error))
  }, [])

  async function save(typed: string) {
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      const res = await account.setCommitIdentity(typed)
      setValue(res.commitIdentity)
      setNote(
        res.commitIdentity
          ? `Saved. Pull requests are matched to you by ${res.commitIdentity}.`
          : 'Cleared. Pull requests are matched to you by your sign-in email.',
      )
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-2 border-t border-border pt-6"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        void save(String(new FormData(event.currentTarget).get('commitIdentity') ?? ''))
      }}
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <div className="flex-1">
          <Field
            label="Commit email or GitHub username"
            hint={`Pull requests are matched to you by the email on their commits. That is your sign-in email, ${signInEmail}, unless you commit under another email or want to use your GitHub username. Leave it empty to use your sign-in email.`}
            error={error instanceof ApiError ? (error.field('commitIdentity') ?? error.message) : error?.message}
          >
            <Input
              key={value ?? ''}
              name="commitIdentity"
              defaultValue={value ?? ''}
              placeholder={signInEmail}
              disabled={value === undefined}
            />
          </Field>
        </div>
        <Button type="submit" variant="outline" disabled={busy || value === undefined}>
          Save
        </Button>
      </div>
      {note ? <p className="text-xs text-muted-fg">{note}</p> : null}
    </form>
  )
}
