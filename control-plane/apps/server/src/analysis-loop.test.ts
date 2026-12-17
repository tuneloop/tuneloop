/**
 * The analysis loop (docs/internal/artifacts.md §3), against a real Postgres: rows as
 * the gateway's capture and rebuild leave them, analysed by `analyzeDue`, and
 * read back from the tables it writes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import type { SessionDoc, SessionEvent, ToolCall } from '@tuneloop/cp-store/session-doc'
import { seedKey, seedOrg, seedRequest, seedSession } from '@tuneloop/cp-analysis/testing'
import { analyzeDue } from './analysis-loop'

const SILENT = { info() {}, warn() {}, error() {} } as never

let t: TestDb

const usage = { input: 1, output: 1, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
const T = (s: number) => new Date(Date.UTC(2026, 10, 20, 10, 0, s))
const iso = (s: number) => T(s).toISOString()

const prompt = (text: string, s: number): SessionEvent => ({
  kind: 'user',
  text,
  blocks: [{ type: 'text', text }],
  isSidechain: false,
  ts: iso(s),
})
const results = (ids: string[], s: number): SessionEvent => ({
  kind: 'user',
  text: '',
  blocks: ids.map((id) => ({ type: 'tool_result', toolUseId: id, isError: false, content: 'ok' })),
  isSidechain: false,
  ts: iso(s),
})
const reply = (requestId: string, ids: string[], s: number, model = 'claude-opus-5'): SessionEvent => ({
  kind: 'assistant',
  model,
  blocks: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: {} })),
  usage,
  isSidechain: false,
  ts: iso(s),
  requestId,
})
const shell = (id: string, command: string, raw?: string): ToolCall => ({
  id,
  name: 'Bash',
  action: 'shell',
  input: { command },
  target: { command },
  result: { ok: true, isError: false, ...(raw !== undefined ? { raw } : {}) },
  isSidechain: false,
})

/**
 * [prompt, spawn, results, commit] [results, create #N]: two blocks, cut by the
 * commit. A subagent (ag1) works for the spawn call; its reply is s1.
 */
function document(sessionId: string, opts: { pr: number; commit: string; title: string }): SessionDoc {
  return {
    id: `claude-code:${sessionId}`,
    sessionId,
    source: 'claude-code',
    provider: 'anthropic',
    models: ['claude-opus-5'],
    tokens: usage,
    events: [
      prompt('add retries', 10),
      reply('r1', ['spawn'], 12),
      results(['spawn'], 30),
      reply('r2', ['commit'], 32),
      results(['commit'], 40),
      reply('r3', ['create'], 42),
      { ...prompt('look into it', 20), isSidechain: true, agentId: 'ag1' },
      { ...reply('s1', [], 25), isSidechain: true, agentId: 'ag1' },
    ],
    toolCalls: [
      { ...shell('spawn', ''), name: 'Task', action: 'task_spawn', target: {} },
      shell('commit', opts.commit),
      shell('create', `gh pr create --title "${opts.title}"`, `https://github.com/Acme/Widgets/pull/${opts.pr}\n`),
    ],
    subagents: [{ agentId: 'ag1', toolUseId: 'spawn' }],
  }
}

/** The session's requests, and what its rebuild summed them to. */
const REQUESTS = [
  { id: 'r0-title', s: 5, keyId: 'k_alice', cost: 0.001 }, // a side call before the first block
  { id: 'r1', s: 10, keyId: 'k_alice', cost: 0.1 },
  { id: 's1', s: 20, keyId: 'k_alice', agentId: 'ag1', cost: 0.05 },
  { id: 'r2', s: 30, keyId: 'k_alice_rotated', cost: 0.2 }, // the same person, a new key
  { id: 'r3', s: 40, keyId: 'k_alice', cost: 0.3 },
  { id: 'r3-retry', s: 41, keyId: null, cost: 0.02 }, // from before keys were recorded
  { id: 's2-unanswered', s: 50, keyId: 'k_alice', agentId: 'ag1', cost: 0.04 },
]
const COST = REQUESTS.reduce((sum, r) => sum + r.cost, 0)

async function capturedSession(orgId: string, sessionId: string, contentHash: string, doc: SessionDoc) {
  await seedSession(t.db, {
    orgId,
    sessionId,
    keyId: orgId === 'org_a' ? 'k_alice' : 'k_carol',
    doc,
    costUsd: COST,
    contentHash,
    lastRequestAt: T(60),
  })
}

