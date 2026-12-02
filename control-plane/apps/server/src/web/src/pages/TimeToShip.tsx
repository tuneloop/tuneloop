/**
 * Time to ship's panels on the Metrics tab (docs/metrics.md §5): the shape of
 * enterprise's mocked section (apps/server/src/client/metrics/timeToShip.ts,
 * its V2), less its "where the time goes" stages, its author and team
 * breakdowns, and its AI-assisted tag:
 *
 * - shipping rate and speed: how many shipped per bucket, and their median
 *   time to ship;
 * - the breakdown: the median per repo or size (PRs) or per Jira type
 *   (tickets), fastest first;
 * - the shipped items, newest first or slowest first.
 *
 * The tile, the window, the team and the PR | Ticket switch are the page's
 * (Metrics.tsx).
 */
import { useEffect, useState } from 'react'
import {
  metrics as metricsApi,
  type ArtifactKind,
  type MetricQuery,
  type MetricWindow,
  type ShipGroupBy,
  type ShippedItem,
  type TimeToShipMetric,
} from '@/lib/api'
import { BreakdownBars, ComboChart, dur, seriesColor } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { COMPLEXITY_LABELS } from '@/lib/pr-table'
import { navigate } from '@/router'
import { cn } from '@/lib/utils'

/** How many shipped items show before "Show all". */
const SHIPPED_PAGE = 25

export interface ShipWords {
  unit: string
  units: string
  verb: string
  flow: string
}

/** The breakdowns each kind offers, as the page's "Break down by" options. */
export const SHIP_GROUPS: Record<ArtifactKind, ReadonlyArray<{ value: ShipGroupBy; label: string }>> = {
  pr: [
    { value: 'repo', label: 'Repository' },
    { value: 'size', label: 'Size' },
  ],
  ticket: [{ value: 'type', label: 'Type' }],
}

/** A group's label: a size bucket's name, and a word for the items with none. */
function groupLabel(by: ShipGroupBy, key: string, label: string): string {
  if (by === 'size')
    return key === 'none' ? 'No size' : (COMPLEXITY_LABELS[key as keyof typeof COMPLEXITY_LABELS] ?? key)
  if (key === 'none') return by === 'type' ? 'No type' : 'No repository'
  return label
}

function windowText(win: MetricWindow): string {
  return win === 'all' ? 'all time' : `last ${win} days`
}

export function TimeToShipPanels({
  data,
  query,
  words,
  win,
}: {
  data: TimeToShipMetric
  query: MetricQuery
  words: ShipWords
  win: MetricWindow
}) {
  return (
    <>
      <RatePanel data={data} words={words} win={win} />
      <BreakdownPanel data={data} win={win} />
      <ShippedPanel query={query} words={words} win={win} />
      <p className="text-[12px] text-muted-fg">
        Time to ship runs from when a {words.unit} was {query.kind === 'pr' ? 'opened' : 'created'} or when AI work on
        it began, whichever came first, to when it was {words.verb}. AI work begins at the first spend that reached it,
        or, for a {words.unit} sessions were only linked to, when the first of those sessions started. {words.units} no
        session worked on before they were {words.verb} aren&apos;t counted.
        {query.kind === 'pr'
          ? null
          : " A Jira item's time includes its wait in the backlog. Every level of the Jira tree counts: break down by Type to read epics apart from stories."}
      </p>
    </>
  )
}

