/**
 * What judging adds to a dataset's page (enterprise's `replay/routing.ts`,
 * `pareto.ts` and the leaderboard of `datasets.ts`, in the control plane's
 * look; docs/task-replay.md §11): the verdict under the header, the routing
 * rules at the reader's settings with the close calls, quality against cost,
 * and the leaderboard. The rules are computed here from the evidence
 * (`replay-rules`), so changing the baseline, the margin or the savings asked
 * for repaints without a fetch. A side is a model in a harness.
 */
import { useMemo, useState } from 'react'
import type { DatasetReplay, RoutingEvidence, SideRating } from '@/lib/api'
import {
  DEFAULT_MARGIN,
  DEFAULT_MIN_SAVINGS,
  asGoodOrBetter,
  defaultBaseline,
  expectedScore,
  recommend,
  sliceLabel,
  type Recommendation,
} from '@/lib/replay-rules'
import { cn } from '@/lib/utils'
import {
  HARNESS_LABEL,
  FOLD,
  frontier,
  logTicks,
  placeLabels,
  shortNames,
  sideColors,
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
  /** A study's sides are its configs, named here; a dataset's are named by their model and harness. */
  names?: Map<string, string>
  /** What a side's numbers are per: a dataset's task, or a study's session. */
  unit?: 'task' | 'session'
}

/** Everything the dataset's sections draw from, over every task or one complexity's: its fit and the sides' stats.
 *  A side keeps its colour whatever the filter. */
export function view(replay: DatasetReplay, cx: string): View {
  const scope = cx ? `complexity:${cx}` : 'overall'
  const combined: Record<string, SideRating> = replay.ratings.combined?.[scope] ?? {}
  const statsList = cx ? (replay.stats.byComplexity[cx] ?? []) : replay.stats.overall
  const stats = new Map(statsList.map((s) => [s.side, s]))
  const all = [
    ...new Set([...Object.keys(replay.ratings.combined?.overall ?? {}), ...replay.stats.overall.map((s) => s.side)]),
  ]
  const sides = all
    .filter((s) => combined[s] || stats.has(s))
    .sort((a, b) => (combined[b]?.elo ?? -Infinity) - (combined[a]?.elo ?? -Infinity) || a.localeCompare(b))
  return {
    combined,
    pairwise: replay.ratings.pairwise?.[scope] ?? {},
    perCell: replay.ratings['per-cell']?.[scope] ?? {},
    stats,
    sides,
    colors: sideColors(all),
  }
}

export interface RouteSettings {
  baseline: string
  margin: number
  save: number
}

/** The reader's settings, the baseline defaulting to the dearest side the evidence has, and the rules at them. */
export function judged(rows: RoutingEvidence[], settings: Partial<RouteSettings>) {
  const choices = [...new Set(rows.map((r) => r.baseline))]
  const baseline = settings.baseline && choices.includes(settings.baseline) ? settings.baseline : defaultBaseline(rows)
  const margin = settings.margin && settings.margin > 0 ? settings.margin : DEFAULT_MARGIN
  const save = settings.save && settings.save > 0 ? settings.save : DEFAULT_MIN_SAVINGS
  return { choices, baseline, margin, save, ...recommend(rows, { baseline, margin, minSavings: save }) }
}

const level = (r: Recommendation) => pct(r.level, r.level > 0.98 ? 1 : 0)

/** At a rule's bound, the share of tasks the cheaper side's work is judged as good or better on. */
function asGood(r: Recommendation): string {
  const share = asGoodOrBetter(r.bound, r.row.parts.judge)
  return share == null ? '' : ` · as good or better on ≥ ${pct(share)} of tasks`
}

