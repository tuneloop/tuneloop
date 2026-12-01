/**
 * The Metrics tab's charts: enterprise's `stackChart` and `valueLineChart`
 * (apps/server/src/client/charts.ts), hand-rolled SVG as there, in React.
 * Same geometry, the same three gridlines, the same edge-anchored ticks and
 * the same hover columns, in this app's colours.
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
              {usd(maxV * g)}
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
