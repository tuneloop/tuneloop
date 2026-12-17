/**
 * Artifacts tab (docs/internal/artifacts.md §8, docs/internal/artifacts-ux.md):
 *
 * - Global scope bar (`WindowPicker` defaulting to `30d` + `Team` picker or
 *   read-only scope badge), decoupled from lifecycle `Status` so active open
 *   PRs and in-progress tickets appear alongside shipped items.
 * - Client-side `Status`, `Repository`, `Size`, `Type`, and `Search` filters
 *   synced to URL query params, with `pushState` + `popstate` support and an
 *   in-memory query cache for instant Back navigation.
 * - Scrollable `<Card>` tables with fixed `<colgroup>` widths, sticky headers,
 *   proportional spend bars, `XS`–`XL` size badges, two-line Ticket cells,
 *   Jira/Analysis status callouts, and reconciled `{n} →` session drill-ins.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  ApiError,
  artifacts as artifactsApi,
  NO_TEAM,
  teams as teamsApi,
  type ArtifactKind,
  type ArtifactListResponse,
  type ArtifactRow,
  type MetricScope,
  type Team,
} from '@/lib/api'
import { formatDateShort, usd } from '@/components/charts'
import { WindowPicker } from '@/components/WindowPicker'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import {
  complexityBucket,
  defaultDir,
  PR_COLS,
  prFilter,
  prSort,
  SIZE_LABELS,
  withShareColumn,
  type ComplexityBucket,
  type PrStatusFilter,
} from '@/lib/pr-table'
import {
  canonTicketType,
  defaultCollapsed,
  issueTypeLabel,
  ticketColumns,
  ticketCostText,
  ticketDescendantCount,
  ticketFilterKeepingAncestors,
  ticketFilterMeasured,
  ticketPointsText,
  ticketStatusBadge,
  ticketTitleIsPlaceholder,
  ticketTitleText,
  ticketTree,
  visibleTicketEntries,
  type TicketRow,
  type TicketStatusFilter,
} from '@/lib/ticket-table'
import { isAdmin } from '@/lib/roles'
import { readWin, windowRange, type TimeWindow, type Win } from '@/lib/time-window'
import { cn } from '@/lib/utils'
import { navigate } from '@/router'
import { useSession } from '@/session'

const KINDS: ReadonlyArray<{ value: ArtifactKind; label: string }> = [
  { value: 'pr', label: 'Pull requests' },
  { value: 'ticket', label: 'Tickets' },
]

const PR_STATUSES: ReadonlyArray<{ value: PrStatusFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'merged', label: 'Merged' },
  { value: 'closed', label: 'Closed' },
]

const TICKET_STATUSES: ReadonlyArray<{ value: TicketStatusFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'done', label: 'Done' },
  { value: 'wont_do', label: "Won't do" },
]

const SIZES: ReadonlyArray<{ value: ComplexityBucket; label: string }> = [
  { value: 'trivial', label: `${SIZE_LABELS.trivial} (1–10 lines)` },
  { value: 'small', label: `${SIZE_LABELS.small} (11–100)` },
  { value: 'medium', label: `${SIZE_LABELS.medium} (101–500)` },
  { value: 'large', label: `${SIZE_LABELS.large} (501–1.5k)` },
  { value: 'xl', label: `${SIZE_LABELS.xl} (1.5k+)` },
]

const DEFAULT_WIN: Win = '30'
const DEFAULT_SORT = 'recent'
const TICKET_EXPAND_THROUGH = 1

/** In-memory cache so Browser Back from `/sessions` and tab toggles render immediately. */
const LIST_CACHE = new Map<string, ArtifactListResponse>()

interface View extends TimeWindow {
  kind: ArtifactKind
  team: string
  prStatus: PrStatusFilter
  ticketStatus: TicketStatusFilter
  repos: string[]
  sizes: ComplexityBucket[]
  itypes: string[]
  unmeasured: boolean
  q: string
  sort: string
  dir: 'asc' | 'desc'
}

function readPrStatus(raw: string | null): PrStatusFilter {
  return PR_STATUSES.some((o) => o.value === raw) ? (raw as PrStatusFilter) : 'all'
}

function readTicketStatus(raw: string | null): TicketStatusFilter {
  return TICKET_STATUSES.some((o) => o.value === raw) ? (raw as TicketStatusFilter) : 'all'
}

