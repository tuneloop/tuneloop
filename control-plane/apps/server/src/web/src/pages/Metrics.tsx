/**
 * Metrics (docs/metrics.md): enterprise's Metrics tab
 * (apps/server/src/client/kpis.ts and metrics/), one metric at a time. A row
 * of tiles, one per metric; clicking one shows its panels below, as
 * enterprise's tiles do. Time to ship's panels are in TimeToShip.tsx (§5),
 * defect rate's in DefectRate.tsx (§6). Cost per shipped artifact's
 * (metrics/costArtifact.ts, §4):
 *
 * - the headline tile: cost per merged PR, or per closed Jira item, with the
 *   change against the window before;
 * - spend, converted vs unconverted: what reached an artifact of the kind,
 *   and the part of it that shipped;
 * - throughput: PRs merged or Jira items closed, with a Type filter on
 *   tickets that narrows this panel alone;
 * - the unconverted spend, by artifact.
 *
 * Enterprise's treemap, epic breakdown and team comparisons are left out
 * (§1, §4). Whose numbers the server decides (§3): owners and admins pick a
 * team or see the organization's, a team lead sees their team's, a member
 * their own.
 *
 * The URL carries the metric, the kind, the window, the team, defect rate's
 * lookback and the filters, replacing the history entry as they change.
 * Switching metrics keeps the kind, the window, the team and the lookback,
 * and clears the filters, which are each metric's own.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  ApiError,
  metrics as metricsApi,
  NO_TEAM,
  teams as teamsApi,
  type ArtifactKind,
  type CostArtifactMetric,
  type DefectGroupBy,
  type DefectLookback,
  type DefectRateKpi,
  type DefectRateMetric,
  type MetricQuery,
  type MetricWindow,
  type PrSize,
  type ShipGroupBy,
  type ShipKpi,
  type ShipStat,
  type Team,
  type TimeToShipMetric,
  type UnconvertedRow,
} from '@/lib/api'
import { dur, LineChart, pct, StackChart, usd } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import { Tile, TileGrid } from '@/components/ui/tile'
import { COMPLEXITY_LABELS } from '@/lib/pr-table'
import { isAdmin } from '@/lib/roles'
import { cn } from '@/lib/utils'
import { useSession } from '@/session'
import { DEFAULT_LOOKBACK, DEFECT_GROUPS, DefectPanels, LOOKBACKS } from './DefectRate'
import { SHIP_GROUPS, TimeToShipPanels } from './TimeToShip'

/** The metrics built so far, in their tiles' order. */
type Metric = 'cost' | 'ship' | 'defects'
const METRIC_PARAM: Record<Metric, string> = { cost: '', ship: 'time-to-ship', defects: 'defect-rate' }

/** The breakdowns the open metric offers. */
function groupsOf(metric: Metric, kind: ArtifactKind): ReadonlyArray<{ value: string; label: string }> {
  return metric === 'ship' ? SHIP_GROUPS[kind] : metric === 'defects' ? DEFECT_GROUPS : []
}

const WINDOWS: ReadonlyArray<{ value: MetricWindow; label: string }> = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'All' },
]
const DEFAULT_WIN: MetricWindow = '30'

const KINDS: ReadonlyArray<{ value: ArtifactKind; label: string }> = [
  { value: 'pr', label: 'PR' },
  { value: 'ticket', label: 'Ticket' },
]

/** Enterprise's size buckets, with their line ranges. */
const SIZES: ReadonlyArray<{ value: PrSize; label: string }> = [
  { value: 'trivial', label: `${COMPLEXITY_LABELS.trivial} (1–10 lines)` },
  { value: 'small', label: `${COMPLEXITY_LABELS.small} (11–100)` },
  { value: 'medium', label: `${COMPLEXITY_LABELS.medium} (101–500)` },
  { value: 'large', label: `${COMPLEXITY_LABELS.large} (501–1.5k)` },
  { value: 'xl', label: `${COMPLEXITY_LABELS.xl} (1.5k+)` },
]

