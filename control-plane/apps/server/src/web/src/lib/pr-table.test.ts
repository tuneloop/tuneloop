/**
 * The PRs view's search, filters, sort and size bucket (`pr-table.ts`).
 */
import { describe, expect, it } from 'vitest'
import {
  complexityBucket,
  defaultDir,
  PR_COLS,
  prFilter,
  prMatches,
  prSort,
  withShareColumn,
  type PrRow,
} from './pr-table'

const row = (o: Partial<PrRow> = {}): PrRow => ({
  id: 'pr:o/r:1',
  ident: '1',
  title: 'Port the writer',
  repo: 'o/r',
  status: 'merged',
  externalId: 'https://github.com/o/r/pull/1',
  sessions: 1,
  linkedSessions: 1,
  costUsd: 1,
  costMeasured: true,
  complexity: 40,
  createdAt: '2026-06-01T00:00:00.000Z',
  completedAt: '2026-06-02T00:00:00.000Z',
  lastActivityAt: '2026-06-02T00:00:00.000Z',
  ...o,
})

describe('prMatches', () => {
  it('matches the title, #number, repo and URL, ignoring case', () => {
    const r = row({ ident: '42', title: 'Drain on SIGTERM', repo: 'acme/gateway' })
    expect(prMatches(r, 'sigterm')).toBe(true)
    expect(prMatches(r, '#42')).toBe(true)
    expect(prMatches(r, 'ACME/GATE')).toBe(true)
    expect(prMatches(r, 'pull/1')).toBe(true)
    expect(prMatches(r, '#4 ')).toBe(true)
    expect(prMatches(r, 'nope')).toBe(false)
  })

  it('matches everything on an empty query, and tolerates missing fields', () => {
    expect(prMatches(row(), '  ')).toBe(true)
    expect(prMatches(row({ title: null, repo: null, externalId: null }), 'x')).toBe(false)
  })
})

describe('prSort', () => {
  const ids = (rows: PrRow[]) => rows.map((r) => r.ident)

  it('sorts by number as a number within a repo, and groups multiple repos cleanly', () => {
    const rows = [row({ ident: '10' }), row({ ident: '9' }), row({ ident: '100' })]
    expect(ids(prSort(rows, 'pr', 'asc'))).toEqual(['9', '10', '100'])

    const multiRepo = [
      row({ id: '1', repo: 'tuneloop/router', ident: '30' }),
      row({ id: '2', repo: 'tuneloop/enterprise', ident: '108' }),
      row({ id: '3', repo: 'tuneloop/router', ident: '4' }),
      row({ id: '4', repo: 'tuneloop/enterprise', ident: '6' }),
    ]
    expect(prSort(multiRepo, 'pr', 'asc').map((r) => `${r.repo}#${r.ident}`)).toEqual([
      'tuneloop/enterprise#6',
      'tuneloop/enterprise#108',
      'tuneloop/router#4',
      'tuneloop/router#30',
    ])
  })

  it('sorts cost, sinking a PR nothing measured to the bottom both ways', () => {
    const rows = [
      row({ ident: 'none', costUsd: 0, costMeasured: false }),
      row({ ident: 'cheap', costUsd: 1 }),
      row({ ident: 'dear', costUsd: 100 }),
      row({ ident: 'free', costUsd: 0 }),
    ]
    expect(ids(prSort(rows, 'cost', 'desc'))).toEqual(['dear', 'cheap', 'free', 'none'])
    expect(ids(prSort(rows, 'cost', 'asc'))).toEqual(['free', 'cheap', 'dear', 'none'])
  })

  it('falls back to the merge time when a PR has no creation time', () => {
    const rows = [
      row({ ident: 'a', createdAt: '2026-06-03T00:00:00.000Z' }),
      row({ ident: 'b', createdAt: null, completedAt: '2026-06-05T00:00:00.000Z' }),
      row({ ident: 'c', createdAt: '2026-06-01T00:00:00.000Z' }),
    ]
    expect(ids(prSort(rows, 'created', 'desc'))).toEqual(['b', 'a', 'c'])
  })

  it('sorts status by lifecycle stage rather than alphabetically', () => {
    const rows = [
      row({ ident: '1', status: 'closed' }),
      row({ ident: '2', status: 'open' }),
      row({ ident: '3', status: 'merged' }),
    ]
    expect(prSort(rows, 'status', 'asc').map((r) => r.status)).toEqual(['open', 'merged', 'closed'])
  })

  it('sinks unmerged PRs and missing sizes to the bottom in both directions', () => {
    const m1 = row({ ident: '1', completedAt: '2026-11-10T00:00:00Z', complexity: 120 })
    const m2 = row({ ident: '2', completedAt: '2026-11-02T00:00:00Z', complexity: 8 })
    const open = row({ ident: '3', status: 'open', completedAt: null, complexity: null })
    expect(ids(prSort([open, m2, m1], 'merged', 'desc'))).toEqual(['1', '2', '3'])
    expect(ids(prSort([open, m1, m2], 'merged', 'asc'))).toEqual(['2', '1', '3'])
    expect(ids(prSort([open, m2, m1], 'size', 'desc'))).toEqual(['1', '2', '3'])
    expect(ids(prSort([open, m1, m2], 'size', 'asc'))).toEqual(['2', '1', '3'])
  })

  it('sorts recent activity descending by default so newly merged and newly active open PRs lead', () => {
    const oldOpenMergedNow = row({
      ident: '10',
      createdAt: '2026-10-15T00:00:00Z',
      completedAt: '2026-11-20T00:00:00Z',
      lastActivityAt: '2026-11-20T00:00:00Z',
    })
    const newOpen = row({
      ident: '11',
      status: 'open',
      createdAt: '2026-11-21T00:00:00Z',
      completedAt: null,
      lastActivityAt: '2026-11-21T00:00:00Z',
    })
    const midMerged = row({
      ident: '12',
      createdAt: '2026-11-18T00:00:00Z',
      completedAt: '2026-11-18T00:00:00Z',
      lastActivityAt: '2026-11-18T00:00:00Z',
    })
    expect(ids(prSort([midMerged, oldOpenMergedNow, newOpen], 'recent', defaultDir('recent')))).toEqual([
      '11',
      '10',
      '12',
    ])
  })

  it('opens text columns ascending and numbers descending', () => {
    expect(defaultDir('pr')).toBe('asc')
    expect(defaultDir('status')).toBe('asc')
    expect(defaultDir('cost')).toBe('desc')
    expect(defaultDir('created')).toBe('desc')
    expect(defaultDir('recent')).toBe('desc')
  })
})

