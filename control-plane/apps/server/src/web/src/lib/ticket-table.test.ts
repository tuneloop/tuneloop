/**
 * The Tickets view's pure logic: enterprise's
 * apps/server/src/client/ticket-table.test.ts, ported unchanged but for the
 * Jira site in its fixtures and the assertions on wording, which pin the
 * state behind the words instead.
 */
import { describe, it, expect } from 'vitest'
import {
  ticketStatusBadge,
  ticketTitleText,
  ticketTitleIsPlaceholder,
  ticketCostText,
  ticketPointsText,
  ticketVal,
  ticketSort,
  ticketMatches,
  ticketTree,
  drawerTicketTree,
  ticketFilterKeepingAncestors,
  ticketFilterMeasured,
  ticketDescendantCount,
  defaultCollapsed,
  visibleTicketEntries,
  issueTypeRank,
  issueTypeLabel,
  TICKET_COLS,
  ticketColumns,
  type DrawerTicket,
  type TicketRow,
} from './ticket-table'

const row = (o: Partial<TicketRow> = {}): TicketRow => ({
  id: 'jira:AL-1',
  ident: 'AL-1',
  title: 'A ticket',
  status: 'open',
  externalId: 'https://acme.atlassian.net/browse/AL-1',
  sessions: 1,
  costUsd: 1.5,
  costMeasured: true,
  storyPoints: null,
  createdAt: '2026-08-01T00:00:00Z',
  completedAt: null,
  ...o,
})

describe('ticketStatusBadge', () => {
  it('gives each lifecycle state a label of its own', () => {
    // Ours: the words themselves are the UI's to choose, not this test's.
    const labels = ['open', 'in_progress', 'done', 'wont_do'].map((s) => ticketStatusBadge(s).label)
    expect(new Set(labels).size).toBe(4)
    expect(labels).not.toContain('—')
  })

  it('keeps wont_do distinct from done — abandoned work is not delivered work', () => {
    expect(ticketStatusBadge('wont_do').cls).not.toBe(ticketStatusBadge('done').cls)
    expect(ticketStatusBadge('done').cls).toBe('b-success')
  })

  it('does not colour wont_do as a failure — it was a decision', () => {
    expect(ticketStatusBadge('wont_do').cls).not.toBe('b-failure')
  })

  it('renders an absent status as a dash, not as an invented state', () => {
    expect(ticketStatusBadge(null)).toEqual({ cls: 'b-null', label: '—' })
    expect(ticketStatusBadge('')).toEqual({ cls: 'b-null', label: '—' })
  })
})

describe('ticketTitleText (empty state 1)', () => {
  it('passes a real title through', () => {
    expect(ticketTitleText(row({ title: 'Fix the parser' }))).toBe('Fix the parser')
    expect(ticketTitleIsPlaceholder(row({ title: 'Fix the parser' }))).toBe(false)
  })

  it('never renders blank — an untitled ticket says why it has no title', () => {
    const t = ticketTitleText(row({ title: null }))
    expect(t).not.toBe('')
    expect(ticketTitleIsPlaceholder(row({ title: null }))).toBe(true)
  })

  it('holds for the untitled row that tops a cost sort (AL-92, $419.96)', () => {
    // The exact live case the ticket names: most expensive AND untitled, so the
    // placeholder is the FIRST thing a user reads on the default cost view.
    const al92 = row({ ident: 'AL-92', title: null, costUsd: 419.96, costMeasured: true })
    expect(ticketTitleText(al92)).not.toBe('')
    expect(ticketCostText(al92)).toBe('$419.96')
  })
})

describe('ticketCostText (empty state 2)', () => {
  it('formats a measured cost as dollars with thousands separators', () => {
    expect(ticketCostText(row({ costUsd: 26.320939, costMeasured: true }))).toBe('$26.32')
    expect(ticketCostText(row({ costUsd: 2154.67, costMeasured: true }))).toBe('$2,154.67')
  })

  it('reads unmeasured as prose, never as $0.00', () => {
    const t = ticketCostText(row({ costUsd: 0, costMeasured: false }))
    expect(t).not.toContain('$')
  })

  it('still prints a MEASURED zero — that is a real finding, not an absence', () => {
    expect(ticketCostText(row({ costUsd: 0, costMeasured: true }))).toBe('$0.00')
  })
})

