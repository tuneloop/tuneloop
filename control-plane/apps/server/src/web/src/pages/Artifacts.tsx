/**
 * Artifacts: the pull requests and Jira tickets sessions worked on, and what
 * each cost (docs/artifacts.md §8). The cost per merged PR and per closed
 * ticket (`/api/artifacts/summary`) is for a metrics view of its own, not this.
 *
 * tuneloop-enterprise's Artifacts tab (apps/server/src/client/artifacts.ts,
 * its PRs and Tickets sub-tabs) in this app's React, with the Tickets view's
 * logic in `lib/ticket-table.ts` and the PRs view's in `lib/pr-table.ts`.
 * Search and sort are the client's, as there.
 *
 * The window is on when each artifact was completed (a PR merged, a ticket
 * closed). The last 14 days by default; All lists open ones too.
 *
 * Whose artifacts the server decides (docs/metrics.md §3): owners and admins
 * pick a team, or see the organization's; a team lead sees their team's, a
 * member their own. Under a team or a member's own, each row is still at its
 * whole cost, with that scope's share in a column beside it.
 *
 * The URL carries the view, the window, the search and the sort, as
 * enterprise's does, replacing the history entry as they change.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  ApiError,
  artifacts as artifactsApi,
  NO_TEAM,
  teams as teamsApi,
  type ArtifactKind,
  type ArtifactRow,
  type MetricScope,
  type Team,
} from '@/lib/api'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { WindowPicker } from '@/components/WindowPicker'
import {
  complexityBucket,
  COMPLEXITY_LABELS,
  defaultDir,
  PR_COLS,
  prMatches,
  prSort,
  withShareColumn,
} from '@/lib/pr-table'
import {
  defaultCollapsed,
  issueTypeLabel,
  ticketCostText,
  ticketDescendantCount,
  ticketFilterKeepingAncestors,
  ticketFilterMeasured,
  ticketPointsText,
  ticketStatusBadge,
  ticketTitleIsPlaceholder,
  ticketTitleText,
  ticketTree,
  TICKET_COLS,
  visibleTicketEntries,
  type TicketRow,
} from '@/lib/ticket-table'
import { readWin, windowRange, type TimeWindow, type Win } from '@/lib/time-window'
import { navigate } from '@/router'
import { Button } from '@/components/ui/button'
import { isAdmin } from '@/lib/roles'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'

const KINDS: ReadonlyArray<{ value: ArtifactKind; label: string }> = [
  { value: 'pr', label: 'Pull requests' },
  { value: 'ticket', label: 'Tickets' },
]
/** The last 14 days: what was merged or closed lately. All lists open ones too. */
const DEFAULT_WIN: Win = '14'
/** Roots and their children open; a story's subtasks start folded (enterprise's `TICKET_EXPAND_THROUGH`). */
const TICKET_EXPAND_THROUGH = 1

interface View extends TimeWindow {
  kind: ArtifactKind
  /** An owner's or admin's team: an id, `NO_TEAM`, or empty for every team. */
  team: string
  q: string
  sort: string
  dir: 'asc' | 'desc'
}

function readView(): View {
  const p = new URLSearchParams(window.location.search)
  return {
    kind: p.get('kind') === 'ticket' ? 'ticket' : 'pr',
    team: p.get('team') ?? '',
    win: readWin(p.get('win'), Boolean(p.get('from') || p.get('to')), DEFAULT_WIN),
    from: p.get('from') ?? '',
    to: p.get('to') ?? '',
    q: p.get('q') ?? '',
    sort: p.get('sort') || 'created',
    dir: p.get('dir') === 'asc' ? 'asc' : 'desc',
  }
}

