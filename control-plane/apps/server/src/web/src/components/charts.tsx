/**
 * The Metrics tab's charts: enterprise's `stackChart` and `valueLineChart`
 * (apps/server/src/client/charts.ts), and time to ship's combo chart and
 * breakdown bars (metrics/timeToShip.ts), hand-rolled SVG as there, in
 * React. Same geometry, the same three gridlines, the same edge-anchored
 * ticks and the same hover columns, in this app's colours.
 */
const W = 920
const PAD_R = 12
const PAD_T = 16
const PAD_B = 28
const GRID = 'var(--color-border)'
const TRACK = 'var(--color-muted)'
const FILL = 'var(--color-primary)'

export function usd(n: number): string {
  return '$' + (Number(n) || 0).toFixed(2)
}

/** An axis tick: whole dollars from $100, so `$1,500` fits the margin that `$1500.00` overflowed. */
function axisUsd(n: number): string {
  return n >= 100 ? '$' + Math.round(n).toLocaleString('en-US') : usd(n)
}

/**
 * Hours as a duration (enterprise's `dur`): minutes under an hour, hours with
 * one decimal under a day, else days with one decimal. Shared by the tile,
 * the axes, the bars and the table, so a number reads the same everywhere.
 */
export function dur(hours: number | null | undefined): string {
  if (hours == null) return '—'
  if (hours < 1) return Math.round(hours * 60) + 'm'
  if (hours < 24) return Math.round(hours * 10) / 10 + 'h'
  return Math.round((hours / 24) * 10) / 10 + 'd'
}

/** Enterprise's `SR_PALETTE`: a group keeps its colour across the chart and the breakdown. */
const SERIES = ['#0f7a55', '#b8860b', '#b4452f', '#3b6ea5', '#7d5ba6', '#1b8a8a', '#a65c2e', '#6b8e23']

export function seriesColor(i: number): string {
  return SERIES[i % SERIES.length]!
}

function count(n: number): string {
  return Math.round(Number(n) || 0).toLocaleString('en-US')
}

/** An x tick that won't clip at the plot's edges: centred, or anchored at the edge it would spill past. */
function XTick({ x, y, text, left, right }: { x: number; y: number; text: string; left: number; right: number }) {
  const half = text.length * 3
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
  return <p className="py-6 text-center text-sm italic text-muted-fg">No data in range.</p>
}

const svgText = 'fill-muted-fg text-[10px]'

/**
 * One bar per bucket: the full height is `total`, the filled part `filled`
 * (enterprise's track-and-fill `stackChart`). Here, spend that reached an
 * artifact of the kind, and the part of it that shipped.
 */
export function StackChart({
  buckets,
  points,
  tip,
}: {
  buckets: string[]
  points: Array<{ bucket: string; total: number; filled: number }>
  tip: (bucket: string, p: { total: number; filled: number }) => string
}) {
  if (!buckets.length || !points.some((p) => p.total > 0)) return <Empty />
  const H = 200
  const padL = 48
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const n = buckets.length
  const byBucket = new Map(points.map((p) => [p.bucket, p]))
  const maxV = Math.max(...points.map((p) => p.total)) || 1
  const yOf = (v: number) => PAD_T + (1 - v / maxV) * plotH
  const base = yOf(0)
  const bw = plotW / n
  const step = Math.ceil(n / 9)
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
      {[0, 0.5, 1].map((g) => {
        const y = yOf(maxV * g)
        return (
          <g key={g}>
            <line x1={padL} y1={y} x2={W - PAD_R} y2={y} stroke={GRID} />
            <text x={padL - 6} y={y + 3} textAnchor="end">
              {axisUsd(maxV * g)}
            </text>
          </g>
        )
      })}
      {buckets.map((b, i) => {
        const x = padL + i * bw + 2
        const w = Math.max(2, bw - 4)
        const p = byBucket.get(b)
        return (
          <g key={b}>
            {p && p.total > 0 ? (
              <>
                <rect x={x} y={yOf(p.total)} width={w} height={base - yOf(p.total)} rx={2} fill={TRACK} />
                {p.filled > 0 ? (
                  <rect
                    x={x}
                    y={yOf(Math.min(p.filled, p.total))}
                    width={w}
                    height={base - yOf(Math.min(p.filled, p.total))}
                    rx={2}
                    fill={FILL}
                  />
                ) : null}
                <rect x={x} y={yOf(p.total)} width={w} height={base - yOf(p.total)} fill="transparent">
                  <title>{tip(b, p)}</title>
                </rect>
              </>
            ) : null}
            {i % step === 0 ? (
              <XTick x={padL + i * bw + bw / 2} y={H - PAD_B + 14} text={b} left={padL} right={W - PAD_R} />
            ) : null}
          </g>
        )
      })}
    </svg>
  )
}

