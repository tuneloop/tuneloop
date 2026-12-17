/**
 * The Tickets view's display, filter and sort logic, without the DOM, so it can
 * be tested on its own.
 */

export type TicketStatusFilter = 'all' | 'active' | 'done' | 'wont_do'

/** The row the ticket table reads: a subset of the API's artifact row. */
export interface TicketRow {
  id: string
  kind?: string
  ident: string | null
  title: string | null
  status: string | null
  externalId: string | null
  sessions: number
  linkedSessions?: number
  costUsd: number
  /** False when no block carries this ticket's cost; `costUsd` is then 0. */
  costMeasured: boolean
  /** Under a scope, its sessions' part of the cost (docs/internal/metrics.md §3). */
  shareUsd?: number | null
  shareMeasured?: boolean
  storyPoints: number | null
  createdAt: string | null
  completedAt: string | null
  lastActivityAt?: string | null
  /** The parent's artifact id; null when the parent has no row. */
  parentId?: string | null
  /** The parent's Jira key, which survives a parent with no row. */
  parentKey?: string | null
  /** Jira's own issue type ('Epic', 'Story', 'Subtask', ...), or null before it is fetched. */
  issueType?: string | null
}

/** One row of the flattened tree, with its depth for indentation. */
export interface TicketTreeEntry {
  node: TicketRow
  depth: number
}

/**
 * The four lifecycle states, for a reader. Won't do is terminal but not
 * success: folding it into Done would report abandoned work as delivered.
 */
export const TICKET_STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  in_progress: 'In progress',
  done: 'Done',
  wont_do: "Won't do",
}

/**
 * Status -> badge class and label. Done is the only success; won't do is
 * grey, not red, since it was a decision rather than a failure. An unknown or
 * absent status is a dash: a ticket not yet fetched has no known state.
 */
export function ticketStatusBadge(status: string | null): { cls: string; label: string } {
  const s = status || ''
  if (s === 'done') return { cls: 'b-success', label: TICKET_STATUS_LABELS.done! }
  if (s === 'in_progress') return { cls: 'b-partial', label: TICKET_STATUS_LABELS.in_progress! }
  if (s === 'open') return { cls: 'b-unknown', label: TICKET_STATUS_LABELS.open! }
  if (s === 'wont_do') return { cls: 'b-null', label: TICKET_STATUS_LABELS.wont_do! }
  return { cls: 'b-null', label: s || '—' }
}

/** The title cell: real summary when present, or a compact placeholder when unfetched. */
export function ticketTitleText(row: TicketRow, jiraConnected = false): string {
  if (row.title) return row.title
  return jiraConnected ? 'Pending Jira sync' : 'Untitled'
}

/** True when the title cell shows the placeholder above, so it can be muted. */
export function ticketTitleIsPlaceholder(row: TicketRow): boolean {
  return !row.title
}

/**
 * The cost cell. Unmeasured reads as words, never as a figure. A measured
 * zero still prints `$0.00`: blocks exist and carry no priced usage.
 */
export function ticketCostText(row: { costMeasured: boolean; costUsd: number }): string {
  if (!row.costMeasured) return 'No spend'
  const v = Number(row.costUsd) || 0
  return (
    '$' +
    v.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  )
}

/** Story points: a dash when unset, so a missing estimate isn't read as zero points. */
export function ticketPointsText(row: TicketRow): string {
  return row.storyPoints == null ? '—' : String(row.storyPoints)
}

/**
 * The columns, `[key, label, numeric?]`, in the order the row renders its
 * cells. Points is per row and never totalled, and hidden when no loaded row
 * carries story points (`ticketColumns`).
 */
export const TICKET_COLS: Array<[string, string, number]> = [
  ['key', 'Ticket', 0],
  ['status', 'Status', 0],
  ['cost', 'Cost', 1],
  ['points', 'Points', 1],
  ['created', 'Created', 1],
  ['closed', 'Closed', 1],
  ['sessions', 'Sessions', 1],
]

export function ticketColumns(hasPoints: boolean, shareLabel: string | null): Array<[string, string, number]> {
  const base = hasPoints ? TICKET_COLS : TICKET_COLS.filter((c) => c[0] !== 'points')
  if (!shareLabel) return base
  const at = base.findIndex((c) => c[0] === 'cost') + 1
  return [...base.slice(0, at), ['share', shareLabel, 1], ...base.slice(at)]
}

function naturalKeySortValue(ident: string | null | undefined): string {
  const raw = (ident || '').trim().toLowerCase()
  const m = /^([a-z0-9_]+)-(\d+)$/.exec(raw)
  if (m) return `${m[1]}\0${m[2]!.padStart(12, '0')}`
  return raw.replace(/\d+/g, (d) => d.padStart(12, '0'))
}