describe('ticketPointsText', () => {
  it('shows points when set and a dash when not (absent estimate is not zero points)', () => {
    expect(ticketPointsText(row({ storyPoints: 3 }))).toBe('3')
    expect(ticketPointsText(row({ storyPoints: 0 }))).toBe('0')
    expect(ticketPointsText(row({ storyPoints: null }))).toBe('—')
  })
})

describe('TICKET_COLS', () => {
  it('carries a visible Points column, sorted as a numeric', () => {
    // The column was commented out while the connector imported no points; this pins
    // that it is back, and that it declares itself numeric (right-aligned, and
    // `ticketVal` returns a number for it rather than a string).
    const points = TICKET_COLS.find((c) => c[0] === 'points')
    expect(points?.[0]).toBe('points')
    expect(points?.[2]).toBe(1)
  })

  it('lists columns in the order the hand-written body row emits cells, and hides Points when unused', () => {
    expect(TICKET_COLS.map((c) => c[0])).toEqual(['key', 'status', 'cost', 'points', 'created', 'closed', 'sessions'])
    expect(ticketColumns(false, null).map((c) => c[0])).toEqual([
      'key',
      'status',
      'cost',
      'created',
      'closed',
      'sessions',
    ])
    expect(ticketColumns(true, 'Your share').map((c) => c[0])).toEqual([
      'key',
      'status',
      'cost',
      'share',
      'points',
      'created',
      'closed',
      'sessions',
    ])
  })

  it('every column is a sort key ticketVal actually understands', () => {
    const r = row({ storyPoints: 5, completedAt: '2026-08-05T00:00:00Z' })
    TICKET_COLS.forEach((c) => {
      expect(ticketVal(r, c[0]), c[0]).not.toBe('')
    })
    // Unclosed tickets sink last on `closed` sort in both directions.
    const openRow = row({ ident: 'AL-1', completedAt: null })
    const doneOld = row({ ident: 'AL-2', completedAt: '2026-08-01T00:00:00Z' })
    const doneNew = row({ ident: 'AL-3', completedAt: '2026-08-10T00:00:00Z' })
    expect(ticketSort([openRow, doneOld, doneNew], 'closed', 'desc').map((x) => x.ident)).toEqual([
      'AL-3',
      'AL-2',
      'AL-1',
    ])
    expect(ticketSort([openRow, doneNew, doneOld], 'closed', 'asc').map((x) => x.ident)).toEqual([
      'AL-2',
      'AL-3',
      'AL-1',
    ])
  })
})