/** The URL for a view, dropping what is default or empty. */
function urlFor(v: View): string {
  const p = new URLSearchParams()
  if (v.kind !== 'pr') p.set('kind', v.kind)
  if (v.team) p.set('team', v.team)
  if (v.win !== DEFAULT_WIN && v.win !== 'custom') p.set('win', v.win)
  if (v.win === 'custom') {
    if (v.from) p.set('from', v.from)
    if (v.to) p.set('to', v.to)
  }
  if (v.q) p.set('q', v.q)
  if (v.sort !== 'created') p.set('sort', v.sort)
  if (v.dir === 'asc') p.set('dir', 'asc')
  const qs = p.toString()
  return window.location.pathname + (qs ? `?${qs}` : '')
}

function dayOf(s: string | null | undefined): string {
  return s ? s.slice(0, 10) : '—'
}

/** "Sessions →": the Sessions page, filtered to the sessions with work charged to this artifact, over all time. */
function drillIn(id: string, label: string, subtree: boolean) {
  const p = new URLSearchParams({ win: 'all', artifact: id, artifactLabel: label })
  if (subtree) p.set('subtree', '1')
  navigate(`/sessions?${p}`)
}

/** Enterprise's ticket badge classes, as this app's badge tones. */
function badgeTone(cls: string): 'primary' | 'warn' | 'muted' {
  return cls === 'b-success' ? 'primary' : cls === 'b-partial' ? 'warn' : 'muted'
}

const PR_STATUS: Record<string, { label: string; tone: 'primary' | 'muted' }> = {
  open: { label: 'Open', tone: 'muted' },
  merged: { label: 'Merged', tone: 'primary' },
  closed: { label: 'Closed', tone: 'muted' },
}

const th = 'border-b border-border px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
const td = 'border-b border-border px-2.5 py-2.5 align-middle'
const num = 'text-right font-mono text-[12px]'

/** Whose share the share column is, for the scope the server applied; null when the list isn't scoped. */
function shareLabel(scope: MetricScope | null): string | null {
  if (!scope) return null
  if (scope.team) return "Team's share"
  if (scope.userId) return 'Your share'
  return null
}