/** Per-kind wording, in one place so the panels can't disagree (enterprise's `CA_KINDS`). */
const WORDS = {
  pr: { unit: 'PR', units: 'PRs', verb: 'merged', per: 'per merged PR', flow: 'PRs merged' },
  ticket: {
    unit: 'Jira item',
    units: 'Jira items',
    verb: 'closed',
    per: 'per closed Jira item',
    flow: 'Jira items closed',
  },
} as const

/** How many unconverted rows show before "Show all". */
const UNCONVERTED_PAGE = 10

interface View {
  metric: Metric
  kind: ArtifactKind
  win: MetricWindow
  team: string
  sizes: PrSize[]
  itypes: string[]
  /** The open metric's breakdown: time to ship's or defect rate's. */
  by: string
  /** Defect rate's W. */
  lookback: DefectLookback
}

function readView(): View {
  const p = new URLSearchParams(window.location.search)
  const win = p.get('win') as MetricWindow | null
  const kind: ArtifactKind = p.get('kind') === 'ticket' ? 'ticket' : 'pr'
  const by = p.get('by')
  const lookback = p.get('lookback') as DefectLookback | null
  const metric: Metric =
    p.get('metric') === METRIC_PARAM.ship ? 'ship' : p.get('metric') === METRIC_PARAM.defects ? 'defects' : 'cost'
  return {
    metric,
    kind,
    win: win && WINDOWS.some((w) => w.value === win) ? win : DEFAULT_WIN,
    team: p.get('team') ?? '',
    sizes: (p.get('size') ?? '').split(',').filter((s): s is PrSize => SIZES.some((o) => o.value === s)),
    itypes: (p.get('type') ?? '').split(',').filter(Boolean),
    by: groupsOf(metric, kind).find((o) => o.value === by)?.value ?? '',
    lookback: lookback && LOOKBACKS.some((l) => l.value === lookback) ? lookback : DEFAULT_LOOKBACK,
  }
}

function urlFor(v: View): string {
  const p = new URLSearchParams()
  if (METRIC_PARAM[v.metric]) p.set('metric', METRIC_PARAM[v.metric])
  if (v.kind !== 'pr') p.set('kind', v.kind)
  if (v.win !== DEFAULT_WIN) p.set('win', v.win)
  if (v.team) p.set('team', v.team)
  if (v.sizes.length) p.set('size', v.sizes.join(','))
  if (v.itypes.length) p.set('type', v.itypes.join(','))
  if (v.by) p.set('by', v.by)
  if (v.lookback !== DEFAULT_LOOKBACK) p.set('lookback', v.lookback)
  const qs = p.toString()
  return window.location.pathname + (qs ? `?${qs}` : '')
}

function windowText(win: MetricWindow): string {
  return win === 'all' ? 'all time' : `last ${win} days`
}

/** Enterprise's `kpiDelta`, relative, for a number where lower is better. */
function Delta({ cur, prev }: { cur: number | null; prev: number | null | undefined }) {
  if (cur == null || prev == null || !prev) return null
  const diff = ((cur - prev) / Math.abs(prev)) * 100
  if (Math.abs(diff) < 0.5) return <span className="ml-2 text-[12px] text-muted-fg">±0%</span>
  const good = diff < 0
  return (
    <span
      className={cn('ml-2 text-[12px]', good ? 'text-primary' : 'text-danger')}
      title="Change against the same span before"
    >
      {diff > 0 ? '▲' : '▼'} {(diff > 0 ? '+' : '') + Math.round(diff)}%
    </span>
  )
}

/** A tile that opens its metric's panels: enterprise's clickable `.tile`. */
function TileButton({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className="rounded-panel text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </button>
  )
}

