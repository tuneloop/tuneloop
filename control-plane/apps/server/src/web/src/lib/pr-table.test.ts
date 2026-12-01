/**
 * The PRs view's search, sort and complexity bucket (`pr-table.ts`), ported
 * from enterprise's apps/server/src/client/artifacts.ts (`prVal`,
 * `renderPrTable`'s filter) and core.ts (`complexityLabel`).
 */
import { describe, expect, it } from 'vitest'
import { complexityBucket, defaultDir, prMatches, prSort, withShareColumn, type PrRow } from './pr-table'

const row = (o: Partial<PrRow> = {}): PrRow => ({
  id: 'pr:o/r:1',
  ident: '1',
  title: 'Port the writer',
  repo: 'o/r',
  status: 'merged',
  externalId: 'https://github.com/o/r/pull/1',
  sessions: 1,
  costUsd: 1,
  costMeasured: true,
  createdAt: '2026-06-01T00:00:00.000Z',
  completedAt: '2026-06-02T00:00:00.000Z',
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

  it('sorts by number as a number, not as text', () => {
    const rows = [row({ ident: '10' }), row({ ident: '9' }), row({ ident: '100' })]
    expect(ids(prSort(rows, 'pr', 'asc'))).toEqual(['9', '10', '100'])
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

  it('sorts merged, with an open PR as the oldest', () => {
    const rows = [row({ ident: 'open', completedAt: null }), row({ ident: 'merged' })]
    expect(ids(prSort(rows, 'merged', 'desc'))).toEqual(['merged', 'open'])
  })

  it('opens text columns ascending and numbers descending', () => {
    expect(defaultDir('pr')).toBe('asc')
    expect(defaultDir('status')).toBe('asc')
    expect(defaultDir('cost')).toBe('desc')
    expect(defaultDir('created')).toBe('desc')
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

describe('the share column (docs/metrics.md §3)', () => {
  const row = (id: string, shareUsd: number | null, shareMeasured: boolean) =>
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

  it('sits after Cost only when the list is scoped', () => {
    const cols: Array<[string, string, number]> = [
      ['pr', 'Pull request', 0],
      ['cost', 'Cost', 1],
      ['created', 'Created', 1],
    ]
    expect(withShareColumn(cols, null)).toBe(cols)
    expect(withShareColumn(cols, "Team's share").map((c) => c[0])).toEqual(['pr', 'cost', 'share', 'created'])
  })

  it("sorts by the scope's share, a share not measured last either way", () => {
    const rows = [row('a', 3, true), row('b', 0, false), row('c', 7, true)]
    expect(prSort([...rows], 'share', 'desc').map((r) => r.id)).toEqual(['c', 'a', 'b'])
    expect(prSort([...rows], 'share', 'asc').map((r) => r.id)).toEqual(['a', 'c', 'b'])
  })
})