function readView(): View {
  const p = new URLSearchParams(window.location.search)
  const kind: ArtifactKind = p.get('kind') === 'ticket' ? 'ticket' : 'pr'
  const statusRaw = p.get('status')
  const sort = p.get('sort') || DEFAULT_SORT
  return {
    kind,
    team: p.get('team') ?? '',
    win: readWin(p.get('win'), Boolean(p.get('from') || p.get('to')), DEFAULT_WIN),
    from: p.get('from') ?? '',
    to: p.get('to') ?? '',
    prStatus: kind === 'pr' ? readPrStatus(statusRaw) : 'all',
    ticketStatus: kind === 'ticket' ? readTicketStatus(statusRaw) : 'all',
    repos: (p.get('repo') ?? '').split(',').filter(Boolean),
    sizes: (p.get('size') ?? '').split(',').filter((s): s is ComplexityBucket => SIZES.some((o) => o.value === s)),
    itypes: (p.get('type') ?? '').split(',').filter(Boolean),
    unmeasured: p.get('unmeasured') === '1',
    q: p.get('q') ?? '',
    sort,
    dir: p.get('dir') === 'asc' ? 'asc' : p.get('dir') === 'desc' ? 'desc' : defaultDir(sort),
  }
}

function urlFor(v: View): string {
  const p = new URLSearchParams()
  if (v.kind !== 'pr') p.set('kind', v.kind)
  if (v.team) p.set('team', v.team)
  if (v.win !== DEFAULT_WIN && v.win !== 'custom') p.set('win', v.win)
  if (v.win === 'custom') {
    if (v.from) p.set('from', v.from)
    if (v.to) p.set('to', v.to)
  }
  const status = v.kind === 'pr' ? v.prStatus : v.ticketStatus
  if (status !== 'all') p.set('status', status)
  if (v.kind === 'pr' && v.repos.length) p.set('repo', v.repos.join(','))
  if (v.kind === 'pr' && v.sizes.length) p.set('size', v.sizes.join(','))
  if (v.kind === 'ticket' && v.itypes.length) p.set('type', v.itypes.join(','))
  if (v.kind === 'ticket' && v.unmeasured) p.set('unmeasured', '1')
  if (v.q) p.set('q', v.q)
  if (v.sort !== DEFAULT_SORT) p.set('sort', v.sort)
  if (v.dir !== defaultDir(v.sort)) p.set('dir', v.dir)
  const qs = p.toString()
  return window.location.pathname + (qs ? `?${qs}` : '')
}

/** Opens `/sessions` filtered to every non-synthetic session linked or charged to this artifact. */
function drillIn(id: string, label: string, subtree: boolean) {
  const p = new URLSearchParams({ win: 'all', artifact: id, artifactLabel: label, linked: '1' })
  if (subtree) p.set('subtree', '1')
  navigate(`/sessions?${p}`)
}

function badgeTone(cls: string): 'primary' | 'warn' | 'muted' {
  return cls === 'b-success' ? 'primary' : cls === 'b-partial' ? 'warn' : 'muted'
}

const PR_STATUS_BADGE: Record<string, { label: string; tone: 'primary' | 'warn' | 'muted' }> = {
  open: { label: 'Open', tone: 'warn' },
  merged: { label: 'Merged', tone: 'primary' },
  closed: { label: 'Closed', tone: 'muted' },
}

const th =
  'sticky top-0 z-10 border-b border-border bg-surface px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
const td = 'border-b border-border px-2.5 py-2.5 align-middle'
const num = 'text-right font-mono text-[12px]'

function shareLabel(scope: MetricScope | null): string | null {
  if (!scope) return null
  if (scope.team) return "Team's share"
  if (scope.userId) return 'Your share'
  return null
}

function colTooltip(colKey: string, share: string | null): string | undefined {
  if (colKey === 'cost') {
    return share
      ? 'Total session spend attributed to this item across the whole organization.'
      : 'Session spend attributed to this item across all linked sessions.'
  }
  if (colKey === 'share' && share) {
    return share === "Team's share"
      ? "Session spend attributed to this item from your selected team's sessions."
      : 'Session spend attributed to this item from your own sessions.'
  }
  return undefined
}

