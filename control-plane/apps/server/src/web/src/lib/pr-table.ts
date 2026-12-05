/**
 * The PRs view's search, sort and complexity pill, without the DOM.
 *
 * Ported from tuneloop-enterprise's apps/server/src/client/artifacts.ts
 * (`PR_COLS`, `prVal`, the search in `renderPrTable`) and core.ts
 * (`complexityLabel`). One change: enterprise sorted and printed a PR with no
 * charged block as $0.00, on the grounds that a PR always has one. Here it
 * need not (a member linked to a PR but charged nothing on it; a PR whose
 * blocks another PR outranked), so cost follows the Tickets view's rule: not
 * measured, sorted last both ways.
 */

/** The row the PR table reads: a subset of the API's artifact row. */
export interface PrRow {
  id: string
  ident: string | null
  title: string | null
  repo: string | null
  status: string | null
  externalId: string | null
  sessions: number
  costUsd: number
  costMeasured: boolean
  /** Under a scope, its sessions' part of the cost (docs/metrics.md §3). */
  shareUsd?: number | null
  shareMeasured?: boolean
  createdAt: string | null
  completedAt: string | null
}

/** The columns, `[key, label, numeric?]`; numeric ones right-align. */
export const PR_COLS: Array<[string, string, number]> = [
  ['pr', 'Pull request', 0],
  ['status', 'Status', 0],
  ['sessions', 'Sessions', 1],
  ['cost', 'Cost', 1],
  ['created', 'Created', 1],
  ['merged', 'Merged', 1],
]

/** A column's sort key. Created falls back to the merge time, as the server's order does. */
export function prVal(r: PrRow, col: string): string | number | null {
  if (col === 'pr') return Number(r.ident) || 0
  if (col === 'status') return (r.status || '').toLowerCase()
  if (col === 'sessions') return r.sessions || 0
  if (col === 'cost') return r.costMeasured ? r.costUsd || 0 : null
  if (col === 'share') return shareVal(r)
  if (col === 'created') return r.createdAt || r.completedAt || ''
  if (col === 'merged') return r.completedAt || ''
  return ''
}

/** The share column's sort key: null, sorted last, when none of the scope's spend is on the row. */
export function shareVal(r: { shareUsd?: number | null; shareMeasured?: boolean }): number | null {
  return r.shareMeasured ? r.shareUsd || 0 : null
}

/**
 * The columns with the scope's share after Cost, for a list under a team or a
 * member's own (docs/metrics.md §3). `label` names whose share it is.
 */
export function withShareColumn(
  cols: Array<[string, string, number]>,
  label: string | null,
): Array<[string, string, number]> {
  if (!label) return cols
  const at = cols.findIndex((c) => c[0] === 'cost') + 1
  return [...cols.slice(0, at), ['share', label, 1], ...cols.slice(at)]
}

/** Sort rows in place; a null key (cost not measured) sinks to the bottom either way. */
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

/** The direction a column opens in: text A to Z, numbers biggest first. */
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

export type ComplexityBucket = 'trivial' | 'small' | 'medium' | 'large' | 'xl'

/** A PR's complexity is its changed lines, bucketed as enterprise's `COMPLEXITY_RANGES`. */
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

/** Line-count size labels for the Metrics tab (AL-329). */
export const SIZE_LABELS: Record<ComplexityBucket, string> = {
  trivial: 'XS',
  small: 'S',
  medium: 'M',
  large: 'L',
  xl: 'XL',
}
