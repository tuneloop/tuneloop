/**
 * A study's results sections: interactive Quality vs. cost scatter chart (with
 * React hover popovers, baseline reference line/marker, and Pareto frontier)
 * and sortable Leaderboard.
 */
import { useMemo, useState } from 'react'
import type { SideRating } from '@/lib/api'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/misc'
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
import { ScoreBar, SortTh, TableCard, duration, money, td, th } from './parts'

export const pct = (x: number | null | undefined, digits = 0) => (x == null ? '—' : `${(x * 100).toFixed(digits)}%`)
export const signed = (n: number) => (n > 0 ? `+${Math.round(n)}` : n < 0 ? `−${Math.round(-n)}` : '0')

/** Format cost delta against baseline (`38% cheaper` or `14% more expensive`). */
export function costDeltaText(
  savings: number | null | undefined,
): { text: string; tone: 'good' | 'bad' | 'muted' } | null {
  if (savings == null) return null
  if (Math.abs(savings) < 0.005) return { text: 'Same cost', tone: 'muted' }
  if (savings > 0) return { text: `${pct(savings)} cheaper`, tone: 'good' }
  return { text: `${pct(-savings)} more expensive`, tone: 'bad' }
}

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

/** A side's own numbers: per task, or per session for a study. */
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
  names?: Map<string, string>
  unit?: 'task' | 'session'
  baselineSide?: string | null
  bySignals?: boolean
}

/** Interactive Quality vs. cost scatter card with Pareto frontier, baseline marker, and React hover popover. */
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
  const baseCost = v.baselineSide ? (v.stats.get(v.baselineSide)?.costPerTask ?? null) : null
  const baseElo = v.baselineSide ? (v.combined[v.baselineSide]?.elo ?? null) : null
  const units = v.bySignals ? 'routing configs' : 'models'

  return (
    <Card>
      <CardHeader className="sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-col gap-0.5">
          <CardTitle className="text-[16px]">Quality vs. cost</CardTitle>
          <CardDescription>Combined rating (baseline = 1000) vs. average agent spend per {unit}</CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-[12.5px] text-muted-fg">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={labels} onChange={(e) => setLabels(e.target.checked)} />
            Labels
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={pareto} onChange={(e) => setPareto(e.target.checked)} />
            Pareto frontier
          </label>
        </div>
      </CardHeader>
      <CardBody className="p-4">
        {points.length < 2 ? (
          <p className="px-2 py-6 text-center text-[13px] text-muted-fg">
            At least two {units} must be rated with {unit} costs to plot quality vs. cost.
          </p>
        ) : (
          <Scatter
            points={points}
            stats={v.stats}
            colors={v.colors}
            pareto={pareto}
            labels={labels}
            names={v.names}
            unit={unit}
            baselineSide={v.baselineSide ?? null}
            baseCost={baseCost}
            baseElo={baseElo}
          />
        )}
      </CardBody>
    </Card>
  )
}