export function Artifacts() {
  const { me } = useSession()
  const admin = isAdmin(me?.user.role)
  const [view, setView] = useState<View>(readView)
  const [teams, setTeams] = useState<Team[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)

  const { kind, win, from, to, team } = view
  const cacheKey = useMemo(() => JSON.stringify({ kind, win, from, to, team }), [kind, win, from, to, team])
  const [data, setData] = useState<ArtifactListResponse | null>(() => LIST_CACHE.get(cacheKey) ?? null)

  useEffect(() => {
    const onPop = () => setView(readView())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    let live = true
    const cached = LIST_CACHE.get(cacheKey)
    if (cached) setData(cached)
    else setData(null)
    setLoading(true)
    setError(null)
    const range = windowRange({ win, from, to })
    artifactsApi
      .list(kind, range, team || undefined, true)
      .then((res) => {
        LIST_CACHE.set(cacheKey, res)
        if (!live) return
        setData(res)
      })
      .catch((err: unknown) => live && setError(err instanceof ApiError ? err : new ApiError(0, String(err))))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [cacheKey, kind, win, from, to, team])

  useEffect(() => {
    if (!admin) return
    teamsApi
      .list()
      .then((res) => setTeams(res.teams))
      .catch(() => setTeams([]))
  }, [admin])

  function update(change: Partial<View>, push = false) {
    const next = { ...view, ...change }
    setView(next)
    if (push) window.history.pushState({}, '', urlFor(next))
    else window.history.replaceState({}, '', urlFor(next))
  }

  function switchKind(next: ArtifactKind) {
    if (next === view.kind) return
    update(
      {
        kind: next,
        q: '',
        prStatus: 'all',
        ticketStatus: 'all',
        repos: [],
        sizes: [],
        itypes: [],
        unmeasured: false,
        sort: DEFAULT_SORT,
        dir: defaultDir(DEFAULT_SORT),
      },
      true,
    )
  }

  function sortBy(col: string) {
    if (view.sort === col) update({ dir: view.dir === 'asc' ? 'desc' : 'asc' })
    else update({ sort: col, dir: defaultDir(col) })
  }

  const rows = data?.artifacts ?? null
  const share = shareLabel(data?.scope ?? null)
  const windowed = view.win !== 'all'

  const repoOptions = useMemo(() => {
    if (!rows || view.kind !== 'pr') return []
    const counts = new Map<string, number>()
    for (const r of rows) {
      if (r.repo) counts.set(r.repo, (counts.get(r.repo) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([repo, count]) => ({ value: repo, label: `${repo} (${count})` }))
  }, [rows, view.kind])

  const itypeOptions = useMemo(() => {
    if (!rows || view.kind !== 'ticket') return []
    const pool = view.unmeasured ? rows : rows.filter((r) => r.costMeasured)
    const counts = new Map<string, { label: string; count: number }>()
    for (const r of pool) {
      const key = canonTicketType(r.issueType)
      if (!key) continue
      const existing = counts.get(key)
      if (existing) existing.count++
      else counts.set(key, { label: issueTypeLabel(r), count: 1 })
    }
    return [...counts.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .map(([key, v]) => ({ value: key, label: `${v.label} (${v.count})` }))
  }, [rows, view.kind, view.unmeasured])

  const ticketSplit = useMemo(
    () => (rows && view.kind === 'ticket' ? ticketFilterMeasured(rows) : { kept: [], hidden: 0 }),
    [rows, view.kind],
  )

  return (
    <div className={cn('flex flex-col gap-4', loading && data ? 'opacity-65 transition-opacity' : '')}>
      <div>
        <h2 className="font-heading text-[19px] font-semibold">Artifacts</h2>
        <p className="text-[13px] text-muted-fg">Pull requests and tickets linked to sessions, and what each cost.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <WindowPicker value={{ win, from, to }} onChange={(c) => update(c)} />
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
        ) : !admin ? (
          <div className="ml-auto">
            <Badge>{me?.user.team ? `Team: ${me.user.team.name}` : 'My activity'}</Badge>
          </div>
        ) : null}
      </div>

      <div className="relative z-20 flex flex-wrap items-center gap-2.5">
        <Seg options={KINDS} value={view.kind} tone="primary" onChange={switchKind} />
        {view.kind === 'pr' ? (
          <>
            <Seg options={PR_STATUSES} value={view.prStatus} onChange={(prStatus) => update({ prStatus })} />
            {repoOptions.length >= 2 ? (
              <MultiSelect
                className="w-[185px]"
                all="All repositories"
                noun="repos"
                options={repoOptions}
                value={view.repos}
                onChange={(repos) => update({ repos })}
              />
            ) : null}
            <MultiSelect
              className="w-[155px]"
              all="All sizes"
              noun="sizes"
              options={SIZES.map((o) => ({ value: o.value, label: o.label }))}
              value={view.sizes}
              onChange={(v) => update({ sizes: v as ComplexityBucket[] })}
            />
            <Input
              type="search"
              className="ml-auto w-[235px]"
              placeholder="Search by repo, title, or #number…"
              value={view.q}
              onChange={(e) => update({ q: e.target.value })}
            />
          </>
        ) : (
          <>
            <Seg
              options={TICKET_STATUSES}
              value={view.ticketStatus}
              onChange={(ticketStatus) => update({ ticketStatus })}
            />
            {itypeOptions.length >= 2 ? (
              <MultiSelect
                className="w-[155px]"
                all="All types"
                noun="types"
                options={itypeOptions}
                value={view.itypes}
                onChange={(itypes) => update({ itypes })}
              />
            ) : null}
            {ticketSplit.hidden > 0 ? (
              <label
                className="flex cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface px-2.5 py-1.5 text-[12.5px] text-muted-fg hover:text-fg"
                title="Tickets mentioned in commits or pull requests with no attributed session spend"
              >
                <input
                  type="checkbox"
                  checked={view.unmeasured}
                  onChange={(e) => update({ unmeasured: e.target.checked })}
                />
                Show {ticketSplit.hidden} mentioned-only {ticketSplit.hidden === 1 ? 'ticket' : 'tickets'}
              </label>
            ) : null}
            <Input
              type="search"
              className="ml-auto w-[235px]"
              placeholder="Search tickets by key or title…"
              value={view.q}
              onChange={(e) => update({ q: e.target.value })}
            />
          </>
        )}
      </div>

      {error ? <Alert>{error.message}</Alert> : null}

      {data ? (
        <StatusCallouts kind={view.kind} data={data} admin={admin} hiddenUnmeasured={ticketSplit.hidden} />
      ) : null}

      {!data ? (
        error ? null : (
          <TableSkeleton />
        )
      ) : view.kind === 'pr' ? (
        <PrTable
          rows={data.artifacts}
          totals={data.totals}
          view={view}
          onSort={sortBy}
          windowed={windowed}
          githubConnected={data.githubConnected}
          canConnect={admin}
          share={share}
        />
      ) : (
        <TicketTable
          key={cacheKey}
          rows={data.artifacts}
          totals={data.totals}
          view={view}
          split={ticketSplit}
          onSort={sortBy}
          windowed={windowed}
          jiraConnected={data.jiraConnected}
          share={share}
        />
      )}
    </div>
  )
}

function StatusCallouts({
  kind,
  data,
  admin,
  hiddenUnmeasured,
}: {
  kind: ArtifactKind
  data: ArtifactListResponse
  admin: boolean
  hiddenUnmeasured: number
}) {
  if (kind === 'pr' && !data.githubConnected && data.artifacts.length === 0) {
    return (
      <Alert tone="info">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {admin
              ? 'GitHub is not connected yet. Connect GitHub in Settings to see the pull requests your sessions opened, merged, and reviewed, and what each one cost.'
              : 'Pull requests appear here once an owner or admin connects GitHub in Settings.'}
          </span>
          {admin ? (
            <Button variant="outline" size="sm" onClick={() => navigate('/settings/integrations')}>
              Connect GitHub →
            </Button>
          ) : null}
        </div>
      </Alert>
    )
  }

  if (kind === 'ticket' && !data.jiraConnected) {
    return (
      <Alert tone="info">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {admin
              ? 'Jira is not connected yet. Connect Jira in Settings to load ticket titles, statuses, epic hierarchy, and story points.'
              : 'Ticket details appear here once an owner or admin connects Jira in Settings.'}
          </span>
          {admin ? (
            <Button variant="outline" size="sm" onClick={() => navigate('/settings/integrations')}>
              Connect Jira →
            </Button>
          ) : null}
        </div>
      </Alert>
    )
  }

  if (kind === 'ticket' && admin && !data.llmSessionsEnabled && hiddenUnmeasured > 0) {
    return (
      <Alert tone="info">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {hiddenUnmeasured} referenced {hiddenUnmeasured === 1 ? 'ticket has' : 'tickets have'} no direct
            pull-request spend. Enable session enrichment in Settings → Analysis to attribute sessions that worked on
            tickets directly.
          </span>
          <Button variant="outline" size="sm" onClick={() => navigate('/settings/analysis')}>
            Configure →
          </Button>
        </div>
      </Alert>
    )
  }

  return null
}

function TableSkeleton() {
  return (
    <Card>
      <CardHeader>
        <div className="h-5 w-40 animate-pulse rounded-control bg-muted/70" />
        <div className="mt-1 h-4 w-72 animate-pulse rounded-control bg-muted/50" />
      </CardHeader>
      <CardBody className="flex flex-col gap-2.5">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-11 animate-pulse rounded-control bg-muted/50" />
        ))}
      </CardBody>
    </Card>
  )
}

