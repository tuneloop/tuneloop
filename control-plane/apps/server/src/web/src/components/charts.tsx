/**
 * The Metrics tab's charts (docs/internal/metrics-ux.md): hand-rolled responsive SVGs
 * with interactive React hover popovers, column highlight bands, human-readable
 * calendar tick labels, and consistent number formatting.
 */
import { useState, type ReactNode } from 'react'

const W = 920
const PAD_R = 16
const PAD_T = 16
const PAD_B = 28
const GRID = 'var(--color-border)'
const FILL = 'var(--color-primary)'
const WARN = 'var(--color-warn)'
const UNLINKED = '#d0d5dd'
const BAD = 'var(--color-danger)'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export function usd(n: number): string {
  const v = Number(n) || 0
  return (
    '$' +
    v.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  )
}

/** Share percentage that never rounds 99.7% up to 100% (or 0.2% down to 0%) when a remainder exists. */
export function sharePct(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return '0%'
  if (part >= whole) return '100%'
  const p = (part / whole) * 100
  if (p > 99) return '>99%'
  if (p < 1) return '<1%'
  return Math.round(p) + '%'
}

/** Clean USD top so 0 / 0.5 / 1 gridlines land on round dollar amounts. */
function niceUsdTop(maxV: number): number {
  if (maxV <= 0) return 10
  if (maxV <= 1) return 1
  const exp = Math.pow(10, Math.floor(Math.log10(maxV)))
  const frac = maxV / exp
  const step = frac <= 1.2 ? 1.2 : frac <= 2 ? 2 : frac <= 4 ? 4 : frac <= 5 ? 5 : frac <= 8 ? 8 : 10
  const raw = step * exp
  return raw >= 10 ? Math.ceil(raw / 2) * 2 : raw
}

function axisUsd(n: number, top: number): string {
  if (n === 0) return '$0'
  if (top >= 20) return '$' + Math.round(n).toLocaleString('en-US')
  return usd(n)
}

/**
 * Hours as a duration: minutes under an hour, hours with one decimal under a
 * day, else days with one decimal.
 */
export function dur(hours: number | null | undefined): string {
  if (hours == null) return '—'
  if (hours < 1) return Math.round(hours * 60) + 'm'
  if (hours < 24) return Math.round(hours * 10) / 10 + 'h'
  return Math.round((hours / 24) * 10) / 10 + 'd'
}

const SERIES = ['#0f7a55', '#b8860b', '#b4452f', '#3b6ea5', '#7d5ba6', '#1b8a8a', '#a65c2e', '#6b8e23']

export function seriesColor(i: number): string {
  return SERIES[i % SERIES.length]!
}

export function count(n: number): string {
  return Math.round(Number(n) || 0).toLocaleString('en-US')
}

function isoWeekMondayUtc(year: number, week: number): Date {
  const jan4 = new Date(Date.UTC(year, 0, 4))
  const dow = (jan4.getUTCDay() + 6) % 7
  const week1Mon = Date.UTC(year, 0, 4 - dow)
  return new Date(week1Mon + (week - 1) * 7 * 86_400_000)
}

