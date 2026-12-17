/**
 * Time to ship panels on the Metrics tab (docs/internal/metrics.md §5, docs/internal/metrics-ux.md):
 *
 * - Median time to ship over time (single-axis line chart; shipped count in tooltip)
 * - Time to ship by repository / size / type (populated by default with inline selector)
 * - Merged PRs / Closed tickets table (scrollable with sticky header and linked `Sessions →`)
 */
import { useEffect, useState } from 'react'
import {
  metrics as metricsApi,
  type ArtifactKind,
  type MetricQuery,
  type ShipGroupBy,
  type ShippedItem,
  type TimeToShipMetric,
} from '@/lib/api'
import { BreakdownBars, dur, formatDateShort, seriesColor, ShipTrendChart } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Select } from '@/components/ui/input'
import { Badge } from '@/components/ui/misc'
import { complexityBucket, SIZE_LABELS } from '@/lib/pr-table'
import { navigate } from '@/router'
import { cn } from '@/lib/utils'

const SHIPPED_PAGE = 25

export interface ShipWords {
  unit: string
  units: string
  verb: string
  flow: string
}

export const SHIP_GROUPS: Record<ArtifactKind, ReadonlyArray<{ value: ShipGroupBy; label: string }>> = {
  pr: [
    { value: 'repo', label: 'Repository' },
    { value: 'size', label: 'Size' },
  ],
  ticket: [{ value: 'type', label: 'Type' }],
}

export function defaultShipGroup(kind: ArtifactKind): ShipGroupBy {
  return kind === 'pr' ? 'repo' : 'type'
}

function groupLabel(by: ShipGroupBy, key: string, label: string): string {
  if (by === 'size') return key === 'none' ? 'No size' : (SIZE_LABELS[key as keyof typeof SIZE_LABELS] ?? key)
  if (key === 'none') return by === 'type' ? 'No type' : 'No repository'
  return label
}

export function TimeToShipPanels({
  data,
  query,
  words,
  windowDesc,
  filtered,
  by,
  onBy,
}: {
  data: TimeToShipMetric
  query: MetricQuery
  words: ShipWords
  windowDesc: string
  filtered: boolean
  by: ShipGroupBy
  onBy: (next: ShipGroupBy) => void
}) {
  const [splitChart, setSplitChart] = useState(false)
  const canSplit = data.series.length > 1
  return (
    <>
      <RatePanel
        data={data}
        words={words}
        windowDesc={windowDesc}
        filtered={filtered}
        splitChart={splitChart && canSplit}
        canSplit={canSplit}
        onToggleSplit={() => setSplitChart((s) => !s)}
      />
      <BreakdownPanel data={data} windowDesc={windowDesc} by={by} onBy={onBy} />
      <ShippedPanel query={query} words={words} windowDesc={windowDesc} />
    </>
  )
}

function RatePanel({
  data,
  words,
  windowDesc,
  filtered,
  splitChart,
  canSplit,
  onToggleSplit,
}: {
  data: TimeToShipMetric
  words: ShipWords
  windowDesc: string
  filtered: boolean
  splitChart: boolean
  canSplit: boolean
  onToggleSplit: () => void
}) {
  const activeBy = data.by ?? defaultShipGroup(data.kind)
  const series = splitChart ? data.series.map((s) => ({ ...s, label: groupLabel(activeBy, s.key, s.label) })) : []
  const cur = data.kpi.current
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>Median time to ship</CardTitle>
          <CardDescription>
            {windowDesc}
            {filtered && cur.count > 0
              ? ` · ${dur(cur.hours)} median across ${cur.count} ${cur.count === 1 ? words.unit : words.units}`
              : ''}
          </CardDescription>
        </div>
        {canSplit ? (
          <button
            type="button"
            onClick={onToggleSplit}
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
        <ShipTrendChart buckets={data.buckets} points={data.points} series={series} noun={words.flow} />
        {series.length ? (
          <div className="flex flex-wrap gap-4 text-[12px] text-muted-fg">
            {series.map((s, i) => (
              <span key={s.key} className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ background: seriesColor(i) }} />
                {s.label}
              </span>
            ))}
          </div>
        ) : null}
      </CardBody>
    </Card>
  )
}

