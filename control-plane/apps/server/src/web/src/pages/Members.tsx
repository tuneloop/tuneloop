/**
 * Organization members and invitations (`Settings → Organization`).
 *
 * Readable at every role; management controls appear for owners and admins, and
 * the server enforces every boundary regardless. Show-once invitation links
 * (including 1-click reissued links for expired or lost invites) stay pinned at
 * the top of the card until dismissed.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { HelpCircle, Plus, RotateCw, X } from 'lucide-react'
import { members as membersApi, teams as teamsApi, type Member, type OrgRole, type Team } from '@/lib/api'
import { CopyField } from '@/components/CopyField'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input, NO_AUTOFILL_PROPS, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { Panel } from '@/components/ui/panel'
import { Seg } from '@/components/ui/seg'
import { isAdmin, ROLE_DESCRIPTIONS, ROLE_LABELS } from '@/lib/roles'
import { useSession } from '@/session'

/** Roles an admin may grant; `owner` is added only when the viewer is an owner. */
const GRANTABLE: OrgRole[] = ['member', 'team-lead', 'admin']

type StatusFilter = 'all' | 'active' | 'pending'

const STATUS_OPTIONS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'pending', label: 'Invited' },
]

function formatShortDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function isInviteLive(m: Member): boolean {
  return m.status === 'pending' && Boolean(m.inviteExpiresAt) && Date.parse(m.inviteExpiresAt!) > Date.now()
}