function Scatter({
  points,
  stats,
  colors,
  pareto,
  labels,
  names: given,
  unit,
  baselineSide,
  baseCost,
  baseElo,
}: {
  points: ChartPoint[]
  stats: Map<string, ViewStat>
  colors: Map<string, string>
  pareto: boolean
  labels: boolean
  names?: Map<string, string>
  unit: 'task' | 'session'
  baselineSide: string | null
  baseCost: number | null
  baseElo: number | null
}) {
  const [hovered, setHovered] = useState<string | null>(null)
  const W = 960
  const H = 300
  const padL = 52
  const padR = 20
  const padT = 16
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
  const r = 9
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

  const activePoint = hovered ? (points.find((p) => p.side === hovered) ?? null) : null
  const activeCx = activePoint ? sx(activePoint.cost) : 0
  const activeCy = activePoint ? sy(activePoint.elo) : 0
  const activeStat = activePoint ? stats.get(activePoint.side) : undefined
  const activeSavings =
    activePoint && activePoint.side !== baselineSide && baseCost
      ? Math.round((1 - activePoint.cost / baseCost) * 1000) / 1000
      : null
  const activeCostDelta = costDeltaText(activeSavings)

  return (
    <div className="flex flex-col gap-2">
      <div className="relative" onMouseLeave={() => setHovered(null)}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full"
          role="img"
          aria-label={`Rating against agent cost per ${unit}`}
        >
          {ys.map((yv) => (
            <g key={yv}>
              <line
                x1={padL}
                y1={sy(yv)}
                x2={padL + pw}
                y2={sy(yv)}
                className="stroke-border"
                strokeWidth={yv === 1000 ? 1.25 : 1}
                strokeDasharray={yv === 1000 ? '4 4' : undefined}
              />
              <text x={padL - 8} y={sy(yv) + 4} textAnchor="end" className="fill-muted-fg text-[11px]">
                {Math.round(yv)}
              </text>
            </g>
          ))}
          {1000 > ylo && 1000 < yhi && !ys.includes(1000) ? (
            <line
              x1={padL}
              y1={sy(1000)}
              x2={padL + pw}
              y2={sy(1000)}
              className="stroke-muted-fg/40"
              strokeWidth={1}
              strokeDasharray="4 4"
            />
          ) : null}
          {logTicks(xlo, xhi).map((xv) => (
            <g key={xv}>
              <line x1={sx(xv)} y1={padT} x2={sx(xv)} y2={padT + ph} className="stroke-border" strokeWidth={1} />
              <text x={sx(xv)} y={padT + ph + 18} textAnchor="middle" className="fill-muted-fg text-[11px]">
                {money(xv)}
              </text>
            </g>
          ))}
          <text x={padL + pw / 2} y={H - 6} textAnchor="middle" className="fill-muted-fg text-[12px]">
            Agent spend / {unit} (log scale) →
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
              strokeDasharray="3 4"
              strokeLinecap="round"
              strokeOpacity={0.8}
            />
          ) : null}
          {points.map((p) => {
            const c = colors.get(p.side) ?? FOLD
            const cx = sx(p.cost)
            const cy = sy(p.elo)
            const isBase = p.side === baselineSide
            const isHover = p.side === hovered
            return (
              <g
                key={p.side}
                className="cursor-pointer"
                onMouseEnter={() => setHovered(p.side)}
                onFocus={() => setHovered(p.side)}
              >
                {p.low != null && p.high != null && p.high > p.low ? (
                  <line
                    x1={cx}
                    y1={sy(p.low)}
                    x2={cx}
                    y2={sy(p.high)}
                    stroke={c}
                    strokeWidth={isHover ? 2.5 : 2}
                    strokeLinecap="round"
                    strokeOpacity={isHover ? 0.75 : 0.45}
                  />
                ) : null}
                {ringed(p) ? (
                  <circle cx={cx} cy={cy} r={r + 4} fill="none" stroke={c} strokeOpacity={0.65} strokeWidth={2} />
                ) : null}
                <circle cx={cx} cy={cy} r={isHover ? r + 1.5 : r} fill={c} />
                {isBase ? <circle cx={cx} cy={cy} r={3.5} className="fill-surface" /> : null}
                {/* Generous invisible hit area for effortless hovering */}
                <circle cx={cx} cy={cy} r={r + 10} fill="transparent" />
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
                className="pointer-events-none fill-fg text-[11px]"
              >
                {d.text}
              </text>
            ) : null,
          )}
        </svg>

        {activePoint ? (
          <div
            className="pointer-events-none absolute z-20 min-w-[210px] max-w-[300px] rounded-control border border-border bg-surface px-3 py-2 text-[12px] shadow-lg"
            style={{
              left: `${Math.min(Math.max((activeCx / W) * 100, 12), 78)}%`,
              top: `${Math.max((activeCy / H) * 100 - 6, 4)}%`,
              transform: 'translate(-50%, -100%)',
            }}
          >
            <div className="flex items-center gap-1.5 font-medium text-fg">
              <span
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{ background: colors.get(activePoint.side) ?? FOLD }}
              />
              <span className="truncate">{names.get(activePoint.side) ?? activePoint.side}</span>
              {activePoint.side === baselineSide ? <Badge>Baseline</Badge> : null}
            </div>
            <div className="mt-1 flex flex-col gap-0.5 text-muted-fg">
              <div>
                Rating: <span className="font-mono font-semibold text-fg">{Math.round(activePoint.elo)}</span>
                {activePoint.side !== baselineSide && baseElo != null ? (
                  <span className="font-mono"> ({signed(activePoint.elo - baseElo)})</span>
                ) : null}
                {activePoint.low != null && activePoint.high != null && activePoint.high > activePoint.low ? (
                  <span className="font-mono">
                    {' '}
                    · CI [{activePoint.low}, {activePoint.high}]
                  </span>
                ) : null}
              </div>
              <div>
                Spend / {unit}: <span className="font-mono font-semibold text-fg">{money(activePoint.cost)}</span>
                {activeCostDelta ? (
                  <span
                    className={cn(
                      'ml-1',
                      activeCostDelta.tone === 'good'
                        ? 'text-primary'
                        : activeCostDelta.tone === 'bad'
                          ? 'text-danger'
                          : 'text-muted-fg',
                    )}
                  >
                    ({activeCostDelta.text})
                  </span>
                ) : null}
              </div>
              <div>
                {activeStat?.meanScore != null ? (
                  <>
                    Avg score: <span className="font-mono text-fg">{Math.round(activeStat.meanScore * 100)}</span>{' '}
                    ·{' '}
                  </>
                ) : null}
                {activePoint.tasks} {unit}
                {activePoint.tasks === 1 ? '' : 's'}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[12px] text-muted-fg">
        <span>
          Vertical bar = 90% CI{pareto ? ' · ◯ Pareto frontier' : ''}
          {baselineSide ? ' · ⊙ Baseline' : ''}
        </span>
        {points.map((p) => (
          <span
            key={p.side}
            onMouseEnter={() => setHovered(p.side)}
            onMouseLeave={() => setHovered(null)}
            className={cn(
              'inline-flex cursor-default items-center gap-1.5',
              pareto && front.has(p.side) && 'font-medium text-fg',
            )}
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
  { key: 'score', label: () => 'Avg score', get: (s, v) => v.stats.get(s)?.meanScore ?? null },
  { key: 'cost', label: (u) => `Spend / ${u}`, get: (s, v) => v.stats.get(s)?.costPerTask ?? null },
  { key: 'time', label: () => 'Avg time', get: (s, v) => v.stats.get(s)?.secondsPerTask ?? null },
  { key: 'tasks', label: (u) => `${u[0]!.toUpperCase()}${u.slice(1)}s`, get: (s, v) => v.stats.get(s)?.tasks ?? null },
]

export function Leaderboard({ v }: { v: View }) {
  const [sort, setSort] = useState<SortKey>('elo')
  const [dir, setDir] = useState<'asc' | 'desc'>('desc')
  const col = COLS.find((c) => c.key === sort)!
  const mult = dir === 'asc' ? 1 : -1
  const rows = useMemo(
    () => [...v.sides].sort((a, b) => ((col.get(a, v) ?? -Infinity) - (col.get(b, v) ?? -Infinity)) * mult),
    [v, col, mult],
  )
  const elo = (r: SideRating | undefined) => (r ? String(Math.round(r.elo)) : '—')
  const stat = (s: string): ViewStat | undefined => v.stats.get(s)
  const unit = v.unit ?? 'task'
  const cell = (key: SortKey, s: string): React.ReactNode => {
    if (key === 'elo') {
      const r = v.combined[s]
      return r ? (
        <span
          title={`Combined: ${Math.round(r.elo)} · Pairwise judge: ${elo(v.pairwise[s])} · Rubric score: ${elo(v.perCell[s])}`}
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
            <th className={th}>{v.names ? (v.bySignals ? 'Routing config' : 'Model') : 'Model'}</th>
            {COLS.map((c) => (
              <SortTh
                key={c.key}
                label={c.label(unit)}
                active={c.key === sort}
                dir={dir}
                align={c.key !== 'score' ? 'right' : 'left'}
                onClick={() => {
                  setDir(
                    c.key === sort
                      ? dir === 'asc'
                        ? 'desc'
                        : 'asc'
                      : c.key === 'cost' || c.key === 'time'
                        ? 'asc'
                        : 'desc',
                  )
                  setSort(c.key)
                }}
              />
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
      {Object.keys(v.combined).length ? null : <p className="px-3 py-2 text-[12.5px] text-muted-fg">Not rated yet.</p>}
    </TableCard>
  )
}