/** How many shipped per bucket, and how fast (enterprise's "Shipping rate & speed"). */
function RatePanel({ data, words, win }: { data: TimeToShipMetric; words: ShipWords; win: MetricWindow }) {
  const by = data.by
  const series = by ? data.series.map((s) => ({ ...s, label: groupLabel(by, s.key, s.label) })) : []
  const cur = data.kpi.current
  const prev = data.kpi.previous
  const weeks = spanWeeks(data.buckets.length, data.bucket)
  const rate = weeks > 0 ? Math.round((cur.count / weeks) * 10) / 10 : null
  return (
    <Card>
      <CardHeader>
        <CardTitle>Shipping rate &amp; speed</CardTitle>
        <CardDescription>
          {windowText(win)} · bars: {words.flow} · line: median time to ship
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <ComboChart buckets={data.buckets} points={data.points} series={series} noun={words.flow} />
        <div className="flex flex-wrap gap-4 text-[12px] text-muted-fg">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-primary opacity-30" />
            {words.flow}
          </span>
          {series.length ? (
            series.map((s, i) => (
              <span key={s.key} className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ background: seriesColor(i) }} />
                {s.label}
              </span>
            ))
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-primary" />
              median time to ship
            </span>
          )}
        </div>
        <p className="text-[12px] text-muted-fg">
          {cur.count} {cur.count === 1 ? words.unit : words.units} {words.verb} in the {windowText(win)}
          {rate != null && win !== 'all' ? ` (about ${rate} a week)` : ''}
          {cur.hours != null ? `, median ${dur(cur.hours)} each` : ''}
          {prev ? ` · the ${win} days before: ${prev.count} at ${dur(prev.hours)}` : ''}. Rising bars with a flat or
          falling line is the healthy shape: shipping more without slowing down.
        </p>
      </CardBody>
    </Card>
  )
}

/** Weeks the axis spans, for the rate in the note (enterprise's `bucketsSpanWeeks`). */
function spanWeeks(n: number, bucket: 'day' | 'week' | 'month'): number {
  if (!n) return 0
  if (bucket === 'week') return n
  if (bucket === 'month') return n * 4.35
  return n / 7
}

/** The median per group, fastest first (enterprise's "Ship time by dimension"). */
function BreakdownPanel({ data, win }: { data: TimeToShipMetric; win: MetricWindow }) {
  const by = data.by
  const option = by ? SHIP_GROUPS[data.kind].find((o) => o.value === by) : undefined
  return (
    <Card>
      <CardHeader>
        <CardTitle>{option ? `Time to ship by ${option.label.toLowerCase()}` : 'Time to ship by group'}</CardTitle>
        {option ? <CardDescription>{windowText(win)} · fastest first</CardDescription> : null}
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {!by ? (
          <p className="text-[13px] text-muted-fg">
            Pick a <strong>Break down by</strong> above to split time to ship{' '}
            {data.kind === 'pr' ? 'by repository or by size' : 'by Jira type'}. The chart above splits with it.
          </p>
        ) : (
          <>
            <BreakdownBars
              rows={data.breakdown.map((g) => ({ ...g, label: groupLabel(by, g.key, g.label) }))}
              overall={data.kpi.current.hours}
            />
            <p className="text-[12px] text-muted-fg">
              {data.kpi.current.hours != null
                ? `Dashed line: the window's overall median (${dur(data.kpi.current.hours)}).`
                : ''}
              {by === 'size' ? " Size is the PR's changed lines, in the size filter's buckets." : ''}
            </p>
          </>
        )}
      </CardBody>
    </Card>
  )
}

/** The items behind the numbers (enterprise's "Shipped artifacts"). */
function ShippedPanel({ query, words, win }: { query: MetricQuery; words: ShipWords; win: MetricWindow }) {
  const [sort, setSort] = useState<'shipped' | 'time'>('shipped')
  const [showAll, setShowAll] = useState(false)
  const [data, setData] = useState<{ rows: ShippedItem[]; totalRows: number } | null>(null)
  const key = JSON.stringify(query)

  // A new kind, window, team or filter starts the list over at its first page.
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
  const th = 'border-b border-border px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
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
          {windowText(win)}
          {data ? ` · ${data.totalRows} ${words.verb}` : ''}
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {!data ? (
          <div className="text-sm text-muted-fg">Loading…</div>
        ) : !data.rows.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">
            No {words.units} {words.verb} in this window. Try a wider one.
          </p>
        ) : (
          <>
            <div className="overflow-x-auto">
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
                        <td className={cn(td, 'text-muted-fg')}>{pr ? r.repo : (r.issueType ?? '—')}</td>
                        <td className={cn(td, num)}>{r.startedAt.slice(0, 10)}</td>
                        <td className={cn(td, num)}>{r.completedAt.slice(0, 10)}</td>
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
                              })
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