function CostCell({
  row,
  maxCost,
  unmeasuredTip,
}: {
  row: ArtifactRow | TicketRow
  maxCost: number
  unmeasuredTip: string
}) {
  if (!row.costMeasured) {
    return (
      <span className="font-sans italic text-muted-fg" title={unmeasuredTip}>
        {ticketCostText(row)}
      </span>
    )
  }
  const pctWidth = maxCost > 0 ? Math.min(100, Math.max(row.costUsd > 0 ? 3 : 0, (row.costUsd / maxCost) * 100)) : 0
  return (
    <div className="flex items-center justify-end gap-2">
      {pctWidth > 0 ? (
        <span className="hidden h-2 w-12 overflow-hidden rounded-xs bg-muted sm:inline-block">
          <span className="block h-full bg-primary/70" style={{ width: `${pctWidth.toFixed(0)}%` }} />
        </span>
      ) : null}
      <span className="font-semibold">{ticketCostText(row)}</span>
      {'costEstimated' in row && row.costEstimated ? (
        <span className="font-sans text-[11px] text-muted-fg" title="Includes imported sessions with estimated cost">
          est.
        </span>
      ) : null}
    </div>
  )
}

function ShareCell({ row, label }: { row: ArtifactRow | TicketRow; label: string }) {
  if (!row.shareMeasured) {
    const whose = label === "Team's share" ? 'your selected team' : 'you'
    return (
      <span className="text-muted-fg" title={`No session spend from ${whose} on this item.`}>
        —
      </span>
    )
  }
  return <>{usd(Number(row.shareUsd) || 0)}</>
}