function BreakdownPanel({
  data,
  windowDesc,
  by,
  onBy,
}: {
  data: TimeToShipMetric
  windowDesc: string
  by: ShipGroupBy
  onBy: (next: ShipGroupBy) => void
}) {
  const options = SHIP_GROUPS[data.kind]
  const activeBy = data.by ?? by
  const option = options.find((o) => o.value === activeBy) ?? options[0]!
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle>{`Time to ship by ${option.label.toLowerCase()}`}</CardTitle>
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
        <BreakdownBars
          rows={data.breakdown.map((g) => ({ ...g, label: groupLabel(activeBy, g.key, g.label) }))}
          overall={data.kpi.current.hours}
        />
        {data.kpi.current.hours != null && data.breakdown.length > 0 ? (
          <p className="text-[12px] text-muted-fg">{`Dashed line: overall median (${dur(data.kpi.current.hours)})`}</p>
        ) : null}
      </CardBody>
    </Card>
  )
}

function ShippedPanel({ query, words, windowDesc }: { query: MetricQuery; words: ShipWords; windowDesc: string }) {
  const [sort, setSort] = useState<'shipped' | 'time'>('shipped')
  const [showAll, setShowAll] = useState(false)
  const [data, setData] = useState<{ rows: ShippedItem[]; totalRows: number } | null>(null)
  const { by: _by, ...listQuery } = query
  const key = JSON.stringify(listQuery)

  useEffect(() => {
    setShowAll(false)
  }, [key])

  useEffect(() => {
    let live = true
    metricsApi
      .shipped(JSON.parse(key) as MetricQuery, { sort, limit: showAll ? undefined : SHIPPED_PAGE })
      .then((d) => live && setData(d))
      .catch(() => live && setData(null))
    return () => {
      live = false
    }
  }, [key, sort, showAll])

  const pr = query.kind === 'pr'
  const th =
    'sticky top-0 z-10 border-b border-border bg-surface px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
  const td = 'border-b border-border px-2.5 py-2 align-middle'
  const num = 'text-right font-mono text-[12px]'
  const sortHead = (value: 'shipped' | 'time', label: string) => (
    <button
      type="button"
      onClick={() => setSort(value)}
      className={cn('uppercase tracking-[0.05em] hover:text-fg', sort === value && 'text-fg')}
      title={value === 'time' ? 'Slowest first' : 'Newest first'}
    >
      {label}
      {sort === value ? ' ↓' : ''}
    </button>
  )
  return (
    <Card>
      <CardHeader>
        <CardTitle>{words.flow}</CardTitle>
        <CardDescription>
          {windowDesc}
          {data ? ` · ${data.totalRows} ${words.verb}` : ''}
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {!data ? (
          <div className="h-24 animate-pulse rounded-control bg-muted/60" />
        ) : !data.rows.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">
            No {words.verb} {words.units} in this time range.
          </p>
        ) : (
          <>
            <div className="max-h-[420px] overflow-auto">
              <table className="w-full border-collapse text-[13.5px]">
                <thead>
                  <tr>
                    <th className={cn(th, 'text-left')}>{pr ? 'Pull request' : 'Ticket'}</th>
                    <th className={cn(th, 'text-left')}>{pr ? 'Repository' : 'Type'}</th>
                    <th className={cn(th, 'text-right')}>Started</th>
                    <th className={cn(th, 'text-right')}>{sortHead('shipped', pr ? 'Merged' : 'Closed')}</th>
                    <th className={cn(th, 'text-right')}>{sortHead('time', 'Time to ship')}</th>
                    <th className={th} />
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => {
                    const label = pr ? `#${r.ident ?? ''}` : (r.ident ?? r.id)
                    const sizeBand = pr ? complexityBucket(r.complexity) : null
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
                          {sizeBand ? (
                            <Badge className="ml-1.5" title={`${r.complexity} lines`}>
                              {SIZE_LABELS[sizeBand]}
                            </Badge>
                          ) : null}
                          {r.title ? <span className="ml-2 text-muted-fg">{r.title}</span> : null}
                        </td>
                        <td className={cn(td, 'text-muted-fg')}>{pr ? r.repo : (r.issueType ?? '—')}</td>
                        <td className={cn(td, num)}>{formatDateShort(r.startedAt)}</td>
                        <td className={cn(td, num)}>{formatDateShort(r.completedAt)}</td>
                        <td className={cn(td, num, 'font-semibold')}>{dur(r.hours)}</td>
                        <td className={cn(td, 'text-right')}>
                          <button
                            type="button"
                            className="whitespace-nowrap text-[12px] text-primary hover:underline"
                            onClick={() => {
                              const p = new URLSearchParams({
                                win: 'all',
                                artifact: r.id,
                                artifactLabel: pr ? `${r.repo ?? ''} #${r.ident ?? ''}` : (r.ident ?? r.id),
                                linked: '1',
                              })
                              if (!pr) p.set('subtree', '1')
                              navigate(`/sessions?${p}`)
                            }}
                          >
                            Sessions →
                          </button>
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