describe('complexityBucket', () => {
  it("buckets a PR's changed lines as enterprise does", () => {
    expect(complexityBucket(null)).toBeNull()
    expect([0, 10, 11, 100, 101, 500, 501, 1500, 1501].map(complexityBucket)).toEqual([
      'trivial',
      'trivial',
      'small',
      'small',
      'medium',
      'medium',
      'large',
      'large',
      'xl',
    ])
  })
})

describe('PR_COLS & the share column (docs/internal/metrics.md §3)', () => {
  const scopedRow = (id: string, shareUsd: number | null, shareMeasured: boolean) =>
    ({
      id,
      ident: id,
      title: null,
      repo: null,
      status: 'merged',
      externalId: null,
      sessions: 1,
      costUsd: 10,
      costMeasured: true,
      shareUsd,
      shareMeasured,
      createdAt: null,
      completedAt: null,
    }) satisfies PrRow

  it('lists columns in body render order and sits share after Cost only when scoped', () => {
    expect(PR_COLS.map((c) => c[0])).toEqual(['pr', 'status', 'size', 'cost', 'created', 'merged', 'sessions'])
    expect(withShareColumn(PR_COLS, null)).toBe(PR_COLS)
    expect(withShareColumn(PR_COLS, "Team's share").map((c) => c[0])).toEqual([
      'pr',
      'status',
      'size',
      'cost',
      'share',
      'created',
      'merged',
      'sessions',
    ])
  })

  it("sorts by the scope's share, a share not measured last either way", () => {
    const rows = [scopedRow('a', 3, true), scopedRow('b', 0, false), scopedRow('c', 7, true)]
    expect(prSort([...rows], 'share', 'desc').map((r) => r.id)).toEqual(['c', 'a', 'b'])
    expect(prSort([...rows], 'share', 'asc').map((r) => r.id)).toEqual(['a', 'c', 'b'])
  })
})

describe('prFilter', () => {
  const rows = [
    row({ ident: '1', repo: 'acme/api', status: 'open', complexity: 5, title: 'Quick typo' }),
    row({ ident: '2', repo: 'acme/api', status: 'merged', complexity: 250, title: 'Auth middleware' }),
    row({ ident: '3', repo: 'acme/web', status: 'closed', complexity: 1800, title: 'Abandoned rewrite' }),
  ]

  it('filters by status, repository, size bucket, and search query', () => {
    expect(prFilter(rows, { status: 'open' }).map((r) => r.ident)).toEqual(['1'])
    expect(prFilter(rows, { status: 'merged' }).map((r) => r.ident)).toEqual(['2'])
    expect(prFilter(rows, { status: 'closed' }).map((r) => r.ident)).toEqual(['3'])
    expect(prFilter(rows, { repos: ['acme/web'] }).map((r) => r.ident)).toEqual(['3'])
    expect(prFilter(rows, { sizes: ['medium'] }).map((r) => r.ident)).toEqual(['2'])
    expect(prFilter(rows, { q: 'acme/api', status: 'all' }).map((r) => r.ident)).toEqual(['1', '2'])
  })
})