async function seedRequests(orgId: string, sessionId: string) {
  for (const r of REQUESTS) {
    await seedRequest(t.db, {
      orgId,
      sessionId,
      id: `${orgId}-${r.id}`,
      receivedAt: T(r.s),
      keyId: orgId === 'org_a' ? r.keyId : r.keyId && 'k_carol',
      agentId: r.agentId ?? null,
      costUsd: r.cost,
    })
  }
}

async function analyzeAll(options: Parameters<typeof analyzeDue>[2] = {}) {
  while ((await analyzeDue(t.db, SILENT, { batch: 10, ...options })) > 0);
}

const rows = (sql: string, params: unknown[] = []) => t.db.all(sql, params)

beforeAll(async () => {
  t = await createTestDb()
  for (const org of ['org_a', 'org_b']) await seedOrg(t.db, org)
  await seedKey(t.db, { orgId: 'org_a', keyId: 'k_alice', userId: 'u_alice' })
  await seedKey(t.db, { orgId: 'org_a', keyId: 'k_alice_rotated', userId: 'u_alice' })
  await seedKey(t.db, { orgId: 'org_a', keyId: 'k_bob', userId: 'u_bob' })
  await seedKey(t.db, { orgId: 'org_b', keyId: 'k_carol', userId: 'u_carol' })
})
afterAll(async () => {
  await t?.close()
})