describe('ticketVal / ticketSort', () => {
  it('sorts cost descending with the most expensive first', () => {
    const rows = [row({ ident: 'A', costUsd: 1 }), row({ ident: 'B', costUsd: 100 }), row({ ident: 'C', costUsd: 10 })]
    expect(ticketSort(rows, 'cost', 'desc').map((r) => r.ident)).toEqual(['B', 'C', 'A'])
    expect(ticketSort(rows, 'cost', 'asc').map((r) => r.ident)).toEqual(['A', 'C', 'B'])
  })

  it('sinks unmeasured cost to the bottom in BOTH directions', () => {
    // The whole point: an unmeasured ticket is not the cheapest work in the org.
    const rows = [
      row({ ident: 'none', costUsd: 0, costMeasured: false }),
      row({ ident: 'cheap', costUsd: 1, costMeasured: true }),
      row({ ident: 'dear', costUsd: 100, costMeasured: true }),
    ]
    expect(ticketSort(rows, 'cost', 'desc').map((r) => r.ident)).toEqual(['dear', 'cheap', 'none'])
    expect(ticketSort(rows, 'cost', 'asc').map((r) => r.ident)).toEqual(['cheap', 'dear', 'none'])
  })

  it('distinguishes unmeasured from a measured zero when sorting', () => {
    const rows = [
      row({ ident: 'unmeasured', costUsd: 0, costMeasured: false }),
      row({ ident: 'zero', costUsd: 0, costMeasured: true }),
    ]
    expect(ticketSort(rows, 'cost', 'asc').map((r) => r.ident)).toEqual(['zero', 'unmeasured'])
    expect(ticketVal(row({ costUsd: 0, costMeasured: false }), 'cost')).toBeNull()
    expect(ticketVal(row({ costUsd: 0, costMeasured: true }), 'cost')).toBe(0)
  })

  it('sinks absent story points to the bottom in both directions too', () => {
    const rows = [
      row({ ident: 'x', storyPoints: null }),
      row({ ident: 'y', storyPoints: 5 }),
      row({ ident: 'z', storyPoints: 1 }),
    ]
    expect(ticketSort(rows, 'points', 'desc').map((r) => r.ident)).toEqual(['y', 'z', 'x'])
    expect(ticketSort(rows, 'points', 'asc').map((r) => r.ident)).toEqual(['z', 'y', 'x'])
  })

  it('sorts status by lifecycle position, not alphabetically', () => {
    const rows = [
      row({ ident: 'd', status: 'done' }),
      row({ ident: 'o', status: 'open' }),
      row({ ident: 'w', status: 'wont_do' }),
      row({ ident: 'p', status: 'in_progress' }),
    ]
    expect(ticketSort(rows, 'status', 'asc').map((r) => r.ident)).toEqual(['o', 'p', 'd', 'w'])
  })

  it('sorts key naturally (AL-2 before AL-10 before AL-106) and sessions numerically', () => {
    const rows = [
      row({ ident: 'AL-106', sessions: 2 }),
      row({ ident: 'AL-67', sessions: 1 }),
      row({ ident: 'AL-10', sessions: 7 }),
      row({ ident: 'AL-2', sessions: 3 }),
      row({ ident: 'AG-9', sessions: 0 }),
    ]
    expect(ticketSort(rows.slice(), 'sessions', 'desc').map((r) => r.ident)).toEqual([
      'AL-10',
      'AL-2',
      'AL-106',
      'AL-67',
      'AG-9',
    ])
    expect(ticketSort(rows.slice(), 'key', 'asc').map((r) => r.ident)).toEqual([
      'AG-9',
      'AL-2',
      'AL-10',
      'AL-67',
      'AL-106',
    ])
    expect(ticketSort(rows.slice(), 'key', 'desc').map((r) => r.ident)).toEqual([
      'AL-106',
      'AL-67',
      'AL-10',
      'AL-2',
      'AG-9',
    ])
  })
})

describe('ticketMatches', () => {
  it('matches on key, title and browse URL, case-insensitively', () => {
    const r = row({ ident: 'AL-126', title: 'Tickets sub-nav', externalId: 'https://acme.atlassian.net/browse/AL-126' })
    expect(ticketMatches(r, 'al-126')).toBe(true)
    expect(ticketMatches(r, 'SUB-NAV')).toBe(true)
    expect(ticketMatches(r, 'acme')).toBe(true)
    expect(ticketMatches(r, 'nope')).toBe(false)
  })

  it('matches everything on an empty query, and tolerates null fields', () => {
    expect(ticketMatches(row(), '')).toBe(true)
    expect(ticketMatches(row(), '   ')).toBe(true)
    expect(ticketMatches(row({ ident: null, title: null, externalId: null }), 'x')).toBe(false)
    expect(ticketMatches(row({ ident: null, title: null, externalId: null }), '')).toBe(true)
  })
})

// ---- Hierarchy (epic → story → subtask) --------------------------------------
//
// The live shape this models: `jira:AL-106` is an EPIC — a `kind='ticket'` row like
// every other issue (design §3b), typed 'Epic' — its phase stories are tickets whose
// parentId points at it, and each story's subtasks point at the story. Two subtasks
// also reference a parent KEY whose row was never ingested — that must still form a
// branch.

const epic = (o: Partial<TicketRow> = {}): TicketRow =>
  row({
    id: 'jira:AL-106',
    ident: 'AL-106',
    kind: 'ticket',
    title: 'Jira Ticket Artifacts',
    issueType: 'Epic',
    parentId: null,
    parentKey: null,
    ...o,
  })