/**
 * A column's sort key. Nulls (unmeasured cost, no estimate, unclosed date) sink
 * to the bottom in both directions (`ticketSort`).
 */
export function ticketVal(r: TicketRow, col: string): string | number | null {
  if (col === 'key') return naturalKeySortValue(r.ident)
  if (col === 'title') return (r.title || '').toLowerCase()
  if (col === 'status') return statusRank(r.status)
  if (col === 'sessions') return r.linkedSessions ?? r.sessions ?? 0
  if (col === 'cost') return r.costMeasured ? r.costUsd || 0 : null
  if (col === 'share') return r.shareMeasured ? r.shareUsd || 0 : null
  if (col === 'points') return r.storyPoints
  if (col === 'created') return r.createdAt || null
  if (col === 'closed') return r.completedAt || null
  if (col === 'recent') return r.lastActivityAt || r.completedAt || r.createdAt || null
  return ''
}

// Status sorts by its place in the lifecycle, not alphabetically.
const STATUS_ORDER: Record<string, number> = { open: 1, in_progress: 2, done: 3, wont_do: 4 }
function statusRank(status: string | null): number {
  return STATUS_ORDER[status || ''] ?? 0
}

/** Sort rows in place. Nulls sink to the bottom either way. */
export function ticketSort(rows: TicketRow[], col: string, dir: 'asc' | 'desc'): TicketRow[] {
  const mul = dir === 'asc' ? 1 : -1
  return rows.sort((a, b) => {
    const x = ticketVal(a, col)
    const y = ticketVal(b, col)
    if (x == null && y == null) return 0
    if (x == null) return 1
    if (y == null) return -1
    return x < y ? -mul : x > y ? mul : 0
  })
}

/**
 * The measured rows, and how many that hides. Mentioned-only tickets carry no
 * attributed spend, so the table shows measured rows by default and the rest
 * behind a counted toggle.
 */
export function ticketFilterMeasured(rows: TicketRow[]): { kept: TicketRow[]; hidden: number } {
  const kept = rows.filter((r) => r.costMeasured)
  return { kept, hidden: rows.length - kept.length }
}

/** Search on key, title and browse URL, ignoring case; an empty query matches everything. */
export function ticketMatches(r: TicketRow, q: string): boolean {
  const term = (q || '').trim().toLowerCase()
  if (!term) return true
  const hay = ((r.ident || '') + ' ' + (r.title || '') + ' ' + (r.externalId || '')).toLowerCase()
  return hay.indexOf(term) !== -1
}