describe('a captured session', () => {
  beforeEach(async () => {
    for (const table of [
      'session_analysis',
      'usage_facts',
      'blocks',
      'block_usage',
      'block_tool',
      'artifacts',
      'session_artifacts',
      'block_artifacts',
      'pull_requests',
      'jira_missing_keys',
      'requests',
      'sessions',
    ]) {
      await t.db.run(`DELETE FROM ${table}`)
    }
    await capturedSession(
      'org_a',
      'sess',
      'h1',
      document('sess', {
        pr: 12,
        commit: 'git commit -m "AL-7: retry the upload (AL-9, AL-10)"',
        title: 'AL-8: retries',
      }),
    )
    await seedRequests('org_a', 'sess')
    // Another person's request naming the session, and one after the document was rebuilt: neither is its.
    await seedRequest(t.db, {
      orgId: 'org_a',
      sessionId: 'sess',
      id: 'bob',
      receivedAt: T(45),
      keyId: 'k_bob',
      costUsd: 9.99,
    })
    await seedRequest(t.db, {
      orgId: 'org_a',
      sessionId: 'sess',
      id: 'late',
      receivedAt: T(90),
      keyId: 'k_alice',
      costUsd: 1,
    })
  })

  it('has usage rows that sum to its cost: every request of its own, in the order received', async () => {
    await analyzeAll()
    const usageRows = await rows(
      `SELECT idx, request_id, agent_id, cost_usd, estimated FROM usage_facts WHERE org_id = 'org_a' ORDER BY idx`,
    )
    expect(usageRows.map((u) => u.request_id)).toEqual([
      'org_a-r0-title',
      'org_a-r1',
      'org_a-s1',
      'org_a-r2',
      'org_a-r3',
      'org_a-r3-retry',
      'org_a-s2-unanswered',
    ])
    expect(usageRows.every((u) => u.estimated === false)).toBe(true)
    expect(usageRows.find((u) => u.request_id === 'org_a-s1')?.agent_id).toBe('ag1')
    const [totals] = (await rows(
      `SELECT (SELECT sum(cost_usd) FROM usage_facts WHERE org_id = 'org_a' AND session_id = 'sess') AS sum,
              (SELECT cost_usd FROM sessions WHERE org_id = 'org_a' AND session_id = 'sess') AS cost`,
    )) as Array<{ sum: number; cost: number }>
    expect(totals!.sum).toBeCloseTo(totals!.cost, 10)
  })

  it('puts side calls, retries and subagent requests in the blocks they belong to, every row in one', async () => {
    await analyzeAll()
    const placed = await rows(
      `SELECT u.request_id, bu.block_idx
         FROM usage_facts u
         JOIN block_usage bu ON bu.org_id = u.org_id AND bu.session_id = u.session_id AND bu.usage_idx = u.idx
        WHERE u.org_id = 'org_a' ORDER BY u.idx`,
    )
    expect(Object.fromEntries(placed.map((p) => [p.request_id, p.block_idx]))).toEqual({
      'org_a-r0-title': 0,
      'org_a-r1': 0,
      'org_a-s1': 0,
      'org_a-r2': 0,
      'org_a-r3': 1,
      'org_a-r3-retry': 1,
      'org_a-s2-unanswered': 0,
    })
    expect(await rows(`SELECT idx, start_seq, end_seq, boundary_kind, ts_start FROM blocks ORDER BY idx`)).toEqual([
      { idx: 0, start_seq: 0, end_seq: 3, boundary_kind: 'commit', ts_start: T(10) },
      { idx: 1, start_seq: 4, end_seq: 5, boundary_kind: 'pr_create', ts_start: T(40) },
    ])
    expect(await rows(`SELECT call_id, block_idx FROM block_tool ORDER BY call_id`)).toEqual([
      { call_id: 'commit', block_idx: 0 },
      { call_id: 'create', block_idx: 1 },
      { call_id: 'spawn', block_idx: 0 },
    ])
  })

  it("links the PR it created, filled from the poll's record, and the tickets its commits and title name", async () => {
    await t.db.run(
      `INSERT INTO pull_requests (org_id, repo_owner, repo_name, number, artifact_id, title, state, author_login,
                                  html_url, additions, deletions, opened_at, merged_at)
       VALUES ('org_a', 'acme', 'widgets', 12, 'pr:acme/widgets:12', 'Retry uploads', 'merged', 'alice',
               'https://github.com/acme/widgets/pull/12', 10, 5, $1, $2)`,
      [T(41), T(500)],
    )
    // A ticket another writer already holds is left as it is.
    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, ident, source, title, status, producer)
       VALUES ('org_a', 'jira:AL-8', 'ticket', 'AL-8', 'jira', 'Retry uploads', 'in_progress', 'jira-poll')`,
    )
    // Jira wouldn't show AL-9 just now: a 404 is no reason to leave it out, so it is linked as any other key.
    await t.db.run(`INSERT INTO jira_missing_keys (org_id, key, checked_at) VALUES ('org_a', 'AL-9', now())`)
    await analyzeAll()

    expect(
      await rows(
        `SELECT id, kind, repo, ident, external_id, source, title, owner, complexity, complexity_basis, status,
                created_at, completed_at, producer
           FROM artifacts WHERE kind = 'pr'`,
      ),
    ).toEqual([
      {
        id: 'pr:acme/widgets:12',
        kind: 'pr',
        repo: 'acme/widgets',
        ident: '12',
        external_id: 'https://github.com/Acme/Widgets/pull/12',
        source: 'github',
        title: 'Retry uploads',
        owner: 'alice',
        complexity: 15,
        complexity_basis: 'diff_size',
        status: 'merged',
        created_at: T(41),
        completed_at: T(500),
        producer: 'outcomes-git',
      },
    ])
    expect(
      await rows(`SELECT id, kind, ident, source, title, status FROM artifacts WHERE kind = 'ticket' ORDER BY id`),
    ).toEqual([
      { id: 'jira:AL-10', kind: 'ticket', ident: 'AL-10', source: 'jira', title: null, status: null },
      { id: 'jira:AL-7', kind: 'ticket', ident: 'AL-7', source: 'jira', title: null, status: null },
      { id: 'jira:AL-8', kind: 'ticket', ident: 'AL-8', source: 'jira', title: 'Retry uploads', status: 'in_progress' },
      { id: 'jira:AL-9', kind: 'ticket', ident: 'AL-9', source: 'jira', title: null, status: null },
    ])
    expect(
      await rows(
        `SELECT artifact_id, role, source, confidence, producer, verdict FROM session_artifacts
          WHERE org_id = 'org_a' AND session_id = 'sess' ORDER BY producer, artifact_id`,
      ),
    ).toEqual([
      {
        artifact_id: 'pr:acme/widgets:12',
        role: 'created',
        source: 'explicit',
        confidence: null,
        producer: 'outcomes-git',
        verdict: null,
      },
      ...['jira:AL-10', 'jira:AL-7', 'jira:AL-8', 'jira:AL-9'].map((id) => ({
        artifact_id: id,
        role: 'contributed',
        source: 'derived',
        confidence: 0.4,
        producer: 'outcomes-ticket',
        verdict: null,
      })),
    ])
    expect(
      await rows(`SELECT block_idx, artifact_id, role, source, producer FROM block_artifacts ORDER BY block_idx`),
    ).toEqual(
      [0, 1].map((block_idx) => ({
        block_idx,
        artifact_id: 'pr:acme/widgets:12',
        role: 'contributed',
        source: 'explicit',
        producer: 'outcomes-git',
      })),
    )
    // What every cost query reads: the PR's row is there for the view to join.
    expect(
      await rows(
        `SELECT block_idx, artifact_id FROM block_artifacts_resolved WHERE org_id = 'org_a' ORDER BY block_idx`,
      ),
    ).toEqual([
      { block_idx: 0, artifact_id: 'pr:acme/widgets:12' },
      { block_idx: 1, artifact_id: 'pr:acme/widgets:12' },
    ])
  })

  it("never blanks a field another writer filled, and never moves a PR's status back", async () => {
    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, repo, ident, title, owner, status, completed_at, producer)
       VALUES ('org_a', 'pr:acme/widgets:12', 'pr', 'acme/widgets', '12', 'From the poll', 'alice', 'merged', $1,
               'github-poll')`,
      [T(500)],
    )
    await analyzeAll()
    expect(
      await rows(
        `SELECT title, owner, status, completed_at, external_id FROM artifacts WHERE id = 'pr:acme/widgets:12'`,
      ),
    ).toEqual([
      {
        title: 'From the poll',
        owner: 'alice',
        status: 'merged',
        completed_at: T(500),
        external_id: 'https://github.com/Acme/Widgets/pull/12',
      },
    ])
  })

  it("replaces its own links when the session's document changes, and leaves content match's", async () => {
    await analyzeAll()
    // Content match (the mining service's) claimed block 0 for another PR.
    await t.db.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, confidence, producer)
       VALUES ('org_a', 'sess', 'pr:acme/widgets:3', 'edited', 'derived', 0.6, 'pr-attribution')`,
    )
    await t.db.run(
      `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer)
       VALUES ('org_a', 'sess', 0, 'pr:acme/widgets:3', 'edited', 'derived', 'pr-attribution')`,
    )
    await capturedSession(
      'org_a',
      'sess',
      'h2',
      document('sess', { pr: 13, commit: 'git commit -m "retry the upload"', title: 'retries' }),
    )
    await analyzeAll()

    expect(
      await rows(`SELECT artifact_id, producer FROM session_artifacts WHERE session_id = 'sess' ORDER BY producer`),
    ).toEqual([
      { artifact_id: 'pr:acme/widgets:13', producer: 'outcomes-git' },
      { artifact_id: 'pr:acme/widgets:3', producer: 'pr-attribution' },
    ])
    expect(
      await rows(`SELECT block_idx, artifact_id, producer FROM block_artifacts ORDER BY producer, block_idx`),
    ).toEqual([
      { block_idx: 0, artifact_id: 'pr:acme/widgets:13', producer: 'outcomes-git' },
      { block_idx: 1, artifact_id: 'pr:acme/widgets:13', producer: 'outcomes-git' },
      { block_idx: 0, artifact_id: 'pr:acme/widgets:3', producer: 'pr-attribution' },
    ])
    expect(await rows(`SELECT count(*)::int AS n FROM usage_facts`)).toEqual([{ n: REQUESTS.length }])
    expect(await rows(`SELECT version, content_hash, error FROM session_analysis`)).toEqual([
      { version: 1, content_hash: 'h2', error: null },
    ])
  })

  it("keeps each organization's rows to itself", async () => {
    await capturedSession(
      'org_b',
      'sess',
      'h1',
      document('sess', { pr: 40, commit: 'git commit -m "OPS-1: tidy"', title: 'tidy' }),
    )
    await seedRequests('org_b', 'sess')
    await analyzeAll()
    const before = await rows(`SELECT request_id FROM usage_facts WHERE org_id = 'org_b' ORDER BY idx`)
    expect(before.map((u) => u.request_id)).toEqual(REQUESTS.map((r) => `org_b-${r.id}`))
    expect(
      await rows(`SELECT org_id, artifact_id FROM session_artifacts WHERE producer = 'outcomes-git' ORDER BY org_id`),
    ).toEqual([
      { org_id: 'org_a', artifact_id: 'pr:acme/widgets:12' },
      { org_id: 'org_b', artifact_id: 'pr:acme/widgets:40' },
    ])

    // Re-analysing one organization's session leaves the other's as it was.
    await capturedSession('org_a', 'sess', 'h2', document('sess', { pr: 13, commit: 'git commit -m "x"', title: 'x' }))
    await analyzeAll()
    expect(await rows(`SELECT request_id FROM usage_facts WHERE org_id = 'org_b' ORDER BY idx`)).toEqual(before)
    expect(
      await rows(`SELECT org_id, artifact_id FROM session_artifacts WHERE producer = 'outcomes-git' ORDER BY org_id`),
    ).toEqual([
      { org_id: 'org_a', artifact_id: 'pr:acme/widgets:13' },
      { org_id: 'org_b', artifact_id: 'pr:acme/widgets:40' },
    ])
    expect(await rows(`SELECT id FROM artifacts WHERE org_id = 'org_b' ORDER BY id`)).toEqual([
      { id: 'jira:OPS-1' },
      { id: 'pr:acme/widgets:40' },
    ])
  })

  it('records a session it could not analyse, and tries it again', async () => {
    await t.db.run(`UPDATE session_blobs SET gz = '\\x00'::bytea`)
    // One pass: the next would try it again straight away.
    expect(await analyzeDue(t.db, SILENT, { maxAttempts: 3 })).toBe(1)
    const [first] = await rows(`SELECT attempts, error, claimed_at FROM session_analysis`)
    expect(first).toMatchObject({ attempts: 1, claimed_at: null })
    expect(first!.error).toEqual(expect.any(String))
    expect(await rows(`SELECT count(*)::int AS n FROM usage_facts`)).toEqual([{ n: 0 }])
  })
})

describe('an imported session', () => {
  const imported: SessionDoc = {
    ...document('imp', { pr: 7, commit: 'git commit -m x', title: 'x' }),
    events: [prompt('go', 10), reply('', [], 12), prompt('more', 20), reply('', [], 22, 'claude-sonnet-5')].map((e) =>
      e.kind === 'assistant' ? { ...e, requestId: undefined } : e,
    ),
    toolCalls: [],
  }

  beforeEach(async () => {
    await t.db.run('DELETE FROM session_analysis')
    await t.db.run('DELETE FROM usage_facts')
    await t.db.run('DELETE FROM sessions')
    await seedSession(t.db, {
      orgId: 'org_a',
      sessionId: 'imp',
      keyId: 'k_alice',
      doc: imported,
      costUsd: 0.75,
      contentHash: 'upload-hash',
      costSource: 'import',
    })
  })

  it("has a row per reply at the import's estimate, priced as the import priced them, marked estimated", async () => {
    const priced: unknown[] = []
    const pricer = {
      price: async (calls: Array<{ model: string }>) => {
        priced.push(...calls.map((c) => c.model))
        return calls.map((c) => (c.model === 'claude-opus-5' ? 0.5 : 0.25))
      },
    }
    await analyzeAll({ pricer })
    expect(priced).toEqual(['claude-opus-5', 'claude-sonnet-5'])
    expect(
      await rows(
        `SELECT idx, request_id, ts, cost_usd, estimated FROM usage_facts WHERE session_id = 'imp' ORDER BY idx`,
      ),
    ).toEqual([
      { idx: 0, request_id: null, ts: T(12), cost_usd: 0.5, estimated: true },
      { idx: 1, request_id: null, ts: T(22), cost_usd: 0.25, estimated: true },
    ])
    expect(
      await rows(`SELECT usage_idx, block_idx FROM block_usage WHERE session_id = 'imp' ORDER BY usage_idx`),
    ).toEqual([
      { usage_idx: 0, block_idx: 0 },
      { usage_idx: 1, block_idx: 1 },
    ])
  })

  it('has no cost on its rows when there is no gateway to price them, as the import wrote none', async () => {
    await analyzeAll({ pricer: null })
    expect(await rows(`SELECT cost_usd, estimated FROM usage_facts WHERE session_id = 'imp' ORDER BY idx`)).toEqual([
      { cost_usd: null, estimated: true },
      { cost_usd: null, estimated: true },
    ])
  })

  it('tries again later when the gateway cannot price them, rather than writing no cost', async () => {
    await analyzeDue(t.db, SILENT, {
      pricer: {
        price: async () => {
          throw new Error('the gateway is down')
        },
      },
    })
    expect(await rows(`SELECT attempts, error FROM session_analysis`)).toEqual([
      { attempts: 1, error: 'pricing its replies: the gateway is down' },
    ])
    expect(await rows(`SELECT count(*)::int AS n FROM usage_facts`)).toEqual([{ n: 0 }])
  })
})
