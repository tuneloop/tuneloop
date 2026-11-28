/**
 * Which sessions the analysis loop claims, and the lease that keeps two loops
 * off one session. Against a real Postgres, both ledgers applied.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import type { SessionDoc } from '@tuneloop/cp-store/session-doc'
import { claimAnalyses, failAnalysis, finishAnalysis } from './store'
import { analyzeSession } from './analyze'
import { seedOrg, seedSession } from './testing'

let t: TestDb

const doc: SessionDoc = {
  id: 'claude-code:x',
  sessionId: 'x',
  source: 'claude-code',
  provider: 'anthropic',
  models: [],
  tokens: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
  events: [{ kind: 'user', text: 'hi', blocks: [{ type: 'text', text: 'hi' }], isSidechain: false }],
  toolCalls: [],
}

const claim = (over: Partial<Parameters<typeof claimAnalyses>[1]> = {}) =>
  claimAnalyses(t.db, { version: 1, leaseSeconds: 600, limit: 10, ...over })
const ids = (rows: Array<{ sessionId: string }>) => rows.map((r) => r.sessionId).sort()
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 20, 12, minutes))

async function session(id: string, over: Partial<Parameters<typeof seedSession>[1]> = {}) {
  await seedSession(t.db, { orgId: 'org_a', sessionId: id, keyId: null, doc, costUsd: 0, contentHash: 'h1', ...over })
}

async function finish(c: Awaited<ReturnType<typeof claim>>[number], contentHash = 'h1', version = 1) {
  return finishAnalysis(t.db, c, {
    version,
    contentHash,
    analysis: analyzeSession(doc, { kind: 'captured', requests: [] }),
  })
}

beforeAll(async () => {
  t = await createTestDb()
  await seedOrg(t.db, 'org_a')
})
afterAll(async () => {
  await t?.close()
})
beforeEach(async () => {
  await t.db.run('DELETE FROM session_analysis')
  await t.db.run('DELETE FROM sessions')
})

describe('claimAnalyses', () => {
  it('claims a rebuilt session with no analysis, newest first; not one still rebuilding, nor a synthetic one', async () => {
    await session('old', { lastRequestAt: at(1) })
    await session('new', { lastRequestAt: at(5) })
    await session('rebuilding', { contentHash: null })
    await session('replay', { synthetic: 'harness-replay' })
    const claimed = await claim()
    expect(claimed.map((c) => c.sessionId)).toEqual(['new', 'old'])
    expect(claimed[0]).toMatchObject({ orgId: 'org_a', claimedAt: expect.any(Date) })
  })

  it('takes at most the limit, newest first', async () => {
    await session('a', { lastRequestAt: at(1) })
    await session('b', { lastRequestAt: at(2) })
    await session('c', { lastRequestAt: at(3) })
    expect(ids(await claim({ limit: 2 }))).toEqual(['b', 'c'])
  })

  it('does not claim a session another claim holds, until its lease lapses', async () => {
    await session('s')
    expect(ids(await claim())).toEqual(['s'])
    expect(await claim()).toEqual([])
    await t.db.run(`UPDATE session_analysis SET claimed_at = now() - interval '11 minutes'`)
    expect(ids(await claim())).toEqual(['s'])
  })

  it('gives two claimers at once different sessions, never the same one', async () => {
    for (let i = 0; i < 12; i++) await session(`s${i}`, { lastRequestAt: at(i) })
    const [a, b] = await Promise.all([claim({ limit: 8 }), claim({ limit: 8 })])
    const all = [...ids(a!), ...ids(b!)]
    expect(new Set(all).size).toBe(all.length)
    expect(all.length).toBeGreaterThanOrEqual(8)
    // Whatever either missed is still there for the next pass.
    const rest = await claim({ limit: 20 })
    expect(new Set([...all, ...ids(rest)]).size).toBe(12)
  })

  it('takes nothing a claim still being made holds: the second claimer waits on it, then finds it leased', async () => {
    await session('s1', { lastRequestAt: at(1) })
    await session('s2', { lastRequestAt: at(2) })
    let second: Promise<Awaited<ReturnType<typeof claim>>> | undefined
    const first = await t.db.tx(async (tx) => {
      const mine = await claimAnalyses(tx, { version: 1, leaseSeconds: 600, limit: 1 })
      // Chose its sessions while the first claim is uncommitted: it sees no row for s2 yet.
      second = claim({ limit: 2 })
      await new Promise((resolve) => setTimeout(resolve, 300))
      return mine
    })
    expect(ids(first)).toEqual(['s2'])
    expect(ids(await second!)).toEqual(['s1'])
  })

  it('is done with a session once it is analysed, until its document changes or the version moves on', async () => {
    await session('s')
    const [c] = await claim()
    expect(await finish(c!)).toBe(true)
    expect(await claim()).toEqual([])

    await session('s', { contentHash: 'h2' })
    const [again] = await claim()
    expect(again?.sessionId).toBe('s')
    expect(await finish(again!, 'h2')).toBe(true)
    expect(await claim()).toEqual([])

    expect(ids(await claim({ version: 2 }))).toEqual(['s'])
  })

  it('writes nothing for a claim that lapsed and was taken again', async () => {
    await session('s')
    const [first] = await claim()
    await t.db.run(`UPDATE session_analysis SET claimed_at = now() - interval '11 minutes'`)
    // A claim is known by its time to the millisecond, and nothing else takes one back this fast: a lease lapses
    // after minutes. Without the wait both can fall in one millisecond, and the first then reads as the second.
    await new Promise((resolve) => setTimeout(resolve, 5))
    const [second] = await claim()
    expect(await finish(first!)).toBe(false)
    expect(await finish(second!)).toBe(true)
  })
})

describe('failAnalysis', () => {
  // Given up on, it is the document that was claimed that is done with: one the rebuild wrote meanwhile is still due.
  it('gives up on the document it claimed, not one written since', async () => {
    await session('s')
    const [c] = await claim()
    await t.db.run(`UPDATE sessions SET content_hash = 'h2'`)
    await failAnalysis(t.db, c!, { version: 1, error: 'boom', maxAttempts: 1 })
    expect((await claim()).map((x) => x.sessionId)).toEqual(['s'])
  })

  it('releases the claim with its error, and gives up on the document after the last attempt', async () => {
    await session('s')
    for (let attempt = 1; attempt <= 2; attempt++) {
      const [c] = await claim()
      expect(c?.sessionId).toBe('s')
      expect(await failAnalysis(t.db, c!, { version: 1, error: 'boom', maxAttempts: 3 })).toBe(true)
      expect(await t.db.get(`SELECT attempts, error FROM session_analysis`)).toEqual({
        attempts: attempt,
        error: 'boom',
      })
    }
    const [last] = await claim()
    await failAnalysis(t.db, last!, { version: 1, error: 'boom', maxAttempts: 3 })
    expect(await t.db.get(`SELECT attempts, error, version, content_hash FROM session_analysis`)).toEqual({
      attempts: 0,
      error: 'boom',
      version: 1,
      content_hash: 'h1',
    })
    expect(await claim()).toEqual([])
    // A new document is tried again.
    await session('s', { contentHash: 'h2' })
    expect(ids(await claim())).toEqual(['s'])
  })
})
