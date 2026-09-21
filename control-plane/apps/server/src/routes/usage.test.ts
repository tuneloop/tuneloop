/**
 * Usage, read from the fact table.
 *
 * Every hazard worth testing here is in the SQL, so these insert real rows
 * into `requests` -- the gateway's own table, applied into this file's schema
 * by `createTestDb` -- and read them back through the routes. A test that
 * stubbed the store would verify the JSON shape and none of the three things
 * that can make a usage figure confidently wrong:
 *
 *   - billed and notional spend summed together,
 *   - an unpriced row read as free,
 *   - another organization's traffic joining the total.
 *
 * The last is the one with the worst consequences and is checked at two
 * levels: the totals, and the by-key join, where two organizations sharing a
 * key prefix could otherwise borrow each other's name.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session
let other: Session

/** A fixed window, so nothing here depends on when the suite runs. */
const T0 = new Date('2026-09-10T00:00:00.000Z')
const WINDOW = { from: '2026-09-10T00:00:00.000Z', to: '2026-09-17T00:00:00.000Z' }

function at(hours: number): Date {
  return new Date(T0.getTime() + hours * 3600_000)
}

let seq = 0

/**
 * One captured request.
 *
 * Only the columns a usage query reads are set; everything else takes its
 * default or its not-null minimum. `record` is `{}` on purpose -- it is the
 * authoritative document and the widest column, and nothing in C3 reads it.
 */
async function capture(input: {
  orgId: string | null
  receivedAt: Date
  keyPrefix?: string
  modelRequested?: string | null
  routeModel?: string | null
  routeTier?: string | null
  status?: number
  clientAborted?: boolean
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  thinkingTokens?: number
  costUsd?: number | null
  costBasis?: 'billed' | 'notional' | null
  costAbsent?: string | null
  classifierCostUsd?: number | null
  durationMs?: number
}): Promise<string> {
  const id = `req_${String(++seq).padStart(6, '0')}`
  await h.db.run(
    `INSERT INTO requests
       (id, received_at, key_prefix, provider_id, upstream, model_requested, model_upstream,
        path, stream, status, client_aborted, duration_ms, usage_source,
        input_tokens, output_tokens, cache_read_tokens, thinking_tokens,
        request_bytes, response_bytes, record,
        cost_usd, cost_basis, cost_absent, classifier_cost_usd,
        route_model, route_tier, org_id)
     VALUES ($1,$2,$3,'anthropic','http',$4,'upstream-id','/v1/messages',false,$5,$6,$7,'upstream',
             $8,$9,$10,$11, 0,0,'{}'::jsonb, $12,$13,$14,$15,$16,$17,$18)`,
    [
      id,
      input.receivedAt,
      input.keyPrefix ?? 'tl_sk_aaaa',
      input.modelRequested ?? 'claude-sonnet-5',
      input.status ?? 200,
      input.clientAborted ?? false,
      input.durationMs ?? 1000,
      input.inputTokens ?? 0,
      input.outputTokens ?? 0,
      input.cacheReadTokens ?? 0,
      input.thinkingTokens ?? 0,
      input.costUsd ?? null,
      input.costBasis ?? null,
      input.costAbsent ?? null,
      input.classifierCostUsd ?? null,
      input.routeModel ?? null,
      input.routeTier ?? null,
      input.orgId,
    ],
  )
  return id
}