export function Artifacts() {
  const { me } = useSession()
  const admin = isAdmin(me?.user.role)
  const [view, setView] = useState<View>(readView)
  const [rows, setRows] = useState<ArtifactRow[] | null>(null)
  // What the server scoped the list to, which decides the share column.
  const [scope, setScope] = useState<MetricScope | null>(null)
  // An owner's or admin's team picker.
  const [teams, setTeams] = useState<Team[]>([])
  // Whether the organization's GitHub App is installed: without it the PRs view is empty, and says why.
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)

  // The rows, for this view's kind and window. Search and sort are the
  // client's, so they don't refetch.
  const { kind, win, from, to, team } = view
  useEffect(() => {
    let live = true
    setLoading(true)
    setError(null)
    const range = windowRange({ win, from, to })
    artifactsApi
      .list(kind, range, team || undefined)
      .then((list) => {
        if (!live) return
        setRows(list.artifacts)
        setScope(list.scope)
        setGithubConnected(list.githubConnected)
      })
      .catch((err: unknown) => live && setError(err instanceof ApiError ? err : new ApiError(0, String(err))))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [kind, win, from, to, team])

  useEffect(() => {
    if (!admin) return
    teamsApi
      .list()
      .then((res) => setTeams(res.teams))
      .catch(() => setTeams([]))
  }, [admin])

  function update(change: Partial<View>) {
    const next = { ...view, ...change }
    setView(next)
    window.history.replaceState({}, '', urlFor(next))
  }

  // Search filters the rows already here, as it is typed.
  const search = (q: string) => update({ q })

  function switchKind(next: ArtifactKind) {
    if (next === view.kind) return
    // Each view starts with a fresh search and sort, as enterprise's sub-tabs do.
    setRows(null)
    update({ kind: next, q: '', sort: 'created', dir: 'desc' })
  }

  function sortBy(col: string) {
    if (view.sort === col) update({ dir: view.dir === 'asc' ? 'desc' : 'asc' })
    else update({ sort: col, dir: defaultDir(col) })
  }

  const windowed = view.win !== 'all'
  const share = shareLabel(scope)

  return (
    <div className={cn('flex flex-col gap-4', loading && rows ? 'opacity-60' : '')}>
      <h2 className="font-heading text-[19px] font-semibold">Artifacts</h2>
      <div className="flex flex-wrap items-center gap-2">
        <Seg options={KINDS} value={view.kind} onChange={switchKind} />
        <span className="w-2" />
        <WindowPicker value={view} onChange={update} />
        {admin && teams.length ? (
          <Select
            className="ml-auto w-[200px]"
            aria-label="Team"
            value={view.team}
            onChange={(e) => update({ team: e.target.value })}
          >
            <option value="">All teams</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
            <option value={NO_TEAM}>No team</option>
          </Select>
        ) : null}
      </div>
      {!admin && share ? (
        <p className="text-[13px] text-muted-fg">
          {scope?.team
            ? `The pull requests and tickets ${me?.user.team ? `${me.user.team.name}'s` : "your team's"} sessions worked on. Cost is what each one cost in all; Team's share is what your team spent on it.`
            : 'The pull requests and tickets your sessions worked on. Cost is what each one cost in all; Your share is what your sessions spent on it.'}
        </p>
      ) : null}

      {error ? <Alert>{error.message}</Alert> : null}
      {!rows ? (
        error ? null : (
          <div className="text-sm text-muted-fg">Loading…</div>
        )
      ) : (
        <>
          {windowed && rows.length ? (
            <p className="text-[13px] text-muted-fg">
              {view.kind === 'pr'
                ? 'Listing the pull requests merged in this window. Choose All to see open ones too.'
                : 'Listing the tickets closed in this window. Choose All to see open ones too.'}
            </p>
          ) : null}
          {view.kind === 'pr' ? (
            <PrTable
              rows={rows}
              q={view.q}
              onSearch={search}
              sort={view.sort}
              dir={view.dir}
              onSort={sortBy}
              windowed={windowed}
              githubConnected={githubConnected}
              canConnect={admin}
              share={share}
            />
          ) : (
            <TicketTable
              rows={rows}
              q={view.q}
              onSearch={search}
              sort={view.sort}
              dir={view.dir}
              onSort={sortBy}
              windowed={windowed}
              share={share}
            />
          )}
        </>
      )}
    </div>
  )
}

/** The cost cell: a figure, or "not measured" with why, and a mark when part of it is estimated. */
function CostCell({ row, unmeasuredTip }: { row: ArtifactRow | TicketRow; unmeasuredTip: string }) {
  if (!row.costMeasured) {
    return (
      <span className="italic text-muted-fg" title={unmeasuredTip}>
        {ticketCostText(row)}
      </span>
    )
  }
  return (
    <>
      {ticketCostText(row)}
      {'costEstimated' in row && row.costEstimated ? (
        <span className="ml-1 text-muted-fg" title="Includes imported sessions, whose cost is estimated">
          est.
        </span>
      ) : null}
    </>
  )
}

/** The share cell: the team's or member's part of the cost, or "none" when none of their spend is on the row. */
function ShareCell({ row, label }: { row: ArtifactRow | TicketRow; label: string }) {
  if (!row.shareMeasured) {
    const whose = label === "Team's share" ? "the team's sessions" : 'your sessions'
    return (
      <span className="italic text-muted-fg" title={`None of ${whose}' work was charged here.`}>
        none
      </span>
    )
  }
  return <>{'$' + (Number(row.shareUsd) || 0).toFixed(2)}</>
}