const story = (key: string, o: Partial<TicketRow> = {}): TicketRow =>
  row({
    id: `jira:${key}`,
    ident: key,
    kind: 'ticket',
    issueType: 'Story',
    parentId: 'jira:AL-106',
    parentKey: 'AL-106',
    ...o,
  })
const sub = (key: string, parent: string, o: Partial<TicketRow> = {}): TicketRow =>
  row({
    id: `jira:${key}`,
    ident: key,
    kind: 'ticket',
    issueType: 'Subtask',
    parentId: `jira:${parent}`,
    parentKey: parent,
    ...o,
  })

const shape = (rows: TicketRow[], col = 'key', dir: 'asc' | 'desc' = 'asc') =>
  ticketTree(rows, col, dir).map((e) => '  '.repeat(e.depth) + e.node.ident)

describe('issueTypeRank / issueTypeLabel', () => {
  it('ranks the hierarchy regardless of the site’s spelling', () => {
    expect(issueTypeRank('Epic')).toBe(0)
    expect(issueTypeRank('Workstream')).toBe(0) // AG project's word for an epic
    expect(issueTypeRank('Story')).toBe(1)
    expect(issueTypeRank('Task')).toBe(1)
    // The live DB carries BOTH spellings — 37 'Subtask' (AL) and 18 'Sub-task' (AG).
    // They must rank identically or the two projects nest differently.
    expect(issueTypeRank('Sub-task')).toBe(issueTypeRank('Subtask'))
    expect(issueTypeRank(null)).toBe(3) // unknown sinks below everything known
  })

  it("labels a row with the site's own word for the type", () => {
    expect(issueTypeLabel(epic())).toBe('Epic')
    expect(issueTypeLabel(epic({ issueType: 'Workstream' }))).toBe('Workstream')
  })

  it('leaves an untyped ticket unlabelled rather than guessing', () => {
    // There is no kind-based fallback left: an epic used to be the only `kind='feature'`
    // row the store listed here, so a typeless one could safely be labelled 'Epic'. An
    // epic is a ticket now (design §3b), so the kind says nothing and a typeless row
    // must read as unlabelled rather than as a guess.
    expect(issueTypeLabel(row({ kind: 'ticket', issueType: null }))).toBe('')
    expect(issueTypeLabel(epic({ issueType: null }))).toBe('')
  })
})

describe('ticketTree', () => {
  it('nests epic → story → subtask', () => {
    const rows = [sub('AL-126', 'AL-111'), epic(), story('AL-111'), sub('AL-128', 'AL-111')]
    expect(shape(rows)).toEqual(['AL-106', '  AL-111', '    AL-126', '    AL-128'])
  })

  it('links a story to its epic on the parent edge alone, not on kinds', () => {
    // Nesting reads `parentId`/`parentKey` and nothing else. It had to be kind-agnostic
    // when an epic was `kind='feature'`; both ends are `kind='ticket'` now (design §3b)
    // and the edge is unchanged, which is the point — the tree never depended on kind.
    const rows = [story('AL-111'), epic()]
    const tree = ticketTree(rows, 'key', 'asc')
    expect(tree[0]!.node.ident).toBe('AL-106')
    expect(tree[1]!.depth).toBe(1)
  })

  it('sorts SIBLINGS only — a sort must never reparent a row', () => {
    const rows = [
      epic(),
      story('AL-111', { costUsd: 1, costMeasured: true }),
      story('AL-107', { costUsd: 99, costMeasured: true }),
      sub('AL-126', 'AL-111', { costUsd: 5, costMeasured: true }),
    ]
    // Cost-descending reorders the two stories but AL-126 stays under AL-111.
    expect(shape(rows, 'cost', 'desc')).toEqual(['AL-106', '  AL-107', '  AL-111', '    AL-126'])
    expect(shape(rows, 'cost', 'asc')).toEqual(['AL-106', '  AL-111', '    AL-126', '  AL-107'])
  })

  it('groups children under a parent KEY whose row was never ingested', () => {
    // AL-90 / AG-1 are live: referenced as parents, no artifact row. Without the
    // parentKey fallback these children would scatter as unrelated roots.
    const rows = [sub('AL-91', 'AL-90'), sub('AL-92', 'AL-90')]
    const tree = ticketTree(rows, 'key', 'asc')
    expect(tree.map((e) => e.depth)).toEqual([0, 0]) // no row to nest under…
    expect(tree.map((e) => e.node.ident)).toEqual(['AL-91', 'AL-92']) // …but nothing is lost
  })

  it('never drops a row, even one whose parent is absent', () => {
    const rows = [sub('AL-126', 'AL-111')] // parent not in the list
    expect(shape(rows)).toEqual(['AL-126'])
  })

  it('terminates on a parent cycle instead of recursing forever', () => {
    // Jira allows re-parenting, so a cycle is reachable through bad data.
    const a = row({ id: 'jira:A', ident: 'A', parentId: 'jira:B' })
    const b = row({ id: 'jira:B', ident: 'B', parentId: 'jira:A' })
    const tree = ticketTree([a, b], 'key', 'asc')
    expect(tree.length).toBe(2) // both listed exactly once
    expect(new Set(tree.map((e) => e.node.ident)).size).toBe(2)
  })

  it('lists a row once even when parentId and parentKey disagree', () => {
    const r = sub('AL-126', 'AL-111', { parentId: 'jira:AL-111', parentKey: 'AL-106' })
    const rows = [epic(), story('AL-111'), r]
    const tree = ticketTree(rows, 'key', 'asc')
    expect(tree.filter((e) => e.node.ident === 'AL-126').length).toBe(1)
    expect(tree.find((e) => e.node.ident === 'AL-126')!.depth).toBe(2) // parentId wins
  })
})

