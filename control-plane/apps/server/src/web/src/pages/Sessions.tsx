/**
 * Sessions: the list, and a drawer with one session's transcript.
 *
 * tuneloop-enterprise's Sessions tab, with what this app has data for. The
 * list's columns are its Session, Owner, Date and Cost (Outcomes, Complexity
 * and Work type need the analysis this app does not run yet), and its filters
 * are the time window, a search of the title and the first prompt, and --
 * for owners and admins, who see everyone's -- a person. A member sees only
 * their own sessions; the server decides that, not this page.
 *
 * Sessions that aren't developer work (a replay's own, the mining model's:
 * docs/synthetic-traffic.md) are left out unless "Synthetic" is ticked, and
 * then each carries its reason.
 *
 * The drawer's contents are `sessions/drawer.ts`, a port of enterprise's,
 * which this page mounts into the frame it renders.
 *
 * The URL carries the filters and the open session, as enterprise's does:
 * changing a filter replaces the history entry, opening a session pushes one,
 * so Back closes the drawer.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ApiError,
  members as membersApi,
  sessions,
  type Member,
  type SessionCursor,
  type SessionDetail,
  type SessionListItem,
  type SessionQuery,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'
import { renderSession } from '@/sessions/drawer'
import '@/sessions/sessions.css'

type Win = '7' | '14' | '30' | '90' | 'all' | 'custom'
const WINDOWS: ReadonlyArray<{ value: Win; label: string }> = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'All' },
  { value: 'custom', label: 'Custom' },
]
const DEFAULT_WIN: Win = '30'
const DAY_MS = 24 * 60 * 60 * 1000

interface Filters {
  win: Win
  /** A custom window's days, `yyyy-mm-dd`, local time. */
  from: string
  to: string
  q: string
  /** `me`, a user id, or empty for everyone. */
  user: string
  /** Sessions that aren't developer work as well. */
  synthetic: boolean
}

function readFilters(): Filters {
  const p = new URLSearchParams(window.location.search)
  const win = (p.get('win') as Win) || (p.get('from') || p.get('to') ? 'custom' : DEFAULT_WIN)
  return {
    win: WINDOWS.some((w) => w.value === win) ? win : DEFAULT_WIN,
    from: p.get('from') ?? '',
    to: p.get('to') ?? '',
    q: p.get('q') ?? '',
    user: p.get('user') ?? '',
    synthetic: p.get('synthetic') === '1',
  }
}

/** The URL for these filters and an open session, dropping what is default or empty. */
function urlFor(f: Filters, session: string | null): string {
  const p = new URLSearchParams()
  if (f.win !== DEFAULT_WIN && f.win !== 'custom') p.set('win', f.win)
  if (f.win === 'custom') {
    if (f.from) p.set('from', f.from)
    if (f.to) p.set('to', f.to)
  }
  if (f.q) p.set('q', f.q)
  if (f.user) p.set('user', f.user)
  if (f.synthetic) p.set('synthetic', '1')
  if (session) p.set('session', session)
  const qs = p.toString()
  return window.location.pathname + (qs ? `?${qs}` : '')
}

/** The API's query: presets count back from now, a custom range is whole local days. */
function queryFor(f: Filters): SessionQuery {
  const q: SessionQuery = {
    q: f.q.trim() || undefined,
    user: f.user || undefined,
    synthetic: f.synthetic ? '1' : undefined,
  }
  if (f.win === 'custom') {
    if (f.from) q.from = new Date(`${f.from}T00:00:00`).toISOString()
    if (f.to) q.to = new Date(`${f.to}T23:59:59.999`).toISOString()
  } else if (f.win !== 'all') {
    const now = Date.now()
    q.from = new Date(now - Number(f.win) * DAY_MS).toISOString()
    q.to = new Date(now).toISOString()
  }
  return q
}

function clipLine(s: string | null | undefined, n: number): string {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

export function Sessions() {
  const { me } = useSession()
  const canSeeEveryone = me?.user.role === 'owner' || me?.user.role === 'admin'
  const [filters, setFilters] = useState<Filters>(readFilters)
  const [qInput, setQInput] = useState(filters.q)
  const [rows, setRows] = useState<SessionListItem[] | null>(null)
  const [cursor, setCursor] = useState<SessionCursor | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const [people, setPeople] = useState<Member[]>([])
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.search).get('session'))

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

  // Everyone in the organization, for the person filter. Only owners and
  // admins have one: a member's list is their own.
  useEffect(() => {
    if (!canSeeEveryone) return
    membersApi
      .list()
      .then((res) => setPeople(res.members.filter((m) => m.status === 'active')))
      .catch(() => setPeople([]))
  }, [canSeeEveryone])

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

  return (
    <div className={cn('flex flex-col gap-4', loading && rows ? 'opacity-60' : '')}>
      <h2 className="font-heading text-[19px] font-semibold">Sessions</h2>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Time</span>
        <Seg options={WINDOWS} value={filters.win} onChange={(win) => update({ win })} />
        {filters.win === 'custom' ? (
          <span className="flex items-center gap-1.5 text-[13px] text-muted-fg">
            <Input
              type="date"
              className="w-[150px]"
              value={filters.from}
              onChange={(e) => update({ from: e.target.value })}
            />
            →
            <Input
              type="date"
              className="w-[150px]"
              value={filters.to}
              onChange={(e) => update({ to: e.target.value })}
            />
          </span>
        ) : null}
        <Input
          className="ml-auto w-[260px]"
          placeholder="search titles and prompts"
          value={qInput}
          onChange={(e) => setQInput(e.target.value)}
        />
        {canSeeEveryone ? (
          <Select className="w-[220px]" value={filters.user} onChange={(e) => update({ user: e.target.value })}>
            <option value="">Everyone</option>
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
        <label
          className="flex items-center gap-1.5 text-[12.5px] text-muted-fg"
          title="Sessions that aren't developer work: replays, evals, the mining model's own calls"
        >
          <input
            type="checkbox"
            checked={filters.synthetic}
            onChange={(e) => update({ synthetic: e.target.checked })}
          />
          Synthetic
        </label>
      </div>

      {error ? <Alert>{error.message}</Alert> : null}
      {!rows ? (
        error ? null : (
          <div className="text-sm text-muted-fg">Loading…</div>
        )
      ) : (
        <SessionTable rows={rows} me={me?.user.email ?? null} onOpen={openSession} />
      )}
      {rows && cursor ? (
        <div>
          <Button variant="outline" size="sm" onClick={more} disabled={loading}>
            Load more
          </Button>
        </div>
      ) : null}

      {open ? <Drawer id={open} onClose={closeSession} /> : null}
    </div>
  )
}

function SessionTable({
  rows,
  me,
  onOpen,
}: {
  rows: SessionListItem[]
  me: string | null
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
          <th className={cn(th, 'text-right')}>Cost</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((s) => (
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
            <td className={cn(td, 'text-right font-mono text-[12px]')}>${(s.costUsd ?? 0).toFixed(2)}</td>
          </tr>
        ))}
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
