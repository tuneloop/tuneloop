/**
 * A side of a comparison, keyed `<harness>/<model>` or by a study's config:
 * how one is named, its colour, and the chart's pure parts
 * (the Pareto frontier, label placement). Enterprise's `replay/pareto.ts` and
 * `fmt.ts`, for sides rather than models.
 */
import type { Harness } from '@/lib/api'

export const HARNESS_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'Antigravity',
}

export function sideParts(key: string): { harness: Harness; model: string } {
  const at = key.indexOf('/')
  return { harness: key.slice(0, at) as Harness, model: key.slice(at + 1) }
}

/** A model's own name: its id's last part, without a `[1m]`. */
const bare = (model: string) => (model.split('/').pop() || model).replace(/\[1m\]$/i, '')

/** Short names for a set of sides: the model's own, with the harness beside it where one model runs in two. */
export function shortNames(keys: string[]): Map<string, string> {
  const names = keys.map((k) => bare(sideParts(k).model))
  return new Map(
    keys.map((k, i) => {
      const n = names[i]!
      return [
        k,
        names.indexOf(n) === names.lastIndexOf(n)
          ? n
          : `${n} · ${HARNESS_LABEL[sideParts(k).harness] ?? sideParts(k).harness}`,
      ]
    }),
  )
}

/** Enterprise's series colours: Sonnet, Opus and Haiku keep their slots whatever else is run, others take the next ones
 *  in key order, and past eight they fold to gray. */
const SLOTS = ['#0f7a55', '#b8860b', '#b4452f', '#2f6f9f', '#e87ba4', '#4a3aa7', '#8c5a2b', '#5f7a1f']
const FAMILIES = ['sonnet', 'opus', 'haiku']
export const FOLD = '#9a958b'

export function sideColors(keys: string[]): Map<string, string> {
  const out = new Map<string, string>()
  const taken = new Set<number>()
  const sorted = [...keys].sort()
  for (const k of sorted) {
    const f = FAMILIES.findIndex((x) => k.includes(x))
    if (f >= 0 && !taken.has(f)) {
      out.set(k, SLOTS[f]!)
      taken.add(f)
    }
  }
  let next = FAMILIES.length
  for (const k of sorted) {
    if (out.has(k)) continue
    while (taken.has(next)) next++
    out.set(k, SLOTS[next] ?? FOLD)
    taken.add(next)
  }
  return out
}

export interface ChartPoint {
  side: string
  cost: number
  elo: number
  low: number | null
  high: number | null
  tasks: number
}

/** The sides no other side beats on both cost and rating. */
export function frontier(points: ChartPoint[]): Set<string> {
  return new Set(
    points
      .filter(
        (p) => !points.some((q) => q !== p && q.cost <= p.cost && q.elo >= p.elo && (q.cost < p.cost || q.elo > p.elo)),
      )
      .map((p) => p.side),
  )
}

/** Ticks on a 1-2-5 sequence inside [lo, hi], for the log cost axis. */
export function logTicks(lo: number, hi: number): number[] {
  const out: number[] = []
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
    for (const m of [1, 2, 5]) {
      const v = m * 10 ** e
      if (v >= lo && v <= hi) out.push(v)
    }
  }
  return out
}

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}
type Anchor = 'start' | 'middle' | 'end'

/** Where a line of 11px text sits, estimated (it is placed before it is drawn, so it can't be measured). */
export function textBox(x: number, base: number, anchor: Anchor, s: string): Box {
  const w = s.length * 6.4
  const x0 = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2
  return { x0, y0: base - 9, x1: x0 + w, y1: base + 3 }
}

const overlap = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))

/** Each label beside its dot: right, left, a line up or down on either side, below or above, whichever first stays in
 *  `bounds` clear of `taken` (the dots, bars and ratings) and the labels placed before it; failing that, the least
 *  covered. `dots` come in placing order, each with the gap its label keeps from the centre. */
export function placeLabels(
  dots: { cx: number; cy: number; gap: number; text: string }[],
  taken: Box[],
  bounds: Box,
): { x: number; y: number; anchor: Anchor }[] {
  const placed: Box[] = []
  return dots.map((d) => {
    const g = d.gap
    const mid = d.cy + 4
    const line = 13
    const tries: [number, number, Anchor][] = [
      [d.cx + g, mid, 'start'],
      [d.cx - g, mid, 'end'],
      [d.cx + g - 3, mid - line, 'start'],
      [d.cx + g - 3, mid + line, 'start'],
      [d.cx - g + 3, mid - line, 'end'],
      [d.cx - g + 3, mid + line, 'end'],
      [d.cx, d.cy + g + 9, 'middle'],
      [d.cx, d.cy - g - 3, 'middle'],
    ]
    let best = tries[0]!
    let bestCost = Infinity
    for (const t of tries) {
      const b = textBox(t[0], t[1], t[2], d.text)
      const out = b.x0 < bounds.x0 || b.x1 > bounds.x1 || b.y0 < bounds.y0 || b.y1 > bounds.y1
      const cost = (out ? 1e9 : 0) + [...taken, ...placed].reduce((a, o) => a + overlap(b, o), 0)
      if (cost < bestCost) {
        best = t
        bestCost = cost
      }
      if (cost === 0) break
    }
    placed.push(textBox(best[0], best[1], best[2], d.text))
    return { x: best[0], y: best[1], anchor: best[2] }
  })
}