function SessionsCell({ count, onClick }: { count: number; onClick: () => void }) {
  if (count <= 0) {
    return <span className="font-mono text-[12px] text-muted-fg">0</span>
  }
  return (
    <button
      type="button"
      onClick={onClick}
      className="whitespace-nowrap font-mono text-[12px] font-medium text-primary hover:underline"
    >
      {count} →
    </button>
  )
}

function SortHeader({
  cols,
  sort,
  dir,
  share,
  onSort,
}: {
  cols: Array<[string, string, number]>
  sort: string
  dir: 'asc' | 'desc'
  share: string | null
  onSort: (col: string) => void
}) {
  return (
    <tr>
      {cols.map(([key, label, numeric]) => {
        const active = key === sort
        const tip = colTooltip(key, share)
        return (
          <th
            key={key}
            aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            className={cn(th, numeric ? 'text-right' : 'text-left')}
          >
            <button
              type="button"
              onClick={() => onSort(key)}
              title={tip}
              className={cn(
                'inline-flex items-center gap-1 whitespace-nowrap uppercase tracking-[0.05em] transition-colors hover:text-fg',
                active ? 'text-fg' : 'text-muted-fg',
              )}
            >
              <span>{label}</span>
              {tip ? <span className="text-[10px] text-muted-fg/80">?</span> : null}
              {active ? <span>{dir === 'asc' ? '▴' : '▾'}</span> : null}
            </button>
          </th>
        )
      })}
    </tr>
  )
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-sm italic text-muted-fg">{children}</p>
}

// ---- Pull requests ------------------------------------------------------------

const PR_COL_W: Record<string, string> = {
  status: '96px',
  size: '72px',
  cost: '160px',
  share: '138px',
  created: '116px',
  merged: '116px',
  sessions: '90px',
}