/** A count per bucket as a line, missing buckets at zero (enterprise's `valueLineChart`, one line). */
export function LineChart({
  buckets,
  points,
  label,
}: {
  buckets: string[]
  points: Array<{ bucket: string; y: number }>
  label: string
}) {
  if (!buckets.length || !points.some((p) => p.y !== 0)) return <Empty />
  const H = 240
  const n = buckets.length
  const byBucket = new Map(points.map((p) => [p.bucket, p.y]))
  // An even top, so the halfway gridline is a whole count too (enterprise's reads 0, 1, 1 for a top of 1).
  const maxV = Math.max(2, Math.ceil(Math.max(...points.map((p) => p.y)) / 2) * 2)
  // Wide enough for the widest tick label.
  const padL = Math.ceil(Math.max(...[0, 0.5, 1].map((g) => count(maxV * g).length)) * 6.2) + 8
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const xOf = (i: number) => padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
  const yOf = (v: number) => PAD_T + (1 - v / maxV) * plotH
  const step = Math.ceil(n / 9)
  // One bucket has no line to draw, so its marker carries the reading.
  const dotR = n === 1 ? 5 : 2.4
  const path = buckets
    .map((b, i) => `${i ? 'L' : 'M'}${xOf(i).toFixed(1)} ${yOf(byBucket.get(b) ?? 0).toFixed(1)}`)
    .join(' ')
  const half = plotW / Math.max(1, n - 1) / 2
  return (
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
      {buckets.map((b, i) =>
        i % step === 0 ? <XTick key={b} x={xOf(i)} y={H - PAD_B + 14} text={b} left={padL} right={W - PAD_R} /> : null,
      )}
      <path d={path} fill="none" stroke={FILL} strokeWidth={2} />
      {buckets.map((b, i) => (
        <circle key={b} cx={xOf(i)} cy={yOf(byBucket.get(b) ?? 0)} r={dotR} fill={FILL} />
      ))}
      {/* A full-height hover column per bucket, since a dot is too small to aim at. */}
      {buckets.map((b, i) => {
        const x0 = n === 1 ? padL : Math.max(padL, xOf(i) - half)
        const x1 = n === 1 ? W - PAD_R : Math.min(W - PAD_R, xOf(i) + half)
        return (
          <rect key={b} x={x0} y={PAD_T} width={x1 - x0} height={plotH} fill="transparent">
            <title>{`${b}\n${label}: ${count(byBucket.get(b) ?? 0)}`}</title>
          </rect>
        )
      })}
    </svg>
  )
}

/** Enterprise's `niceTop`: an hour maximum rounded up to a clean axis top, in 6h or half-day steps. */
function niceTop(maxH: number): number {
  if (maxH <= 0) return 24
  if (maxH < 24) return Math.ceil((maxH * 1.15) / 6) * 6
  const days = maxH / 24
  return Math.ceil((days * 1.15) / 0.5) * 0.5 * 24
}

type ShipPoint = { bucket: string; count: number; hours: number | null }

/**
 * Throughput and speed in one chart (enterprise's `v2ComboChart`): a bar per
 * bucket for how many shipped, on the right-hand count axis, and the median
 * time to ship as a line on the left-hand hour axis, broken where a bucket
 * shipped nothing. With a breakdown, one line per group; the bars stay the
 * total.
 */