/** The dataset's conclusion at the reader's settings, under its header: its broadest rule, or why there is none. */
export function Verdict({
  rows,
  settings,
  names,
}: {
  rows: RoutingEvidence[]
  settings: Partial<RouteSettings>
  names: Map<string, string>
}) {
  if (!rows.length) return null
  const { baseline, margin, routes, inconclusive } = judged(rows, settings)
  const name = (s: string) => names.get(s) ?? s
  const box = (tone: 'good' | 'mid' | 'none', children: React.ReactNode) => (
    <div
      className={cn(
        'rounded-panel border px-3 py-2 text-[13.5px]',
        tone === 'good'
          ? 'border-primary bg-tint-success'
          : tone === 'mid'
            ? 'border-warn bg-tint-warn'
            : 'border-border bg-surface',
      )}
    >
      {children}
    </div>
  )
  const r = routes[0]
  if (r) {
    return box(
      'good',
      <>
        <b>{sliceLabel(r.row.slice)}</b> → <b>{name(r.row.candidate)}</b> · {pct(r.row.cost.savings)} cheaper than{' '}
        {name(baseline)} · {r.bound < 0 ? `at most ${Math.round(-r.bound)} Elo behind` : 'no worse'}
        {asGood(r)} ({level(r)})
        {routes.length > 1 ? ` · ${routes.length - 1} more rule${routes.length > 2 ? 's' : ''}` : ''}
      </>,
    )
  }
  const c = inconclusive[0]
  if (c) {
    return box(
      'mid',
      <>
        No rule yet · closest: <b>{sliceLabel(c.row.slice)}</b> → <b>{name(c.row.candidate)}</b>
        {c.moreTasks ? `, about ${c.moreTasks} more tasks to settle` : ''}
      </>,
    )
  }
  return box(
    'none',
    <>
      No cheaper side is within {margin} Elo of {name(baseline)}.
    </>,
  )
}

