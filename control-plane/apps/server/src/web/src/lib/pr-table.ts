/**
 * The PRs view's search, filters, sort and size pill, without the DOM.
 */

export type ComplexityBucket = 'trivial' | 'small' | 'medium' | 'large' | 'xl'
export type PrStatusFilter = 'all' | 'open' | 'merged' | 'closed'

/** The row the PR table reads: a subset of the API's artifact row. */
export interface PrRow {
  id: string
  ident: string | null
  title: string | null
  repo: string | null
  status: string | null
  externalId: string | null
  sessions: number
  linkedSessions?: number
  costUsd: number
  costMeasured: boolean
  /** Under a scope, its sessions' part of the cost (docs/internal/metrics.md §3). */
  shareUsd?: number | null
  shareMeasured?: boolean
  complexity?: number | null
  createdAt: string | null
  completedAt: string | null
  lastActivityAt?: string | null
}

/** The columns, `[key, label, numeric?]`; numeric ones right-align. */
export const PR_COLS: Array<[string, string, number]> = [
  ['pr', 'Pull request', 0],
  ['status', 'Status', 0],
  ['size', 'Size', 0],
  ['cost', 'Cost', 1],
  ['created', 'Created', 1],
  ['merged', 'Merged', 1],
  ['sessions', 'Sessions', 1],
]

const PR_STATUS_ORDER: Record<string, number> = {
  open: 1,
  merged: 2,
  closed: 3,
}

/** A column's sort key. Nulls (unmeasured cost, unmerged date, missing size) sink last both ways. */
export function prVal(r: PrRow, col: string): string | number | null {
  if (col === 'pr') {
    const repo = (r.repo || '').toLowerCase()
    const num = String(Number(r.ident) || 0).padStart(12, '0')
    return `${repo}\0${num}`
  }
  if (col === 'status') return PR_STATUS_ORDER[(r.status || '').toLowerCase()] ?? 99
  if (col === 'size') return r.complexity == null ? null : Number(r.complexity)
  if (col === 'sessions') return r.linkedSessions ?? r.sessions ?? 0
  if (col === 'cost') return r.costMeasured ? r.costUsd || 0 : null
  if (col === 'share') return shareVal(r)
  if (col === 'created') return r.createdAt || r.completedAt || null
  if (col === 'merged') return r.completedAt || null
  if (col === 'recent') return r.lastActivityAt || r.completedAt || r.createdAt || null
  return ''
}

/** The share column's sort key: null, sorted last, when none of the scope's spend is on the row. */
export function shareVal(r: { shareUsd?: number | null; shareMeasured?: boolean }): number | null {
  return r.shareMeasured ? r.shareUsd || 0 : null
}

/**
 * The columns with the scope's share after Cost, for a list under a team or a
 * member's own (docs/internal/metrics.md §3). `label` names whose share it is.
 */
export function withShareColumn(
  cols: Array<[string, string, number]>,
  label: string | null,
): Array<[string, string, number]> {
  if (!label) return cols
  const at = cols.findIndex((c) => c[0] === 'cost') + 1
  return [...cols.slice(0, at), ['share', label, 1], ...cols.slice(at)]
}

/** Sort rows in place; a null key sinks to the bottom either way. */
export function prSort<T extends PrRow>(rows: T[], col: string, dir: 'asc' | 'desc'): T[] {
  const mul = dir === 'asc' ? 1 : -1
  return rows.sort((a, b) => {
    const x = prVal(a, col)
    const y = prVal(b, col)
    if (x == null && y == null) return 0
    if (x == null) return 1
    if (y == null) return -1
    return x < y ? -mul : x > y ? mul : 0
  })
}

/** The direction a column opens in: text/stage A to Z, numbers and dates biggest/newest first. */
export function defaultDir(col: string): 'asc' | 'desc' {
  return col === 'pr' || col === 'status' || col === 'key' ? 'asc' : 'desc'
}

/** Search on the title, `#number`, repo and URL, ignoring case; empty matches everything. */
export function prMatches(r: PrRow, q: string): boolean {
  const term = (q || '').trim().toLowerCase()
  if (!term) return true
  const hay = (
    (r.title || '') +
    ' #' +
    (r.ident || '') +
    ' ' +
    (r.repo || '') +
    ' ' +
    (r.externalId || '')
  ).toLowerCase()
  return hay.indexOf(term) !== -1
}

export interface PrFilterOptions {
  q?: string
  status?: PrStatusFilter
  repos?: string[]
  sizes?: ComplexityBucket[]
}

export function prFilter<T extends PrRow>(rows: T[], opts: PrFilterOptions = {}): T[] {
  const status = opts.status ?? 'all'
  const repos = opts.repos && opts.repos.length ? new Set(opts.repos) : null
  const sizes = opts.sizes && opts.sizes.length ? new Set(opts.sizes) : null
  return rows.filter((r) => {
    if (status !== 'all' && (r.status || '').toLowerCase() !== status) return false
    if (repos && (!r.repo || !repos.has(r.repo))) return false
    if (sizes) {
      const b = complexityBucket(r.complexity)
      if (!b || !sizes.has(b)) return false
    }
    return prMatches(r, opts.q ?? '')
  })
}

/** A PR's size is its changed lines, bucketed as enterprise's `COMPLEXITY_RANGES`. */
export function complexityBucket(lines: number | null | undefined): ComplexityBucket | null {
  if (lines == null) return null
  const n = Number(lines)
  return n <= 10 ? 'trivial' : n <= 100 ? 'small' : n <= 500 ? 'medium' : n <= 1500 ? 'large' : 'xl'
}

/** Enterprise's `CX_LABELS`. */
export const COMPLEXITY_LABELS: Record<ComplexityBucket, string> = {
  trivial: 'Trivial',
  small: 'Simple',
  medium: 'Moderate',
  large: 'Complex',
  xl: 'Highly Complex',
}

/** Line-count size labels shared across Metrics and Artifacts (AL-329, AL-330). */
export const SIZE_LABELS: Record<ComplexityBucket, string> = {
  trivial: 'XS',
  small: 'S',
  medium: 'M',
  large: 'L',
  xl: 'XL',
}
