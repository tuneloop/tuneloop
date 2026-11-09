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
  stream?: boolean
  ttftMs?: number | null
  dispatchMs?: number | null
  classifierMs?: number | null
  routeReason?: string | null
  signals?: Record<string, string> | null
  sessionId?: string | null
  agentId?: string | null
  cacheCreationTokens?: number
  cacheCreation5m?: number
  cacheCreation1h?: number
}): Promise<string> {
  const id = `req_${String(++seq).padStart(6, '0')}`
  await h.db.run(
    `INSERT INTO requests
       (id, received_at, key_prefix, provider_id, upstream, model_requested, model_upstream,
        path, stream, status, client_aborted, duration_ms, usage_source,
        input_tokens, output_tokens, cache_read_tokens, thinking_tokens,
        request_bytes, response_bytes, record,
        cost_usd, cost_basis, cost_absent, classifier_cost_usd,
        route_model, route_tier, org_id, ttft_ms, dispatch_ms, classifier_ms,
        route_reason, signals, session_id, agent_id,
        cache_creation_tokens, cache_creation_5m, cache_creation_1h)
     VALUES ($1,$2,$3,'anthropic','http',$4,'upstream-id','/v1/messages',$19,$5,$6,$7,'upstream',
             $8,$9,$10,$11, 0,0,'{}'::jsonb, $12,$13,$14,$15,$16,$17,$18,$20,$21,$22,
             $23,$24::jsonb,$25,$26,$27,$28,$29)`,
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
      // `route_tier`: the gateway no longer writes it (docs/tierless-routing.md).
      null,
      input.orgId,
      input.stream ?? false,
      input.ttftMs ?? null,
      input.dispatchMs ?? null,
      input.classifierMs ?? null,
      input.routeReason ?? null,
      input.signals ? JSON.stringify(input.signals) : null,
      input.sessionId ?? null,
      input.agentId ?? null,
      input.cacheCreationTokens ?? 0,
      input.cacheCreation5m ?? 0,
      input.cacheCreation1h ?? 0,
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
      `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      ['key_rival', other.orgId, other.userId, 'the rival CI key', SHARED, 'hash-rival'],
    )
    await h.db.run(
      `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      ['key_ours', owner.orgId, owner.userId, 'our laptop key', SHARED, 'hash-ours'],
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

    const next = (await usage(owner, `from=${WINDOW.to}&to=2026-09-24T00:00:00.000Z`)).json()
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
    expect(body.summary.latency).toEqual({
      ttftP50Ms: null,
      ttftP95Ms: null,
      namedOverheadP50Ms: null,
      routedOverheadP50Ms: null,
      routedOverheadP95Ms: null,
      routed: 0,
      classified: 0,
      classifierP50Ms: null,
    })
    expect(body.summary.classifierCalls).toBe(0)
    expect(body.summary.classifierUnpriced).toBe(0)
  })
})