export function canonTicketType(raw: string | null | undefined): string {
  const t = (raw || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  return t === 'subtask' ? 'subtask' : t
}

export interface TicketFilterOptions {
  q?: string
  status?: TicketStatusFilter
  itypes?: string[]
}

function ticketMatchesFilters(r: TicketRow, opts: TicketFilterOptions): boolean {
  const status = opts.status ?? 'all'
  if (status === 'active') {
    const s = r.status || ''
    if (s === 'done' || s === 'wont_do') return false
  } else if (status === 'done') {
    if (r.status !== 'done') return false
  } else if (status === 'wont_do') {
    if (r.status !== 'wont_do') return false
  }
  if (opts.itypes && opts.itypes.length) {
    const key = canonTicketType(r.issueType)
    if (!key || !opts.itypes.includes(key)) return false
  }
  return ticketMatches(r, opts.q ?? '')
}

// ---- Hierarchy ---------------------------------------------------------------

/** Hierarchy rank for an issue type: epic 0, story 1, subtask 2, unknown 3. */
export function issueTypeRank(issueType: string | null | undefined): number {
  const t = (issueType || '').toLowerCase().replace(/[\s_-]/g, '')
  if (t === 'epic' || t === 'workstream' || t === 'initiative') return 0
  if (t === 'story' || t === 'task' || t === 'bug' || t === 'feature' || t === 'improvement') return 1
  if (t === 'subtask') return 2
  return 3
}

/** The type pill's label: Jira's own word for it, or '' before Jira has said. */
export function issueTypeLabel(row: TicketRow): string {
  return row.issueType || ''
}

/** One of the drawer's ticket chips, with its indent depth. */
export interface DrawerTicket {
  id: string
  parentArtifactId?: string | null
  _depth?: number
}

/**
 * Parent-before-child order and depth for the session drawer's ticket chips.
 */
export function drawerTicketTree<T extends DrawerTicket>(items: T[]): T[] {
  const present: Record<string, boolean> = {}
  items.forEach((t) => {
    present[t.id] = true
  })
  const children: Record<string, T[]> = {}
  items.forEach((t) => {
    const p = t.parentArtifactId
    const b = p && present[p] && p !== t.id ? p : ''
    ;(children[b] = children[b] || []).push(t)
  })
  const out: T[] = []
  const seen: Record<string, boolean> = {}
  function walk(bucket: string, depth: number): void {
    ;(children[bucket] || []).forEach((t) => {
      if (seen[t.id]) return
      seen[t.id] = true
      t._depth = depth
      out.push(t)
      walk(t.id, depth + 1)
    })
  }
  walk('', 0)
  items.forEach((t) => {
    if (seen[t.id]) return
    seen[t.id] = true
    t._depth = 0
    out.push(t)
  })
  return out
}

function selfKeys(r: TicketRow): string[] {
  const out = [r.id]
  if (r.ident) out.push(r.ident)
  return out
}

/**
 * Flatten rows into parent-before-child order with a depth each, sorting
 * each sibling group by the active column.
 */
export function ticketTree(rows: TicketRow[], col: string, dir: 'asc' | 'desc'): TicketTreeEntry[] {
  const byKey: Record<string, TicketRow> = {}
  rows.forEach((r) =>
    selfKeys(r).forEach((k) => {
      byKey[k] = r
    }),
  )

  function parentBucket(r: TicketRow): string {
    const pid = r.parentId
    if (pid && byKey[pid] && byKey[pid] !== r) return byKey[pid]!.id
    const pk = r.parentKey
    if (pk && byKey[pk] && byKey[pk] !== r) return byKey[pk]!.id
    return ''
  }

  const children: Record<string, TicketRow[]> = {}
  rows.forEach((r) => {
    const b = parentBucket(r)
    ;(children[b] = children[b] || []).push(r)
  })
  Object.keys(children).forEach((b) => ticketSort(children[b]!, col, dir))

  const out: TicketTreeEntry[] = []
  const seen: Record<string, boolean> = {}
  function walk(bucket: string, depth: number): void {
    ;(children[bucket] || []).forEach((r) => {
      if (seen[r.id]) return
      seen[r.id] = true
      out.push({ node: r, depth })
      walk(r.id, depth + 1)
    })
  }
  walk('', 0)
  const rest = rows.filter((r) => !seen[r.id])
  ticketSort(rest, col, dir)
  rest.forEach((r) => {
    seen[r.id] = true
    out.push({ node: r, depth: 0 })
  })
  return out
}

// ---- Collapse / expand -------------------------------------------------------

export function ticketDescendantCount(entries: TicketTreeEntry[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    let n = 0
    for (let j = i + 1; j < entries.length && entries[j]!.depth > e.depth; j++) n++
    out[e.node.id] = n
  }
  return out
}

export function defaultCollapsed(entries: TicketTreeEntry[], expandThrough: number): Record<string, boolean> {
  const kids = ticketDescendantCount(entries)
  const out: Record<string, boolean> = {}
  entries.forEach((e) => {
    if (kids[e.node.id] && e.depth >= expandThrough) out[e.node.id] = true
  })
  return out
}

export function visibleTicketEntries(
  entries: TicketTreeEntry[],
  collapsed: Record<string, boolean>,
): TicketTreeEntry[] {
  const out: TicketTreeEntry[] = []
  let cut = -1
  entries.forEach((e) => {
    if (cut >= 0 && e.depth > cut) return
    cut = collapsed[e.node.id] ? e.depth : -1
    out.push(e)
  })
  return out
}

/**
 * Every row that matches the query/status/type filters, and the ancestors
 * needed to reach it, so a deep hit renders in place.
 */
export function ticketFilterKeepingAncestors(rows: TicketRow[], filter: string | TicketFilterOptions): TicketRow[] {
  const opts: TicketFilterOptions = typeof filter === 'string' ? { q: filter } : filter
  const term = (opts.q || '').trim()
  const status = opts.status ?? 'all'
  const hasItypes = Boolean(opts.itypes && opts.itypes.length)
  if (!term && status === 'all' && !hasItypes) return rows.slice()

  const byKey: Record<string, TicketRow> = {}
  rows.forEach((r) =>
    selfKeys(r).forEach((k) => {
      byKey[k] = r
    }),
  )
  const keep: Record<string, boolean> = {}
  rows.forEach((r) => {
    if (!ticketMatchesFilters(r, opts)) return
    keep[r.id] = true
    let cur: TicketRow | undefined = r
    const hops: Record<string, boolean> = {}
    while (cur && !hops[cur.id]) {
      hops[cur.id] = true
      const pid: string | null | undefined = cur.parentId
      const next: TicketRow | undefined = (pid && byKey[pid]) || (cur.parentKey ? byKey[cur.parentKey] : undefined)
      if (!next || next === cur) break
      keep[next.id] = true
      cur = next
    }
  })
  return rows.filter((r) => keep[r.id])
}
