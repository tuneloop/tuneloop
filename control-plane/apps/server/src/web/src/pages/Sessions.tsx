/**
 * Sessions: the list, and a drawer with one session's transcript.
 *
 * tuneloop-enterprise's Sessions tab, with what this app has data for. The
 * list's columns are its Session, Owner, Date and Cost (Outcomes, Complexity
 * and Work type need the analysis this app does not run yet), and its filters
 * are the time window, a search of the title and the first prompt, and --
 * for owners and admins, who see everyone's -- a person and a team. A team
 * lead sees their team's sessions and their own, and may pick a teammate; a
 * member sees only their own (docs/metrics.md §2). The server decides that,
 * not this page.
 *
 * Sessions that aren't developer work (a replay's own, the mining model's:
 * docs/synthetic-traffic.md) are left out. `?synthetic=1`, which nothing on the
 * page sets, brings them back, each badged with its reason.
 *
 * The drawer's contents are `sessions/drawer.ts`, a port of enterprise's,
 * which this page mounts into the frame it renders.
 *
 * The URL carries the filters and the open session, as enterprise's does:
 * changing a filter replaces the history entry, opening a session pushes one,
 * so Back closes the drawer.
 *
 * "Import transcripts from your machine" opens the import command in a dialog
 * (`?import=1`, pushed like an open session); the old `/import` tab lands here
 * with it open. Closing it reloads the list, to show what was just imported.
 *
 * The Artifacts page's "Sessions →" lands here filtered to one PR or ticket
 * (`artifact`, by id), over all time, as enterprise's drill-in does; the
 * filter shows as a chip, with its label, until it is cleared. Below the list,
 * a line says how many sessions the viewer can't open worked on it, and what
 * they spent on it, so the list adds up to the artifact's cost.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ApiError,
  members as membersApi,
  NO_TEAM,
  sessions,
  teams as teamsApi,
  type Member,
  type Team,
  type SessionCursor,
  type SessionDetail,
  type SessionListItem,
  type SessionQuery,
} from '@/lib/api'
import { ImportSessions } from '@/components/ImportSessions'
import { usd } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { WindowPicker } from '@/components/WindowPicker'
import { isAdmin } from '@/lib/roles'
import { useSession } from '@/session'
import { readWin, windowRange, type TimeWindow, type Win } from '@/lib/time-window'
import { cn } from '@/lib/utils'
import { renderSession } from '@/sessions/drawer'
import '@/sessions/sessions.css'

const DEFAULT_WIN: Win = '30'

interface Filters extends TimeWindow {
  q: string
  /** `me`, a user id, or empty for everyone. */
  user: string
  /** An owner's or admin's team: an id, `NO_TEAM`, or empty for every team. */
  team: string
  /** Sessions that aren't developer work as well. */
  synthetic: boolean
  /** The Artifacts page's drill-in: a PR's or ticket's id, or empty. */
  artifact: string
  /** What the drill-in's chip shows for it: `o/r #12`, `AL-7`. */
  artifactLabel: string
  /** With `artifact`: anything under it in the ticket tree too. */
  subtree: boolean
  /** With `artifact`: include `session_artifacts` links even without charged blocks. */
  linked: boolean
}

function readFilters(): Filters {
  const p = new URLSearchParams(window.location.search)
  return {
    win: readWin(p.get('win'), Boolean(p.get('from') || p.get('to')), DEFAULT_WIN),
    from: p.get('from') ?? '',
    to: p.get('to') ?? '',
    q: p.get('q') ?? '',
    user: p.get('user') ?? '',
    team: p.get('team') ?? '',
    synthetic: p.get('synthetic') === '1',
    artifact: p.get('artifact') ?? '',
    artifactLabel: p.get('artifactLabel') ?? '',
    subtree: p.get('subtree') === '1',
    linked: p.get('linked') === '1',
  }
}

/** The URL for these filters, an open session and the import dialog, dropping what is default or empty. */
function urlFor(f: Filters, session: string | null, importing = false): string {
  const p = new URLSearchParams()
  if (f.win !== DEFAULT_WIN && f.win !== 'custom') p.set('win', f.win)
  if (f.win === 'custom') {
    if (f.from) p.set('from', f.from)
    if (f.to) p.set('to', f.to)
  }
  if (f.q) p.set('q', f.q)
  if (f.user) p.set('user', f.user)
  if (f.team) p.set('team', f.team)
  if (f.synthetic) p.set('synthetic', '1')
  if (f.artifact) {
    p.set('artifact', f.artifact)
    if (f.artifactLabel) p.set('artifactLabel', f.artifactLabel)
    if (f.subtree) p.set('subtree', '1')
    if (f.linked) p.set('linked', '1')
  }
  if (session) p.set('session', session)
  if (importing) p.set('import', '1')
  const qs = p.toString()
  return window.location.pathname + (qs ? `?${qs}` : '')
}