describe('latency is what we cost and when the answer starts', () => {
  // A window of its own, so the rows the other blocks insert (all with null
  // timings) cannot move a percentile here.
  const L0 = new Date('2026-08-01T00:00:00.000Z')
  const LATENCY = `from=2026-08-01T00:00:00.000Z&to=2026-08-02T00:00:00.000Z`
  const t = (minutes: number) => new Date(L0.getTime() + minutes * 60_000)

  beforeAll(async () => {
    const org = owner.orgId
    // Named, streamed, answered.
    for (const [i, ttft] of [100, 200, 300].entries()) {
      await capture({ orgId: org, receivedAt: t(i), stream: true, ttftMs: ttft, dispatchMs: i + 1 })
    }
    // Routed on a decision the session already held: no classifier call.
    for (const i of [3, 4, 5]) {
      await capture({
        orgId: org,
        receivedAt: t(i),
        stream: true,
        ttftMs: 400,
        dispatchMs: 2,
        routeModel: 'claude-haiku-4-5',
      })
    }
    // Routed, and the classifier blocked for it.
    await capture({
      orgId: org,
      receivedAt: t(6),
      stream: true,
      ttftMs: 1500,
      dispatchMs: 1000,
      classifierMs: 990,
      classifierCostUsd: 0.003,
      routeModel: 'claude-sonnet-5',
    })
    // Routed, the classifier timed out at its deadline, and the call went
    // unpriced. It still blocked.
    await capture({
      orgId: org,
      receivedAt: t(12),
      stream: true,
      ttftMs: null,
      dispatchMs: 1001,
      classifierMs: 1000,
      routeModel: 'claude-sonnet-5',
    })
    // Routed on an inherited decision, labelled afterwards by the queue
    // worker: a classifier figure longer than the whole dispatch, so it cannot
    // have been inside it.
    await capture({
      orgId: org,
      receivedAt: t(11),
      stream: true,
      ttftMs: null,
      dispatchMs: 2,
      classifierMs: 700,
      classifierCostUsd: 0.002,
      routeModel: 'claude-haiku-4-5',
    })
    // Not streamed: its first byte is the whole body, so it is not a TTFT.
    await capture({ orgId: org, receivedAt: t(7), stream: false, ttftMs: 5000, dispatchMs: 0 })
    // Failed after a first byte: not an answer starting.
    await capture({
      orgId: org,
      receivedAt: t(8),
      stream: true,
      status: 529,
      ttftMs: 9000,
      dispatchMs: 5,
    })
    // Named, labelled by the queue worker for signals: real spend, no wait.
    await capture({
      orgId: org,
      receivedAt: t(9),
      stream: true,
      ttftMs: null,
      dispatchMs: 4,
      classifierMs: 800,
      classifierCostUsd: 0.001,
      status: 500,
    })
    // Another organization's slow routed traffic.
    await capture({
      orgId: other.orgId,
      receivedAt: t(10),
      stream: true,
      ttftMs: 60_000,
      dispatchMs: 30_000,
      classifierMs: 30_000,
      routeModel: 'claude-sonnet-5',
    })
  })

  it('reports no total duration', async () => {
    // Duration is mostly how long the answer was, and read as latency it says
    // a 400-token reply is slow.
    const { summary } = (await usage(owner, LATENCY)).json()
    expect(summary).not.toHaveProperty('p50DurationMs')
    expect(summary).not.toHaveProperty('p95DurationMs')
  })

  it('takes time to first token from streamed answers only', async () => {
    const { latency } = (await usage(owner, LATENCY)).json().summary
    // 100, 200, 300, 400, 400, 400, 1500 -- not the unstreamed 5000 or the
    // failed 9000.
    expect(latency.ttftP50Ms).toBe(400)
    expect(latency.ttftP95Ms).toBe(1500)
  })

  it('splits gateway overhead by whether the router chose the model', async () => {
    const { latency } = (await usage(owner, LATENCY)).json().summary
    // Named: 0, 1, 2, 3, 4, 5 -- every row that dispatched, answered or not.
    expect(latency.namedOverheadP50Ms).toBe(2)
    // Routed: 2, 2, 2, 2, 1000, 1001. The median hides the classifier; the
    // tail does not.
    expect(latency.routedOverheadP50Ms).toBe(2)
    expect(latency.routedOverheadP95Ms).toBe(1001)
  })

  it('says how often the classifier blocked a routed request, and for how long', async () => {
    const { latency } = (await usage(owner, LATENCY)).json().summary
    // 990 and the 1000 timeout. Not the worker's 800 on named traffic, and
    // not its 700 on the inherited routed turn: neither was waited for.
    expect(latency.routed).toBe(6)
    expect(latency.classified).toBe(2)
    expect(latency.classifierP50Ms).toBe(990)
  })

  it('counts every classifier call, and the ones it could not price', async () => {
    const { summary } = (await usage(owner, LATENCY)).json()
    // Two on the request path, two by the worker. The rival's is not ours.
    expect(summary.classifierCalls).toBe(4)
    expect(summary.classifierUnpriced).toBe(1)
    // A per-call figure divides by the three priced calls, not four: the
    // timeout's missing cost is not a cost of zero.
    expect(summary.classifierUsd).toBeCloseTo(0.006, 9)
  })
})