describe('ticketFilterMeasured', () => {
  it('keeps the measured rows and counts what it hid', () => {
    const rows = [
      epic(), // measured (the fixture default)
      story('AL-111', { costMeasured: false, costUsd: 0 }),
      story('AL-107'),
    ]
    const split = ticketFilterMeasured(rows)
    expect(split.kept.map((r) => r.ident)).toEqual(['AL-106', 'AL-107'])
    expect(split.hidden).toBe(1)
  })

  it('hides a $0-but-measured row NEVER: measured-as-zero is an answer, not an absence', () => {
    // The whole reason costMeasured exists apart from costUsd: $0.00 asserts free
    // work happened; "not measured" says nobody attributed anything. Only the
    // second is noise to a spend reader.
    const rows = [epic({ costUsd: 0, costMeasured: true })]
    expect(ticketFilterMeasured(rows).kept.length).toBe(1)
    expect(ticketFilterMeasured(rows).hidden).toBe(0)
  })

  it('cannot orphan a measured child, because cost rolls the subtree up', () => {
    // The invariant the filter leans on: a parent's costUsd sums its SUBTREE, so a
    // measured subtask implies a measured story and epic above it. Filtering a
    // consistent tree therefore keeps whole chains, and the tree needs no repair.
    const rows = [
      epic(), // subtree-measured through the subtask below
      story('AL-111'), // likewise
      sub('AL-126', 'AL-111'), // the row actually charged
      story('AL-107', { costMeasured: false, costUsd: 0 }), // nothing beneath it either
    ]
    const split = ticketFilterMeasured(rows)
    expect(shape(split.kept)).toEqual(['AL-106', '  AL-111', '    AL-126'])
    expect(split.hidden).toBe(1)
  })

  it('hides nothing and reports zero on an all-measured corpus (no toggle rendered)', () => {
    const rows = [epic(), story('AL-111')]
    expect(ticketFilterMeasured(rows).hidden).toBe(0)
    expect(ticketFilterMeasured(rows).kept.length).toBe(2)
  })
})