function usage(session: Session, query = `from=${WINDOW.from}&to=${WINDOW.to}`) {
  return as(h.app, session, { method: 'GET', url: `/api/usage?${query}` })
}

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@usage.test', orgName: 'Usage Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@usage.test', role: 'member' })
  other = await signup(h.app, { email: 'owner@rival-usage.test', orgName: 'Rival Usage Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('spend that is money and spend that is not', () => {
  beforeAll(async () => {
    // Metered credit: money owed.
    await capture({ orgId: owner.orgId, receivedAt: at(1), costUsd: 1.5, costBasis: 'billed' })
    await capture({ orgId: owner.orgId, receivedAt: at(2), costUsd: 0.25, costBasis: 'billed' })
    // A subscription turn: real consumption, nothing invoiced.
    await capture({ orgId: owner.orgId, receivedAt: at(3), costUsd: 9.0, costBasis: 'notional' })
  })

  it('keeps billed and notional apart, and offers no total', async () => {
    // `005_cost_basis.sql`: a figure that adds them "is neither spend nor
    // usage". The absence of a `totalUsd` field is part of the contract.
    const body = (await usage(owner)).json()
    expect(body.summary.billedUsd).toBeCloseTo(1.75, 6)
    expect(body.summary.notionalUsd).toBeCloseTo(9.0, 6)
    expect(body.summary).not.toHaveProperty('totalUsd')
    expect(body.summary).not.toHaveProperty('costUsd')
  })

  it('splits them in every cut, not only the headline', async () => {
    const body = (await usage(owner)).json()
    for (const cut of [body.byDay, body.byModel, body.byKey]) {
      expect(cut.length, 'the cut has rows').toBeGreaterThan(0)
      const billed = cut.reduce((n: number, r: any) => n + r.billedUsd, 0)
      const notional = cut.reduce((n: number, r: any) => n + r.notionalUsd, 0)
      expect(billed).toBeCloseTo(body.summary.billedUsd, 6)
      expect(notional).toBeCloseTo(body.summary.notionalUsd, 6)
    }
  })
})

describe('a cost that is absent is not a cost of zero', () => {
  beforeAll(async () => {
    await capture({
      orgId: owner.orgId,
      receivedAt: at(4),
      modelRequested: 'some-model-nobody-priced',
      costUsd: null,
      costAbsent: 'unknown_model',
      outputTokens: 400,
    })
    await capture({
      orgId: owner.orgId,
      receivedAt: at(5),
      costUsd: null,
      costAbsent: 'usage_absent',
    })
  })

  it('counts the rows it could not price rather than summing them as free', async () => {
    // `003_cost.sql` cites LiteLLM's own warning that a missing price entry
    // makes spend "silently read as free". `sum()` skips nulls, so the count
    // beside the sum is what stops that being this code's behaviour too.
    const body = (await usage(owner)).json()
    expect(body.summary.unpriced).toBe(2)
    expect(body.summary.requests).toBeGreaterThan(body.summary.unpriced)
  })

  it('names the reason and the models, so the fix has somewhere to start', async () => {
    const body = (await usage(owner)).json()
    const unknown = body.unpriced.find((u: any) => u.reason === 'unknown_model')
    expect(unknown.requests).toBe(1)
    expect(unknown.models).toContain('some-model-nobody-priced')
    // `usage_absent` has no fix -- the upstream reported nothing to price --
    // and is still reported, because it is part of why a total is short.
    expect(body.unpriced.some((u: any) => u.reason === 'usage_absent')).toBe(true)
  })
})

describe('the classifier costs money and lives nowhere else', () => {
  it('reports it separately, folded into neither total', async () => {
    // `007_classifier.sql`: the decision call "does not appear as a request
    // row anywhere", so this column is the only record of it. There is no
    // `classifier_cost_basis`, so it cannot honestly join either figure.
    const before = (await usage(owner)).json().summary
    await capture({
      orgId: owner.orgId,
      receivedAt: at(6),
      costUsd: 2.0,
      costBasis: 'billed',
      classifierCostUsd: 0.004,
    })
    const after = (await usage(owner)).json().summary
    expect(after.classifierUsd - before.classifierUsd).toBeCloseTo(0.004, 6)
    expect(after.billedUsd - before.billedUsd).toBeCloseTo(2.0, 6)
  })
})