export function Members({
  onCountChange,
}: {
  onCountChange?: (summary: { active: number; pending: number; teams: number }) => void
}) {
  const { me, refresh } = useSession()
  const [rows, setRows] = useState<Member[] | null>(null)
  const [teams, setTeams] = useState<Team[]>([])
  const [error, setError] = useState<Error | null>(null)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [showRolesHelp, setShowRolesHelp] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<OrgRole>('member')
  const [pendingLink, setPendingLink] = useState<{ email: string; url: string; expiresAt: string } | null>(null)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [busy, setBusy] = useState(false)

  const viewer = me?.user
  const canManage = isAdmin(viewer?.role)

  const load = useCallback(async () => {
    try {
      const [m, t] = await Promise.all([membersApi.list(), teamsApi.list()])
      setRows(m.members)
      setTeams(t.teams)
      const active = m.members.filter((row) => row.status === 'active').length
      const pending = m.members.filter((row) => row.status === 'pending').length
      onCountChange?.({ active, pending, teams: t.teams.length })
    } catch (err) {
      setError(err as Error)
    }
  }, [onCountChange])

  useEffect(() => {
    void load()
  }, [load])

  /** Reload the list and session viewer (in case the viewer's own team or role changed). */
  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      await action()
      await Promise.all([load(), refresh()])
      return true
    } catch (err) {
      setError(err as Error)
      return false
    } finally {
      setBusy(false)
    }
  }

  const counts = useMemo(() => {
    if (!rows) return { active: 0, pending: 0 }
    let active = 0
    let pending = 0
    for (const r of rows) {
      if (r.status === 'pending') pending += 1
      else active += 1
    }
    return { active, pending }
  }, [rows])

  const filteredRows = useMemo(() => {
    if (!rows) return []
    const needle = query.trim().toLowerCase()
    return rows.filter((m) => {
      if (statusFilter === 'active' && m.status !== 'active') return false
      if (statusFilter === 'pending' && m.status !== 'pending') return false
      if (!needle) return true
      return (
        m.email.toLowerCase().includes(needle) ||
        (m.name?.toLowerCase().includes(needle) ?? false) ||
        (m.team?.name.toLowerCase().includes(needle) ?? false) ||
        ROLE_LABELS[m.role].toLowerCase().includes(needle)
      )
    })
  }, [rows, query, statusFilter])

  function submitInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const email = inviteEmail.trim()
    if (!email) return
    void run(async () => {
      const invited = await membersApi.invite(email, inviteRole)
      setPendingLink({ email: invited.email, url: invited.acceptUrl, expiresAt: invited.expiresAt })
    }).then((ok) => {
      if (ok) {
        setInviteEmail('')
        setInviteRole('member')
        setInviteOpen(false)
      }
    })
  }

  useEffect(() => {
    if (rows !== null && counts.pending === 0 && statusFilter === 'pending') {
      setStatusFilter('all')
    }
  }, [rows, counts.pending, statusFilter])

  const showFilters =
    rows !== null && (rows.length > 5 || counts.pending > 0 || Boolean(query.trim()) || statusFilter !== 'all')

  return (
    <Card>
      <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <CardTitle>Members</CardTitle>
            <button
              type="button"
              onClick={() => setShowRolesHelp((v) => !v)}
              className="inline-flex items-center gap-1 text-[12px] text-muted-fg transition-colors hover:text-fg"
              aria-expanded={showRolesHelp}
              title="What each role can view and manage"
            >
              <HelpCircle size={13.5} aria-hidden />
              <span>Roles</span>
            </button>
          </div>
          <CardDescription>
            {rows === null
              ? error
                ? 'Could not load organization members.'
                : 'Loading organization members…'
              : counts.pending > 0
                ? `${counts.active} active · ${counts.pending} invited`
                : `${counts.active} ${counts.active === 1 ? 'member' : 'members'} in this organization`}
          </CardDescription>
        </div>
        {canManage && (
          <Button
            type="button"
            size="sm"
            variant={inviteOpen ? 'outline' : 'primary'}
            onClick={() => setInviteOpen((v) => !v)}
          >
            {inviteOpen ? (
              'Close'
            ) : (
              <>
                <Plus size={14} aria-hidden />
                Invite member
              </>
            )}
          </Button>
        )}
      </CardHeader>

      {showRolesHelp && (
        <div className="border-b border-border bg-bg/60 px-5 py-3 text-[12.5px]">
          <div className="grid gap-2 sm:grid-cols-2">
            {(['owner', 'admin', 'team-lead', 'member'] as const).map((r) => (
              <div key={r} className="flex items-baseline gap-2">
                <Badge tone={r === 'owner' || r === 'admin' ? 'primary' : 'muted'}>{ROLE_LABELS[r]}</Badge>
                <span className="text-muted-fg">{ROLE_DESCRIPTIONS[r]}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {canManage && inviteOpen && (
        <div className="border-b border-border bg-bg/50 px-5 py-4">
          <form className="flex flex-col gap-3" onSubmit={submitInvite}>
            <p className="text-[12.5px] text-muted-fg">
              Generates a one-time invitation link valid for 7 days. Copy and share it directly with your teammate —
              emails are not sent automatically.
            </p>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Field label="Email">
                  <Input
                    {...NO_AUTOFILL_PROPS}
                    name="inviteEmail"
                    type="email"
                    required
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="colleague@example.com"
                  />
                </Field>
              </div>
              <div className="sm:w-44">
                <Field label="Role">
                  <Select
                    name="inviteRole"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as OrgRole)}
                  >
                    {GRANTABLE.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABELS[r]}
                      </option>
                    ))}
                    {viewer?.role === 'owner' && <option value="owner">{ROLE_LABELS.owner}</option>}
                  </Select>
                </Field>
              </div>
              <div className="flex gap-2">
                <Button type="submit" disabled={busy || !inviteEmail.trim()}>
                  Create invite link
                </Button>
                <Button type="button" variant="ghost" onClick={() => setInviteOpen(false)} disabled={busy}>
                  Cancel
                </Button>
              </div>
            </div>
          </form>
        </div>
      )}

      {(error || pendingLink) && (
        <div className="flex flex-col gap-3 border-b border-border px-5 py-4">
          {error && <Alert>{error.message}</Alert>}
          {pendingLink && (
            <Panel
              title={`Invitation link for ${pendingLink.email}`}
              caption={`Shown once · valid until ${formatShortDay(pendingLink.expiresAt)}. Copy it now — the token is not stored and cannot be viewed again.`}
            >
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                <CopyField
                  value={pendingLink.url}
                  ariaLabel={`Invitation link for ${pendingLink.email}`}
                  className="flex-1"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setPendingLink(null)}
                  title="Dismiss invitation link"
                >
                  <X size={14} aria-hidden />
                  Dismiss
                </Button>
              </div>
            </Panel>
          )}
        </div>
      )}

      {showFilters && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <Input
            {...NO_AUTOFILL_PROPS}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name, email, role, or team…"
            aria-label="Filter members"
            className="max-w-[300px]"
          />
          {(counts.pending > 0 || statusFilter !== 'all') && (
            <Seg options={STATUS_OPTIONS} value={statusFilter} onChange={setStatusFilter} />
          )}
        </div>
      )}

      <CardBody className="p-0">
        {rows === null ? (
          error ? null : (
            <div className="flex flex-col gap-3 px-5 py-5" aria-busy="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-9 animate-pulse rounded-control bg-muted" />
              ))}
            </div>
          )
        ) : filteredRows.length === 0 ? (
          <div className="px-5 py-6 text-center text-sm text-muted-fg">No members match your current filter.</div>
        ) : (
          <div className="max-h-[480px] overflow-y-auto">
            <table className="w-full border-collapse text-[13.5px]">
              <thead className="sticky top-0 z-[1] bg-surface">
                <tr className="border-b border-border text-left text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg">
                  <th className="px-5 py-2.5">Member</th>
                  <th className="px-3 py-2.5">Team</th>
                  <th className="px-3 py-2.5">Role</th>
                  <th className="px-3 py-2.5">Status</th>
                  {canManage && <th className="px-5 py-2.5 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredRows.map((m) => {
                  const isSelf = viewer?.id === m.id
                  const liveInvite = isInviteLive(m)
                  const canActOnTarget = canManage && !isSelf && !(m.role === 'owner' && viewer?.role !== 'owner')
                  const canReissueTarget =
                    canManage && m.status === 'pending' && !(m.role === 'owner' && viewer?.role !== 'owner')
                  const leadWithoutTeam = m.role === 'team-lead' && !m.team

                  return (
                    <tr key={m.id} className="align-middle">
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium text-fg">{m.name ?? m.email}</span>
                          {isSelf && <Badge tone="primary">You</Badge>}
                        </div>
                        {m.name ? <div className="truncate text-xs text-muted-fg">{m.email}</div> : null}
                      </td>

                      <td className="px-3 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {canManage && teams.length > 0 ? (
                            <Select
                              className="w-40"
                              aria-label={`Team for ${m.name ?? m.email}`}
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
                          ) : (
                            <span className="text-xs text-muted-fg">—</span>
                          )}
                          {leadWithoutTeam && (
                            <Badge
                              tone="warn"
                              title="A team lead without an assigned team only sees their own activity."
                            >
                              Assign a team
                            </Badge>
                          )}
                        </div>
                      </td>

                      <td className="px-3 py-3">
                        {canActOnTarget ? (
                          <Select
                            className="w-36"
                            aria-label={`Role for ${m.name ?? m.email}`}
                            value={m.role}
                            disabled={busy}
                            onChange={(e) => void run(() => membersApi.setRole(m.id, e.target.value as OrgRole))}
                          >
                            {GRANTABLE.map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABELS[r]}
                              </option>
                            ))}
                            {(viewer?.role === 'owner' || m.role === 'owner') && (
                              <option value="owner">{ROLE_LABELS.owner}</option>
                            )}
                          </Select>
                        ) : (
                          <Badge tone={m.role === 'owner' || m.role === 'admin' ? 'primary' : 'muted'}>
                            {ROLE_LABELS[m.role]}
                          </Badge>
                        )}
                      </td>

                      <td className="px-3 py-3">
                        {m.status === 'active' ? (
                          <Badge tone="primary">Active</Badge>
                        ) : liveInvite && m.inviteExpiresAt ? (
                          <Badge tone="muted">Invited · expires {formatShortDay(m.inviteExpiresAt)}</Badge>
                        ) : (
                          <Badge tone="warn">Invitation expired</Badge>
                        )}
                      </td>

                      {canManage && (
                        <td className="px-5 py-3 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {canReissueTarget && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={busy}
                                title="Generate a fresh 7-day invitation link and invalidate the previous one"
                                onClick={() =>
                                  void run(async () => {
                                    const fresh = await membersApi.reissue(m.id)
                                    setPendingLink({
                                      email: fresh.email,
                                      url: fresh.acceptUrl,
                                      expiresAt: fresh.expiresAt,
                                    })
                                  })
                                }
                              >
                                <RotateCw size={13} aria-hidden />
                                New link
                              </Button>
                            )}
                            {m.status === 'pending' ? (
                              <ConfirmButton
                                idle="Withdraw"
                                armed="Withdraw invite?"
                                disabled={busy}
                                title="Deletes this pending invitation."
                                onConfirm={() => void run(() => membersApi.revoke(m.id))}
                              />
                            ) : canActOnTarget ? (
                              <ConfirmButton
                                idle="Remove"
                                armed="Remove member?"
                                disabled={busy}
                                title="Removes this member from the organization, signs out their sessions, and revokes their gateway keys."
                                onConfirm={() => void run(() => membersApi.remove(m.id))}
                              />
                            ) : null}
                          </div>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
    </Card>
  )
}