describe('ticketFilterKeepingAncestors', () => {
  const rows = [epic(), story('AL-111'), sub('AL-126', 'AL-111'), story('AL-107')]

  it('keeps the ancestors of a deep match so it renders in place', () => {
    const kept = ticketFilterKeepingAncestors(rows, 'AL-126')
    expect(kept.map((r) => r.ident).sort()).toEqual(['AL-106', 'AL-111', 'AL-126'])
    // And the tree built from that still shows the full chain.
    expect(shape(kept)).toEqual(['AL-106', '  AL-111', '    AL-126'])
  })

  it('returns everything for an empty query', () => {
    expect(ticketFilterKeepingAncestors(rows, '').length).toBe(rows.length)
  })

  it('drops a branch with no match anywhere in it', () => {
    const kept = ticketFilterKeepingAncestors(rows, 'AL-107')
    expect(kept.map((r) => r.ident).sort()).toEqual(['AL-106', 'AL-107'])
  })

  it('does not loop forever walking up a cycle', () => {
    const a = row({ id: 'jira:A', ident: 'A', parentId: 'jira:B' })
    const b = row({ id: 'jira:B', ident: 'B', parentId: 'jira:A' })
    expect(ticketFilterKeepingAncestors([a, b], 'A').length).toBe(2)
  })

  it('filters by status and issue type while keeping ancestor chains intact', () => {
    const rowsWithMeta = [
      epic({ status: 'open', issueType: 'Epic' }),
      story('AL-111', { status: 'done', issueType: 'Story' }),
      sub('AL-126', 'AL-111', { status: 'in_progress', issueType: 'Sub-task' }),
      story('AL-107', { status: 'wont_do', issueType: 'Bug' }),
    ]
    // Active filter keeps open/in_progress items and the Done story AL-111 ONLY because AL-126 is under it.
    expect(ticketFilterKeepingAncestors(rowsWithMeta, { status: 'active' }).map((r) => r.ident)).toEqual([
      'AL-106',
      'AL-111',
      'AL-126',
    ])
    expect(ticketFilterKeepingAncestors(rowsWithMeta, { status: 'wont_do' }).map((r) => r.ident)).toEqual([
      'AL-106',
      'AL-107',
    ])
    expect(ticketFilterKeepingAncestors(rowsWithMeta, { itypes: ['bug'] }).map((r) => r.ident)).toEqual([
      'AL-106',
      'AL-107',
    ])
  })
})

// ---- Collapse / expand -------------------------------------------------------
//
// The live tree these model: epic AL-106 → stories AL-107..AL-112 → each story's
// subtasks. Default is depth 0-1 open, so the phases show and their subtasks fold.

describe('ticketDescendantCount', () => {
  const rows = [epic(), story('AL-111'), sub('AL-126', 'AL-111'), sub('AL-128', 'AL-111'), story('AL-107')]
  const entries = ticketTree(rows, 'key', 'asc')

  it('counts the whole subtree, not just direct children', () => {
    const n = ticketDescendantCount(entries)
    expect(n['jira:AL-106']).toBe(4) // both stories AND both subtasks
    expect(n['jira:AL-111']).toBe(2)
  })

  it('gives a leaf zero — which is what makes it a leaf', () => {
    const n = ticketDescendantCount(entries)
    expect(n['jira:AL-126']).toBe(0)
    expect(n['jira:AL-107']).toBe(0)
  })

  it('counts the SEARCHED tree, so a filtered-away child is not promised', () => {
    // AL-128 filtered out: AL-111 must claim 1 hidden row, not 2, or its "+N"
    // would offer to reveal a row the fold has no copy of.
    const kept = ticketFilterKeepingAncestors(rows, 'AL-126')
    const n = ticketDescendantCount(ticketTree(kept, 'key', 'asc'))
    expect(n['jira:AL-111']).toBe(1)
  })
})

describe('defaultCollapsed', () => {
  const entries = ticketTree([epic(), story('AL-111'), sub('AL-126', 'AL-111')], 'key', 'asc')

  it('opens depth 0-1 and folds deeper parents', () => {
    const c = defaultCollapsed(entries, 1)
    expect(c['jira:AL-106']).toBeFalsy() // the epic stays open…
    expect(c['jira:AL-111']).toBe(true) // …its story folds, hiding the subtask
  })

  it('never folds a leaf — there is nothing to fold', () => {
    expect(defaultCollapsed(entries, 1)['jira:AL-126']).toBeUndefined()
    // Even at depth 0 with expandThrough 0: a childless root has no toggle.
    expect(defaultCollapsed(ticketTree([story('AL-107')], 'key', 'asc'), 0)['jira:AL-107']).toBeUndefined()
  })

  it('folds everything foldable at expandThrough 0, and nothing at a depth past the tree', () => {
    expect(defaultCollapsed(entries, 0)['jira:AL-106']).toBe(true)
    expect(Object.keys(defaultCollapsed(entries, 9))).toEqual([])
  })
})