function fmtUtcMonthDay(d: Date): string {
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`
}

/** Short X-axis tick label (`Nov 5`, `Oct 5`, `Nov '26`). */
export function formatBucketTick(b: string): string {
  const wk = /^(\d{4})-W(\d{2})$/.exec(b)
  if (wk) {
    const mon = isoWeekMondayUtc(Number(wk[1]), Number(wk[2]))
    return fmtUtcMonthDay(mon)
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b)
  if (day) {
    return `${MONTHS[Number(day[2]) - 1]} ${Number(day[3])}`
  }
  const mo = /^(\d{4})-(\d{2})$/.exec(b)
  if (mo) {
    return `${MONTHS[Number(mo[2]) - 1]} '${mo[1]!.slice(2)}`
  }
  return b
}

/** Full bucket label for hover tooltips (`Nov 5, 2026`, `Oct 5 – Oct 11, 2026`, `Nov 2026`). */
export function formatBucketLabel(b: string): string {
  const wk = /^(\d{4})-W(\d{2})$/.exec(b)
  if (wk) {
    const mon = isoWeekMondayUtc(Number(wk[1]), Number(wk[2]))
    const sun = new Date(mon.getTime() + 6 * 86_400_000)
    const sameYear = mon.getUTCFullYear() === sun.getUTCFullYear()
    return sameYear
      ? `${fmtUtcMonthDay(mon)} – ${fmtUtcMonthDay(sun)}, ${sun.getUTCFullYear()}`
      : `${fmtUtcMonthDay(mon)}, ${mon.getUTCFullYear()} – ${fmtUtcMonthDay(sun)}, ${sun.getUTCFullYear()}`
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b)
  if (day) {
    return `${MONTHS[Number(day[2]) - 1]} ${Number(day[3])}, ${day[1]}`
  }
  const mo = /^(\d{4})-(\d{2})$/.exec(b)
  if (mo) {
    return `${MONTHS[Number(mo[2]) - 1]} ${mo[1]}`
  }
  return b
}

/** Short date for tables (`Nov 19, 2026`). */
export function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return '—'
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (m) return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`
}

function XTick({ x, y, text, left, right }: { x: number; y: number; text: string; left: number; right: number }) {
  const half = text.length * 3.1
  let anchor: 'middle' | 'start' | 'end' = 'middle'
  let tx = x
  if (x - half < left) {
    anchor = 'start'
    tx = left
  } else if (x + half > right) {
    anchor = 'end'
    tx = right
  }
  return (
    <text x={tx.toFixed(1)} y={y} textAnchor={anchor}>
      {text}
    </text>
  )
}

function Empty() {
  return <p className="py-6 text-center text-sm italic text-muted-fg">No data in this time range.</p>
}

const svgText = 'fill-muted-fg text-[10px]'

/** Floating tooltip anchored to the hovered bucket's horizontal position. */
function HoverCard({ xRatio, title, children }: { xRatio: number; title: string; children: ReactNode }) {
  const rightSide = xRatio > 0.58
  return (
    <div
      className="pointer-events-none absolute top-2 z-20 min-w-[170px] max-w-[280px] rounded-control border border-border bg-surface px-3 py-2 text-[12px] text-fg shadow-md"
      style={
        rightSide
          ? { right: `${Math.max(2, (1 - xRatio) * 100 + 2).toFixed(1)}%` }
          : { left: `${Math.max(2, xRatio * 100 + 2).toFixed(1)}%` }
      }
    >
      <div className="mb-1 font-medium text-fg">{title}</div>
      <div className="flex flex-col gap-0.5 text-muted-fg">{children}</div>
    </div>
  )
}

function SwatchRow({ color, label, value }: { color?: string; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {color ? <span className="h-2 w-2 shrink-0 rounded-xs" style={{ background: color }} /> : null}
        <span className="truncate">{label}</span>
      </span>
      <span className="shrink-0 font-mono text-fg">{value}</span>
    </div>
  )
}

/**
 * 3-segment stacked bar per bucket for 100% of developer session spend:
 * Shipped (emerald) + Open/unmerged (amber) + Unlinked sessions (neutral gray).
 */
export function SpendOutcomeChart({
  buckets,
  points,
  kindLabel,
}: {
  buckets: string[]
  points: Array<{ bucket: string; shipped: number; unmerged: number; unlinked: number }>
  kindLabel: { shipped: string; unmerged: string; unlinked: string }
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  if (!buckets.length || !points.some((p) => p.shipped + p.unmerged + p.unlinked > 0)) return <Empty />
  const H = 210
  const maxRaw = Math.max(...points.map((p) => p.shipped + p.unmerged + p.unlinked)) || 1
  const maxV = niceUsdTop(maxRaw)
  const padL = Math.max(48, axisUsd(maxV, maxV).length * 6.5 + 10)
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const n = buckets.length
  const byBucket = new Map(points.map((p) => [p.bucket, p]))
  const yOf = (v: number) => PAD_T + (1 - v / maxV) * plotH
  const base = yOf(0)
  const bw = plotW / n
  const step = Math.max(1, Math.ceil(n / 8))

  const hoveredBucket = hoverIdx != null ? buckets[hoverIdx] : undefined
  const hp = hoveredBucket
    ? (byBucket.get(hoveredBucket) ?? { bucket: hoveredBucket, shipped: 0, unmerged: 0, unlinked: 0 })
    : null

  return (
    <div className="relative" onMouseLeave={() => setHoverIdx(null)}>
      {hoveredBucket && hp ? (
        <HoverCard xRatio={(padL + hoverIdx! * bw + bw / 2) / W} title={formatBucketLabel(hoveredBucket)}>
          <SwatchRow label="Total spend" value={usd(hp.shipped + hp.unmerged + hp.unlinked)} />
          <SwatchRow color={FILL} label={kindLabel.shipped} value={usd(hp.shipped)} />
          <SwatchRow color={WARN} label={kindLabel.unmerged} value={usd(hp.unmerged)} />
          <SwatchRow color={UNLINKED} label={kindLabel.unlinked} value={usd(hp.unlinked)} />
        </HoverCard>
      ) : null}
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
        {[0, 0.5, 1].map((g) => {
          const y = yOf(maxV * g)
          return (
            <g key={g}>
              <line x1={padL} y1={y} x2={W - PAD_R} y2={y} stroke={GRID} />
              <text x={padL - 6} y={y + 3} textAnchor="end">
                {axisUsd(maxV * g, maxV)}
              </text>
            </g>
          )
        })}
        {buckets.map((b, i) => {
          const colX = padL + i * bw
          const x = colX + Math.min(3, bw * 0.12)
          const w = Math.max(2, bw - Math.min(6, bw * 0.24))
          const p = byBucket.get(b)
          const shipped = Math.max(0, p?.shipped ?? 0)
          const unmerged = Math.max(0, p?.unmerged ?? 0)
          const unlinked = Math.max(0, p?.unlinked ?? 0)
          const total = shipped + unmerged + unlinked
          const yShipped = yOf(shipped)
          const yUnmerged = yOf(shipped + unmerged)
          const yTotal = yOf(total)
          return (
            <g key={b}>
              {hoverIdx === i ? (
                <rect x={colX} y={PAD_T} width={bw} height={plotH} fill="var(--color-muted)" opacity={0.6} />
              ) : null}
              {total > 0 ? (
                <>
                  {unlinked > 0 ? (
                    <rect
                      x={x}
                      y={yTotal}
                      width={w}
                      height={Math.max(0, yUnmerged - yTotal)}
                      rx={1.5}
                      fill={UNLINKED}
                    />
                  ) : null}
                  {unmerged > 0 ? (
                    <rect
                      x={x}
                      y={yUnmerged}
                      width={w}
                      height={Math.max(0, yShipped - yUnmerged)}
                      rx={1.5}
                      fill={WARN}
                    />
                  ) : null}
                  {shipped > 0 ? (
                    <rect x={x} y={yShipped} width={w} height={Math.max(0, base - yShipped)} rx={1.5} fill={FILL} />
                  ) : null}
                </>
              ) : null}
              {i % step === 0 ? (
                <XTick x={colX + bw / 2} y={H - PAD_B + 14} text={formatBucketTick(b)} left={padL} right={W - PAD_R} />
              ) : null}
              <rect
                x={colX}
                y={PAD_T}
                width={bw}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
              />
            </g>
          )
        })}
      </svg>
    </div>
  )
}

export type CostTrendPoint = { bucket: string; count: number; spend: number; costPerUnit: number | null }

/**
 * Primary chart for Cost per shipped artifact: average session spend per shipped
 * item over time, broken where nothing shipped, with optional group series.
 */
export function CostTrendChart({
  buckets,
  points,
  series,
  noun,
}: {
  buckets: string[]
  points: CostTrendPoint[]
  series: Array<{ label: string; points: CostTrendPoint[] }>
  noun: string
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  if (!buckets.length || !points.some((p) => p.count > 0)) return <Empty />
  const H = 230
  const byBucket = new Map(points.map((p) => [p.bucket, p]))
  let maxVal = 0
  for (const p of points) if (p.costPerUnit != null) maxVal = Math.max(maxVal, p.costPerUnit)
  for (const s of series) for (const p of s.points) if (p.costPerUnit != null) maxVal = Math.max(maxVal, p.costPerUnit)
  const top = niceUsdTop(maxVal || 10)
  const padL = Math.max(48, axisUsd(top, top).length * 6.5 + 10)
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const n = buckets.length
  const xOf = (i: number) => padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
  const yOf = (v: number) => PAD_T + (1 - v / top) * plotH
  const step = Math.max(1, Math.ceil(n / 8))
  const half = n === 1 ? plotW / 2 : plotW / (n - 1) / 2
  const lines = series.length
    ? series.map((s, i) => ({ label: s.label, points: s.points, color: seriesColor(i) }))
    : [{ label: '', points, color: FILL }]

  const hoveredBucket = hoverIdx != null ? buckets[hoverIdx] : undefined
  const hp = hoveredBucket ? byBucket.get(hoveredBucket) : undefined

  return (
    <div className="relative" onMouseLeave={() => setHoverIdx(null)}>
      {hoveredBucket ? (
        <HoverCard xRatio={xOf(hoverIdx!) / W} title={formatBucketLabel(hoveredBucket)}>
          {series.length ? (
            <>
              <SwatchRow label={noun} value={count(hp?.count ?? 0)} />
              {series.map((s, si) => {
                const sp = s.points.find((q) => q.bucket === hoveredBucket)
                if (!sp || !sp.count) return null
                return (
                  <SwatchRow
                    key={s.label}
                    color={seriesColor(si)}
                    label={s.label}
                    value={`${sp.costPerUnit != null ? usd(sp.costPerUnit) : '—'} · ${count(sp.count)}`}
                  />
                )
              })}
            </>
          ) : hp && hp.count > 0 ? (
            <>
              <SwatchRow color={FILL} label="Avg cost" value={hp.costPerUnit != null ? usd(hp.costPerUnit) : '—'} />
              <SwatchRow label={noun} value={count(hp.count)} />
              <SwatchRow label="Total spend" value={usd(hp.spend)} />
            </>
          ) : (
            <div>No {noun.toLowerCase()}</div>
          )}
        </HoverCard>
      ) : null}
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
        {[0, 0.5, 1].map((g) => {
          const y = yOf(top * g)
          return (
            <g key={g}>
              <line x1={padL} y1={y} x2={W - PAD_R} y2={y} stroke={GRID} />
              <text x={padL - 6} y={y + 3} textAnchor="end">
                {axisUsd(top * g, top)}
              </text>
            </g>
          )
        })}
        {hoverIdx != null ? (
          <line
            x1={xOf(hoverIdx)}
            y1={PAD_T}
            x2={xOf(hoverIdx)}
            y2={H - PAD_B}
            stroke="var(--color-subtle)"
            strokeDasharray="3 3"
          />
        ) : null}
        {lines.map((line) => {
          const at = new Map(line.points.map((p) => [p.bucket, p]))
          let d = ''
          let started = false
          buckets.forEach((b, i) => {
            const p = at.get(b)
            if (p && p.count > 0 && p.costPerUnit != null) {
              d += `${started ? ' L' : 'M'}${xOf(i).toFixed(1)} ${yOf(p.costPerUnit).toFixed(1)}`
              started = true
            } else {
              started = false
            }
          })
          return (
            <g key={line.label || 'all'}>
              <path d={d} fill="none" stroke={line.color} strokeWidth={2} />
              {buckets.map((b, i) => {
                const p = at.get(b)
                return p && p.count > 0 && p.costPerUnit != null ? (
                  <circle
                    key={b}
                    cx={xOf(i)}
                    cy={yOf(p.costPerUnit)}
                    r={hoverIdx === i ? 4.2 : n === 1 ? 5 : 2.8}
                    fill={line.color}
                  />
                ) : null
              })}
            </g>
          )
        })}
        {buckets.map((b, i) =>
          i % step === 0 ? (
            <XTick key={b} x={xOf(i)} y={H - PAD_B + 14} text={formatBucketTick(b)} left={padL} right={W - PAD_R} />
          ) : null,
        )}
        {buckets.map((b, i) => {
          const x0 = n === 1 ? padL : Math.max(padL, xOf(i) - half)
          const x1 = n === 1 ? W - PAD_R : Math.min(W - PAD_R, xOf(i) + half)
          return (
            <rect
              key={b}
              x={x0}
              y={PAD_T}
              width={Math.max(0, x1 - x0)}
              height={plotH}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(i)}
            />
          )
        })}
      </svg>
    </div>
  )
}

/** Dimensional breakdown bars for Cost per shipped artifact, highest cost per item first. */
export function CostBreakdown({
  rows,
  overall,
}: {
  rows: Array<{ key: string; label: string; costPerUnit: number | null; count: number; spend: number }>
  overall: number | null
}) {
  if (!rows.length) return <Empty />
  const maxC = Math.max(...rows.map((r) => r.costPerUnit ?? 0)) || 1
  const top = maxC * 1.25
  const ref = overall != null ? Math.min(100, (overall / top) * 100) : null
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => (
        <div
          key={r.key}
          className="grid grid-cols-[minmax(0,180px)_1fr_auto] items-center gap-3 text-[13px]"
          title={`${r.label}: ${r.costPerUnit != null ? usd(r.costPerUnit) : '—'} avg · ${r.count} (${usd(r.spend)} total)`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: seriesColor(i) }} />
            <span className="truncate">{r.label}</span>
          </div>
          <div className="relative h-3 rounded-sm bg-muted">
            <div
              className="h-3 rounded-sm"
              style={{ width: `${(((r.costPerUnit ?? 0) / top) * 100).toFixed(1)}%`, background: seriesColor(i) }}
            />
            {ref != null ? (
              <div
                className="absolute -top-1 -bottom-1 border-l border-dashed border-fg/60"
                style={{ left: `${ref.toFixed(1)}%` }}
              />
            ) : null}
          </div>
          <div className="whitespace-nowrap text-right font-mono text-[12px]">
            {r.costPerUnit != null ? usd(r.costPerUnit) : '—'} <span className="text-muted-fg">· {count(r.count)}</span>
          </div>
        </div>
      ))}
    </div>
  )
}

/** Shipped count per bucket as a line, with total spend and avg cost per item on hover. */
export function LineChart({
  buckets,
  points,
  label,
}: {
  buckets: string[]
  points: Array<{ bucket: string; y: number; spend?: number; costPerUnit?: number | null }>
  label: string
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  if (!buckets.length || !points.some((p) => p.y !== 0)) return <Empty />
  const H = 220
  const n = buckets.length
  const byBucket = new Map(points.map((p) => [p.bucket, p]))
  const maxV = Math.max(2, Math.ceil(Math.max(...points.map((p) => p.y)) / 2) * 2)
  const padL = Math.ceil(Math.max(...[0, 0.5, 1].map((g) => count(maxV * g).length)) * 6.2) + 12
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const xOf = (i: number) => padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
  const yOf = (v: number) => PAD_T + (1 - v / maxV) * plotH
  const step = Math.max(1, Math.ceil(n / 8))
  const path = buckets
    .map((b, i) => `${i ? 'L' : 'M'}${xOf(i).toFixed(1)} ${yOf(byBucket.get(b)?.y ?? 0).toFixed(1)}`)
    .join(' ')
  const half = plotW / Math.max(1, n - 1) / 2

  const hoveredBucket = hoverIdx != null ? buckets[hoverIdx] : undefined
  const hp = hoveredBucket ? byBucket.get(hoveredBucket) : undefined

  return (
    <div className="relative" onMouseLeave={() => setHoverIdx(null)}>
      {hoveredBucket ? (
        <HoverCard xRatio={xOf(hoverIdx!) / W} title={formatBucketLabel(hoveredBucket)}>
          <SwatchRow color={FILL} label={label} value={count(hp?.y ?? 0)} />
          {hp && hp.y > 0 && hp.spend != null ? (
            <>
              <SwatchRow label="Total spend" value={usd(hp.spend)} />
              {hp.costPerUnit != null ? <SwatchRow label="Avg cost" value={usd(hp.costPerUnit)} /> : null}
            </>
          ) : null}
        </HoverCard>
      ) : null}
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
        {[0, 0.5, 1].map((g) => {
          const y = yOf(maxV * g)
          return (
            <g key={g}>
              <line x1={padL} y1={y} x2={W - PAD_R} y2={y} stroke={GRID} />
              <text x={padL - 6} y={y + 3} textAnchor="end">
                {count(maxV * g)}
              </text>
            </g>
          )
        })}
        {hoverIdx != null ? (
          <line
            x1={xOf(hoverIdx)}
            y1={PAD_T}
            x2={xOf(hoverIdx)}
            y2={H - PAD_B}
            stroke="var(--color-subtle)"
            strokeDasharray="3 3"
          />
        ) : null}
        {buckets.map((b, i) =>
          i % step === 0 ? (
            <XTick key={b} x={xOf(i)} y={H - PAD_B + 14} text={formatBucketTick(b)} left={padL} right={W - PAD_R} />
          ) : null,
        )}
        <path d={path} fill="none" stroke={FILL} strokeWidth={2} />
        {buckets.map((b, i) => (
          <circle
            key={b}
            cx={xOf(i)}
            cy={yOf(byBucket.get(b)?.y ?? 0)}
            r={hoverIdx === i ? 4.2 : n === 1 ? 5 : 2.4}
            fill={FILL}
          />
        ))}
        {buckets.map((b, i) => {
          const x0 = n === 1 ? padL : Math.max(padL, xOf(i) - half)
          const x1 = n === 1 ? W - PAD_R : Math.min(W - PAD_R, xOf(i) + half)
          return (
            <rect
              key={b}
              x={x0}
              y={PAD_T}
              width={x1 - x0}
              height={plotH}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(i)}
            />
          )
        })}
      </svg>
    </div>
  )
}

function niceTop(maxH: number): number {
  if (maxH <= 0) return 24
  if (maxH < 24) return Math.ceil((maxH * 1.15) / 6) * 6
  const days = maxH / 24
  return Math.ceil((days * 1.15) / 0.5) * 0.5 * 24
}

type ShipPoint = { bucket: string; count: number; hours: number | null }

/**
 * Single-axis Median Time to Ship line chart (replaces the dual-axis combo
 * chart; shipped count stays in the hover card).
 */
export function ShipTrendChart({
  buckets,
  points,
  series,
  noun,
}: {
  buckets: string[]
  points: ShipPoint[]
  series: Array<{ label: string; points: ShipPoint[] }>
  noun: string
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  if (!buckets.length || !points.some((p) => p.count > 0)) return <Empty />
  const H = 230
  const padL = 52
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const n = buckets.length
  const byBucket = new Map(points.map((p) => [p.bucket, p]))
  let maxH = 0
  for (const p of points) if (p.hours != null) maxH = Math.max(maxH, p.hours)
  for (const s of series) for (const p of s.points) if (p.hours != null) maxH = Math.max(maxH, p.hours)
  const topH = niceTop(maxH)
  const yOfH = (v: number) => PAD_T + (1 - v / topH) * plotH
  const xOf = (i: number) => padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
  const step = Math.max(1, Math.ceil(n / 8))
  const lines = series.length
    ? series.map((s, i) => ({ label: s.label, points: s.points, color: seriesColor(i) }))
    : [{ label: '', points, color: FILL }]
  const half = n === 1 ? plotW / 2 : plotW / (n - 1) / 2

  const hoveredBucket = hoverIdx != null ? buckets[hoverIdx] : undefined
  const hp = hoveredBucket ? byBucket.get(hoveredBucket) : undefined

  return (
    <div className="relative" onMouseLeave={() => setHoverIdx(null)}>
      {hoveredBucket ? (
        <HoverCard xRatio={xOf(hoverIdx!) / W} title={formatBucketLabel(hoveredBucket)}>
          {series.length ? (
            <>
              <SwatchRow label={noun} value={count(hp?.count ?? 0)} />
              {series.map((s, si) => {
                const sp = s.points.find((q) => q.bucket === hoveredBucket)
                if (!sp || !sp.count) return null
                return (
                  <SwatchRow
                    key={s.label}
                    color={seriesColor(si)}
                    label={s.label}
                    value={`${dur(sp.hours)} · ${count(sp.count)}`}
                  />
                )
              })}
            </>
          ) : hp && hp.count > 0 ? (
            <>
              <SwatchRow color={FILL} label="Median" value={dur(hp.hours)} />
              <SwatchRow label={noun} value={count(hp.count)} />
            </>
          ) : (
            <div>No {noun.toLowerCase()}</div>
          )}
        </HoverCard>
      ) : null}
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
        {[0, 0.5, 1].map((g) => {
          const y = yOfH(topH * g)
          return (
            <g key={g}>
              <line x1={padL} y1={y} x2={W - PAD_R} y2={y} stroke={GRID} />
              <text x={padL - 6} y={y + 3} textAnchor="end">
                {dur(topH * g)}
              </text>
            </g>
          )
        })}
        {hoverIdx != null ? (
          <line
            x1={xOf(hoverIdx)}
            y1={PAD_T}
            x2={xOf(hoverIdx)}
            y2={H - PAD_B}
            stroke="var(--color-subtle)"
            strokeDasharray="3 3"
          />
        ) : null}
        {lines.map((line) => {
          const at = new Map(line.points.map((p) => [p.bucket, p]))
          let d = ''
          let started = false
          buckets.forEach((b, i) => {
            const p = at.get(b)
            if (p && p.hours != null) {
              d += `${started ? ' L' : 'M'}${xOf(i).toFixed(1)} ${yOfH(p.hours).toFixed(1)}`
              started = true
            } else {
              started = false
            }
          })
          return (
            <g key={line.label || 'all'}>
              <path d={d} fill="none" stroke={line.color} strokeWidth={2} />
              {buckets.map((b, i) => {
                const p = at.get(b)
                return p && p.hours != null ? (
                  <circle
                    key={b}
                    cx={xOf(i)}
                    cy={yOfH(p.hours)}
                    r={hoverIdx === i ? 4.2 : n === 1 ? 5 : 2.8}
                    fill={line.color}
                  />
                ) : null
              })}
            </g>
          )
        })}
        {buckets.map((b, i) =>
          i % step === 0 ? (
            <XTick key={b} x={xOf(i)} y={H - PAD_B + 14} text={formatBucketTick(b)} left={padL} right={W - PAD_R} />
          ) : null,
        )}
        {buckets.map((b, i) => {
          const x0 = Math.max(padL, xOf(i) - half)
          const x1 = Math.min(W - PAD_R, xOf(i) + half)
          return (
            <rect
              key={b}
              x={x0}
              y={PAD_T}
              width={Math.max(0, x1 - x0)}
              height={plotH}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(i)}
            />
          )
        })}
      </svg>
    </div>
  )
}

/** Dimensional breakdown bars for Time to Ship, fastest first. */
export function BreakdownBars({
  rows,
  overall,
}: {
  rows: Array<{ key: string; label: string; hours: number | null; count: number }>
  overall: number | null
}) {
  if (!rows.length) return <Empty />
  const maxH = Math.max(...rows.map((r) => r.hours ?? 0)) || 1
  const top = maxH * 1.25
  const ref = overall != null ? Math.min(100, (overall / top) * 100) : null
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => (
        <div
          key={r.key}
          className="grid grid-cols-[minmax(0,180px)_1fr_auto] items-center gap-3 text-[13px]"
          title={`${r.label}: ${dur(r.hours)} median · ${r.count}`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: seriesColor(i) }} />
            <span className="truncate">{r.label}</span>
          </div>
          <div className="relative h-3 rounded-sm bg-muted">
            <div
              className="h-3 rounded-sm"
              style={{ width: `${(((r.hours ?? 0) / top) * 100).toFixed(1)}%`, background: seriesColor(i) }}
            />
            {ref != null ? (
              <div
                className="absolute -top-1 -bottom-1 border-l border-dashed border-fg/60"
                style={{ left: `${ref.toFixed(1)}%` }}
              />
            ) : null}
          </div>
          <div className="whitespace-nowrap text-right font-mono text-[12px]">
            {dur(r.hours)} <span className="text-muted-fg">· {count(r.count)}</span>
          </div>
        </div>
      ))}
    </div>
  )
}

export function pct(r: number | null | undefined): string {
  return r == null ? '—' : (r * 100).toFixed(1) + '%'
}

type RatePoint = { bucket: string; num: number; denom: number; rate: number | null; maturing: boolean }

/**
 * Defect rate per bucket as bars (or grouped bars per dimension), with a single
 * column-level hover card so narrow grouped bars don't require pixel-hunting.
 */
export function RateBars({
  buckets,
  points,
  series,
}: {
  buckets: string[]
  points: RatePoint[]
  series: Array<{ label: string; points: RatePoint[] }>
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const lines = series.length
    ? series.map((s, i) => ({ label: s.label, points: s.points, color: seriesColor(i) }))
    : [{ label: '', points, color: BAD }]
  if (!buckets.length || !lines.some((l) => l.points.some((p) => p.denom > 0))) return <Empty />
  const H = 230
  const padL = 48
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const n = buckets.length
  let maxR = 0
  for (const l of lines) for (const p of l.points) if (p.rate != null) maxR = Math.max(maxR, p.rate)
  const top = Math.min(1, Math.max(0.05, Math.ceil((maxR * 1.15) / 0.05) * 0.05))
  const yOf = (v: number) => PAD_T + (1 - v / top) * plotH
  const base = yOf(0)
  const bw = plotW / n
  const k = lines.length
  const gpad = k > 1 ? Math.min(8, bw * 0.18) : Math.min(6, bw * 0.2)
  const sw = Math.max(1.5, (bw - gpad) / k)
  const step = Math.max(1, Math.ceil(n / 8))
  const at = lines.map((l) => new Map(l.points.map((p) => [p.bucket, p])))
  const overallAt = new Map(points.map((p) => [p.bucket, p]))

  const hoveredBucket = hoverIdx != null ? buckets[hoverIdx] : undefined
  const ho = hoveredBucket ? overallAt.get(hoveredBucket) : undefined

  return (
    <div className="relative" onMouseLeave={() => setHoverIdx(null)}>
      {hoveredBucket ? (
        <HoverCard xRatio={(padL + hoverIdx! * bw + bw / 2) / W} title={formatBucketLabel(hoveredBucket)}>
          {series.length ? (
            <>
              <SwatchRow
                label="Overall"
                value={ho && ho.denom > 0 ? `${pct(ho.rate)} (${ho.num}/${ho.denom})` : '0 PRs'}
              />
              {lines.map((l, si) => {
                const p = at[si]!.get(hoveredBucket)
                if (!p || p.denom <= 0) return null
                return (
                  <SwatchRow
                    key={l.label}
                    color={l.color}
                    label={l.label}
                    value={`${pct(p.rate)} (${p.num}/${p.denom})`}
                  />
                )
              })}
              {ho?.maturing ? <div className="mt-0.5 text-[11px] italic">Detection window still open</div> : null}
            </>
          ) : ho && ho.denom > 0 ? (
            <>
              <SwatchRow color={BAD} label="Defect rate" value={pct(ho.rate)} />
              <SwatchRow label="PRs with bugs" value={`${ho.num} of ${ho.denom}`} />
              {ho.maturing ? <div className="mt-0.5 text-[11px] italic">Detection window still open</div> : null}
            </>
          ) : (
            <div>No merged PRs</div>
          )}
        </HoverCard>
      ) : null}
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
        <defs>
          {lines.map((l, i) => (
            <pattern
              key={i}
              id={`rate-hatch-${i}`}
              width={5}
              height={5}
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width={5} height={5} fill={l.color} fillOpacity={0.16} />
              <line x1={0} y1={0} x2={0} y2={5} stroke={l.color} strokeWidth={2} />
            </pattern>
          ))}
        </defs>
        {[0, 0.5, 1].map((g) => {
          const y = yOf(top * g)
          return (
            <g key={g}>
              <line x1={padL} y1={y} x2={W - PAD_R} y2={y} stroke={GRID} />
              <text x={padL - 6} y={y + 3} textAnchor="end">
                {(top * g * 100).toFixed(0)}%
              </text>
            </g>
          )
        })}
        {buckets.map((b, i) => {
          const colX = padL + i * bw
          return (
            <g key={b}>
              {hoverIdx === i ? (
                <rect x={colX} y={PAD_T} width={bw} height={plotH} fill="var(--color-muted)" opacity={0.6} />
              ) : null}
              {lines.map((l, si) => {
                const p = at[si]!.get(b)
                if (!p || p.denom <= 0 || p.rate == null) return null
                const x = colX + gpad / 2 + si * sw
                const w = Math.max(1, sw - (k > 1 ? 0.6 : 0))
                const y = yOf(p.rate)
                const h = Math.max(1.5, base - y)
                return (
                  <rect
                    key={si}
                    x={x}
                    y={base - h}
                    width={w}
                    height={h}
                    rx={k > 1 ? 1 : 2}
                    fill={p.maturing ? `url(#rate-hatch-${si})` : l.color}
                  />
                )
              })}
              {i % step === 0 ? (
                <XTick x={colX + bw / 2} y={H - PAD_B + 14} text={formatBucketTick(b)} left={padL} right={W - PAD_R} />
              ) : null}
              <rect
                x={colX}
                y={PAD_T}
                width={bw}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
              />
            </g>
          )
        })}
      </svg>
    </div>
  )
}