/** The API's query: presets count back from now, a custom range is whole local days. */
function queryFor(f: Filters): SessionQuery {
  return {
    ...windowRange(f),
    q: f.q.trim() || undefined,
    user: f.user || undefined,
    team: f.team || undefined,
    synthetic: f.synthetic ? '1' : undefined,
    artifact_id: f.artifact || undefined,
    artifact_subtree: f.artifact && f.subtree ? '1' : undefined,
    artifact_linked: f.artifact && f.linked ? '1' : undefined,
  }
}

function clipLine(s: string | null | undefined, n: number): string {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

export function Sessions() {
  const { me } = useSession()
  const canSeeEveryone = isAdmin(me?.user.role)
  // A team lead's team: their person filter lists its people.
  const leadsTeam = me?.user.role === 'team-lead' ? (me.user.team?.id ?? null) : null
  const [filters, setFilters] = useState<Filters>(readFilters)
  const [qInput, setQInput] = useState(filters.q)
  const [rows, setRows] = useState<SessionListItem[] | null>(null)
  const [cursor, setCursor] = useState<SessionCursor | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const [people, setPeople] = useState<Member[]>([])
  const [teamList, setTeamList] = useState<Team[]>([])
  // A drill-in's sessions the viewer can't open, and what they spent on it.
  const [hidden, setHidden] = useState<{ sessions: number; costUsd: number } | null>(null)
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.search).get('session'))
  const [importing, setImporting] = useState(() => new URLSearchParams(window.location.search).get('import') === '1')
  const [welcomeGateway, setWelcomeGateway] = useState(
    () => new URLSearchParams(window.location.search).get('welcome') === 'gateway',
  )

  useEffect(() => {
    if (welcomeGateway) window.history.replaceState({}, '', urlFor(filters, open, importing))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [welcomeGateway])

  // The list, for these filters. A response for filters since replaced is dropped.
  useEffect(() => {
    let live = true
    setLoading(true)
    setError(null)
    sessions
      .list(queryFor(filters))
      .then((res) => {
        if (!live) return
        setRows(res.sessions)
        setCursor(res.nextCursor)
        setHidden(res.hidden)
      })
      .catch((err: unknown) => live && setError(err instanceof ApiError ? err : new ApiError(0, String(err))))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [filters])

  const more = useCallback(() => {
    if (!cursor) return
    setLoading(true)
    sessions
      .list(queryFor(filters), cursor)
      .then((res) => {
        setRows((prev) => [...(prev ?? []), ...res.sessions])
        setCursor(res.nextCursor)
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err : new ApiError(0, String(err))))
      .finally(() => setLoading(false))
  }, [cursor, filters])

  // Everyone in the organization, for the person filter, and the teams. Owners
  // and admins have both; a team lead has the person filter, over their team.
  // A member's list is their own.
  useEffect(() => {
    if (!canSeeEveryone && !leadsTeam) return
    membersApi
      .list()
      .then((res) =>
        setPeople(res.members.filter((m) => m.status === 'active' && (canSeeEveryone || m.team?.id === leadsTeam))),
      )
      .catch(() => setPeople([]))
    if (canSeeEveryone) {
      teamsApi
        .list()
        .then((res) => setTeamList(res.teams))
        .catch(() => setTeamList([]))
    }
  }, [canSeeEveryone, leadsTeam])

  // Search is debounced, as enterprise's is. Keyed on the typed text alone:
  // `update` is a new function every render, so listing it would restart the
  // timer on every render rather than on every keystroke.
  useEffect(() => {
    if (qInput === filters.q) return
    const timer = window.setTimeout(() => update({ q: qInput }), 250)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qInput])

  // Back and Forward move the open session and the filters with the URL.
  useEffect(() => {
    const onPop = () => {
      const f = readFilters()
      setFilters(f)
      setQInput(f.q)
      setOpen(new URLSearchParams(window.location.search).get('session'))
      setImporting(new URLSearchParams(window.location.search).get('import') === '1')
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function update(change: Partial<Filters>) {
    const next = { ...filters, ...change }
    setFilters(next)
    window.history.replaceState({}, '', urlFor(next, open))
  }

  function openSession(id: string) {
    setOpen(id)
    window.history.pushState({}, '', urlFor(filters, id))
  }

  const closeSession = useCallback(() => {
    setOpen(null)
    window.history.replaceState({}, '', urlFor(filters, null))
  }, [filters])

  function openImport() {
    setImporting(true)
    window.history.pushState({}, '', urlFor(filters, open, true))
  }

  const closeImport = useCallback(() => {
    setImporting(false)
    window.history.replaceState({}, '', urlFor(filters, open))
    // A new object, so the list effect runs again and shows what was just imported.
    setFilters((f) => ({ ...f }))
  }, [filters, open])

  return (
    <div className={cn('flex flex-col gap-4', loading && rows ? 'opacity-60' : '')}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-heading text-[19px] font-semibold">Sessions</h2>
        <Button variant="outline" size="sm" className="ml-auto" onClick={openImport}>
          Import transcripts from your machine
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <WindowPicker value={filters} onChange={update} />
        <Input
          className="ml-auto w-[260px]"
          placeholder="search titles and prompts"
          value={qInput}
          onChange={(e) => setQInput(e.target.value)}
        />
        {canSeeEveryone && teamList.length ? (
          <Select
            className="w-[180px]"
            aria-label="Team"
            value={filters.team}
            onChange={(e) => update({ team: e.target.value })}
          >
            <option value="">All teams</option>
            {teamList.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
            <option value={NO_TEAM}>No team</option>
          </Select>
        ) : null}
        {canSeeEveryone || leadsTeam ? (
          <Select className="w-[220px]" value={filters.user} onChange={(e) => update({ user: e.target.value })}>
            <option value="">{canSeeEveryone ? 'Everyone' : 'Everyone on my team'}</option>
            <option value="me">Me</option>
            {people
              .filter((p) => p.id !== me?.user.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || p.email}
                </option>
              ))}
          </Select>
        ) : null}
      </div>

      {filters.artifact ? (
        <div className="flex items-center gap-2 text-[13px]">
          {/* Enterprise's filter chip for a drill-in. */}
          <span className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-tint-success px-2.5 py-0.5 text-[12px] text-primary">
            <span className="text-muted-fg">{filters.subtree ? 'Worked on (incl. sub-items)' : 'Worked on'}</span>
            <span className="font-semibold">{filters.artifactLabel || filters.artifact}</span>
            <button
              type="button"
              className="ml-0.5 text-muted-fg hover:text-primary"
              aria-label="Clear"
              title="Clear"
              onClick={() => update({ artifact: '', artifactLabel: '', subtree: false, linked: false })}
            >
              ×
            </button>
          </span>
        </div>
      ) : null}

      {welcomeGateway ? (
        <Alert tone="info">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex max-w-[760px] flex-col gap-1">
              <span className="font-semibold">Gateway capture is ready</span>
              <span>
                Sessions sent through your gateway will appear here once captured, and you can benchmark them across
                models anytime under <span className="font-medium">Benchmarks</span>. You can also import existing local
                transcripts anytime using the button above.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setWelcomeGateway(false)}
              className="text-[12px] font-medium text-muted-fg hover:text-fg"
            >
              Dismiss
            </button>
          </div>
        </Alert>
      ) : null}

      {error ? <Alert>{error.message}</Alert> : null}
      {!rows ? (
        error ? null : (
          <div className="text-sm text-muted-fg">Loading…</div>
        )
      ) : (
        <SessionTable
          rows={rows}
          me={me?.user.email ?? null}
          artifactFiltered={Boolean(filters.artifact)}
          onOpen={openSession}
        />
      )}
      {rows && filters.artifact && hidden && hidden.sessions > 0 && !cursor ? (
        <p className="text-[13px] text-muted-fg">
          {hidden.costUsd > 0
            ? `And ${hidden.sessions} other ${hidden.sessions === 1 ? 'session' : 'sessions'} you can't open, which spent ${usd(hidden.costUsd)} on ${filters.artifactLabel || 'it'}.`
            : `And ${hidden.sessions} other linked ${hidden.sessions === 1 ? 'session' : 'sessions'} you can't open.`}
        </p>
      ) : null}
      {rows && cursor ? (
        <div>
          <Button variant="outline" size="sm" onClick={more} disabled={loading}>
            Load more
          </Button>
        </div>
      ) : null}

      {open ? <Drawer id={open} onClose={closeSession} /> : null}
      {importing ? (
        <Dialog title="Import session transcripts from your machine" onClose={closeImport}>
          <ImportSessions />
        </Dialog>
      ) : null}
    </div>
  )
}

function SessionTable({
  rows,
  me,
  artifactFiltered,
  onOpen,
}: {
  rows: SessionListItem[]
  me: string | null
  artifactFiltered: boolean
  onOpen: (id: string) => void
}) {
  if (!rows.length) return <p className="py-6 text-center text-sm italic text-muted-fg">No sessions match.</p>
  const th = 'border-b border-border px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
  const td = 'border-b border-border px-2.5 py-2.5 align-middle'
  return (
    <table className="w-full border-collapse text-[13.5px]">
      <thead>
        <tr>
          <th className={cn(th, 'text-left')}>Session</th>
          <th className={cn(th, 'text-left')}>Owner</th>
          <th className={cn(th, 'text-left')}>Date</th>
          <th className={cn(th, 'text-right')}>{artifactFiltered ? 'Attributed / Total' : 'Cost'}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((s) => {
          const total = s.costUsd ?? 0
          const showSplit = artifactFiltered && s.artifactCostUsd !== undefined
          return (
            <tr key={s.id} className="cursor-pointer hover:bg-muted" onClick={() => onOpen(s.id)}>
              <td className={td}>
                <span className="flex max-w-[460px] items-center gap-2">
                  <span className="truncate" title={s.firstPrompt ?? s.title ?? ''}>
                    {clipLine(s.title, 200) || <span className="italic text-muted-fg">(untitled)</span>}
                  </span>
                  {s.synthetic ? <Badge title="Not developer work, as its client declared">{s.synthetic}</Badge> : null}
                </span>
              </td>
              <td className={td} title={s.owner?.email ?? ''}>
                {!s.owner ? '—' : s.owner.email === me ? '(you)' : s.owner.name || s.owner.email}
              </td>
              <td className={cn(td, 'font-mono text-[12px]')}>{s.startedAt ? s.startedAt.slice(0, 10) : '—'}</td>
              <td className={cn(td, 'text-right font-mono text-[12px]')}>
                {showSplit ? (
                  s.artifactCostUsd != null ? (
                    <>
                      <span className="font-semibold">{usd(s.artifactCostUsd)}</span>
                      {Math.abs(total - s.artifactCostUsd) >= 0.005 ? (
                        <span className="ml-1.5 font-sans text-[11.5px] text-muted-fg">of {usd(total)}</span>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span className="font-sans italic text-muted-fg">No spend</span>
                      {total > 0 ? (
                        <span className="ml-1.5 font-sans text-[11.5px] text-muted-fg">· {usd(total)} total</span>
                      ) : null}
                    </>
                  )
                ) : (
                  usd(total)
                )}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

/**
 * The drawer's frame. Its contents belong to `renderSession`, which writes and
 * wires them directly; React renders the frame once and stays out of it.
 */
function Drawer({ id, onClose }: { id: string; onClose: () => void }) {
  const drawerRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [detail, setDetail] = useState<SessionDetail | null>(null)
  const [missing, setMissing] = useState(false)

  useEffect(() => {
    let live = true
    setDetail(null)
    setMissing(false)
    sessions
      .get(id)
      .then((d) => live && setDetail(d))
      .catch(() => live && setMissing(true))
    return () => {
      live = false
    }
  }, [id])

  useEffect(() => {
    if (!detail || !drawerRef.current || !bodyRef.current) return
    return renderSession({
      drawer: drawerRef.current,
      body: bodyRef.current,
      detail,
      loadFiles: () => sessions.files(id).then((res) => res.edits),
      onClose,
    })
  }, [detail, id, onClose])

  return (
    <div className="tl-sx">
      <div className="overlay on" onClick={onClose} />
      <div className="drawer on" ref={drawerRef}>
        <div className="drawer-inner">
          {!detail ? (
            <div className="drawer-head">
              <div className="drawer-head-top">
                <h2>{missing ? 'No such session' : 'Loading…'}</h2>
                <button className="x" type="button" onClick={onClose}>
                  close
                </button>
              </div>
            </div>
          ) : null}
          <div ref={bodyRef} />
        </div>
      </div>
    </div>
  )
}