describe('visibleTicketEntries', () => {
  const rows = [epic(), story('AL-111'), sub('AL-126', 'AL-111'), sub('AL-128', 'AL-111'), story('AL-107')]
  const entries = ticketTree(rows, 'key', 'asc')
  const idents = (c: Record<string, boolean>) => visibleTicketEntries(entries, c).map((e) => e.node.ident)

  it('shows everything when nothing is collapsed', () => {
    expect(idents({})).toEqual(['AL-106', 'AL-107', 'AL-111', 'AL-126', 'AL-128'])
  })

  it("hides a collapsed row's children but keeps the row itself", () => {
    expect(idents({ 'jira:AL-111': true })).toEqual(['AL-106', 'AL-107', 'AL-111'])
  })

  it('hides a whole subtree, not just one level, from a single collapsed ancestor', () => {
    // The epic folds: its stories AND their subtasks go, without AL-111 also being
    // marked — that is what lets a parent reopen to the folds the user left inside.
    expect(idents({ 'jira:AL-106': true })).toEqual(['AL-106'])
  })

  it('restores an inner fold when the ancestor reopens', () => {
    const c = { 'jira:AL-106': true, 'jira:AL-111': true }
    expect(idents(c)).toEqual(['AL-106'])
    expect(idents({ 'jira:AL-111': true })).toEqual(['AL-106', 'AL-107', 'AL-111'])
  })

  it('does not let a collapsed LEAF swallow the rows after it', () => {
    // A stale flag on a row that lost its children (or never had any) must not cut
    // the siblings below it — the depth compare, not the flag, ends the run.
    expect(idents({ 'jira:AL-107': true })).toEqual(['AL-106', 'AL-107', 'AL-111', 'AL-126', 'AL-128'])
  })

  it('returns an empty list unchanged', () => {
    expect(visibleTicketEntries([], {})).toEqual([])
  })
})

// The drawer's own tree (AL-128). Membership is one session's linked tickets, so the
// interesting cases are all about a parent that ISN'T in the set.
describe('drawerTicketTree', () => {
  const t = (id: string, parent?: string): DrawerTicket => ({ id, parentArtifactId: parent ?? null })
  const shape = (out: Array<{ id: string; _depth?: number }>) => out.map((r) => '  '.repeat(r._depth ?? 0) + r.id)

  it('nests a child under a parent that is present', () => {
    // Deliberately child-first: order comes from the tree, not the input array.
    expect(shape(drawerTicketTree([t('jira:AL-117', 'jira:AL-108'), t('jira:AL-108')]))).toEqual([
      'jira:AL-108',
      '  jira:AL-117',
    ])
  })

  it('roots a child whose parent this session never touched', () => {
    // The epic case: this session may have touched only the subtask, so AL-106 is not
    // in the drawer's set. Its child must still render — indenting under an absent row
    // would be an orphan.
    expect(shape(drawerTicketTree([t('jira:AL-500', 'jira:AL-106')]))).toEqual(['jira:AL-500'])
  })

  it('nests indirectly, through a present grandparent', () => {
    const out = drawerTicketTree([t('jira:AL-90'), t('jira:AL-110', 'jira:AL-90'), t('jira:AL-124', 'jira:AL-110')])
    expect(shape(out)).toEqual(['jira:AL-90', '  jira:AL-110', '    jira:AL-124'])
  })

  it('lists every ticket exactly once through a parent cycle', () => {
    const out = drawerTicketTree([t('jira:A', 'jira:B'), t('jira:B', 'jira:A')])
    expect(out.length).toBe(2)
    expect(out.every((r) => r._depth === 0)).toBe(true)
  })

  it('ignores a row that claims itself as parent', () => {
    expect(shape(drawerTicketTree([t('jira:AL-1', 'jira:AL-1')]))).toEqual(['jira:AL-1'])
  })

  it('returns an empty list unchanged', () => {
    expect(drawerTicketTree([])).toEqual([])
  })
})