describe('one organization cannot see another', () => {
  beforeAll(async () => {
    await capture({
      orgId: other.orgId,
      receivedAt: at(7),
      costUsd: 1000,
      costBasis: 'billed',
      keyPrefix: 'tl_sk_rival',
      modelRequested: 'rival-only-model',
      inputTokens: 999_999,
    })
  })

  it('leaves the rival out of every figure', async () => {
    const body = (await usage(owner)).json()
    expect(body.summary.billedUsd).toBeLessThan(500)
    expect(body.summary.tokens.input).toBeLessThan(999_999)
    expect(body.byModel.map((m: any) => m.model)).not.toContain('rival-only-model')
    expect(body.byKey.map((k: any) => k.keyPrefix)).not.toContain('tl_sk_rival')
  })

  it('leaves the rival out of the rows behind the figures', async () => {
    const res = await as(h.app, owner, {
      method: 'GET',
      url: `/api/usage/requests?from=${WINDOW.from}&to=${WINDOW.to}&limit=200`,
    })
    const models = (res.json().requests as any[]).map((r) => r.model)
    expect(models).not.toContain('rival-only-model')
  })

  it('does not borrow a key name across organizations that share a prefix', async () => {
    // `requests` has no foreign key to `api_keys`, so the join is on the
    // prefix -- which is not unique across organizations. Without `org_id` in
    // the join condition, one org's key name appears beside another's traffic.
    const SHARED = 'tl_sk_share'
    await h.db.run(
      `INSERT INTO api_keys (id, org_id, name, prefix, hash, created_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      ['key_rival', other.orgId, 'the rival CI key', SHARED, 'hash-rival'],
    )
    await h.db.run(
      `INSERT INTO api_keys (id, org_id, name, prefix, hash, created_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      ['key_ours', owner.orgId, 'our laptop key', SHARED, 'hash-ours'],
    )
    await capture({ orgId: owner.orgId, receivedAt: at(8), keyPrefix: SHARED })

    const body = (await usage(owner)).json()
    const rows = body.byKey.filter((k: any) => k.keyPrefix === SHARED)

    // **One row, and it is the damage this test is really about.** A join
    // without `org_id` still returns only this organization's requests -- the
    // WHERE clause sees to that -- but it matches *both* key rows carrying the
    // prefix, so one request becomes two lines that each claim it. The first
    // of them even has the right name, which is why asserting on `find()`
    // alone passed against the sabotage.
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe('our laptop key')
    expect(rows[0].requests).toBe(1)

    // And the totals still reconcile, which is what a duplicated row breaks.
    const byKeyRequests = body.byKey.reduce((n: number, k: any) => n + k.requests, 0)
    expect(byKeyRequests).toBe(body.summary.requests)
  })
})

describe('the window', () => {
  it('is half-open, so consecutive windows tile without double-counting', async () => {
    const edge = new Date('2026-09-17T00:00:00.000Z')
    await capture({ orgId: owner.orgId, receivedAt: edge, modelRequested: 'edge-model' })

    const inside = (await usage(owner)).json()
    expect(inside.byModel.map((m: any) => m.model)).not.toContain('edge-model')

    const next = (
      await usage(owner, `from=${WINDOW.to}&to=2026-09-24T00:00:00.000Z`)
    ).json()
    expect(next.byModel.map((m: any) => m.model)).toContain('edge-model')
  })

  it('buckets days in UTC regardless of the session time zone', async () => {
    const body = (await usage(owner)).json()
    // Everything above was inserted on 2026-09-10 UTC, between 01:00 and 08:00.
    expect(body.byDay.map((d: any) => d.day)).toEqual(['2026-09-10'])
  })

  it('echoes the window it actually used', async () => {
    const body = (await usage(owner)).json()
    expect(body.window).toEqual({ from: WINDOW.from, to: WINDOW.to })
  })

  it('defaults to the last seven days when asked for nothing', async () => {
    const body = (await usage(owner, '')).json()
    const span = new Date(body.window.to).getTime() - new Date(body.window.from).getTime()
    expect(span).toBe(7 * 24 * 3600_000)
  })

  it('refuses a reversed or oversized window rather than clamping it', async () => {
    // A silent clamp would answer a question nobody asked, with figures that
    // look like the answer to the one they did.
    const reversed = await usage(owner, `from=${WINDOW.to}&to=${WINDOW.from}`)
    expect(reversed.statusCode).toBe(400)
    expect(reversed.json().error).toMatch(/before/)

    const huge = await usage(owner, 'from=2020-01-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z')
    expect(huge.statusCode).toBe(400)
    expect(huge.json().error).toMatch(/at most 366 days/)
  })

  it('reports no latency at all for an empty window', async () => {
    // A p95 of zero is a claim about latency; "no requests" is not one.
    const body = (await usage(owner, 'from=2021-01-01T00:00:00.000Z&to=2021-01-08T00:00:00.000Z')).json()
    expect(body.summary.requests).toBe(0)
    expect(body.summary.p50DurationMs).toBeNull()
    expect(body.summary.p95DurationMs).toBeNull()
  })
})

describe('rows captured before organizations existed', () => {
  it('join nobody\'s total', async () => {
    // `020_requests_org.sql`: null means captured before the gateway knew
    // about organizations, no backfill is possible, and "any per-org aggregate
    // has to decide what to do with them explicitly".
    // A delta rather than a threshold: both organizations already have spend
    // of their own, so "under $500" would be a statement about the fixtures
    // rather than about the row this test inserts.
    const before = await Promise.all(
      [owner, other].map(async (s) => (await usage(s)).json().summary.billedUsd),
    )
    await capture({
      orgId: null,
      receivedAt: at(9),
      costUsd: 500,
      costBasis: 'billed',
      modelRequested: 'pre-tenancy-model',
    })
    for (const [i, session] of [owner, other].entries()) {
      const body = (await usage(session)).json()
      expect(body.byModel.map((m: any) => m.model)).not.toContain('pre-tenancy-model')
      expect(body.summary.billedUsd, session.orgId).toBeCloseTo(before[i]!, 6)
    }
  })
})

describe('which model answered', () => {
  it('reports the routed model, and marks how much of it was routed', async () => {
    // `010_route.sql`: `route_model` is null on named traffic and
    // `model_requested` keeps whatever the client sent, so the two together
    // say both what was asked for and what answered.
    const fresh = await signup(h.app, { email: 'owner@routed.test', orgName: 'Routed Co' })
    await capture({
      orgId: fresh.orgId,
      receivedAt: at(1),
      modelRequested: 'tuneloop-auto',
      routeModel: 'claude-haiku-4-5',
      routeTier: 't1',
    })
    await capture({ orgId: fresh.orgId, receivedAt: at(2), modelRequested: 'claude-haiku-4-5' })

    const body = (await usage(fresh)).json()
    const haiku = body.byModel.find((m: any) => m.model === 'claude-haiku-4-5')
    expect(haiku.requests).toBe(2)
    expect(haiku.routed, 'one of the two was the router\'s choice').toBe(1)
    expect(body.byModel.map((m: any) => m.model)).not.toContain('tuneloop-auto')
  })
})

describe('the rows behind the figures', () => {
  it('pages without skipping or repeating a row', async () => {
    const fresh = await signup(h.app, { email: 'owner@paging.test', orgName: 'Paging Co' })
    for (let i = 0; i < 25; i++) {
      await capture({ orgId: fresh.orgId, receivedAt: at(i / 10) })
    }

    const seen: string[] = []
    let cursor = ''
    for (let page = 0; page < 10; page++) {
      const res = await as(h.app, fresh, {
        method: 'GET',
        url: `/api/usage/requests?from=${WINDOW.from}&to=${WINDOW.to}&limit=10${cursor}`,
      })
      const body = res.json()
      seen.push(...body.requests.map((r: any) => r.id))
      if (!body.nextCursor) break
      cursor = `&beforeAt=${encodeURIComponent(body.nextCursor.beforeAt)}&beforeId=${body.nextCursor.beforeId}`
    }
    expect(seen).toHaveLength(25)
    expect(new Set(seen).size, 'no row was returned twice').toBe(25)
  })

  it('refuses half a cursor', async () => {
    const res = await as(h.app, owner, {
      method: 'GET',
      url: `/api/usage/requests?beforeId=req_000001`,
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/both/)
  })

  it('never carries the capture record', async () => {
    // The widest column in the table, and a usage screen has no use for it.
    const res = await as(h.app, owner, {
      method: 'GET',
      url: `/api/usage/requests?from=${WINDOW.from}&to=${WINDOW.to}`,
    })
    for (const row of res.json().requests as any[]) {
      expect(row).not.toHaveProperty('record')
    }
  })
})

describe('who may look', () => {
  it('lets a member read usage', async () => {
    // Somebody who cannot see what the organization spent cannot tell you it
    // is wrong. See `canReadUsage`.
    expect((await usage(member)).statusCode).toBe(200)
  })

  it('refuses a caller with no session', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/usage' })
    expect(res.statusCode).toBe(401)
  })
})