function PrTable({
  rows,
  totals,
  view,
  onSort,
  windowed,
  githubConnected,
  canConnect,
  share,
}: {
  rows: ArtifactRow[]
  totals: { costUsd: number; shareUsd: number | null }
  view: View
  onSort: (col: string) => void
  windowed: boolean
  githubConnected: boolean
  canConnect: boolean
  share: string | null
}) {
  const cols = withShareColumn(PR_COLS, share)
  const isSubFiltered =
    view.prStatus !== 'all' || view.repos.length > 0 || view.sizes.length > 0 || Boolean(view.q.trim())

  const shown = useMemo(
    () =>
      prSort(
        prFilter(rows, {
          q: view.q,
          status: view.prStatus,
          repos: view.repos,
          sizes: view.sizes,
        }),
        view.sort,
        view.dir,
      ),
    [rows, view.q, view.prStatus, view.repos, view.sizes, view.sort, view.dir],
  )

  const summary = useMemo(() => {
    let merged = 0
    let open = 0
    let closed = 0
    let maxCost = 0.01
    let sumCost = 0
    let sumShare = 0
    for (const r of shown) {
      if (r.status === 'merged') merged++
      else if (r.status === 'open') open++
      else if (r.status === 'closed') closed++
      if (r.costMeasured) {
        maxCost = Math.max(maxCost, r.costUsd)
        sumCost += r.costUsd
      }
      if (r.shareMeasured && r.shareUsd != null) sumShare += r.shareUsd
    }
    const spend = isSubFiltered ? sumCost : totals.costUsd
    const shareSpend = share ? (isSubFiltered ? sumShare : (totals.shareUsd ?? 0)) : null
    const parts = [`${shown.length} ${shown.length === 1 ? 'pull request' : 'pull requests'}`]
    const breakdown: string[] = []
    if (merged) breakdown.push(`${merged} merged`)
    if (open) breakdown.push(`${open} open`)
    if (closed) breakdown.push(`${closed} closed`)
    if (breakdown.length > 1 || (breakdown.length === 1 && view.prStatus === 'all')) {
      parts.push(breakdown.join(' · '))
    }
    if (spend > 0 || shown.some((r) => r.costMeasured)) {
      parts.push(`${usd(spend)} total spend`)
    }
    if (shareSpend != null && share) {
      parts.push(`${usd(shareSpend)} ${share.toLowerCase()}`)
    }
    return { text: parts.join(' · '), maxCost }
  }, [shown, isSubFiltered, totals, share, view.prStatus])

  if (!rows.length && !githubConnected) {
    return null
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle>Pull requests</CardTitle>
          <CardDescription>{summary.text}</CardDescription>
        </div>
        <button
          type="button"
          onClick={() => navigate('/metrics?kind=pr')}
          className="text-[12.5px] font-medium text-primary hover:underline"
        >
          Trends in Metrics →
        </button>
      </CardHeader>
      <CardBody className="p-0">
        {!rows.length ? (
          <div className="px-5 py-4">
            <Empty>
              {windowed ? (
                'No pull requests linked or merged in this time range.'
              ) : (
                <>
                  {canConnect
                    ? 'No pull requests linked yet. Pull requests appear once linked from a session (gh pr create / merge) or matched to your commit email in '
                    : 'No pull requests linked yet. Pull requests appear once linked from a session or matched to your commit email in '}
                  <button
                    type="button"
                    onClick={() => navigate('/settings/account')}
                    className="text-primary hover:underline"
                  >
                    Settings → Your account
                  </button>
                  .
                </>
              )}
            </Empty>
          </div>
        ) : !shown.length ? (
          <div className="px-5 py-4">
            <Empty>No pull requests match your current filters.</Empty>
          </div>
        ) : (
          <div className="max-h-[calc(100vh-290px)] overflow-auto">
            <table className="w-full table-fixed border-collapse text-[13.5px]">
              <colgroup>
                {cols.map(([key]) => (
                  <col key={key} style={PR_COL_W[key] ? { width: PR_COL_W[key] } : undefined} />
                ))}
              </colgroup>
              <thead>
                <SortHeader cols={cols} sort={view.sort} dir={view.dir} share={share} onSort={onSort} />
              </thead>
              <tbody>
                {shown.map((r) => {
                  const label = (r.repo ? `${r.repo} ` : '') + `#${r.ident ?? ''}`
                  const bucket = complexityBucket(r.complexity)
                  const status = PR_STATUS_BADGE[r.status ?? '']
                  return (
                    <tr key={r.id} className="hover:bg-muted">
                      <td className={cn(td, 'min-w-0 pl-4')}>
                        <div className="flex items-center gap-1.5">
                          {r.externalId ? (
                            <a
                              href={r.externalId}
                              target="_blank"
                              rel="noopener"
                              className="truncate font-semibold text-primary hover:underline"
                            >
                              {label}
                            </a>
                          ) : (
                            <span className="truncate font-semibold">{label}</span>
                          )}
                        </div>
                        {r.title ? (
                          <div className="mt-0.5 truncate text-[13px] text-muted-fg" title={r.title}>
                            {r.title}
                          </div>
                        ) : null}
                      </td>
                      <td className={td}>
                        {status ? <Badge tone={status.tone}>{status.label}</Badge> : r.status || '—'}
                      </td>
                      <td className={td}>
                        {bucket ? (
                          <Badge title={`${Number(r.complexity)} lines changed`}>{SIZE_LABELS[bucket]}</Badge>
                        ) : (
                          <span className="text-muted-fg">—</span>
                        )}
                      </td>
                      <td className={cn(td, num)}>
                        <CostCell
                          row={r}
                          maxCost={summary.maxCost}
                          unmeasuredTip="Linked to a session, but no model spend was attributed to this pull request."
                        />
                      </td>
                      {share ? (
                        <td className={cn(td, num)}>
                          <ShareCell row={r} label={share} />
                        </td>
                      ) : null}
                      <td className={cn(td, num)} title={r.createdAt ?? undefined}>
                        {formatDateShort(r.createdAt)}
                      </td>
                      <td className={cn(td, num)} title={r.completedAt ?? undefined}>
                        {formatDateShort(r.completedAt)}
                      </td>
                      <td className={cn(td, 'pr-4 text-right')}>
                        <SessionsCell count={r.linkedSessions} onClick={() => drillIn(r.id, label, false)} />
                      </td>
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

// ---- Tickets ------------------------------------------------------------------

const TICKET_COL_W: Record<string, string> = {
  status: '106px',
  cost: '160px',
  share: '138px',
  points: '72px',
  created: '116px',
  closed: '116px',
  sessions: '90px',
}

function TicketTable({
  rows,
  totals,
  view,
  split,
  onSort,
  windowed,
  jiraConnected,
  share,
}: {
  rows: ArtifactRow[]
  totals: { costUsd: number; shareUsd: number | null }
  view: View
  split: { kept: TicketRow[]; hidden: number }
  onSort: (col: string) => void
  windowed: boolean
  jiraConnected: boolean
  share: string | null
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean> | null>(null)
  const pool = view.unmeasured ? rows : split.kept
  const hasPoints = useMemo(() => pool.some((r) => r.storyPoints != null), [pool])
  const cols = ticketColumns(hasPoints, share)

  const isSubFiltered = view.ticketStatus !== 'all' || view.itypes.length > 0 || Boolean(view.q.trim())

  const entries = useMemo(() => {
    const filtered = ticketFilterKeepingAncestors(pool, {
      q: view.q,
      status: view.ticketStatus,
      itypes: view.itypes,
    })
    return ticketTree(filtered, view.sort, view.dir)
  }, [pool, view.q, view.ticketStatus, view.itypes, view.sort, view.dir])

  const kids = useMemo(() => ticketDescendantCount(entries), [entries])
  const hasNested = useMemo(() => entries.some((e) => (kids[e.node.id] ?? 0) > 0), [entries, kids])
  const folds = collapsed ?? defaultCollapsed(entries, TICKET_EXPAND_THROUGH)
  const anyFolded = useMemo(
    () => entries.some((e) => (kids[e.node.id] ?? 0) > 0 && Boolean(folds[e.node.id])),
    [entries, kids, folds],
  )
  const visible = isSubFiltered ? entries : visibleTicketEntries(entries, folds)

  const summary = useMemo(() => {
    let done = 0
    let active = 0
    let wontDo = 0
    let maxCost = 0.01
    let rootCost = 0
    let rootShare = 0
    for (const { node: r, depth } of entries) {
      if (r.status === 'done') done++
      else if (r.status === 'wont_do') wontDo++
      else active++
      if (r.costMeasured) {
        maxCost = Math.max(maxCost, r.costUsd)
        if (depth === 0) rootCost += r.costUsd
      }
      if (depth === 0 && r.shareMeasured && r.shareUsd != null) {
        rootShare += r.shareUsd
      }
    }
    const spend = isSubFiltered ? rootCost : totals.costUsd
    const shareSpend = share ? (isSubFiltered ? rootShare : (totals.shareUsd ?? 0)) : null
    const parts = [`${entries.length} ${entries.length === 1 ? 'ticket' : 'tickets'}`]
    const breakdown: string[] = []
    if (done) breakdown.push(`${done} done`)
    if (active) breakdown.push(`${active} active`)
    if (wontDo) breakdown.push(`${wontDo} won't do`)
    if (breakdown.length > 1 || (breakdown.length === 1 && view.ticketStatus === 'all')) {
      parts.push(breakdown.join(' · '))
    }
    if (spend > 0 || entries.some((e) => e.node.costMeasured)) {
      parts.push(`${usd(spend)} total spend`)
    }
    if (shareSpend != null && share) {
      parts.push(`${usd(shareSpend)} ${share.toLowerCase()}`)
    }
    return { text: parts.join(' · '), maxCost }
  }, [entries, isSubFiltered, totals, share, view.ticketStatus])

  function toggleAllFolds() {
    if (anyFolded) {
      setCollapsed({})
    } else {
      setCollapsed(defaultCollapsed(entries, 0))
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle>Tickets</CardTitle>
          <CardDescription>{summary.text}</CardDescription>
        </div>
        <div className="flex items-center gap-3">
          {hasNested && !isSubFiltered ? (
            <button
              type="button"
              onClick={toggleAllFolds}
              className="rounded-control border border-border px-2.5 py-1 text-[12px] text-muted-fg transition-colors hover:text-fg"
            >
              {anyFolded ? 'Expand all' : 'Collapse all'}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => navigate('/metrics?kind=ticket')}
            className="text-[12.5px] font-medium text-primary hover:underline"
          >
            Trends in Metrics →
          </button>
        </div>
      </CardHeader>
      <CardBody className="p-0">
        {!rows.length ? (
          <div className="px-5 py-4">
            <Empty>
              {windowed
                ? 'No tickets linked or closed in this time range.'
                : 'No tickets linked yet. A ticket appears once a commit message or pull request references its key.'}
            </Empty>
          </div>
        ) : !entries.length ? (
          <div className="px-5 py-4">
            {isSubFiltered ? (
              <Empty>No tickets match your current filters.</Empty>
            ) : (
              <Empty>
                No tickets have attributed session spend in this range. Enable &ldquo;Show {split.hidden} mentioned-only{' '}
                {split.hidden === 1 ? 'ticket' : 'tickets'}&rdquo; above to view referenced keys.
              </Empty>
            )}
          </div>
        ) : (
          <div className="max-h-[calc(100vh-290px)] overflow-auto">
            <table className="w-full table-fixed border-collapse text-[13.5px]">
              <colgroup>
                {cols.map(([key]) => (
                  <col key={key} style={TICKET_COL_W[key] ? { width: TICKET_COL_W[key] } : undefined} />
                ))}
              </colgroup>
              <thead>
                <SortHeader cols={cols} sort={view.sort} dir={view.dir} share={share} onSort={onSort} />
              </thead>
              <tbody>
                {visible.map(({ node: r, depth }) => {
                  const key = r.ident || r.id
                  const n = kids[r.id] || 0
                  const isCollapsed = !isSubFiltered && Boolean(folds[r.id])
                  const type = issueTypeLabel(r)
                  const st = ticketStatusBadge(r.status)
                  const placeholder = ticketTitleIsPlaceholder(r)
                  const sessionCount = r.linkedSessions ?? r.sessions
                  return (
                    <tr key={r.id} className="hover:bg-muted">
                      <td className={cn(td, 'min-w-0 pl-4')}>
                        <div
                          className={cn('min-w-0', depth > 0 ? 'border-l border-border/70 pl-2.5' : '')}
                          style={depth > 0 ? { marginLeft: (depth - 1) * 18 } : undefined}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            {n > 0 && !isSubFiltered ? (
                              <button
                                type="button"
                                className="w-4 flex-none text-left text-muted-fg hover:text-fg"
                                aria-expanded={!isCollapsed}
                                title={isCollapsed ? 'Expand sub-items' : 'Collapse sub-items'}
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
                            {type ? <Badge className="uppercase tracking-[0.04em]">{type}</Badge> : null}
                            {isCollapsed && n > 0 ? (
                              <button
                                type="button"
                                onClick={() => setCollapsed({ ...folds, [r.id]: false })}
                                className="flex-none rounded-full border border-border bg-surface px-2 py-px text-[11px] text-muted-fg transition-colors hover:border-primary hover:text-primary"
                                title={`Expand ${n} nested ${n === 1 ? 'sub-item' : 'sub-items'}`}
                              >
                                +{n} {n === 1 ? 'sub-item' : 'sub-items'}
                              </button>
                            ) : null}
                          </div>
                          <div
                            className={cn(
                              'mt-0.5 truncate pl-[22px] text-[13px]',
                              placeholder ? 'italic text-muted-fg/80' : 'text-muted-fg',
                            )}
                            title={r.title ?? undefined}
                          >
                            {ticketTitleText(r, jiraConnected)}
                          </div>
                        </div>
                      </td>
                      <td className={td}>
                        <Badge tone={badgeTone(st.cls)}>{st.label}</Badge>
                      </td>
                      <td className={cn(td, num)}>
                        <CostCell
                          row={r}
                          maxCost={summary.maxCost}
                          unmeasuredTip={
                            n
                              ? 'Linked to a session, but no model spend was attributed to this ticket or its sub-items.'
                              : 'Linked to a session, but no model spend was attributed to this ticket.'
                          }
                        />
                      </td>
                      {share ? (
                        <td className={cn(td, num)}>
                          <ShareCell row={r} label={share} />
                        </td>
                      ) : null}
                      {hasPoints ? (
                        <td className={cn(td, num)}>
                          {r.storyPoints == null ? (
                            <span className="text-muted-fg" title="No story-point estimate set in Jira.">
                              {ticketPointsText(r)}
                            </span>
                          ) : (
                            ticketPointsText(r)
                          )}
                        </td>
                      ) : null}
                      <td className={cn(td, num)} title={r.createdAt ?? undefined}>
                        {formatDateShort(r.createdAt)}
                      </td>
                      <td className={cn(td, num)} title={r.completedAt ?? undefined}>
                        {formatDateShort(r.completedAt)}
                      </td>
                      <td className={cn(td, 'pr-4 text-right')}>
                        <SessionsCell count={sessionCount} onClick={() => drillIn(r.id, key, true)} />
                      </td>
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