/** One kind's figure in time to ship's tile: the median, how many it rests on, and its change. */
function ShipFigure({ kpi, noun }: { kpi: ShipKpi; noun: [string, string] }) {
  const c: ShipStat = kpi.current
  return (
    <span className="flex flex-col">
      <span className="text-[22px]">{dur(c.hours)}</span>
      <span className="whitespace-nowrap font-sans text-[12px] text-muted-fg">
        {c.count} {c.count === 1 ? noun[0] : noun[1]}
        <Delta cur={c.hours} prev={kpi.previous?.hours} />
      </span>
    </span>
  )
}

export function Metrics() {
  const { me } = useSession()
  const admin = isAdmin(me?.user.role)
  const [view, setView] = useState<View>(readView)
  const [data, setData] = useState<CostArtifactMetric | null>(null)
  const [ship, setShip] = useState<TimeToShipMetric | null>(null)
  const [defects, setDefects] = useState<DefectRateMetric | null>(null)
  // The tiles of the metrics whose panels aren't open.
  const [costTile, setCostTile] = useState<CostArtifactMetric['kpi'] | null>(null)
  const [shipTile, setShipTile] = useState<{ pr: ShipKpi; ticket: ShipKpi } | null>(null)
  const [defectTile, setDefectTile] = useState<{ current: DefectRateKpi; previous: DefectRateKpi } | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [loading, setLoading] = useState(false)
  const [teams, setTeams] = useState<Team[]>([])
  const [unconverted, setUnconverted] = useState<{ rows: UnconvertedRow[]; totalRows: number } | null>(null)
  const [showAll, setShowAll] = useState(false)

  const { metric, kind, win, team, sizes, itypes, by, lookback } = view
  const sizeKey = sizes.join(',')
  const itypeKey = itypes.join(',')
  const query: MetricQuery = useMemo(
    () => ({
      kind,
      days: win,
      team: team || undefined,
      complexity: kind === 'pr' && sizeKey ? (sizeKey.split(',') as PrSize[]) : undefined,
      itypes: kind === 'ticket' && itypeKey ? itypeKey.split(',') : undefined,
    }),
    [kind, win, team, sizeKey, itypeKey],
  )

  // The open metric's panels.
  useEffect(() => {
    let live = true
    setLoading(true)
    setError(null)
    const fail = (err: unknown) => live && setError(err instanceof ApiError ? err : new ApiError(0, String(err)))
    const done = () => live && setLoading(false)
    if (metric === 'cost') {
      metricsApi
        .costArtifact(query)
        .then((d) => live && setData(d))
        .catch(fail)
        .finally(done)
    } else if (metric === 'ship') {
      metricsApi
        .timeToShip({ ...query, by: (by as ShipGroupBy) || undefined })
        .then((d) => live && setShip(d))
        .catch(fail)
        .finally(done)
    } else {
      metricsApi
        .defectRate({ days: win, lookback, team: team || undefined, by: (by as DefectGroupBy) || undefined })
        .then((d) => live && setDefects(d))
        .catch(fail)
        .finally(done)
    }
    return () => {
      live = false
    }
  }, [metric, query, by, win, lookback, team])

  // The other metrics' tiles, unfiltered: the filters are the open metric's.
  useEffect(() => {
    let live = true
    const base = { kind, days: win, team: team || undefined }
    if (metric !== 'ship') {
      metricsApi
        .timeToShipKpi(base)
        .then((d) => live && setShipTile(d))
        .catch(() => live && setShipTile(null))
    }
    if (metric !== 'cost') {
      metricsApi
        .costKpi(base)
        .then((d) => live && setCostTile(d))
        .catch(() => live && setCostTile(null))
    }
    if (metric !== 'defects') {
      metricsApi
        .defectKpi({ days: win, lookback, team: team || undefined })
        .then((d) => live && setDefectTile(d))
        .catch(() => live && setDefectTile(null))
    }
    return () => {
      live = false
    }
  }, [metric, kind, win, team, lookback])

  // The table under the burn: the same kind, window, sizes and scope; not the Type filter, which is the
  // throughput's alone.
  useEffect(() => {
    if (metric !== 'cost') return
    let live = true
    metricsApi
      .unconverted(
        {
          kind,
          days: win,
          team: team || undefined,
          complexity: kind === 'pr' && sizeKey ? (sizeKey.split(',') as PrSize[]) : undefined,
        },
        showAll ? undefined : UNCONVERTED_PAGE,
      )
      .then((d) => live && setUnconverted(d))
      .catch(() => live && setUnconverted(null))
    return () => {
      live = false
    }
  }, [metric, kind, win, team, sizeKey, showAll])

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
    setShowAll(false)
    window.history.replaceState({}, '', urlFor(next))
  }

  function pick(next: Metric) {
    if (next !== metric) update({ metric: next, sizes: [], itypes: [], by: '' })
  }

  const words = WORDS[kind]
  const costKpi = metric === 'cost' ? data?.kpi : costTile
  const cur = costKpi?.current
  const shipKpis: { pr: ShipKpi; ticket: ShipKpi } | null =
    metric === 'ship'
      ? ship
        ? ({ [ship.kind]: ship.kpi, [ship.other.kind]: ship.other } as { pr: ShipKpi; ticket: ShipKpi })
        : null
      : shipTile
  const defectKpi = metric === 'defects' ? defects?.kpi : defectTile
  const scope = metric === 'cost' ? data?.scope : metric === 'ship' ? ship?.scope : defects?.scope
  const teamName = me?.user.team ? `: ${me.user.team.name}` : ''
  const scopeNote = admin
    ? null
    : metric === 'cost'
      ? scope?.team
        ? `Your team's numbers${teamName}. Spend is what your team's sessions spent.`
        : 'Your own numbers: what your sessions spent, on what they worked on.'
      : metric === 'ship'
        ? scope?.team
          ? `Your team's numbers${teamName}: what your team's sessions worked on, each at its whole time to ship.`
          : 'Your own numbers: what your sessions worked on, each at its whole time to ship.'
        : scope?.team
          ? `Your team's numbers${teamName}: the PRs your team's sessions worked on, and the bugs that came from them.`
          : 'Your own numbers: the PRs your sessions worked on, and the bugs that came from them.'
  const open = metric === 'cost' ? data : metric === 'ship' ? ship : defects
  const groups = groupsOf(metric, kind)
  const shipTypes = ship?.kind === 'ticket' ? ship.itypeOptions : []

  return (
    <div className={cn('flex flex-col gap-4', loading && open ? 'opacity-60' : '')}>
      <h2 className="font-heading text-[19px] font-semibold">Metrics</h2>
      <div className="flex flex-wrap items-center gap-3">
        {/* The Type filter's options are the window's and team's own; one picked from another would filter
            silently to nothing, under a picker that reads "All types". */}
        <Seg options={WINDOWS} value={win} onChange={(w) => update({ win: w, itypes: [] })} />
        <span className="text-[13px] text-muted-fg">
          {win === 'all' ? 'All time' : `Last ${win} days · change vs the ${win} days before`}
        </span>
        {admin && teams.length ? (
          <Select
            className="ml-auto w-[200px]"
            aria-label="Team"
            value={team}
            onChange={(e) => update({ team: e.target.value, itypes: [] })}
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
      {scopeNote ? <p className="text-[13px] text-muted-fg">{scopeNote}</p> : null}

      {/* Room for the metrics' tiles, so one doesn't stretch across the row while they're few. */}
      <TileGrid className="[grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
        <TileButton on={metric === 'cost'} onClick={() => pick('cost')}>
          <Tile
            label="Cost per shipped artifact"
            tone={metric === 'cost' ? 'primary' : undefined}
            className={cn('h-full', metric === 'cost' ? 'border-primary' : 'hover:border-subtle')}
            value={
              <>
                {cur?.costPerUnit != null ? usd(cur.costPerUnit) : '—'}
                <Delta cur={cur?.costPerUnit ?? null} prev={costKpi?.previous?.costPerUnit} />
              </>
            }
            sub={
              cur
                ? `${words.per} · ${cur.count} ${cur.count === 1 ? words.unit : words.units} ${words.verb}${
                    cur.estimated ? ' · includes estimates' : ''
                  }`
                : 'Loading…'
            }
          />
        </TileButton>
        <TileButton on={metric === 'ship'} onClick={() => pick('ship')}>
          <Tile
            label="Time to ship"
            tone={metric === 'ship' ? 'primary' : undefined}
            className={cn('h-full', metric === 'ship' ? 'border-primary' : 'hover:border-subtle')}
            value={
              shipKpis ? (
                <span className="flex items-stretch gap-4">
                  <ShipFigure kpi={shipKpis.pr} noun={['PR', 'PRs']} />
                  <span className="w-px bg-border" />
                  <ShipFigure kpi={shipKpis.ticket} noun={['Jira item', 'Jira items']} />
                </span>
              ) : (
                '—'
              )
            }
            sub={shipKpis ? 'median, from creation or first work to merged or closed' : 'Loading…'}
          />
        </TileButton>
        <TileButton on={metric === 'defects'} onClick={() => pick('defects')}>
          <Tile
            label="Defect rate"
            tone={metric === 'defects' ? 'primary' : undefined}
            className={cn('h-full', metric === 'defects' ? 'border-primary' : 'hover:border-subtle')}
            value={
              <>
                {pct(defectKpi?.current.rate)}
                <Delta cur={defectKpi?.current.rate ?? null} prev={defectKpi?.previous.rate} />
              </>
            }
            sub={
              defectKpi
                ? `${defectKpi.current.num} of ${defectKpi.current.denom} PRs led to a bug${
                    lookback === 'none' ? '' : ` within ${lookback} days`
                  }`
                : 'Loading…'
            }
          />
        </TileButton>
      </TileGrid>

      {error ? <Alert>{error.message}</Alert> : null}

      <div className="flex flex-wrap items-center gap-3">
        {metric === 'defects' ? (
          <>
            {/* W decides how long after a merge a bug still counts against it; defect rate reads PRs alone. */}
            <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Lookback</span>
            <Seg options={LOOKBACKS} value={lookback} tone="primary" onChange={(l) => update({ lookback: l })} />
          </>
        ) : (
          <>
            <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Artifact</span>
            <Seg
              options={KINDS}
              value={kind}
              tone="primary"
              onChange={(k) => k !== kind && update({ kind: k, sizes: [], itypes: [], by: '' })}
            />
          </>
        )}
        {metric === 'defects' ? null : kind === 'pr' ? (
          <MultiSelect
            className="w-[220px]"
            all="All sizes"
            noun="sizes"
            options={SIZES.map((o) => ({ value: o.value, label: o.label }))}
            value={sizes}
            onChange={(v) => update({ sizes: v as PrSize[] })}
          />
        ) : metric === 'ship' && shipTypes.length >= 2 ? (
          <MultiSelect
            className="w-[200px]"
            all="All types"
            noun="types"
            options={shipTypes.map((o) => ({ value: o.key, label: `${o.label} (${o.count})` }))}
            value={itypes}
            onChange={(v) => update({ itypes: v })}
          />
        ) : null}
        {groups.length ? (
          <label className="ml-auto flex items-center gap-2 text-[13px] text-muted-fg">
            Break down by
            <Select className="w-[160px]" value={by} onChange={(e) => update({ by: e.target.value })}>
              <option value="">Nothing</option>
              {groups.map((g) => (
                <option key={g.value} value={g.value}>
                  {g.label}
                </option>
              ))}
            </Select>
          </label>
        ) : null}
      </div>

      {metric === 'ship' ? (
        ship ? (
          <TimeToShipPanels data={ship} query={query} words={words} win={win} />
        ) : !error ? (
          <div className="text-sm text-muted-fg">Loading…</div>
        ) : null
      ) : null}

      {metric === 'defects' ? (
        defects ? (
          <DefectPanels data={defects} win={win} lookback={lookback} team={team} />
        ) : !error ? (
          <div className="text-sm text-muted-fg">Loading…</div>
        ) : null
      ) : null}

      {metric !== 'cost' ? null : data ? (
        <>
          <BurnPanel data={data} words={words} win={win} sized={kind === 'pr' && sizes.length > 0} />
          <ThroughputPanel
            data={data}
            words={words}
            win={win}
            itypes={itypes}
            onItypes={(v) => update({ itypes: v })}
          />
          <UnconvertedPanel
            data={unconverted}
            kind={kind}
            words={words}
            win={win}
            showAll={showAll}
            onShowAll={() => setShowAll(true)}
          />
          <p className="text-[12px] text-muted-fg">
            The cost per {words.unit} counts every session that worked on the {words.units} {words.verb} in this window,
            even spend from before it, so it won&apos;t match the spend in the window.
            {kind === 'pr'
              ? ' A PR counts once a session worked on it, a review included; PRs merged with no session aren’t counted.'
              : ' Every level of the Jira tree counts as one item, so an epic and its stories are each a unit, and spend shared between them is charged to both.'}
          </p>
        </>
      ) : !error ? (
        <div className="text-sm text-muted-fg">Loading…</div>
      ) : null}
    </div>
  )
}

type Words = (typeof WORDS)[ArtifactKind]

/** Spend that reached an artifact of the kind, and the part of it that shipped (enterprise's burn). */
function BurnPanel({
  data,
  words,
  win,
  sized,
}: {
  data: CostArtifactMetric
  words: Words
  win: MetricWindow
  sized: boolean
}) {
  const totals = useMemo(() => {
    let spend = 0
    let attributed = 0
    let shipped = 0
    for (const r of data.burn) {
      spend += r.spend
      attributed += r.attributedSpend
      shipped += r.shippedSpend
    }
    return { spend, attributed, shipped }
  }, [data])
  const points = data.burn.map((r) => ({ bucket: r.bucket, total: r.attributedSpend, filled: r.shippedSpend }))
  const outside = totals.spend - totals.attributed
  return (
    <Card>
      <CardHeader>
        <CardTitle>Spend: converted vs unconverted</CardTitle>
        <CardDescription>{windowText(win)} · dated when it was spent</CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {totals.attributed > 0 ? (
          <div className="text-[13px]">
            {usd(totals.attributed)} spent · {Math.round((totals.shipped / totals.attributed) * 100)}% converted ·{' '}
            <a href="#unconverted" className="text-primary hover:underline">
              {usd(totals.attributed - totals.shipped)} unconverted →
            </a>
          </div>
        ) : null}
        <StackChart
          buckets={data.buckets}
          points={points}
          tip={(b, p) => `${b}: ${usd(p.filled)} converted of ${usd(p.total)} spent`}
        />
        <div className="flex flex-wrap gap-4 text-[12px] text-muted-fg">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-primary" />
            converted (on a {words.verb} {words.unit})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-muted ring-1 ring-border" />
            unconverted: still open, or never {words.verb}
          </span>
        </div>
        <p className="text-[12px] text-muted-fg">
          Counts spend that reached a {words.unit}: {usd(totals.attributed)}, not all spend.
          {outside > 0.005
            ? ` A further ${usd(outside)} in this window reached no ${words.unit} at all; that isn't unconverted work here, it's work of another kind.`
            : ''}
          {sized ? ` With a size filter on, only spend on ${words.units} of those sizes counts.` : ''}
          {words.unit === 'Jira item'
            ? ' Converted means the Jira item the spend was charged to is itself closed: an epic closing does not convert spend on its open children.'
            : ''}
        </p>
      </CardBody>
    </Card>
  )
}

/** Artifacts shipped per bucket; on tickets, a Type filter for this panel alone. */
function ThroughputPanel({
  data,
  words,
  win,
  itypes,
  onItypes,
}: {
  data: CostArtifactMetric
  words: Words
  win: MetricWindow
  itypes: string[]
  onItypes: (v: string[]) => void
}) {
  const ticket = data.kind === 'ticket'
  const options = data.itypeOptions
  const filtered = ticket && itypes.length > 0
  const typeText = filtered
    ? options
        .filter((o) => itypes.includes(o.key))
        .map((o) => o.label)
        .join(', ')
    : ''
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>{words.flow}</CardTitle>
          <CardDescription>
            {windowText(win)} · dated when {words.verb}
            {typeText ? ` · ${typeText}` : ''}
          </CardDescription>
        </div>
        {ticket && options.length >= 2 ? (
          <MultiSelect
            className="w-[200px]"
            all="All types"
            noun="types"
            options={options.map((o) => ({ value: o.key, label: `${o.label} (${o.count})` }))}
            value={itypes}
            onChange={onItypes}
          />
        ) : null}
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <LineChart
          buckets={data.buckets}
          points={data.throughput.map((r) => ({ bucket: r.bucket, y: r.count }))}
          label={words.flow}
        />
        <p className="text-[12px] text-muted-fg">
          {ticket
            ? 'Counts every level of the Jira tree: an epic closing counts beside the stories and subtasks that did its work, so read this as items closed, not increments delivered.'
            : 'Every merged PR a session worked on, a review included.'}
        </p>
      </CardBody>
    </Card>
  )
}

