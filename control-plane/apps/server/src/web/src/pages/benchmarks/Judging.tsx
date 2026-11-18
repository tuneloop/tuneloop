/**
 * A study's results sections (enterprise's `pareto.ts` and the leaderboard of
 * its `datasets.ts`, in the control plane's look): quality against cost, and the
 * leaderboard. A side is one of the study's configs.
 */
import { useMemo, useState } from 'react'
import type { SideRating } from '@/lib/api'
import { cn } from '@/lib/utils'
import {
  HARNESS_LABEL,
  FOLD,
  frontier,
  logTicks,
  placeLabels,
  shortNames,
  sideParts,
  textBox,
  type Box,
  type ChartPoint,
} from './sides'
import { ScoreBar, TableCard, duration, money, td, th } from './parts'

export const pct = (x: number | null | undefined, digits = 0) => (x == null ? '—' : `${(x * 100).toFixed(digits)}%`)
export const signed = (n: number) => (n > 0 ? `+${Math.round(n)}` : n < 0 ? `−${Math.round(-n)}` : '0')

/** A side as a reader reads it: its model, its harness beneath. */
export function SideName({ side, color, compact }: { side: string; color?: string; compact?: boolean }) {
  const { model, harness } = sideParts(side)
  return (
    <span className="inline-flex min-w-0 items-start gap-1.5">
      {color ? (
        <span className="mt-[5px] inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
      ) : null}
      <span className="min-w-0">
        <span className="block truncate font-mono text-[12.5px]">{model}</span>
        {compact ? null : (
          <span className="block text-[11.5px] text-muted-fg">{HARNESS_LABEL[harness] ?? harness}</span>
        )}
      </span>
    </span>
  )
}

/** A side's own numbers, as the leaderboard and the chart read them: per task, or per session for a study. */
export interface ViewStat {
  tasks: number
  meanScore: number | null
  costPerTask: number | null
  secondsPerTask: number | null
}

/** What the results sections draw from: a pool's fit and its sides' stats. */
export interface View {
  combined: Record<string, SideRating>
  pairwise: Record<string, SideRating>
  perCell: Record<string, SideRating>
  stats: Map<string, ViewStat>
  sides: string[]
  colors: Map<string, string>
  /** A study's sides are its configs, named here; otherwise a side is named by its model and harness. */
  names?: Map<string, string>
  /** What a side's numbers are per: a study's session, or a task. */
  unit?: 'task' | 'session'
}

/** Each side at its agent cost per task and its combined rating, with its 90% interval; the frontier dashed and its
 *  sides ringed with Pareto on. Cost is on a log scale: the sides compared cost tens of times apart. */
export function QualityCost({ v }: { v: View }) {
  const unit = v.unit ?? 'task'
  const [pareto, setPareto] = useState(true)
  const [labels, setLabels] = useState(true)
  const points: ChartPoint[] = v.sides
    .filter((s) => v.combined[s] && v.stats.get(s)?.costPerTask)
    .map((s) => ({
      side: s,
      cost: v.stats.get(s)!.costPerTask!,
      elo: v.combined[s]!.elo,
      low: v.combined[s]!.low,
      high: v.combined[s]!.high,
      tasks: v.stats.get(s)!.tasks,
    }))
  const toggle = (on: boolean, set: (b: boolean) => void, label: string) => (
    <label className="flex items-center gap-1.5 text-[12.5px] text-muted-fg">
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
      {label}
    </label>
  )
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-4">
        {toggle(labels, setLabels, 'Show labels')}
        {toggle(pareto, setPareto, 'Show Pareto')}
      </div>
      <div className="rounded-panel border border-border bg-surface p-2 shadow-card">
        {points.length < 2 ? (
          <p className="px-2 py-6 text-center text-[13px] italic text-muted-fg">Needs two rated sides.</p>
        ) : (
          <Scatter points={points} colors={v.colors} pareto={pareto} labels={labels} names={v.names} unit={unit} />
        )}
      </div>
    </div>
  )
}