export function ComboChart({
  buckets,
  points,
  series,
  noun,
}: {
  buckets: string[]
  points: ShipPoint[]
  series: Array<{ label: string; points: ShipPoint[] }>
  /** What the bars count, for the hover text: "PRs merged". */
  noun: string
}) {
  if (!buckets.length || !points.some((p) => p.count > 0)) return <Empty />
  const H = 260
  const padL = 52
  const padR = 46
  const plotW = W - padL - padR
  const plotH = H - PAD_T - PAD_B
  const n = buckets.length
  const byBucket = new Map(points.map((p) => [p.bucket, p]))
  let maxC = 0
  let maxH = 0
  for (const p of points) {
    maxC = Math.max(maxC, p.count)
    if (p.hours != null) maxH = Math.max(maxH, p.hours)
  }
  for (const s of series) for (const p of s.points) if (p.hours != null) maxH = Math.max(maxH, p.hours)
  const topH = niceTop(maxH)
  // An even top, as the throughput chart's, so the halfway gridline is a whole count.
  const topC = Math.max(2, Math.ceil(maxC / 2) * 2)
  const yOfH = (v: number) => PAD_T + (1 - v / topH) * plotH
  const yOfC = (v: number) => PAD_T + (1 - v / topC) * plotH
  const xOf = (i: number) => padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
  const slot = plotW / Math.max(1, n)
  const barW = Math.max(3, Math.min(26, slot * 0.55))
  const step = Math.ceil(n / 9)
  const lines = series.length
    ? series.map((s, i) => ({ label: s.label, points: s.points, color: seriesColor(i) }))
    : [{ label: '', points, color: FILL }]
  const half = n === 1 ? plotW / 2 : plotW / (n - 1) / 2
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
      {[0, 0.5, 1].map((g) => {
        const y = yOfH(topH * g)
        return (
          <g key={g}>
            <line x1={padL} y1={y} x2={W - padR} y2={y} stroke={GRID} />
            <text x={padL - 6} y={y + 3} textAnchor="end">
              {dur(topH * g)}
            </text>
            <text x={W - padR + 6} y={y + 3} textAnchor="start">
              {count(topC * g)}
            </text>
          </g>
        )
      })}
      {buckets.map((b, i) => {
        const p = byBucket.get(b)
        if (!p || !p.count) return null
        const y = yOfC(p.count)
        // Enterprise's `.tts-thr-bar`: the line's emerald, faint, so the bars sit behind it.
        return (
          <rect
            key={b}
            x={xOf(i) - barW / 2}
            y={y}
            width={barW}
            height={H - PAD_B - y}
            rx={2}
            fill={FILL}
            opacity={0.22}
          />
        )
      })}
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
                <circle key={b} cx={xOf(i)} cy={yOfH(p.hours)} r={2.8} fill={line.color} />
              ) : null
            })}
          </g>
        )
      })}
      {buckets.map((b, i) =>
        i % step === 0 ? <XTick key={b} x={xOf(i)} y={H - PAD_B + 14} text={b} left={padL} right={W - padR} /> : null,
      )}
      {/* A full-height hover column per bucket, since a dot or a thin bar is too small to aim at. */}
      {buckets.map((b, i) => {
        const p = byBucket.get(b)
        const x0 = Math.max(padL, xOf(i) - half)
        const x1 = Math.min(W - padR, xOf(i) + half)
        const rows = series.length
          ? series
              .map((s) => {
                const sp = s.points.find((q) => q.bucket === b)
                return sp && sp.count ? `${s.label}: ${dur(sp.hours)} median · ${sp.count}` : null
              })
              .filter(Boolean)
          : p && p.count
            ? [`median ${dur(p.hours)}`]
            : []
        return (
          <rect key={b} x={x0} y={PAD_T} width={Math.max(0, x1 - x0)} height={plotH} fill="transparent">
            <title>{[`${b}`, `${noun}: ${count(p?.count ?? 0)}`, ...rows].join('\n')}</title>
          </rect>
        )
      })}
    </svg>
  )
}

/**
 * The breakdown (enterprise's `breakdownBars`): one bar per group, fastest
 * first, with the window's overall median as a dashed line.
 */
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
  const ref = overall != null ? (overall / top) * 100 : null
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
            {dur(r.hours)} <span className="text-muted-fg">{count(r.count)}</span>
          </div>
        </div>
      ))}
    </div>
  )
}