function SortHeader({
  cols,
  sort,
  dir,
  onSort,
}: {
  cols: Array<[string, string, number]>
  sort: string
  dir: 'asc' | 'desc'
  onSort: (col: string) => void
}) {
  return (
    <tr>
      {cols.map(([key, label, numeric]) => (
        <th
          key={key}
          className={cn(th, 'cursor-pointer select-none hover:text-fg', numeric ? 'text-right' : 'text-left')}
          onClick={() => onSort(key)}
        >
          {label}
          {key === sort ? (dir === 'asc' ? ' ▴' : ' ▾') : ''}
        </th>
      ))}
      <th className={th} />
    </tr>
  )
}

interface TableProps {
  rows: ArtifactRow[]
  q: string
  onSearch: (q: string) => void
  sort: string
  dir: 'asc' | 'desc'
  onSort: (col: string) => void
  windowed: boolean
  /** The share column's header, when the list is scoped; null hides it. */
  share: string | null
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-sm italic text-muted-fg">{children}</p>
}

function SessionsButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="whitespace-nowrap rounded-control border border-border bg-surface px-2.5 py-1 text-[12px] text-fg transition-colors hover:border-primary hover:text-primary"
    >
      Sessions →
    </button>
  )
}

// ---- Pull requests ------------------------------------------------------------