describe('where auto sent traffic, and how it decided', () => {
  // A window of its own again: every figure here is a count over routed rows,
  // and the other blocks insert some.
  const A0 = new Date('2026-07-01T00:00:00.000Z')
  const AUTO = `from=2026-07-01T00:00:00.000Z&to=2026-07-02T00:00:00.000Z`
  const t = (minutes: number) => new Date(A0.getTime() + minutes * 60_000)
  const haiku = { routeModel: 'claude-haiku-4-5' }
  const sonnet = { routeModel: 'claude-sonnet-5' }
  const opus = { routeModel: 'claude-opus-5' }

  beforeAll(async () => {
    const org = owner.orgId
    await capture({
      orgId: org,
      receivedAt: t(0),
      ...haiku,
      routeReason: 'rule_matched',
      costUsd: 0.1,
      costBasis: 'billed',
      signals: { task_type: 'coding:explore', complexity: 'trivial' },
    })
    await capture({
      orgId: org,
      receivedAt: t(1),
      ...haiku,
      routeReason: 'inherited',
      costUsd: 0.2,
      costBasis: 'notional',
    })
    // Unpriced: in the request count, adds nothing to the cost.
    await capture({ orgId: org, receivedAt: t(2), ...haiku, routeReason: 'inherited' })
    await capture({
      orgId: org,
      receivedAt: t(3),
      ...opus,
      routeReason: 'no_rule',
      costUsd: 1.0,
      costBasis: 'billed',
      signals: { task_type: 'coding:plan', complexity: 'substantial' },
    })
    // A pointer ask: classified, short of the contents that decide it.
    await capture({
      orgId: org,
      receivedAt: t(3.5),
      ...opus,
      routeReason: 'not_enough_data',
      costUsd: 0.4,
      costBasis: 'billed',
      signals: { task_type: 'coding:review', complexity: 'not-enough-data' },
    })
    // Inherited, and labelled afterwards by the queue worker: a label, but
    // not a decision.
    await capture({
      orgId: org,
      receivedAt: t(4),
      ...opus,
      routeReason: 'inherited',
      costUsd: 0.5,
      costBasis: 'notional',
      signals: { task_type: 'other' },
    })
    // A fallback: routed traffic, but none of the three decision kinds.
    await capture({
      orgId: org,
      receivedAt: t(5),
      ...sonnet,
      routeReason: 'fell_back_in_tier',
      costUsd: 0.3,
      costBasis: 'billed',
      signals: { task_type: 'coding:plan' },
    })
    // Named traffic, and another organization's routed traffic.
    await capture({ orgId: org, receivedAt: t(6), costUsd: 5.0, costBasis: 'billed' })
    await capture({
      orgId: other.orgId,
      receivedAt: t(7),
      ...opus,
      routeReason: 'no_rule',
      costUsd: 9.0,
      costBasis: 'billed',
      signals: { task_type: 'coding:debug' },
    })
  })

  it('counts routed traffic only, and sums its cost whatever the basis', async () => {
    const { auto } = (await usage(owner, AUTO)).json()
    expect(auto.requests).toBe(7)
    expect(auto.costUsd).toBeCloseTo(2.5, 9)
  })

  // docs/tierless-routing.md: the per-tier breakdown went with the tiers.
  it('shares it out by model, most requests first', async () => {
    const { auto } = (await usage(owner, AUTO)).json()
    expect(auto).not.toHaveProperty('byTier')
    expect(auto.byModel).toEqual([
      { model: 'claude-haiku-4-5', requests: 3, costUsd: expect.closeTo(0.3, 9) },
      { model: 'claude-opus-5', requests: 3, costUsd: expect.closeTo(1.9, 9) },
      { model: 'claude-sonnet-5', requests: 1, costUsd: expect.closeTo(0.3, 9) },
    ])
  })

  it('says how each request was decided', async () => {
    const { auto } = (await usage(owner, AUTO)).json()
    // The fallback is in none of them.
    expect(auto.decisions).toEqual({ ruleMatched: 1, noRule: 1, notEnoughData: 1, inherited: 3 })
  })

  it('distributes signals over decisions, not requests', async () => {
    // An inherited turn reuses a decision rather than making one, so its
    // label -- when the worker wrote one -- would count a decision twice.
    const { auto } = (await usage(owner, AUTO)).json()
    expect(auto.signals).toEqual([
      { signal: 'complexity', value: 'not-enough-data', decisions: 1 },
      { signal: 'complexity', value: 'substantial', decisions: 1 },
      { signal: 'complexity', value: 'trivial', decisions: 1 },
      { signal: 'task_type', value: 'coding:explore', decisions: 1 },
      { signal: 'task_type', value: 'coding:plan', decisions: 1 },
      { signal: 'task_type', value: 'coding:review', decisions: 1 },
    ])
  })
})