/** A rate as a percentage, one decimal (enterprise's `pct`). */
export function pct(r: number | null | undefined): string {
  return r == null ? '—' : (r * 100).toFixed(1) + '%'
}

/** Defect rate's colour for its single series: a high rate is bad, so the warning hue rather than the emerald. */
const BAD = 'var(--color-danger)'

type RatePoint = { bucket: string; num: number; denom: number; rate: number | null; maturing: boolean }

/**
 * A rate per bucket as bars (enterprise's defect `trendChart`), or a group of
 * bars per bucket with a breakdown (`groupedTrendChart`). A bucket still
 * maturing is hatched: its rate is a floor. The axis top adapts in 5% steps,
 * since a fixed 0–100% would flatten single-digit rates into the baseline.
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
  const lines = series.length
    ? series.map((s, i) => ({ label: s.label, points: s.points, color: seriesColor(i) }))
    : [{ label: '', points, color: BAD }]
  if (!buckets.length || !lines.some((l) => l.points.some((p) => p.denom > 0))) return <Empty />
  const H = 240
  const padL = 48
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const n = buckets.length
  let maxR = 0
  for (const l of lines) for (const p of l.points) if (p.rate != null) maxR = Math.max(maxR, p.rate)
  // Headroom above the tallest bar, but never past 100%: a rate can't exceed it.
  const top = Math.min(1, Math.max(0.05, Math.ceil((maxR * 1.15) / 0.05) * 0.05))
  const yOf = (v: number) => PAD_T + (1 - v / top) * plotH
  const base = yOf(0)
  const bw = plotW / n
  const k = lines.length
  const gpad = k > 1 ? Math.min(8, bw * 0.18) : 4
  const sw = Math.max(1.5, (bw - gpad) / k)
  const step = Math.ceil(n / 9)
  const at = lines.map((l) => new Map(l.points.map((p) => [p.bucket, p])))
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="xMidYMid meet" className={svgText}>
      <defs>
        {/* One hatch per colour: a pattern can't take its fill from the bar it paints. */}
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
      {buckets.map((b, i) => (
        <g key={b}>
          {lines.map((l, si) => {
            const p = at[si]!.get(b)
            if (!p || p.denom <= 0 || p.rate == null) return null
            const x = padL + i * bw + gpad / 2 + si * sw
            const w = Math.max(1, sw - (k > 1 ? 0.6 : 0))
            const y = yOf(p.rate)
            // A measured 0% still gets a sliver, so it reads apart from a bucket with no PRs.
            const h = Math.max(1.5, base - y)
            return (
              <g key={si}>
                <rect
                  x={x}
                  y={base - h}
                  width={w}
                  height={h}
                  rx={k > 1 ? 1 : 2}
                  fill={p.maturing ? `url(#rate-hatch-${si})` : l.color}
                />
                <rect x={x} y={PAD_T} width={w} height={base - PAD_T} fill="transparent">
                  <title>
                    {`${b}${l.label ? ` · ${l.label}` : ''}: ${p.num} of ${p.denom} (${pct(p.rate)})${
                      p.maturing ? ' · still maturing' : ''
                    }`}
                  </title>
                </rect>
              </g>
            )
          })}
          {i % step === 0 ? (
            <XTick x={padL + i * bw + bw / 2} y={H - PAD_B + 14} text={b} left={padL} right={W - PAD_R} />
          ) : null}
        </g>
      ))}
    </svg>
  )
}

/** A rate per group, worst first, with the window's overall rate as a dashed line (enterprise's `breakdownBars`). */
export function RateBreakdown({
  rows,
  overall,
}: {
  rows: Array<{ label: string; num: number; denom: number; rate: number | null }>
  overall: number | null
}) {
  if (!rows.length) return <Empty />
  const maxR = Math.max(...rows.map((r) => r.rate ?? 0)) || 0.01
  const top = maxR * 1.25
  const ref = overall != null ? (overall / top) * 100 : null
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => (
        <div
          key={r.label}
          className="grid grid-cols-[minmax(0,180px)_1fr_auto] items-center gap-3 text-[13px]"
          title={`${r.label}: ${r.num} of ${r.denom} (${pct(r.rate)})`}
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
              {r.num}/{r.denom}
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}