/** The routing rules at the reader's settings, and the close calls. */
export function RoutingSection({
  rows,
  settings,
  onSettings,
  names,
}: {
  rows: RoutingEvidence[]
  settings: Partial<RouteSettings>
  onSettings: (s: Partial<RouteSettings>) => void
  names: Map<string, string>
}) {
  if (!rows.length) {
    return (
      <p className="text-[13px] italic text-muted-fg">
        No routing evidence yet: a slice needs 10 tasks two sides have both run and been judged on.
      </p>
    )
  }
  const { choices, baseline, margin, save, routes, inconclusive } = judged(rows, settings)
  const name = (s: string) => names.get(s) ?? s
  const whole = rows.filter((r) => r.baseline === baseline && !Object.values(r.slice).some(Boolean))
  const record = whole.reduce(
    (a, r) => ({
      wins: a.wins + r.parts.judge.wins,
      ties: a.ties + r.parts.judge.ties,
      losses: a.losses + r.parts.judge.losses,
    }),
    { wins: 0, ties: 0, losses: 0 },
  )
  const marginShare = asGoodOrBetter(-margin, record)
  const marginTip =
    marginShare == null
      ? `expected score ≥ ${expectedScore(-margin).toFixed(2)} against ${name(baseline)}`
      : `as good or better than ${name(baseline)} on ≥ ${pct(marginShare)} of tasks`
  const inline = 'rounded-control border border-border bg-surface px-1.5 py-0.5 text-[13px]'
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5 text-[13.5px]">
        For traffic on
        <select
          className={inline}
          value={baseline}
          onChange={(e) => onSettings({ ...settings, baseline: e.target.value })}
        >
          {choices.map((m) => (
            <option key={m} value={m}>
              {name(m)}
            </option>
          ))}
        </select>
        , a margin of
        <input
          className={cn(inline, 'w-[64px]')}
          type="number"
          min={5}
          max={200}
          step={5}
          value={margin}
          title={marginTip}
          onChange={(e) => onSettings({ ...settings, margin: Math.round(Number(e.target.value)) || undefined })}
        />
        Elo, and at least
        <select
          className={inline}
          value={save}
          onChange={(e) => onSettings({ ...settings, save: Number(e.target.value) })}
        >
          {[0.1, 0.2, 0.3, 0.5].map((s) => (
            <option key={s} value={s}>
              {pct(s)}
            </option>
          ))}
        </select>
        saved
      </div>
      {routes.length ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {routes.map((r, i) => (
            <RuleCard key={i} r={r} margin={margin} name={name} />
          ))}
        </div>
      ) : (
        <p className="text-[13px] italic text-muted-fg">
          {inconclusive.length
            ? 'No rule at these settings yet: the close calls are below.'
            : 'No cheaper side is within the margin.'}
        </p>
      )}
      {inconclusive.length ? (
        <div className="flex flex-col gap-1.5">
          <div className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
            Close calls · {inconclusive.length}
          </div>
          <TableCard>
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={th}>Slice</th>
                  <th className={th}>To</th>
                  <th className={cn(th, 'text-right')}>Saves</th>
                  <th className={cn(th, 'text-right')}>Gap</th>
                  <th className={cn(th, 'text-right')}>Bound</th>
                  <th className={cn(th, 'text-right')}>Tasks</th>
                  <th className={cn(th, 'text-right')}>To settle</th>
                </tr>
              </thead>
              <tbody>
                {inconclusive.map((r, i) => (
                  <tr key={i} className="[&:last-child>td]:border-b-0">
                    <td className={td}>{sliceLabel(r.row.slice)}</td>
                    <td className={td}>{name(r.row.candidate)}</td>
                    <td className={cn(td, 'text-right font-mono')}>{pct(r.row.cost.savings)}</td>
                    <td className={cn(td, 'text-right font-mono')}>{signed(r.row.gap)}</td>
                    <td className={cn(td, 'text-right font-mono')}>{signed(r.bound)}</td>
                    <td className={cn(td, 'text-right font-mono')}>{r.row.tasks}</td>
                    <td className={cn(td, 'text-right font-mono')}>
                      {r.moreTasks != null ? `+${r.moreTasks} tasks` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableCard>
        </div>
      ) : null}
    </div>
  )
}

function RuleCard({ r, margin, name }: { r: Recommendation; margin: number; name: (s: string) => string }) {
  const row = r.row
  const j = row.parts.judge
  return (
    <div className="flex flex-col gap-1 rounded-panel border border-border bg-surface px-3 py-2.5 shadow-card">
      <div className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-primary">
        {sliceLabel(row.slice)}
      </div>
      <div className="font-medium">{name(row.candidate)}</div>
      <div className="text-[12px] text-muted-fg">from {name(row.baseline)}</div>
      <div className="flex items-baseline gap-1.5">
        <span className="font-heading text-[22px] font-semibold">{pct(row.cost.savings)}</span>
        <span className="text-[12.5px] text-muted-fg">cheaper per task</span>
      </div>
      <div className="text-[12px] text-muted-fg">
        {r.bound < 0 ? `≤ ${Math.round(-r.bound)} Elo behind` : 'ahead even at the bound'}
        {asGood(r)} ({level(r)}) · {money(row.cost.baseline)} → {money(row.cost.candidate)} · judge {j.wins}–{j.ties}–
        {j.losses} · {row.tasks} tasks
      </div>
      <Strip gap={row.gap} bound={r.bound} margin={margin} />
    </div>
  )
}

/** The gap (dot) and its bound (bar) on a strip from 150 behind to 100 ahead, with even and the margin marked. */
function Strip({ gap, bound, margin }: { gap: number; bound: number; margin: number }) {
  const lo = -150
  const hi = 100
  const w = 300
  const x = (v: number) => ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * w
  return (
    <svg
      viewBox={`0 0 ${w} 22`}
      className="mt-1 h-[22px] w-full"
      role="img"
      aria-label={`gap ${signed(gap)} Elo, bound ${signed(bound)}, margin −${margin}`}
    >
      <title>{`gap ${signed(gap)} Elo\nbound ${signed(bound)} · margin −${margin}`}</title>
      <line x1={0} y1={11} x2={w} y2={11} className="stroke-border" strokeWidth={1} />
      <line x1={x(0)} y1={4} x2={x(0)} y2={18} className="stroke-muted-fg" strokeWidth={1} />
      <line
        x1={x(-margin)}
        y1={2}
        x2={x(-margin)}
        y2={20}
        className="stroke-warn"
        strokeWidth={1}
        strokeDasharray="2 2"
      />
      <line
        x1={x(bound)}
        y1={11}
        x2={x(gap)}
        y2={11}
        className="stroke-primary"
        strokeWidth={3}
        strokeLinecap="round"
        strokeOpacity={0.5}
      />
      <circle cx={x(gap)} cy={11} r={4} className="fill-primary" />
    </svg>
  )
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

/** A score's cell in the heatmap: lower red, higher green. */
export function heat(score: number): string {
  return `hsl(${Math.round(score * 120)} 55% 50% / 0.22)`
}