describe('what auto saved against the default model', () => {
  // Opus 5 per million: input 5, output 25, 5m write 6.25, 1h write 10,
  // read 0.5. Every expected figure below is worked from those by hand.
  const S0 = new Date('2026-06-01T00:00:00.000Z')
  const SAVINGS = `from=2026-06-01T00:00:00.000Z&to=2026-06-02T00:00:00.000Z`
  const t = (minutes: number) => new Date(S0.getTime() + minutes * 60_000)
  const M = 1_000_000
  const opus = { routeModel: 'claude-opus-5' }
  const haiku = { routeModel: 'claude-haiku-4-5' }

  beforeAll(async () => {
    const org = owner.orgId
    const s1 = { orgId: org, sessionId: 's1' }
    // Opens on the default model: the counterfactual is what happened.  cf 10
    await capture({
      ...s1,
      ...opus,
      receivedAt: t(0),
      cacheCreationTokens: M,
      cacheCreation1h: M,
      costUsd: 10.0,
      costBasis: 'billed',
    })
    // Down to Haiku, which rebuilds the prefix. On Opus that prefix was
    // still cached: a read of 1M.                                       cf 0.5
    await capture({
      ...s1,
      ...haiku,
      receivedAt: t(1),
      cacheCreationTokens: M,
      cacheCreation1h: M,
      costUsd: 2.0,
      costBasis: 'billed',
    })
    // No switch, so the split stands: 1M read, 0.1M 1h write, 10k out.  cf 1.75
    await capture({
      ...s1,
      ...haiku,
      receivedAt: t(2),
      cacheReadTokens: M,
      cacheCreationTokens: 0.1 * M,
      cacheCreation1h: 0.1 * M,
      outputTokens: 10_000,
      costUsd: 0.35,
      costBasis: 'notional',
    })
    // Back up to Opus, rebuilding 1.1M -- which staying on Opus would have
    // read. Charged to routing: 11 less the 1.1M write, plus the read.  cf 0.55
    await capture({
      ...s1,
      ...opus,
      receivedAt: t(3),
      cacheCreationTokens: 1.1 * M,
      cacheCreation1h: 1.1 * M,
      costUsd: 11.0,
      costBasis: 'billed',
    })
    // Another lineage, uncached input only.                             cf 5
    await capture({
      orgId: org,
      sessionId: 's2',
      ...haiku,
      receivedAt: t(4),
      inputTokens: M,
      costUsd: 1.0,
      costBasis: 'billed',
    })
    // A switch after the 5-minute cache had expired: cold on Opus too.
    const s3 = { orgId: org, sessionId: 's3' }
    await capture({
      ...s3,
      ...opus,
      receivedAt: t(5),
      cacheCreationTokens: M,
      cacheCreation5m: M,
      costUsd: 6.25,
      costBasis: 'billed',
    }) //                                                                cf 6.25
    await capture({
      ...s3,
      ...haiku,
      receivedAt: t(15),
      cacheCreationTokens: M,
      cacheCreation5m: M,
      costUsd: 1.25,
      costBasis: 'billed',
    }) //                                                                cf 6.25
    // Unpriced, named, and another organization's: none of them count.
    await capture({ ...s1, ...haiku, receivedAt: t(6), inputTokens: M, costUsd: null })
    await capture({ orgId: org, sessionId: 's1', receivedAt: t(7), inputTokens: M, costUsd: 9.0 })
    await capture({
      orgId: other.orgId,
      sessionId: 's1',
      ...haiku,
      receivedAt: t(8),
      inputTokens: M,
      costUsd: 1.0,
    })
  })

  it('prices routed traffic as if it had all gone to Opus 5', async () => {
    const { savings } = (await usage(owner, SAVINGS)).json().auto
    expect(savings.defaultModels).toEqual(['claude-opus-5'])
    expect(savings.requests).toBe(7)
    expect(savings.actualUsd).toBeCloseTo(31.85, 9)
    // 10 + 0.5 + 1.75 + 0.55 + 5 + 6.25 + 6.25
    expect(savings.defaultUsd).toBeCloseTo(30.3, 9)
  })

  it('prices from 24 September at Opus 5.5, the default model from then on', async () => {
    // A fresh organization, because the window straddles the cutoff and the
    // default window of other blocks would otherwise see these rows.
    // Opus 5.5 per million: input 4, output 20, 1h write 8, read 0.2.
    const fresh = await signup(h.app, { email: 'owner@cutoff.test', orgName: 'Cutoff Co' })
    const org = fresh.orgId
    const at = (iso: string) => new Date(iso)
    const haiku = { routeModel: 'claude-haiku-4-5' }
    // The day before: still Opus 5.                                     cf 5
    await capture({
      orgId: org,
      sessionId: 'a',
      ...haiku,
      receivedAt: at('2026-09-23T23:00:00Z'),
      inputTokens: M,
      costUsd: 1.0,
      costBasis: 'billed',
    })
    // After: Opus 5.5, uncached input.                                  cf 4
    await capture({
      orgId: org,
      sessionId: 'b',
      ...haiku,
      receivedAt: at('2026-09-24T01:00:00Z'),
      inputTokens: M,
      costUsd: 1.0,
      costBasis: 'billed',
    })
    // On the default model, held at what it cost.                       cf 8
    const c = { orgId: org, sessionId: 'c' }
    await capture({
      ...c,
      routeModel: 'claude-opus-5-5',
      receivedAt: at('2026-09-24T02:00:00Z'),
      cacheCreationTokens: M,
      cacheCreation1h: M,
      costUsd: 8.0,
      costBasis: 'billed',
    })
    // A warm switch down: staying would have read 1M at 0.2.            cf 0.2
    await capture({
      ...c,
      ...haiku,
      receivedAt: at('2026-09-24T02:01:00Z'),
      cacheCreationTokens: M,
      cacheCreation1h: M,
      costUsd: 2.0,
      costBasis: 'billed',
    })

    const both = (await usage(fresh, 'from=2026-09-23T00:00:00.000Z&to=2026-09-25T00:00:00.000Z')).json().auto.savings
    expect(both.defaultModels).toEqual(['claude-opus-5', 'claude-opus-5-5'])
    expect(both.actualUsd).toBeCloseTo(12, 9)
    expect(both.defaultUsd).toBeCloseTo(5 + 4 + 8 + 0.2, 9)

    const after = (await usage(fresh, 'from=2026-09-24T00:00:00.000Z&to=2026-09-25T00:00:00.000Z')).json().auto.savings
    expect(after.defaultModels).toEqual(['claude-opus-5-5'])
    expect(after.defaultUsd).toBeCloseTo(4 + 8 + 0.2, 9)
  })

  /**
   * docs/tierless-routing.md: with no tier on the row, "held at what it cost"
   * is a question about the model -- the default model in force, whichever
   * provider served it. Repricing a Bedrock Opus row at Opus would credit
   * routing with nothing, but would do it from the row's tokens rather than
   * its bill, which is the saving-it-did-not-make the method rules out.
   */
  it('holds a row on the default model at what it cost, whichever provider served it', async () => {
    const fresh = await signup(h.app, { email: 'owner@namespaced.test', orgName: 'Namespaced Co' })
    await capture({
      orgId: fresh.orgId,
      sessionId: 'n',
      routeModel: 'bedrock/claude-opus-5',
      receivedAt: new Date('2026-06-10T00:00:00Z'),
      inputTokens: M,
      costUsd: 7.0,
      costBasis: 'billed',
    })
    const savings = (await usage(fresh, 'from=2026-06-10T00:00:00.000Z&to=2026-06-11T00:00:00.000Z')).json().auto
      .savings
    expect(savings.actualUsd).toBeCloseTo(7, 9)
    expect(savings.defaultUsd, 'held at the bill, not repriced at 1M x 5').toBeCloseTo(7, 9)
  })
})

describe('rows captured before organizations existed', () => {
  it("join nobody's total", async () => {
    // `020_requests_org.sql`: null means captured before the gateway knew
    // about organizations, no backfill is possible, and "any per-org aggregate
    // has to decide what to do with them explicitly".
    // A delta rather than a threshold: both organizations already have spend
    // of their own, so "under $500" would be a statement about the fixtures
    // rather than about the row this test inserts.
    const before = await Promise.all([owner, other].map(async (s) => (await usage(s)).json().summary.billedUsd))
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
    })
    await capture({ orgId: fresh.orgId, receivedAt: at(2), modelRequested: 'claude-haiku-4-5' })

    const body = (await usage(fresh)).json()
    const haiku = body.byModel.find((m: any) => m.model === 'claude-haiku-4-5')
    expect(haiku.requests).toBe(2)
    expect(haiku.routed, "one of the two was the router's choice").toBe(1)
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