/** The burn's pale band, by artifact (enterprise's unconverted table). */
function UnconvertedPanel({
  data,
  kind,
  words,
  win,
  showAll,
  onShowAll,
}: {
  data: { rows: UnconvertedRow[]; totalRows: number } | null
  kind: ArtifactKind
  words: Words
  win: MetricWindow
  showAll: boolean
  onShowAll: () => void
}) {
  const th = 'border-b border-border px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
  const td = 'border-b border-border px-2.5 py-2 align-middle'
  const num = 'text-right font-mono text-[12px]'
  return (
    <Card id="unconverted">
      <CardHeader>
        <CardTitle>Unconverted spend</CardTitle>
        <CardDescription>
          {windowText(win)} · the {words.units} still open, or never {words.verb}, that the unconverted spend went into.
          A dollar charged to two of them shows under both.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {!data ? (
          <div className="text-sm text-muted-fg">Loading…</div>
        ) : !data.rows.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">No unconverted spend in this window.</p>
        ) : (
          <>
            <table className="w-full border-collapse text-[13.5px]">
              <thead>
                <tr>
                  <th className={cn(th, 'text-left')}>{kind === 'pr' ? 'Pull request' : 'Ticket'}</th>
                  <th className={cn(th, 'text-left')}>Status</th>
                  <th className={cn(th, 'text-right')}>Sessions</th>
                  <th className={cn(th, 'text-right')}>Spend</th>
                  <th className={cn(th, 'text-right')}>Last spent</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => {
                  const label = kind === 'pr' ? `${r.repo ?? ''} #${r.ident ?? ''}` : (r.ident ?? r.id)
                  return (
                    <tr key={r.id} className="hover:bg-muted">
                      <td className={td}>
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
                        {r.title ? <span className="ml-2 text-muted-fg">{r.title}</span> : null}
                      </td>
                      <td className={td}>
                        {r.wontDo ? <Badge tone="warn">won&apos;t do</Badge> : <Badge>{r.status ?? 'open'}</Badge>}
                      </td>
                      <td className={cn(td, num)}>{r.sessions}</td>
                      <td className={cn(td, num)}>{usd(r.spend)}</td>
                      <td className={cn(td, num)}>{r.lastTs ? r.lastTs.slice(0, 10) : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {!showAll && data.totalRows > data.rows.length ? (
              <div>
                <Button variant="outline" size="sm" onClick={onShowAll}>
                  Show all {data.totalRows}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </CardBody>
    </Card>
  )
}
