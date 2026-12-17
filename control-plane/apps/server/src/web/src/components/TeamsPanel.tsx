/**
 * Settings → Teams (`docs/internal/metrics.md` §2): dedicated team directory, roster
 * management, inline member assignment, and 1-click drill-ins to team Metrics.
 *
 * Readable at every role; creation, renaming, deletion, and team assignment
 * controls appear for owners and admins.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { HelpCircle, Plus } from 'lucide-react'
import { members as membersApi, teams as teamsApi, type Member, type Team } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input, NO_AUTOFILL_PROPS, Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { SearchSelect } from '@/components/ui/search-select'
import { isAdmin, ROLE_LABELS } from '@/lib/roles'
import { navigate } from '@/router'
import { useSession } from '@/session'

function memberLabel(m: Member): string {
  return m.name ? `${m.name} (${m.email})` : m.email
}

export function TeamsPanel() {
  const { me, refresh } = useSession()
  const [teams, setTeams] = useState<Team[] | null>(null)
  const [members, setMembers] = useState<Member[]>([])
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  const [showAttributionHelp, setShowAttributionHelp] = useState(false)
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null)

  const viewer = me?.user
  const canManage = isAdmin(viewer?.role)

  const load = useCallback(async () => {
    try {
      const [t, m] = await Promise.all([teamsApi.list(), membersApi.list()])
      setTeams(t.teams)
      setMembers(m.members)
    } catch (err) {
      setError(err as Error)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function run(action: () => Promise<unknown>, refreshViewer = false): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      await action()
      await (refreshViewer ? Promise.all([load(), refresh()]) : load())
      return true
    } catch (err) {
      setError(err as Error)
      return false
    } finally {
      setBusy(false)
    }
  }

  const rosterByTeam = useMemo(() => {
    const map = new Map<string, Member[]>()
    for (const m of members) {
      if (!m.team) continue
      const list = map.get(m.team.id) ?? []
      list.push(m)
      map.set(m.team.id, list)
    }
    return map
  }, [members])

  const unassigned = useMemo(() => members.filter((m) => !m.team), [members])
  const assignedCount = members.length - unassigned.length

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <CardTitle>Teams</CardTitle>
              {!canManage && <Badge tone="muted">View only</Badge>}
              <button
                type="button"
                onClick={() => setShowAttributionHelp((v) => !v)}
                aria-expanded={showAttributionHelp}
                className="inline-flex items-center gap-1 text-[12px] text-muted-fg transition-colors hover:text-fg"
                title="How historical session activity is attributed when members join or switch teams"
              >
                <HelpCircle size={13.5} aria-hidden />
                <span>Attribution rules</span>
              </button>
            </div>
            <CardDescription>
              Group members into teams to filter Metrics, Artifacts, and Sessions, and to scope visibility for team
              leads.
              {teams !== null && teams.length > 0
                ? ` ${teams.length} ${teams.length === 1 ? 'team' : 'teams'} · ${assignedCount} of ${members.length} ${members.length === 1 ? 'member' : 'members'} assigned.`
                : ''}
            </CardDescription>
          </div>
        </CardHeader>

        {showAttributionHelp && (
          <div className="border-b border-border bg-bg/60 px-5 py-3 text-[12.5px] text-muted-fg">
            A member&apos;s first team assignment includes all of their past sessions so newly created teams start with
            history. Moving a member to another team (or removing them from a team) applies from the date of the change,
            keeping earlier sessions with the team where they ran.
          </div>
        )}

        {(canManage || error || (teams !== null && teams.length === 0)) && (
          <CardBody className="flex flex-col gap-4">
            {error && <Alert>{error.message}</Alert>}

            {canManage && (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  const trimmed = name.trim()
                  if (!trimmed) return
                  void run(() => teamsApi.create(trimmed)).then((ok) => ok && setName(''))
                }}
              >
                <Input
                  {...NO_AUTOFILL_PROPS}
                  className="max-w-[320px]"
                  placeholder="New team name (e.g. Platform)"
                  aria-label="New team name"
                  value={name}
                  maxLength={64}
                  onChange={(e) => setName(e.target.value)}
                />
                <Button type="submit" disabled={busy || !name.trim()}>
                  <Plus size={14} aria-hidden />
                  Create team
                </Button>
              </form>
            )}

            {teams !== null && teams.length === 0 && (
              <div className="rounded-control border border-dashed border-border bg-bg/40 px-4 py-6 text-center text-[13.5px] text-muted-fg">
                {canManage
                  ? 'No teams created yet. Create teams (e.g. Platform, Product, Applied AI) to break down Metrics, Artifacts, and Sessions by team and give team leads scoped visibility.'
                  : 'No teams have been configured for this organization yet.'}
              </div>
            )}
          </CardBody>
        )}
      </Card>

      {teams === null ? (
        error ? null : (
          <Card>
            <CardBody className="flex flex-col gap-3" aria-busy="true">
              {[0, 1].map((i) => (
                <div key={i} className="h-16 animate-pulse rounded-control bg-muted" />
              ))}
            </CardBody>
          </Card>
        )
      ) : (
        teams.map((t) => {
          const roster = rosterByTeam.get(t.id) ?? []
          const leads = roster.filter((m) => m.role === 'team-lead')
          const addableOptions = canManage
            ? members
                .filter((m) => m.team?.id !== t.id)
                .map((m) => ({
                  value: m.id,
                  label: m.team ? `${memberLabel(m)} · from ${m.team.name}` : memberLabel(m),
                }))
            : []
          const canOpenTeamMetrics = canManage || (viewer?.role === 'team-lead' && viewer.team?.id === t.id)

          return (
            <Card key={t.id}>
              <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                {editing?.id === t.id ? (
                  <form
                    className="flex flex-1 flex-wrap items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault()
                      const trimmed = editing.name.trim()
                      if (!trimmed) return
                      void run(() => teamsApi.rename(t.id, trimmed), viewer?.team?.id === t.id).then(
                        (ok) => ok && setEditing(null),
                      )
                    }}
                  >
                    <Input
                      {...NO_AUTOFILL_PROPS}
                      className="max-w-[320px]"
                      aria-label="Team name"
                      value={editing.name}
                      maxLength={64}
                      autoFocus
                      onChange={(e) => setEditing({ id: t.id, name: e.target.value })}
                    />
                    <Button type="submit" size="sm" disabled={busy || !editing.name.trim()}>
                      Save
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                  </form>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-[16px]">{t.name}</CardTitle>
                      <Badge tone="muted">
                        {roster.length} {roster.length === 1 ? 'member' : 'members'}
                      </Badge>
                      {leads.length > 0 && (
                        <Badge tone="primary">
                          {leads.length === 1 ? 'Lead' : 'Leads'}: {leads.map((l) => l.name ?? l.email).join(', ')}
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {canOpenTeamMetrics && (
                        <button
                          type="button"
                          onClick={() => navigate(canManage ? `/metrics?team=${encodeURIComponent(t.id)}` : '/metrics')}
                          className="mr-1 text-[12.5px] font-medium text-primary hover:underline"
                        >
                          Metrics →
                        </button>
                      )}
                      {canManage && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => setEditing({ id: t.id, name: t.name })}
                          >
                            Rename
                          </Button>
                          <ConfirmButton
                            idle="Delete"
                            armed="Delete team?"
                            disabled={busy}
                            title="Members on this team and their sessions move to No team."
                            onConfirm={() => void run(() => teamsApi.remove(t.id), viewer?.team?.id === t.id)}
                          />
                        </>
                      )}
                    </div>
                  </>
                )}
              </CardHeader>

              <CardBody className="flex flex-col gap-3">
                {roster.length > 0 ? (
                  <div className="divide-y divide-border rounded-control border border-border">
                    {roster.map((m) => (
                      <div key={m.id} className="flex flex-wrap items-center gap-2.5 px-3.5 py-2 text-[13.5px]">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-medium text-fg">{m.name ?? m.email}</span>
                            {viewer?.id === m.id && <Badge tone="primary">You</Badge>}
                            {m.status === 'pending' && <Badge tone="muted">Invited</Badge>}
                          </div>
                          {m.name ? <div className="truncate text-xs text-muted-fg">{m.email}</div> : null}
                        </div>
                        <Badge
                          tone={
                            m.role === 'team-lead' || m.role === 'owner' || m.role === 'admin' ? 'primary' : 'muted'
                          }
                        >
                          {ROLE_LABELS[m.role]}
                        </Badge>
                        {canManage && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void run(() => membersApi.setTeam(m.id, null), viewer?.id === m.id)}
                          >
                            Remove from team
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[13px] text-muted-fg">No members assigned to this team yet.</p>
                )}

                {canManage && addableOptions.length > 0 && (
                  <div className="max-w-[380px]">
                    <SearchSelect
                      aria-label={`Add member to ${t.name}`}
                      placeholder="+ Add member to team…"
                      search="Search members…"
                      noun="members"
                      options={addableOptions}
                      value=""
                      disabled={busy}
                      onChange={(userId) => {
                        if (!userId) return
                        void run(() => membersApi.setTeam(userId, t.id), viewer?.id === userId)
                      }}
                    />
                  </div>
                )}
              </CardBody>
            </Card>
          )
        })
      )}

      {teams !== null && teams.length > 0 && unassigned.length > 0 && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <CardTitle className="text-[16px]">Unassigned members</CardTitle>
              <Badge tone="muted">{unassigned.length}</Badge>
            </div>
            <CardDescription>
              Members currently on No team. Their sessions appear under No team in Metrics and Artifacts.
            </CardDescription>
          </CardHeader>
          <CardBody className="p-0">
            <div className="max-h-[320px] divide-y divide-border overflow-y-auto">
              {unassigned.map((m) => (
                <div key={m.id} className="flex flex-wrap items-center gap-3 px-5 py-2.5 text-[13.5px]">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-fg">{m.name ?? m.email}</span>
                      {viewer?.id === m.id && <Badge tone="primary">You</Badge>}
                      {m.status === 'pending' && <Badge tone="muted">Invited</Badge>}
                    </div>
                    {m.name ? <div className="truncate text-xs text-muted-fg">{m.email}</div> : null}
                  </div>
                  <Badge tone={m.role === 'owner' || m.role === 'admin' ? 'primary' : 'muted'}>
                    {ROLE_LABELS[m.role]}
                  </Badge>
                  {m.role === 'team-lead' && (
                    <Badge tone="warn" title="A team lead without an assigned team only sees their own activity.">
                      Needs a team
                    </Badge>
                  )}
                  {canManage && (
                    <Select
                      className="w-44"
                      aria-label={`Assign team for ${m.name ?? m.email}`}
                      value=""
                      disabled={busy}
                      onChange={(e) => {
                        const teamId = e.target.value
                        if (!teamId) return
                        void run(() => membersApi.setTeam(m.id, teamId), viewer?.id === m.id)
                      }}
                    >
                      <option value="">Assign to team…</option>
                      {teams.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </div>
              ))}
            </div>
          </CardBody>
        </Card>
      )}
    </div>
  )
}