function Scatter({
  points,
  colors,
  pareto,
  labels,
  names: given,
  unit,
}: {
  points: ChartPoint[]
  colors: Map<string, string>
  pareto: boolean
  labels: boolean
  names?: Map<string, string>
  unit: 'task' | 'session'
}) {
  const W = 960
  const H = 300
  const padL = 48
  const padR = 16
  const padT = 14
  const padB = 46
  const pw = W - padL - padR
  const ph = H - padT - padB
  const xlo = Math.min(...points.map((p) => p.cost)) / 1.6
  const xhi = Math.max(...points.map((p) => p.cost)) * 1.6
  let ylo = Math.min(...points.map((p) => p.low ?? p.elo))
  let yhi = Math.max(...points.map((p) => p.high ?? p.elo))
  const step = [10, 20, 25, 50, 100, 200, 250, 500].find((st) => (yhi - ylo) / st <= 4) ?? 1000
  ylo = Math.floor((ylo - step / 4) / step) * step
  yhi = Math.ceil((yhi + step / 4) / step) * step
  const sx = (v: number) => padL + ((Math.log10(v) - Math.log10(xlo)) / (Math.log10(xhi) - Math.log10(xlo))) * pw
  const sy = (v: number) => padT + (1 - (v - ylo) / (yhi - ylo)) * ph
  const front = frontier(points)
  const ringed = (p: ChartPoint) => pareto && front.has(p.side)
  const r = 10
  const names = given ?? shortNames(points.map((p) => p.side))
  const taken: Box[] = []
  for (const p of points) {
    const cx = sx(p.cost)
    const cy = sy(p.elo)
    if (p.low != null && p.high != null && p.high > p.low)
      taken.push({ x0: cx - 2, y0: sy(p.high), x1: cx + 2, y1: sy(p.low) })
    const ring = ringed(p) ? r + 5 : r + 1
    taken.push({ x0: cx - ring, y0: cy - ring, x1: cx + ring, y1: cy + ring })
    if (ringed(p)) taken.push(textBox(cx, cy - r - 6, 'middle', String(Math.round(p.elo))))
  }
  const order = [...points].sort((a, b) => Number(ringed(b)) - Number(ringed(a)) || b.elo - a.elo)
  const dots = order.map((p) => ({
    cx: sx(p.cost),
    cy: sy(p.elo),
    gap: (ringed(p) ? r + 4 : r) + 5,
    text: names.get(p.side)!,
  }))
  const at = labels ? placeLabels(dots, taken, { x0: padL + 2, y0: 0, x1: W - 2, y1: padT + ph }) : []
  const ys: number[] = []
  for (let yv = ylo; yv <= yhi; yv += step) ys.push(yv)
  const fs = points.filter((p) => front.has(p.side)).sort((a, b) => a.cost - b.cost)
  return (
    <div className="flex flex-col gap-1.5">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full"
        role="img"
        aria-label={`Rating against agent cost per ${unit}`}
      >
        {ys.map((yv) => (
          <g key={yv}>
            <line x1={padL} y1={sy(yv)} x2={padL + pw} y2={sy(yv)} className="stroke-border" strokeWidth={1} />
            <text x={padL - 8} y={sy(yv) + 4} textAnchor="end" className="fill-muted-fg text-[11px]">
              {Math.round(yv)}
            </text>
          </g>
        ))}
        {logTicks(xlo, xhi).map((xv) => (
          <g key={xv}>
            <line x1={sx(xv)} y1={padT} x2={sx(xv)} y2={padT + ph} className="stroke-border" strokeWidth={1} />
            <text x={sx(xv)} y={padT + ph + 18} textAnchor="middle" className="fill-muted-fg text-[11px]">
              {money(xv)}
            </text>
          </g>
        ))}
        <text x={padL + pw / 2} y={H - 6} textAnchor="middle" className="fill-muted-fg text-[12px]">
          Agent cost / {unit} (log) →
        </text>
        <text
          x={14}
          y={padT + ph / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${padT + ph / 2})`}
          className="fill-muted-fg text-[12px]"
        >
          Rating →
        </text>
        {pareto && fs.length > 1 ? (
          <polyline
            points={fs.map((p) => `${sx(p.cost).toFixed(1)},${sy(p.elo).toFixed(1)}`).join(' ')}
            fill="none"
            stroke="#9a8c78"
            strokeWidth={1.5}
            strokeDasharray="2 4"
            strokeLinecap="round"
            strokeOpacity={0.75}
          />
        ) : null}
        {points.map((p) => {
          const c = colors.get(p.side) ?? FOLD
          const cx = sx(p.cost)
          const cy = sy(p.elo)
          return (
            <g key={p.side}>
              {p.low != null && p.high != null && p.high > p.low ? (
                <line
                  x1={cx}
                  y1={sy(p.low)}
                  x2={cx}
                  y2={sy(p.high)}
                  stroke={c}
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeOpacity={0.45}
                />
              ) : null}
              {ringed(p) ? (
                <circle cx={cx} cy={cy} r={r + 4} fill="none" stroke={c} strokeOpacity={0.6} strokeWidth={2} />
              ) : null}
              <circle cx={cx} cy={cy} r={r} fill={c}>
                <title>
                  {`${names.get(p.side)}\nrating ${Math.round(p.elo)}${p.low != null && p.high != null && p.high > p.low ? ` [${p.low}, ${p.high}]` : ''} · ${money(p.cost)} / ${unit} · ${p.tasks} ${unit}s`}
                </title>
              </circle>
              {ringed(p) ? (
                <text x={cx} y={cy - r - 6} textAnchor="middle" className="fill-fg text-[11px] font-semibold">
                  {Math.round(p.elo)}
                </text>
              ) : null}
            </g>
          )
        })}
        {dots.map((d, i) =>
          at[i] ? (
            <text
              key={d.text + i}
              x={at[i]!.x.toFixed(1)}
              y={at[i]!.y.toFixed(1)}
              textAnchor={at[i]!.anchor}
              className="fill-fg text-[11px]"
            >
              {d.text}
            </text>
          ) : null,
        )}
      </svg>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[12px] text-muted-fg">
        <span>bar = 90% interval{pareto ? ' · ◯ on the frontier' : ''}</span>
        {points.map((p) => (
          <span
            key={p.side}
            className={cn('inline-flex items-center gap-1.5', pareto && front.has(p.side) && 'font-medium text-fg')}
          >
            <span className="inline-block h-2 w-2 rounded-full" style={{ background: colors.get(p.side) ?? FOLD }} />
            {names.get(p.side)}
          </span>
        ))}
      </div>
    </div>
  )
}

type SortKey = 'elo' | 'score' | 'cost' | 'time' | 'tasks'
const COLS: { key: SortKey; label: (unit: string) => string; get: (s: string, v: View) => number | null }[] = [
  { key: 'elo', label: () => 'Rating', get: (s, v) => v.combined[s]?.elo ?? null },
  { key: 'score', label: () => 'Own score', get: (s, v) => v.stats.get(s)?.meanScore ?? null },
  { key: 'cost', label: (u) => `$/${u}`, get: (s, v) => v.stats.get(s)?.costPerTask ?? null },
  { key: 'time', label: () => 'Time', get: (s, v) => v.stats.get(s)?.secondsPerTask ?? null },
  { key: 'tasks', label: (u) => `${u[0]!.toUpperCase()}${u.slice(1)}s`, get: (s, v) => v.stats.get(s)?.tasks ?? null },
]

/** The sides, sortable: the combined rating with its interval (judge only and own scores only beside it), the mean
 *  of their own scores, agent cost and time per task, and tasks run. */
export function Leaderboard({ v }: { v: View }) {
  const [sort, setSort] = useState<SortKey>('elo')
  const [dir, setDir] = useState(-1)
  const col = COLS.find((c) => c.key === sort)!
  const rows = useMemo(
    () => [...v.sides].sort((a, b) => ((col.get(a, v) ?? -Infinity) - (col.get(b, v) ?? -Infinity)) * dir),
    [v, col, dir],
  )
  const elo = (r: SideRating | undefined) => (r ? String(Math.round(r.elo)) : '—')
  const stat = (s: string): ViewStat | undefined => v.stats.get(s)
  const unit = v.unit ?? 'task'
  const cell = (key: SortKey, s: string): React.ReactNode => {
    if (key === 'elo') {
      const r = v.combined[s]
      return r ? (
        <span
          title={`rating ${Math.round(r.elo)}\njudge only ${elo(v.pairwise[s])}\nown scores only ${elo(v.perCell[s])}`}
        >
          <b>{Math.round(r.elo)}</b>
          {r.low != null && r.high != null && r.high > r.low ? (
            <span className="text-muted-fg">
              {' '}
              [{r.low}, {r.high}]
            </span>
          ) : null}
        </span>
      ) : (
        '—'
      )
    }
    if (key === 'score') return <ScoreBar score={stat(s)?.meanScore ?? null} />
    if (key === 'cost') return stat(s)?.costPerTask != null ? money(stat(s)!.costPerTask!) : '—'
    if (key === 'time') return duration(stat(s)?.secondsPerTask)
    return String(stat(s)?.tasks ?? '—')
  }
  return (
    <TableCard>
      <table className="w-full border-collapse text-[13.5px]">
        <thead>
          <tr>
            <th className={cn(th, 'w-10')}>#</th>
            <th className={th}>{v.names ? 'Config' : 'Model'}</th>
            {COLS.map((c) => (
              <th
                key={c.key}
                className={cn(
                  th,
                  c.key !== 'score' && 'text-right',
                  'cursor-pointer select-none hover:text-fg',
                  c.key === sort && 'text-fg',
                )}
                onClick={() => {
                  setDir(c.key === sort ? -dir : c.key === 'cost' || c.key === 'time' ? 1 : -1)
                  setSort(c.key)
                }}
              >
                {c.label(unit)} {c.key === sort ? (dir < 0 ? '▼' : '▲') : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((s, i) => (
            <tr key={s} className="[&:last-child>td]:border-b-0">
              <td className={cn(td, 'font-mono text-muted-fg')}>{i + 1}</td>
              <td className={td}>
                {v.names ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="inline-block h-2 w-2 shrink-0 rounded-full"
                      style={{ background: v.colors.get(s) }}
                    />
                    {v.names.get(s) ?? s}
                  </span>
                ) : (
                  <SideName side={s} color={v.colors.get(s)} />
                )}
              </td>
              {COLS.map((c) => (
                <td key={c.key} className={cn(td, c.key !== 'score' && 'text-right font-mono')}>
                  {cell(c.key, s)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {Object.keys(v.combined).length ? null : (
        <p className="px-3 py-2 text-[12.5px] italic text-muted-fg">Not rated yet.</p>
      )}
    </TableCard>
  )
}
