/**
 * Metrics tab (docs/internal/metrics.md, docs/internal/metrics-ux.md):
 *
 * - 3 full-width headline KPI tiles (`grid-cols-3`), with Option A dual-column
 *   PR | Ticket figures on both Cost and Time to Ship, governed strictly by
 *   global scope controls (`WindowPicker` + `Team`).
 * - Metric-scoped filter bar below the tiles (`Pull requests | Tickets`, `Size`,
 *   `Type`, or `Detection window`).
 * - Clean, jargon-free panels for Cost per shipped artifact, Time to ship, and
 *   Defect rate.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  ApiError,
  metrics as metricsApi,
  NO_TEAM,
  teams as teamsApi,
  type ArtifactKind,
  type CostArtifactItem,
  type CostArtifactMetric,
  type CostKpiPair,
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
} from '@/lib/api'
import {
  CostBreakdown,
  CostTrendChart,
  dur,
  formatDateShort,
  LineChart,
  pct,
  seriesColor,
  sharePct,
  SpendOutcomeChart,
  usd,
} from '@/components/charts'
import { WindowPicker } from '@/components/WindowPicker'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import { Tile, TileGrid } from '@/components/ui/tile'
import { complexityBucket, SIZE_LABELS } from '@/lib/pr-table'
import { isAdmin } from '@/lib/roles'
import { readWin, windowRange, type TimeWindow, type Win } from '@/lib/time-window'
import { navigate } from '@/router'
import { cn } from '@/lib/utils'
import { useSession } from '@/session'
import { DEFAULT_DEFECT_GROUP, DEFAULT_LOOKBACK, DEFECT_GROUPS, DefectPanels, LOOKBACKS } from './DefectRate'
import { defaultShipGroup, SHIP_GROUPS, TimeToShipPanels } from './TimeToShip'

type Metric = 'cost' | 'ship' | 'defects'
const METRIC_PARAM: Record<Metric, string> = { cost: '', ship: 'time-to-ship', defects: 'defect-rate' }

const DEFAULT_WIN: Win = '30'
const ITEMS_PAGE = 15

const KINDS: ReadonlyArray<{ value: ArtifactKind; label: string }> = [
  { value: 'pr', label: 'Pull requests' },
  { value: 'ticket', label: 'Tickets' },
]

const SIZES: ReadonlyArray<{ value: PrSize; label: string }> = [
  { value: 'trivial', label: `${SIZE_LABELS.trivial} (1–10 lines)` },
  { value: 'small', label: `${SIZE_LABELS.small} (11–100)` },
  { value: 'medium', label: `${SIZE_LABELS.medium} (101–500)` },
  { value: 'large', label: `${SIZE_LABELS.large} (501–1.5k)` },
  { value: 'xl', label: `${SIZE_LABELS.xl} (1.5k+)` },
]

const WORDS = {
  pr: {
    unit: 'PR',
    units: 'PRs',
    verb: 'merged',
    costTitle: 'Cost per merged PR',
    flow: 'PRs merged',
    tableTitle: 'Pull requests by spend',
  },
  ticket: {
    unit: 'ticket',
    units: 'tickets',
    verb: 'closed',
    costTitle: 'Cost per closed ticket',
    flow: 'Tickets closed',
    tableTitle: 'Tickets by spend',
  },
} as const

type Words = (typeof WORDS)[ArtifactKind]

interface View extends TimeWindow {
  metric: Metric
  kind: ArtifactKind
  team: string
  sizes: PrSize[]
  itypes: string[]
  shipBy: ShipGroupBy
  defectBy: DefectGroupBy
  lookback: DefectLookback
}

function validShipBy(kind: ArtifactKind, raw: string | null): ShipGroupBy {
  const found = SHIP_GROUPS[kind].find((o) => o.value === raw)
  return found ? found.value : defaultShipGroup(kind)
}

function validDefectBy(raw: string | null): DefectGroupBy {
  const found = DEFECT_GROUPS.find((o) => o.value === raw)
  return found ? found.value : DEFAULT_DEFECT_GROUP
}

function readView(): View {
  const p = new URLSearchParams(window.location.search)
  const kind: ArtifactKind = p.get('kind') === 'ticket' ? 'ticket' : 'pr'
  const byParam = p.get('by')
  const lookback = p.get('lookback') as DefectLookback | null
  const metric: Metric =
    p.get('metric') === METRIC_PARAM.ship ? 'ship' : p.get('metric') === METRIC_PARAM.defects ? 'defects' : 'cost'
  return {
    metric,
    kind,
    win: readWin(p.get('win'), Boolean(p.get('from') || p.get('to')), DEFAULT_WIN),
    from: p.get('from') ?? '',
    to: p.get('to') ?? '',
    team: p.get('team') ?? '',
    sizes: (p.get('size') ?? '').split(',').filter((s): s is PrSize => SIZES.some((o) => o.value === s)),
    itypes: (p.get('type') ?? '').split(',').filter(Boolean),
    shipBy: validShipBy(kind, metric !== 'defects' ? byParam : null),
    defectBy: validDefectBy(metric === 'defects' ? byParam : null),
    lookback: lookback && LOOKBACKS.some((l) => l.value === lookback) ? lookback : DEFAULT_LOOKBACK,
  }
}

function urlFor(v: View): string {
  const p = new URLSearchParams()
  if (METRIC_PARAM[v.metric]) p.set('metric', METRIC_PARAM[v.metric])
  if (v.kind !== 'pr') p.set('kind', v.kind)
  if (v.win !== DEFAULT_WIN && v.win !== 'custom') p.set('win', v.win)
  if (v.win === 'custom') {
    if (v.from) p.set('from', v.from)
    if (v.to) p.set('to', v.to)
  }
  if (v.team) p.set('team', v.team)
  if (v.sizes.length) p.set('size', v.sizes.join(','))
  if (v.itypes.length) p.set('type', v.itypes.join(','))
  const activeBy = v.metric === 'defects' ? v.defectBy : v.shipBy
  const defaultBy = v.metric === 'defects' ? DEFAULT_DEFECT_GROUP : defaultShipGroup(v.kind)
  if (activeBy !== defaultBy) p.set('by', activeBy)
  if (v.lookback !== DEFAULT_LOOKBACK) p.set('lookback', v.lookback)
  const qs = p.toString()
  return window.location.pathname + (qs ? `?${qs}` : '')
}

function windowDescription(v: Pick<TimeWindow, 'win' | 'from' | 'to'>): string {
  if (v.win === 'all') return 'All time'
  if (v.win === 'custom') {
    if (v.from && v.to) return `${formatDateShort(v.from)} – ${formatDateShort(v.to)}`
    if (v.from) return `Since ${formatDateShort(v.from)}`
    if (v.to) return `Through ${formatDateShort(v.to)}`
    return 'Custom range'
  }
  return `Last ${v.win} days`
}

function deltaTooltip(v: Pick<TimeWindow, 'win'>): string {
  return v.win === 'custom' ? 'vs. previous period of equal length' : `vs. previous ${v.win} days`
}

function Delta({ cur, prev, tip }: { cur: number | null; prev: number | null | undefined; tip: string }) {
  if (cur == null || prev == null || !prev) return null
  const diff = ((cur - prev) / Math.abs(prev)) * 100
  if (Math.abs(diff) < 0.5) {
    return (
      <span className="ml-1.5 text-[12px] text-muted-fg" title={tip}>
        ±0%
      </span>
    )
  }
  const good = diff < 0
  return (
    <span className={cn('ml-1.5 text-[12px]', good ? 'text-primary' : 'text-danger')} title={tip}>
      {diff > 0 ? '▲' : '▼'} {(diff > 0 ? '+' : '') + Math.round(diff)}%
    </span>
  )
}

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

function TileSkeleton() {
  return (
    <div className="flex flex-col gap-1.5 py-0.5">
      <div className="h-7 w-28 animate-pulse rounded bg-muted" />
      <div className="h-3.5 w-36 animate-pulse rounded bg-muted/70" />
    </div>
  )
}

function PanelSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="h-64 animate-pulse rounded-panel border border-border bg-surface" />
      <div className="h-40 animate-pulse rounded-panel border border-border bg-surface" />
    </div>
  )
}

function CostFigure({ kpi, noun, deltaTip }: { kpi: CostKpiPair; noun: [string, string]; deltaTip: string }) {
  const c = kpi.current
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span
        className="text-[22px]"
        title={c.estimated ? 'Includes estimated token costs from imported local sessions' : undefined}
      >
        {c.costPerUnit != null ? usd(c.costPerUnit) : '—'}
      </span>
      <span className="whitespace-nowrap font-sans text-[12px] text-muted-fg">
        {c.count} {c.count === 1 ? noun[0] : noun[1]}
        <Delta cur={c.costPerUnit} prev={kpi.previous?.costPerUnit} tip={deltaTip} />
      </span>
    </span>
  )
}

function ShipFigure({ kpi, noun, deltaTip }: { kpi: ShipKpi; noun: [string, string]; deltaTip: string }) {
  const c: ShipStat = kpi.current
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-[22px]">{dur(c.hours)}</span>
      <span className="whitespace-nowrap font-sans text-[12px] text-muted-fg">
        {c.count} {c.count === 1 ? noun[0] : noun[1]}
        <Delta cur={c.hours} prev={kpi.previous?.hours} tip={deltaTip} />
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
  const [costTile, setCostTile] = useState<{ pr: CostKpiPair; ticket: CostKpiPair } | null>(null)
  const [shipTile, setShipTile] = useState<{ pr: ShipKpi; ticket: ShipKpi } | null>(null)
  const [defectTile, setDefectTile] = useState<{ current: DefectRateKpi; previous: DefectRateKpi } | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [loading, setLoading] = useState(false)
  const [teams, setTeams] = useState<Team[]>([])
  const [itemMode, setItemMode] = useState<'shipped' | 'unmerged'>('shipped')

  const { metric, kind, win, from, to, team, sizes, itypes, shipBy, defectBy, lookback } = view
  const sizeKey = sizes.join(',')
  const itypeKey = itypes.join(',')

  const rangeParams = useMemo(() => {
    const r = windowRange({ win, from, to })
    return {
      days: win as MetricWindow,
      from: win === 'custom' ? r.from : undefined,
      to: win === 'custom' ? r.to : undefined,
    }
  }, [win, from, to])

  const query: MetricQuery = useMemo(
    () => ({
      kind,
      ...rangeParams,
      team: team || undefined,
      complexity: kind === 'pr' && sizeKey ? (sizeKey.split(',') as PrSize[]) : undefined,
      itypes: kind === 'ticket' && itypeKey ? itypeKey.split(',') : undefined,
      by: shipBy,
    }),
    [kind, rangeParams, team, sizeKey, itypeKey, shipBy],
  )

  useEffect(() => {
    const onPop = () => setView(readView())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // Active metric's panels.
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
        .timeToShip(query)
        .then((d) => live && setShip(d))
        .catch(fail)
        .finally(done)
    } else {
      metricsApi
        .defectRate({ ...rangeParams, lookback, team: team || undefined, by: defectBy })
        .then((d) => live && setDefects(d))
        .catch(fail)
        .finally(done)
    }
    return () => {
      live = false
    }
  }, [metric, query, rangeParams, lookback, team, defectBy])

  // Closed metrics' tiles: governed solely by global window + team, so sub-panel filters never trigger refetches.
  useEffect(() => {
    let live = true
    const scopeBase = { ...rangeParams, team: team || undefined }
    if (metric !== 'ship') {
      metricsApi
        .timeToShipKpi(scopeBase)
        .then((d) => live && setShipTile({ pr: d.pr, ticket: d.ticket }))
        .catch(() => live && setShipTile(null))
    }
    if (metric !== 'cost') {
      metricsApi
        .costKpi(scopeBase)
        .then((d) => live && setCostTile({ pr: d.pr, ticket: d.ticket }))
        .catch(() => live && setCostTile(null))
    }
    if (metric !== 'defects') {
      metricsApi
        .defectKpi({ ...scopeBase, lookback: DEFAULT_LOOKBACK })
        .then((d) => live && setDefectTile({ current: d.current, previous: d.previous }))
        .catch(() => live && setDefectTile(null))
    }
    return () => {
      live = false
    }
  }, [metric, rangeParams, team])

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

  function pick(next: Metric) {
    if (next !== metric) {
      update({ metric: next, sizes: [], itypes: [] }, true)
    }
  }

  const words = WORDS[kind]
  const costTiles = metric === 'cost' ? (data?.tile ?? costTile) : costTile
  const shipTiles = metric === 'ship' ? (ship?.tile ?? shipTile) : shipTile
  const defectTileData = metric === 'defects' ? (defects?.tileKpi ?? defectTile) : defectTile
  const open = metric === 'cost' ? data : metric === 'ship' ? ship : defects
  const ticketTypeOptions =
    kind === 'ticket' ? (metric === 'cost' ? (data?.itypeOptions ?? []) : (ship?.itypeOptions ?? [])) : []
  const hasSubFilter = sizes.length > 0 || itypes.length > 0
  const winDesc = windowDescription(view)
  const dTip = deltaTooltip(view)

  return (
    <div className={cn('flex flex-col gap-4', loading && open ? 'opacity-65 transition-opacity' : '')}>
      <div>
        <h2 className="font-heading text-[19px] font-semibold">Metrics</h2>
        <p className="text-[13px] text-muted-fg">Cost, speed, and quality across shipped pull requests and tickets.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <WindowPicker value={{ win, from, to }} onChange={(c) => update({ ...c, itypes: [] })} />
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
        ) : !admin ? (
          <div className="ml-auto">
            <Badge>{me?.user.team ? `Team: ${me.user.team.name}` : 'My activity'}</Badge>
          </div>
        ) : null}
      </div>

      <TileGrid className="grid-cols-1 md:grid-cols-3">
        <TileButton on={metric === 'cost'} onClick={() => pick('cost')}>
          <Tile
            label="Cost per shipped artifact"
            tone={metric === 'cost' ? 'primary' : undefined}
            className={cn('h-full transition-colors', metric === 'cost' ? 'border-primary' : 'hover:border-subtle')}
            value={
              costTiles ? (
                <span className="flex items-stretch gap-4">
                  <CostFigure kpi={costTiles.pr} noun={['PR', 'PRs']} deltaTip={dTip} />
                  <span className="w-px bg-border" />
                  <CostFigure kpi={costTiles.ticket} noun={['ticket', 'tickets']} deltaTip={dTip} />
                </span>
              ) : (
                <TileSkeleton />
              )
            }
            sub={costTiles ? 'Average session spend per shipped item' : undefined}
          />
        </TileButton>

        <TileButton on={metric === 'ship'} onClick={() => pick('ship')}>
          <Tile
            label="Time to ship"
            tone={metric === 'ship' ? 'primary' : undefined}
            className={cn('h-full transition-colors', metric === 'ship' ? 'border-primary' : 'hover:border-subtle')}
            value={
              shipTiles ? (
                <span className="flex items-stretch gap-4">
                  <ShipFigure kpi={shipTiles.pr} noun={['PR', 'PRs']} deltaTip={dTip} />
                  <span className="w-px bg-border" />
                  <ShipFigure kpi={shipTiles.ticket} noun={['ticket', 'tickets']} deltaTip={dTip} />
                </span>
              ) : (
                <TileSkeleton />
              )
            }
            sub={shipTiles ? 'Median time from open to merge or close' : undefined}
          />
        </TileButton>

        <TileButton on={metric === 'defects'} onClick={() => pick('defects')}>
          <Tile
            label="Defect rate"
            tone={metric === 'defects' ? 'primary' : undefined}
            className={cn('h-full transition-colors', metric === 'defects' ? 'border-primary' : 'hover:border-subtle')}
            value={
              defectTileData ? (
                <>
                  {pct(defectTileData.current.rate)}
                  <Delta cur={defectTileData.current.rate} prev={defectTileData.previous.rate} tip={dTip} />
                </>
              ) : (
                <TileSkeleton />
              )
            }
            sub={
              defectTileData
                ? `${defectTileData.current.num} of ${defectTileData.current.denom} PRs led to a bug within 14d`
                : undefined
            }
          />
        </TileButton>
      </TileGrid>

      {error ? <Alert>{error.message}</Alert> : null}

      <div className="flex flex-wrap items-center gap-3">
        {metric === 'defects' ? (
          <>
            <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Detection window</span>
            <Seg options={LOOKBACKS} value={lookback} tone="primary" onChange={(l) => update({ lookback: l })} />
          </>
        ) : (
          <>
            <Seg
              options={KINDS}
              value={kind}
              tone="primary"
              onChange={(k) => k !== kind && update({ kind: k, sizes: [], itypes: [], shipBy: defaultShipGroup(k) })}
            />
            {kind === 'pr' ? (
              <MultiSelect
                className="w-[210px]"
                all="All sizes"
                noun="sizes"
                options={SIZES.map((o) => ({ value: o.value, label: o.label }))}
                value={sizes}
                onChange={(v) => update({ sizes: v as PrSize[] })}
              />
            ) : ticketTypeOptions.length >= 2 ? (
              <MultiSelect
                className="w-[200px]"
                all="All types"
                noun="types"
                options={ticketTypeOptions.map((o) => ({ value: o.key, label: `${o.label} (${o.count})` }))}
                value={itypes}
                onChange={(v) => update({ itypes: v })}
              />
            ) : null}
          </>
        )}
      </div>

      {metric === 'ship' ? (
        ship ? (
          <TimeToShipPanels
            data={ship}
            query={query}
            words={words}
            windowDesc={winDesc}
            filtered={hasSubFilter}
            by={shipBy}
            onBy={(next) => update({ shipBy: next })}
          />
        ) : !error ? (
          <PanelSkeleton />
        ) : null
      ) : null}

      {metric === 'defects' ? (
        defects ? (
          <DefectPanels
            data={defects}
            windowDesc={winDesc}
            lookback={lookback}
            team={team}
            admin={admin}
            by={defectBy}
            onBy={(next) => update({ defectBy: next })}
          />
        ) : !error ? (
          <PanelSkeleton />
        ) : null
      ) : null}

      {metric !== 'cost' ? null : data ? (
        <CostPanels
          data={data}
          query={query}
          words={words}
          windowDesc={winDesc}
          filtered={hasSubFilter}
          by={shipBy}
          onBy={(next) => update({ shipBy: next })}
          itemMode={itemMode}
          onItemMode={setItemMode}
        />
      ) : !error ? (
        <PanelSkeleton />
      ) : null}
    </div>
  )
}

function costGroupLabel(by: ShipGroupBy, key: string, label: string): string {
  if (by === 'size') return key === 'none' ? 'No size' : (SIZE_LABELS[key as keyof typeof SIZE_LABELS] ?? key)
  if (key === 'none') return by === 'type' ? 'No type' : 'No repository'
  return label
}

function CostPanels({
  data,
  query,
  words,
  windowDesc,
  filtered,
  by,
  onBy,
  itemMode,
  onItemMode,
}: {
  data: CostArtifactMetric
  query: MetricQuery
  words: Words
  windowDesc: string
  filtered: boolean
  by: ShipGroupBy
  onBy: (next: ShipGroupBy) => void
  itemMode: 'shipped' | 'unmerged'
  onItemMode: (mode: 'shipped' | 'unmerged') => void
}) {
  const [splitChart, setSplitChart] = useState(false)
  const activeBy = data.by ?? by
  const canSplit = data.series.length > 1
  const mappedSeries =
    splitChart && canSplit ? data.series.map((s) => ({ ...s, label: costGroupLabel(activeBy, s.key, s.label) })) : []
  const cur = data.kpi.current
  const options = SHIP_GROUPS[data.kind]
  const option = options.find((o) => o.value === activeBy) ?? options[0]!

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>{words.costTitle}</CardTitle>
            <CardDescription>
              {windowDesc}
              {filtered && cur.count > 0 && cur.costPerUnit != null
                ? ` · ${usd(cur.costPerUnit)} avg across ${cur.count} ${cur.count === 1 ? words.unit : words.units}`
                : ''}
            </CardDescription>
          </div>
          {canSplit ? (
            <button
              type="button"
              onClick={() => setSplitChart((s) => !s)}
              aria-pressed={splitChart}
              className={cn(
                'rounded-control border px-2.5 py-1 text-[12px] transition-colors',
                splitChart ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-fg hover:text-fg',
              )}
            >
              {splitChart ? 'Grouped lines' : 'Split by group'}
            </button>
          ) : null}
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          <CostTrendChart buckets={data.buckets} points={data.throughput} series={mappedSeries} noun={words.flow} />
          {mappedSeries.length ? (
            <div className="flex flex-wrap gap-4 text-[12px] text-muted-fg">
              {mappedSeries.map((s, i) => (
                <span key={s.key} className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm" style={{ background: seriesColor(i) }} />
                  {s.label}
                </span>
              ))}
            </div>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>{`${words.costTitle} by ${option.label.toLowerCase()}`}</CardTitle>
            <CardDescription>{windowDesc}</CardDescription>
          </div>
          {options.length > 1 ? (
            <label className="flex items-center gap-2 text-[13px] text-muted-fg">
              By
              <Select className="w-[150px]" value={by} onChange={(e) => onBy(e.target.value as ShipGroupBy)}>
                {options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </label>
          ) : null}
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          <CostBreakdown
            rows={data.breakdown.map((g) => ({ ...g, label: costGroupLabel(activeBy, g.key, g.label) }))}
            overall={cur.costPerUnit}
          />
          {cur.costPerUnit != null && data.breakdown.length > 0 ? (
            <p className="text-[12px] text-muted-fg">{`Dashed line: overall average (${usd(cur.costPerUnit)})`}</p>
          ) : null}
        </CardBody>
      </Card>

      <CostItemsPanel
        query={query}
        kind={data.kind}
        words={words}
        windowDesc={windowDesc}
        mode={itemMode}
        onMode={onItemMode}
      />

      <BurnPanel
        data={data}
        words={words}
        windowDesc={windowDesc}
        onViewUnmerged={() => {
          onItemMode('unmerged')
          document.getElementById('cost-items')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }}
      />

      <ThroughputPanel data={data} words={words} windowDesc={windowDesc} />
    </>
  )
}

function statusBadge(kind: ArtifactKind, status: string | null, wontDo: boolean) {
  if (wontDo) return <Badge tone="warn">Won&apos;t do</Badge>
  const s = (status ?? '').toLowerCase()
  if (s === 'merged' || s === 'done') return <Badge tone="primary">{s === 'merged' ? 'Merged' : 'Done'}</Badge>
  if (s === 'closed') return <Badge>Closed</Badge>
  if (s === 'open') return <Badge>Open</Badge>
  const label = status ? status.charAt(0).toUpperCase() + status.slice(1) : kind === 'pr' ? 'Open' : 'In progress'
  return <Badge>{label}</Badge>
}

function CostItemsPanel({
  query,
  kind,
  words,
  windowDesc,
  mode,
  onMode,
}: {
  query: MetricQuery
  kind: ArtifactKind
  words: Words
  windowDesc: string
  mode: 'shipped' | 'unmerged'
  onMode: (next: 'shipped' | 'unmerged') => void
}) {
  const [showAll, setShowAll] = useState(false)
  const [data, setData] = useState<{ rows: CostArtifactItem[]; totalRows: number; totalSpend: number } | null>(null)
  const { by: _by, ...listQuery } = query
  const key = JSON.stringify({ ...listQuery, mode })

  useEffect(() => {
    setShowAll(false)
  }, [key])

  useEffect(() => {
    let live = true
    metricsApi
      .costItems(JSON.parse(JSON.stringify(listQuery)) as MetricQuery, {
        status: mode,
        limit: showAll ? undefined : ITEMS_PAGE,
      })
      .then((d) => live && setData(d))
      .catch(() => live && setData(null))
    return () => {
      live = false
    }
  }, [key, showAll, listQuery, mode])

  const pr = kind === 'pr'
  const maxSpend = useMemo(() => Math.max(...(data?.rows.map((r) => r.spend) ?? [0]), 0.01), [data])
  const th =
    'sticky top-0 z-10 border-b border-border bg-surface px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
  const td = 'border-b border-border px-2.5 py-2 align-middle'
  const num = 'text-right font-mono text-[12px]'

  return (
    <Card id="cost-items">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle>{words.tableTitle}</CardTitle>
          <CardDescription>
            {windowDesc}
            {data ? ` · ${data.totalRows} ${data.totalRows === 1 ? words.unit : words.units}` : ''}
          </CardDescription>
        </div>
        <Seg
          options={[
            { value: 'shipped' as const, label: 'Shipped' },
            { value: 'unmerged' as const, label: pr ? 'Open & unmerged' : 'Open & unfinished' },
          ]}
          value={mode}
          onChange={onMode}
        />
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {!data ? (
          <div className="h-24 animate-pulse rounded-control bg-muted/60" />
        ) : !data.rows.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">
            {mode === 'shipped'
              ? `No ${words.verb} ${words.units} in this time range.`
              : `No open or unmerged ${words.units} with spend in this time range.`}
          </p>
        ) : (
          <>
            <div className="max-h-[420px] overflow-auto">
              <table className="w-full border-collapse text-[13.5px]">
                <thead>
                  <tr>
                    <th className={cn(th, 'text-left')}>{pr ? 'Pull request' : 'Ticket'}</th>
                    <th className={cn(th, 'text-left')}>Status</th>
                    <th className={cn(th, 'text-left')}>{pr ? 'Size' : 'Type'}</th>
                    <th className={cn(th, 'text-right')}>Spend</th>
                    <th className={cn(th, 'text-right')}>
                      {mode === 'shipped' ? (pr ? 'Merged' : 'Closed') : 'Last activity'}
                    </th>
                    <th className={cn(th, 'text-right')}>Sessions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => {
                    const label = pr ? `${r.repo ?? ''} #${r.ident ?? ''}`.trim() : (r.ident ?? r.id)
                    const sizeBand = pr ? complexityBucket(r.complexity) : null
                    const pctWidth = Math.min(100, Math.max(2, (r.spend / maxSpend) * 100))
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
                        <td className={td}>{statusBadge(kind, r.status, r.wontDo)}</td>
                        <td className={cn(td, 'text-muted-fg')}>
                          {pr ? (
                            sizeBand ? (
                              <Badge title={`${r.complexity} lines`}>{SIZE_LABELS[sizeBand]}</Badge>
                            ) : (
                              '—'
                            )
                          ) : (
                            (r.issueType ?? '—')
                          )}
                        </td>
                        <td className={cn(td, num, 'min-w-[140px]')}>
                          <div className="flex items-center justify-end gap-2">
                            <span className="hidden h-2 w-14 overflow-hidden rounded-xs bg-muted sm:inline-block">
                              <span
                                className="block h-full bg-primary/70"
                                style={{ width: `${pctWidth.toFixed(0)}%` }}
                              />
                            </span>
                            <span className="font-semibold">{usd(r.spend)}</span>
                          </div>
                        </td>
                        <td className={cn(td, num)}>{formatDateShort(r.lastTs)}</td>
                        <td className={cn(td, 'text-right')}>
                          {r.sessions > 0 ? (
                            <button
                              type="button"
                              className="whitespace-nowrap font-mono text-[12px] text-primary hover:underline"
                              onClick={() => {
                                const p = new URLSearchParams({
                                  win: 'all',
                                  artifact: r.id,
                                  artifactLabel: label,
                                  linked: '1',
                                })
                                if (!pr) p.set('subtree', '1')
                                navigate(`/sessions?${p}`)
                              }}
                            >
                              {r.sessions} →
                            </button>
                          ) : (
                            <span className="font-mono text-[12px] text-muted-fg">0</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            {!showAll && data.totalRows > data.rows.length ? (
              <div>
                <Button variant="outline" size="sm" onClick={() => setShowAll(true)}>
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

function BurnPanel({
  data,
  words,
  windowDesc,
  onViewUnmerged,
}: {
  data: CostArtifactMetric
  words: Words
  windowDesc: string
  onViewUnmerged: () => void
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
    const unmerged = Math.max(0, attributed - shipped)
    const unlinked = Math.max(0, spend - attributed)
    return { spend, shipped, unmerged, unlinked }
  }, [data])

  const points = useMemo(
    () =>
      data.burn.map((r) => ({
        bucket: r.bucket,
        shipped: r.shippedSpend,
        unmerged: Math.max(0, r.attributedSpend - r.shippedSpend),
        unlinked: Math.max(0, r.spend - r.attributedSpend),
      })),
    [data],
  )

  const kindLabel = {
    shipped: `Shipped ${words.units}`,
    unmerged: data.kind === 'pr' ? 'Open / unmerged PRs' : 'Open / unfinished tickets',
    unlinked: `No ${words.unit} linked`,
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Session spend by outcome</CardTitle>
        <CardDescription>{windowDesc}</CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {totals.spend > 0 ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
            <span className="font-medium">{usd(totals.spend)} total</span>
            <span className="text-muted-fg">·</span>
            <span>
              {usd(totals.shipped)} shipped ({sharePct(totals.shipped, totals.spend)})
            </span>
            {totals.unmerged > 0.005 ? (
              <>
                <span className="text-muted-fg">·</span>
                <button type="button" onClick={onViewUnmerged} className="text-primary hover:underline">
                  {usd(totals.unmerged)} {data.kind === 'pr' ? 'open/unmerged' : 'open/unfinished'} →
                </button>
              </>
            ) : null}
            {totals.unlinked > 0.005 ? (
              <>
                <span className="text-muted-fg">·</span>
                <span className="text-muted-fg">{usd(totals.unlinked)} unlinked</span>
              </>
            ) : null}
          </div>
        ) : null}
        <SpendOutcomeChart buckets={data.buckets} points={points} kindLabel={kindLabel} />
        <div className="flex flex-wrap gap-4 text-[12px] text-muted-fg">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-primary" />
            {kindLabel.shipped}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-warn" />
            {kindLabel.unmerged}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: '#d0d5dd' }} />
            {kindLabel.unlinked}
          </span>
        </div>
      </CardBody>
    </Card>
  )
}

function ThroughputPanel({ data, words, windowDesc }: { data: CostArtifactMetric; words: Words; windowDesc: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{words.flow}</CardTitle>
        <CardDescription>{windowDesc}</CardDescription>
      </CardHeader>
      <CardBody>
        <LineChart
          buckets={data.buckets}
          points={data.throughput.map((r) => ({
            bucket: r.bucket,
            y: r.count,
            spend: r.spend,
            costPerUnit: r.costPerUnit,
          }))}
          label={words.flow}
        />
      </CardBody>
    </Card>
  )
}