/** Defect rate per group, highest rate first, with optional per-row hover hints. */
export function RateBreakdown({
  rows,
  overall,
  hints,
}: {
  rows: Array<{ label: string; num: number; denom: number; rate: number | null }>
  overall: number | null
  hints?: Record<string, string>
}) {
  if (!rows.length) return <Empty />
  const maxR = Math.max(...rows.map((r) => r.rate ?? 0)) || 0.01
  const top = maxR * 1.25
  const ref = overall != null ? Math.min(100, (overall / top) * 100) : null
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => {
        const extra = hints?.[r.label]
        const tip = `${r.label}: ${r.num} of ${r.denom} (${pct(r.rate)})${extra ? ` — ${extra}` : ''}`
        return (
          <div
            key={r.label}
            className="grid grid-cols-[minmax(0,180px)_1fr_auto] items-center gap-3 text-[13px]"
            title={tip}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: seriesColor(i) }} />
              <span className="truncate">{r.label}</span>
            </div>
            <div className="relative h-3 rounded-sm bg-muted">
              <div
                className="h-3 rounded-sm"
                style={{ width: `${(((r.rate ?? 0) / top) * 100).toFixed(1)}%`, background: seriesColor(i) }}
              />
              {ref != null ? (
                <div
                  className="absolute -top-1 -bottom-1 border-l border-dashed border-fg/60"
                  style={{ left: `${ref.toFixed(1)}%` }}
                />
              ) : null}
            </div>
            <div className="whitespace-nowrap text-right font-mono text-[12px]">
              {pct(r.rate)}{' '}
              <span className="text-muted-fg">
                ({r.num}/{r.denom})
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
