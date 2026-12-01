/**
 * The member list.
 *
 * Readable at every role; the controls appear only for an admin or owner, and
 * the server refuses them regardless -- the UI hiding a button is a courtesy,
 * not the rule. An invitation's accept URL is shown once, here, because this
 * deployment sends no mail and the person who invited is the one who passes
 * the link on.
 *
 * Owners and admins also put people on teams here (docs/metrics.md §2): a
 * person's first team takes all their past sessions, a later move counts
 * from the day it's made.
 */
import { useCallback, useEffect, useState } from 'react'
import { members as membersApi, teams as teamsApi, type Member, type OrgRole, type Team } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { isAdmin, ROLE_LABELS } from '@/lib/roles'
import { useSession } from '@/session'

/** The roles an admin may grant, in the order the picker lists them; owner only for an owner. */
const GRANTABLE: OrgRole[] = ['member', 'team-lead', 'admin']

/** `teamsVersion` changes when Settings' Teams card adds, renames or deletes one, so the pickers follow. */
export function Members({ teamsVersion = 0 }: { teamsVersion?: number }) {
  const { me, refresh } = useSession()
  const [rows, setRows] = useState<Member[]>([])
  const [teams, setTeams] = useState<Team[]>([])
  const [error, setError] = useState<Error | null>(null)
  const [pendingLink, setPendingLink] = useState<{ email: string; url: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const viewer = me?.user
  const canManage = isAdmin(viewer?.role)

  const load = useCallback(async () => {
    try {
      const [m, t] = await Promise.all([membersApi.list(), teamsApi.list()])
      setRows(m.members)
      setTeams(t.teams)
    } catch (err) {
      setError(err as Error)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, teamsVersion])

  /** Every mutation reloads the list and re-asks who the viewer is: a role
   * change can be about the viewer, and a stale role decides what renders. */
  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await Promise.all([load(), refresh()])
    } catch (err) {
      setError(err as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error.message}</Alert>}

      {canManage && (
        <Card>
          <CardHeader>
            <CardTitle>Invite someone</CardTitle>
            <CardDescription>
              They get a link, not an email — this deployment does not send mail. The link works once and expires in
              seven days.
            </CardDescription>
          </CardHeader>
          <CardBody>
            <form
              className="flex flex-col gap-4 sm:flex-row sm:items-end"
              onSubmit={(event) => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                const email = String(form.get('email') ?? '')
                const role = String(form.get('role') ?? 'member') as OrgRole
                void run(async () => {
                  const invited = await membersApi.invite(email, role)
                  setPendingLink({ email, url: invited.acceptUrl })
                })
                event.currentTarget.reset()
              }}
            >
              <div className="flex-1">
                <Field label="Email">
                  <Input name="email" type="email" required placeholder="colleague@example.com" />
                </Field>
              </div>
              <div className="sm:w-40">
                <Field label="Role">
                  <Select name="role" defaultValue="member">
                    {GRANTABLE.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABELS[r]}
                      </option>
                    ))}
                    {viewer?.role === 'owner' && <option value="owner">owner</option>}
                  </Select>
                </Field>
              </div>
              <Button type="submit" disabled={busy}>
                Invite
              </Button>
            </form>

            {pendingLink && (
              <Panel
                className="mt-4"
                title={`Invitation link for ${pendingLink.email}`}
                caption="Shown once. Copy it now — the token is not stored and cannot be shown again."
              >
                <div className="mt-2 flex gap-2">
                  <Input readOnly value={pendingLink.url} onFocus={(e) => e.currentTarget.select()} />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void navigator.clipboard?.writeText(pendingLink.url)}
                  >
                    Copy
                  </Button>
                </div>
              </Panel>
            )}
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Members</CardTitle>
          <CardDescription>{rows.length} in this organization</CardDescription>
        </CardHeader>
        <div className="divide-y divide-border">
          {rows.map((m) => (
            <div key={m.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{m.name ?? m.email}</div>
                <div className="truncate text-xs text-muted-fg">{m.name ? m.email : null}</div>
              </div>
              {m.status === 'pending' && (
                <Badge tone={m.inviteExpiresAt ? 'muted' : 'warn'}>
                  {m.inviteExpiresAt ? 'invited' : 'invitation expired'}
                </Badge>
              )}
              {viewer?.id === m.id && <Badge tone="primary">you</Badge>}

              {canManage && teams.length ? (
                <Select
                  className="w-40"
                  aria-label="Team"
                  value={m.team?.id ?? ''}
                  disabled={busy}
                  onChange={(e) => void run(() => membersApi.setTeam(m.id, e.target.value || null))}
                >
                  <option value="">No team</option>
                  {teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </Select>
              ) : m.team ? (
                <Badge>{m.team.name}</Badge>
              ) : null}

              {canManage && m.id !== viewer?.id ? (
                <Select
                  className="w-32"
                  value={m.role}
                  disabled={busy || (m.role === 'owner' && viewer?.role !== 'owner')}
                  onChange={(e) => void run(() => membersApi.setRole(m.id, e.target.value as OrgRole))}
                >
                  {GRANTABLE.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABELS[r]}
                    </option>
                  ))}
                  {(viewer?.role === 'owner' || m.role === 'owner') && <option value="owner">owner</option>}
                </Select>
              ) : (
                <Badge>{ROLE_LABELS[m.role]}</Badge>
              )}

              {canManage && m.id !== viewer?.id && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(() => (m.status === 'pending' ? membersApi.revoke(m.id) : membersApi.remove(m.id)))
                  }
                >
                  {m.status === 'pending' ? 'Withdraw' : 'Remove'}
                </Button>
              )}
            </div>
          ))}
        </div>
      </Card>
    </div>
  )
}