function PrTable({
  rows,
  q,
  onSearch,
  sort,
  dir,
  onSort,
  windowed,
  githubConnected,
  canConnect,
  share,
}: TableProps & { githubConnected: boolean | null; canConnect: boolean }) {
  const shown = useMemo(
    () =>
      prSort(
        rows.filter((r) => prMatches(r, q)),
        sort,
        dir,
      ),
    [rows, q, sort, dir],
  )
  if (!rows.length && githubConnected === false) {
    // Pull requests come from GitHub: without the App there are none to show, however many sessions made them.
    return canConnect ? (
      <div className="flex flex-col items-center gap-3 py-6 text-center text-sm text-muted-fg">
        <p>
          Connect GitHub in Settings to see the pull requests your sessions opened, merged and reviewed, and what each
          one cost.
        </p>
        <Button variant="outline" size="sm" onClick={() => navigate('/settings')}>
          Connect GitHub
        </Button>
      </div>
    ) : (
      <Empty>Pull requests show here once an owner or admin connects GitHub in Settings.</Empty>
    )
  }
  if (!rows.length) {
    return (
      <Empty>
        {windowed
          ? 'No pull requests merged in this window.'
          : "No PRs linked yet. A PR appears here once it's linked to a session — from the transcript (gh pr create / merge) or by matching code you pushed yourself."}
      </Empty>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <Input
        type="search"
        className="w-[340px]"
        placeholder="Search PRs by title or #number…"
        value={q}
        onChange={(e) => onSearch(e.target.value)}
      />
      <table className="w-full border-collapse text-[13.5px]">
        <thead>
          <SortHeader cols={withShareColumn(PR_COLS, share)} sort={sort} dir={dir} onSort={onSort} />
        </thead>
        <tbody>
          {shown.map((r) => {
            const label = (r.repo ? `${r.repo} ` : '') + `#${r.ident ?? ''}`
            const bucket = complexityBucket(r.complexity)
            const status = PR_STATUS[r.status ?? '']
            return (
              <tr key={r.id} className="hover:bg-muted">
                <td className={td}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {r.externalId ? (
                      <a
                        href={r.externalId}
                        target="_blank"
                        rel="noopener"
                        className="font-semibold text-primary hover:underline"
                      >
                        {label}
                      </a>
                    ) : (
                      <span className="font-semibold">{label}</span>
                    )}
                    {bucket ? (
                      <Badge title={`${Number(r.complexity)} lines changed`}>{COMPLEXITY_LABELS[bucket]}</Badge>
                    ) : null}
                  </div>
                  {r.title ? <div className="mt-0.5 max-w-[520px] truncate text-muted-fg">{r.title}</div> : null}
                </td>
                <td className={td}>{status ? <Badge tone={status.tone}>{status.label}</Badge> : r.status || '—'}</td>
                <td className={cn(td, num)}>{r.sessions}</td>
                <td className={cn(td, num)}>
                  <CostCell
                    row={r}
                    unmeasuredTip="No session's work was charged to this pull request, so its cost was never measured. This is not $0."
                  />
                </td>
                {share ? (
                  <td className={cn(td, num)}>
                    <ShareCell row={r} label={share} />
                  </td>
                ) : null}
                <td className={cn(td, num)}>{dayOf(r.createdAt)}</td>
                <td className={cn(td, num)}>{dayOf(r.completedAt)}</td>
                <td className={cn(td, 'text-right')}>
                  {/* By id, not the number as text: `#1` would also match #10 and #101. */}
                  <SessionsButton onClick={() => drillIn(r.id, label, false)} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {shown.length ? null : <Empty>No PRs match your search.</Empty>}
    </div>
  )
}

// ---- Tickets ------------------------------------------------------------------

/** Fixed widths for every column but the ticket's, sized to their widest content (enterprise's `TICKET_COL_W`). */
const TICKET_COL_W: Record<string, string> = {
  status: '108px',
  sessions: '96px',
  cost: '116px',
  share: '116px',
  points: '84px',
  created: '112px',
}

function TicketTable({ rows, q, onSearch, sort, dir, onSort, windowed, share }: TableProps) {
  const cols = withShareColumn(TICKET_COLS, share)
  // Which rows are folded, by id: the default fold until the user changes
  // one, then theirs, kept through sorts and searches. A new load resets it.
  const [collapsed, setCollapsed] = useState<Record<string, boolean> | null>(null)
  // Tickets named by a session and never charged: hidden by default, so the
  // table answers where the money went.
  const [showUnmeasured, setShowUnmeasured] = useState(false)
  const [loaded, setLoaded] = useState(rows)
  if (loaded !== rows) {
    setLoaded(rows)
    setCollapsed(null)
    setShowUnmeasured(false)
  }

  // Unmeasured rows leave first, so the search and its ancestors run over the
  // population the reader chose: a search must not bring back hidden rows.
  const split = useMemo(() => ticketFilterMeasured(rows), [rows])
  const entries = useMemo(() => {
    const pool = showUnmeasured ? rows : split.kept
    return ticketTree(ticketFilterKeepingAncestors(pool, q), sort, dir)
  }, [rows, split, showUnmeasured, q, sort, dir])
  // Subtree sizes off the whole tree, before folding: a folded row's "+N"
  // counts what it hides.
  const kids = useMemo(() => ticketDescendantCount(entries), [entries])
  const folds = collapsed ?? defaultCollapsed(entries, TICKET_EXPAND_THROUGH)
  // A search reaches past the folds, which come back when it is cleared.
  const visible = q.trim() ? entries : visibleTicketEntries(entries, folds)

  if (!rows.length) {
    return (
      <Empty>
        {windowed
          ? 'No tickets closed in this window.'
          : "No tickets linked yet. A ticket appears here once a session's commit message or pull request names its key. Connect Jira in Settings to give tickets their titles, statuses and story points."}
      </Empty>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <Input
        type="search"
        className="w-[340px]"
        placeholder="Search tickets by key or title…"
        value={q}
        onChange={(e) => onSearch(e.target.value)}
      />
      {split.hidden ? (
        <label
          className="flex w-fit cursor-pointer items-center gap-1.5 text-[12px] text-muted-fg"
          title="Tickets a session named, in a commit message or a pull request, with no session's work charged to them, so they carry no cost. Hidden by default so the table shows where the money went."
        >
          <input type="checkbox" checked={showUnmeasured} onChange={(e) => setShowUnmeasured(e.target.checked)} />
          Show {split.hidden} unmeasured {split.hidden === 1 ? 'ticket' : 'tickets'}
        </label>
      ) : null}
      <table className="w-full table-fixed border-collapse text-[13.5px]">
        <colgroup>
          {cols.map(([key]) => (
            <col key={key} style={TICKET_COL_W[key] ? { width: TICKET_COL_W[key] } : undefined} />
          ))}
          <col style={{ width: '112px' }} />
        </colgroup>
        <thead>
          <SortHeader cols={cols} sort={sort} dir={dir} onSort={onSort} />
        </thead>
        <tbody>
          {visible.map(({ node: r, depth }) => {
            const key = r.ident || r.id
            const n = kids[r.id] || 0
            const isCollapsed = !!folds[r.id]
            const type = issueTypeLabel(r)
            const st = ticketStatusBadge(r.status)
            return (
              <tr key={r.id} className="hover:bg-muted">
                <td className={cn(td, 'whitespace-nowrap')}>
                  <div className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: depth * 22 }}>
                    {n ? (
                      <button
                        type="button"
                        className="w-4 flex-none text-muted-fg hover:text-fg"
                        aria-expanded={!isCollapsed}
                        title={isCollapsed ? 'Expand' : 'Collapse'}
                        onClick={() => setCollapsed({ ...folds, [r.id]: !isCollapsed })}
                      >
                        {isCollapsed ? '▸' : '▾'}
                      </button>
                    ) : (
                      <span className="w-4 flex-none" />
                    )}
                    {r.externalId ? (
                      <a
                        href={r.externalId}
                        target="_blank"
                        rel="noopener"
                        className="flex-none font-semibold text-primary hover:underline"
                      >
                        {key}
                      </a>
                    ) : (
                      <span className="flex-none font-semibold">{key}</span>
                    )}
                    <span
                      className={cn('min-w-0 truncate', ticketTitleIsPlaceholder(r) ? 'italic text-muted-fg' : '')}
                      title={r.title ?? undefined}
                    >
                      {ticketTitleText(r)}
                    </span>
                    {type ? <Badge className="uppercase tracking-[0.04em]">{type}</Badge> : null}
                    {isCollapsed ? (
                      <span
                        className="flex-none text-[11px] text-muted-fg"
                        title={`${n} nested ${n === 1 ? 'ticket' : 'tickets'} hidden`}
                      >
                        +{n}
                      </span>
                    ) : null}
                  </div>
                </td>
                <td className={td}>
                  <Badge tone={badgeTone(st.cls)}>{st.label}</Badge>
                </td>
                <td className={cn(td, num)}>{r.sessions}</td>
                <td className={cn(td, num)}>
                  <CostCell
                    row={r}
                    unmeasuredTip={
                      n
                        ? "No session's work was charged to this ticket or anything under it, so its cost was never measured. This is not $0."
                        : "No session's work was charged to this ticket, so its cost was never measured. This is not $0."
                    }
                  />
                </td>
                {share ? (
                  <td className={cn(td, num)}>
                    <ShareCell row={r} label={share} />
                  </td>
                ) : null}
                <td className={cn(td, num)}>
                  {r.storyPoints == null ? (
                    <span
                      className="text-muted-fg"
                      title="No story-point estimate on this issue in Jira. This is not 0 points."
                    >
                      {ticketPointsText(r)}
                    </span>
                  ) : (
                    ticketPointsText(r)
                  )}
                </td>
                <td className={cn(td, num)}>{dayOf(r.createdAt)}</td>
                <td className={cn(td, 'text-right')}>
                  {/* Always the subtree, so the drill-in matches the Sessions and Cost cells beside it. */}
                  <SessionsButton onClick={() => drillIn(r.id, key, true)} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {entries.length ? null : q.trim() ? (
        <Empty>No tickets match your search.</Empty>
      ) : (
        <Empty>
          No ticket has any session&apos;s work charged to it yet. Tick the box above to see the {split.hidden}{' '}
          unmeasured {split.hidden === 1 ? 'one' : 'ones'}.
        </Empty>
      )}
    </div>
  )
}
