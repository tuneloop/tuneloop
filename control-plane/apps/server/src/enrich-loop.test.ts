/**
 * The idle pass (docs/internal/artifacts.md §13), against a real Postgres: sessions as the
 * gateway's capture and rebuild leave them, analysed by the analysis loop, then
 * enriched by `enrichDue` with `router labels`, the analysis model and Jira
 * faked, and read back through the Artifacts tab's own query. Enrichment is on
 * for org_a (Settings → Analysis) from 30 days back.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MasterKey } from '@tuneloop/cp-config'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import { artifactList } from '@tuneloop/cp-store/artifacts'
import type { JiraGateway } from '@tuneloop/cp-store/jira-gateway'
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import type { SessionDoc, SessionEvent, ToolCall } from '@tuneloop/cp-store/session-doc'
import type { LlmClient, StructuredRequest } from '@tuneloop/cp-analysis/enterprise/core/processor'
import { seedKey, seedOrg, seedRequest, seedSession } from '@tuneloop/cp-analysis/testing'
import { analyzeDue } from './analysis-loop'
import { analysisModelFor, enrichDue, type EnrichDeps } from './enrich-loop'
import type { LabelsAnswer } from './router-labels'

const SILENT = { info() {}, warn() {}, error() {}, debug() {} } as never

let t: TestDb

const usage = { input: 1, output: 1, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
/** Two hours ago, plus `s` seconds: idle long enough, inside the window. */
const BASE = Date.now() - 2 * 3600_000
const T = (s: number) => new Date(BASE + s * 1000)
const iso = (s: number) => T(s).toISOString()

const prompt = (text: string, s: number, requestId: string): SessionEvent => ({
  kind: 'user',
  text,
  blocks: [{ type: 'text', text }],
  isSidechain: false,
  ts: iso(s),
  requestId,
})
const results = (ids: string[], s: number): SessionEvent => ({
  kind: 'user',
  text: '',
  blocks: ids.map((id) => ({ type: 'tool_result', toolUseId: id, isError: false, content: 'ok' })),
  isSidechain: false,
  ts: iso(s),
})
const reply = (requestId: string, ids: string[], s: number): SessionEvent => ({
  kind: 'assistant',
  model: 'claude-opus-5',
  blocks: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: {} })),
  usage,
  isSidechain: false,
  ts: iso(s),
  requestId,
})
const shell = (id: string, command: string): ToolCall => ({
  id,
  name: 'Bash',
  action: 'shell',
  input: { command },
  target: { command },
  result: { ok: true, isError: false },
  isSidechain: false,
})

const doc = (sessionId: string, events: SessionEvent[], toolCalls: ToolCall[]): SessionDoc => ({
  id: `claude-code:${sessionId}`,
  sessionId,
  source: 'claude-code',
  provider: 'anthropic',
  models: ['claude-opus-5'],
  tokens: usage,
  events,
  toolCalls,
})

/**
 * An investigation with no PR: [prompt, logs, results, commit] [results]. Its
 * commit names AL-5, so the ticket is a candidate, and charged nothing until the
 * model says which blocks were its work.
 */
const investigation = (sessionId: string) =>
  doc(
    sessionId,
    [
      prompt('why does the deploy keep failing?', 10, 'r1'),
      reply('r1', ['logs'], 12),
      results(['logs'], 20),
      reply('r2', ['commit'], 22),
      results(['commit'], 30),
      reply('r3', [], 32),
    ],
    [shell('logs', 'kubectl logs deploy/api'), shell('commit', 'git commit -m "AL-5: retry the deploy step"')],
  )

/** A review: one turn, reading PR 7. */
const review = (sessionId: string) =>
  doc(
    sessionId,
    [prompt('review PR 7 please', 10, 'r1'), reply('r1', ['diff'], 12), results(['diff'], 20), reply('r2', [], 22)],
    [shell('diff', 'gh pr diff 7 --repo acme/widgets')],
  )

/** A review that also commits a fix for AL-5: a PR read, and a ticket to offer. */
const reviewAndFix = (sessionId: string) =>
  doc(
    sessionId,
    [
      prompt('review PR 7 and fix what you find', 10, 'r1'),
      reply('r1', ['diff'], 12),
      results(['diff'], 20),
      reply('r2', ['commit'], 22),
      results(['commit'], 30),
      reply('r3', [], 32),
    ],
    [shell('diff', 'gh pr diff 7 --repo acme/widgets'), shell('commit', 'git commit -m "AL-5: retry the deploy step"')],
  )

async function capture(sessionId: string, d: SessionDoc, costs: Record<string, number>, keyId = 'k_alice') {
  let s = 10
  for (const [id, cost] of Object.entries(costs)) {
    await seedRequest(t.db, { orgId: 'org_a', sessionId, id, receivedAt: T((s += 10)), keyId, costUsd: cost })
  }
  await seedSession(t.db, {
    orgId: 'org_a',
    sessionId,
    keyId,
    doc: d,
    costUsd: Object.values(costs).reduce((a, b) => a + b, 0),
    contentHash: `h-${sessionId}`,
    lastRequestAt: T(60),
  })
}

/** What each fake was asked, and what it answers. */
interface Fakes {
  labels: LabelsAnswer
  runs: Record<string, unknown>
  model: boolean
  jira: JiraGateway | null
  asked: StructuredRequest[]
  labelled: string[]
}
let fakes: Fakes

const deps = (): EnrichDeps => ({
  labeller: async (_org, sessionId) => {
    fakes.labelled.push(sessionId)
    return fakes.labels
  },
  modelFor: async () =>
    fakes.model
      ? ({
          provider: 'fake',
          model: 'fake',
          async completeStructured(req) {
            fakes.asked.push(req)
            return { data: fakes.runs, usage }
          },
        } satisfies LlmClient)
      : null,
  jiraFor: async () => (fakes.jira ? { jira: fakes.jira, siteUrl: 'https://acme.atlassian.net' } : null),
})

async function analyzeAndEnrich() {
  while ((await analyzeDue(t.db, SILENT, { batch: 10 })) > 0);
  while ((await enrichDue(t.db, deps(), SILENT, { batch: 10 })) > 0);
}

const rows = <T>(sql: string, params: unknown[] = []) => t.db.all<T>(sql, params)

beforeAll(async () => {
  t = await createTestDb()
  await seedOrg(t.db, 'org_a')
  await t.db.run(
    `INSERT INTO users (id, org_id, email, name, status) VALUES ('u_alice', 'org_a', 'alice@acme.dev', 'Alice', 'active')`,
  )
  await seedKey(t.db, { orgId: 'org_a', keyId: 'k_alice', userId: 'u_alice' })
  // An organization that never turned enrichment on.
  await seedOrg(t.db, 'org_b')
  await t.db.run(
    `INSERT INTO users (id, org_id, email, name, status) VALUES ('u_bob', 'org_b', 'bob@other.dev', 'Bob', 'active')`,
  )
  await seedKey(t.db, { orgId: 'org_b', keyId: 'k_bob', userId: 'u_bob' })
})
afterAll(async () => {
  await t?.close()
})
beforeEach(async () => {
  for (const table of [
    'session_enrichment',
    'session_analysis',
    'usage_facts',
    'blocks',
    'block_usage',
    'block_tool',
    'session_artifacts',
    'block_artifacts',
    'artifacts',
    'requests',
    'sessions',
    'session_blobs',
    'org_analysis',
  ]) {
    await t.db.run(`DELETE FROM ${table}`)
  }
  await t.db.run(
    `INSERT INTO org_analysis (org_id, use, model, key_id, key, since)
     VALUES ('org_a', 'sessions', 'bedrock/claude-sonnet-5', 'k_analysis', '{}', now() - interval '30 days')`,
  )
  fakes = {
    labels: { kind: 'labelled', labels: new Map(), spentUsd: 0 },
    runs: {},
    model: true,
    jira: null,
    asked: [],
    labelled: [],
  }
})

describe('ticket runs', () => {
  it('a session that worked on a ticket and opened no PR has it charged with its blocks, on the Tickets view', async () => {
    await capture('inv', investigation('inv'), { r1: 0.1, r2: 0.2, r3: 0.3 })
    fakes.runs = { ticket_runs: [{ from: 0, to: 1, ticket: 0 }] }

    while ((await analyzeDue(t.db, SILENT, { batch: 10 })) > 0);
    const before = (await artifactList(t.db, 'org_a', 'ticket')).find((a) => a.id === 'jira:AL-5')
    expect(before?.costMeasured).toBe(false)

    await analyzeAndEnrich()
    expect(fakes.asked).toHaveLength(1)
    expect(fakes.asked[0]!.user).toContain('(index 0) AL-5 (details unavailable) — how: sighted')

    const after = (await artifactList(t.db, 'org_a', 'ticket')).find((a) => a.id === 'jira:AL-5')
    expect(after?.costMeasured).toBe(true)
    expect(after?.costUsd).toBeCloseTo(0.6)
    expect(after?.sessions).toBe(1)
    const [row] = await rows<{ labels: string; asked: boolean; version: number }>(
      `SELECT labels, asked, version FROM session_enrichment WHERE session_id = 'inv'`,
    )
    expect(row).toEqual({ labels: 'no PR read', asked: true, version: 1 })
    // Nothing for review inference to link, so its turns weren't labelled.
    expect(fakes.labelled).toEqual([])
  })

  it("an owner's ticket the model charges gets its row from Jira, a link, and the cost", async () => {
    await capture('own', review('own'), { r1: 0.1, r2: 0.2 })
    const asked: string[] = []
    const issue: ParsedIssue = {
      key: 'AL-77',
      state: 'in_progress',
      title: 'Retry the deploy',
      updatedAt: iso(0),
      details: { issue_key: 'AL-77', issuetype: 'Story' },
    }
    fakes.jira = {
      issue: async () => null,
      issuesByKeys: async () => new Map(),
      search: async (jql) => {
        asked.push(jql)
        return [issue]
      },
    }
    fakes.runs = { backlog_runs: [{ from: 0, to: 0, ticket: 0 }] }

    await analyzeAndEnrich()
    expect(asked[0]).toContain('assignee WAS "alice@acme.dev"')
    const [ticket] = await rows<{ title: string; status: string; external_id: string }>(
      `SELECT title, status, external_id FROM artifacts WHERE id = 'jira:AL-77'`,
    )
    expect(ticket).toEqual({
      title: 'Retry the deploy',
      status: 'in_progress',
      external_id: 'https://acme.atlassian.net/browse/AL-77',
    })
    expect(
      await rows(`SELECT role, source, confidence FROM session_artifacts WHERE artifact_id = 'jira:AL-77'`),
    ).toEqual([{ role: 'contributed', source: 'derived', confidence: 0.4 }])
    const listed = (await artifactList(t.db, 'org_a', 'ticket')).find((a) => a.id === 'jira:AL-77')
    expect(listed?.costUsd).toBeCloseTo(0.3)
  })

  it('asks the model nothing without a candidate or an owner’s ticket', async () => {
    await capture('rev', review('rev'), { r1: 0.1, r2: 0.2 })
    await analyzeAndEnrich()
    expect(fakes.labelled).toEqual(['rev'])
    expect(fakes.asked).toEqual([])
    expect(await rows(`SELECT asked FROM session_enrichment`)).toEqual([{ asked: false }])
  })
})

describe('the view', () => {
  it("one ticket per block: a PR's ticket wins its blocks, a ticket run charges only the rest", async () => {
    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, repo, ident) VALUES
         ('org_a', 'pr:acme/widgets:9', 'pr', 'acme/widgets', '9'),
         ('org_a', 'jira:AL-9', 'ticket', null, 'AL-9'),
         ('org_a', 'jira:AL-5', 'ticket', null, 'AL-5')`,
    )
    await t.db.run(
      `INSERT INTO pr_ticket (org_id, pr_id, ticket_id, source) VALUES ('org_a', 'pr:acme/widgets:9', 'jira:AL-9', 'title')`,
    )
    await t.db.run(
      `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, confidence, producer) VALUES
         ('org_a', 's', 0, 'pr:acme/widgets:9', 'contributed', 'explicit', null, 'outcomes-git'),
         ('org_a', 's', 0, 'jira:AL-5', 'contributed', 'derived', 0.5, 'enrich-session'),
         ('org_a', 's', 1, 'jira:AL-5', 'contributed', 'derived', 0.5, 'enrich-session')`,
    )
    expect(
      await rows(
        `SELECT block_idx, artifact_id, producer FROM block_artifacts_resolved WHERE session_id = 's'
          ORDER BY block_idx, artifact_id`,
      ),
    ).toEqual([
      { block_idx: 0, artifact_id: 'jira:AL-9', producer: 'pr-ticket' },
      { block_idx: 0, artifact_id: 'pr:acme/widgets:9', producer: 'outcomes-git' },
      { block_idx: 1, artifact_id: 'jira:AL-5', producer: 'enrich-session' },
    ])
  })
})

describe('review inference', () => {
  it('a PR read in a turn routing labelled coding:review is linked reviewed and charged', async () => {
    await capture('rev', review('rev'), { r1: 0.1, r2: 0.2 })
    fakes.labels = { kind: 'labelled', labels: new Map([['r1', { task_type: 'coding:review' }]]), spentUsd: 0 }
    await analyzeAndEnrich()
    expect(await rows(`SELECT artifact_id, role, source, confidence, producer FROM session_artifacts`)).toEqual([
      {
        artifact_id: 'pr:acme/widgets:7',
        role: 'reviewed',
        source: 'derived',
        confidence: 0.6,
        producer: 'enrich-session',
      },
    ])
    expect(
      await rows(`SELECT block_idx, artifact_id, producer FROM block_artifacts_resolved ORDER BY block_idx`),
    ).toEqual([{ block_idx: 0, artifact_id: 'pr:acme/widgets:7', producer: 'enrich-session' }])
    expect(await rows(`SELECT kind, repo, ident, producer FROM artifacts`)).toEqual([
      { kind: 'pr', repo: 'acme/widgets', ident: '7', producer: 'enrich-session' },
    ])
  })

  it('without a classifier: no labels, no review links, and the ticket call still runs', async () => {
    await capture('inv', reviewAndFix('inv'), { r1: 0.1, r2: 0.2, r3: 0.3 })
    fakes.labels = { kind: 'refused', reason: 'the organization publishes no classifier' }
    fakes.runs = { ticket_runs: [{ from: 0, to: 0, ticket: 0 }] }
    await analyzeAndEnrich()
    expect(fakes.asked).toHaveLength(1)
    expect(await rows(`SELECT labels FROM session_enrichment`)).toEqual([
      { labels: 'refused: the organization publishes no classifier' },
    ])
  })
})

describe('the claim', () => {
  it('claims a session idle 30 minutes, active since enrichment was turned on, once its analysis is current', async () => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000)
    const session = async (id: string, lastRequestAt: Date, synthetic: string | null = null, orgId = 'org_a') =>
      seedSession(t.db, {
        orgId,
        sessionId: id,
        keyId: orgId === 'org_a' ? 'k_alice' : 'k_bob',
        doc: review(id),
        costUsd: 0,
        contentHash: `h-${id}`,
        lastRequestAt,
        synthetic,
      })
    await session('idle', at(31))
    await session('active', at(5))
    // Before org_a turned it on, 30 days back.
    await session('old', at(31 * 24 * 60))
    await session('replay', at(31), 'harness-replay')
    await session('unanalysed', at(31))
    await session('off', at(31), null, 'org_b')
    for (const [org, id] of [
      ['org_a', 'idle'],
      ['org_a', 'active'],
      ['org_a', 'old'],
      ['org_a', 'replay'],
      ['org_b', 'off'],
    ]) {
      await t.db.run(
        `INSERT INTO session_analysis (org_id, session_id, version, content_hash, analyzed_at)
         VALUES ($1, $2, 1, $3, now())`,
        [org, id, `h-${id}`],
      )
    }
    // Analysed, but a newer document has been written since.
    await t.db.run(
      `INSERT INTO session_analysis (org_id, session_id, version, content_hash, analyzed_at)
       VALUES ('org_a', 'unanalysed', 1, 'h-older', now())`,
    )
    expect(await enrichDue(t.db, deps(), SILENT, { batch: 10 })).toBe(1)
    expect(fakes.labelled).toEqual(['idle'])
  })

  it('a busy labeller hands the session back without spending an attempt', async () => {
    await capture('rev', review('rev'), { r1: 0.1, r2: 0.2 })
    while ((await analyzeDue(t.db, SILENT, { batch: 10 })) > 0);
    fakes.labels = { kind: 'busy' }
    expect(await enrichDue(t.db, deps(), SILENT)).toBe(1)
    expect(await rows(`SELECT claimed_at, attempts, enriched_at FROM session_enrichment`)).toEqual([
      { claimed_at: null, attempts: 0, enriched_at: null },
    ])
    // Due again on the next pass, and enriched once the labeller answers.
    fakes.labels = { kind: 'labelled', labels: new Map(), spentUsd: 0 }
    expect(await enrichDue(t.db, deps(), SILENT)).toBe(1)
    expect(
      (await rows<{ enriched_at: Date | null }>(`SELECT enriched_at FROM session_enrichment`))[0]?.enriched_at,
    ).not.toBeNull()
  })

  it('a second pass over the same document does nothing; a new document enriches again, replacing its rows', async () => {
    await capture('rev', review('rev'), { r1: 0.1, r2: 0.2 })
    fakes.labels = { kind: 'labelled', labels: new Map([['r1', { task_type: 'coding:review' }]]), spentUsd: 0 }
    await analyzeAndEnrich()
    expect(await enrichDue(t.db, deps(), SILENT)).toBe(0)

    // The session resumed and its rebuild wrote a new document; this time the turn is not a review.
    await t.db.run(`UPDATE sessions SET content_hash = 'h-rev-2' WHERE session_id = 'rev'`)
    fakes.labels = { kind: 'labelled', labels: new Map([['r1', { task_type: 'coding:implement' }]]), spentUsd: 0 }
    await analyzeAndEnrich()
    expect(fakes.labelled).toEqual(['rev', 'rev'])
    expect(await rows(`SELECT * FROM session_artifacts WHERE producer = 'enrich-session'`)).toEqual([])
  })
})

describe('the analysis model', () => {
  const key = MasterKey.fromHex('ab'.repeat(32))
  /** A gateway that answers every call, and the calls it saw. */
  function gateway() {
    const seen: { url: string; headers: Record<string, string>; body: { model: string } }[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
      return new Response(
        JSON.stringify({
          content: [{ type: 'tool_use', id: 't', name: 'record_analysis', input: { ticket_runs: [] } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch
    return { seen, fetchImpl }
  }
  const ask = (llm: Awaited<ReturnType<ReturnType<typeof analysisModelFor>>>) =>
    llm!.completeStructured({ system: 's', user: 'u', schema: { type: 'object' }, toolName: 'record_analysis' })

  it('is the one Settings → Analysis keeps, asked on its key; none while enrichment is off', async () => {
    await t.db.run(`UPDATE org_analysis SET key = $1 WHERE org_id = 'org_a'`, [
      JSON.stringify(key.seal('tlk_analysis', 'org_a')),
    ])
    const { seen, fetchImpl } = gateway()
    const modelFor = analysisModelFor(t.db, key, 'http://gateway.test', SILENT, { fetchImpl })
    await ask(await modelFor('org_a'))
    expect(seen[0]!.body.model).toBe('bedrock/claude-sonnet-5')
    expect(seen[0]!.headers['x-api-key']).toBe('tlk_analysis')
    expect(seen[0]!.headers['x-tuneloop-synthetic']).toBe('analysis')
    expect(await modelFor('org_b')).toBeNull()
  })

  it('for defect origin tracking, is its own model on its own key; none while it is off', async () => {
    await t.db.run(`UPDATE org_analysis SET key = $1 WHERE org_id = 'org_a'`, [
      JSON.stringify(key.seal('tlk_analysis', 'org_a')),
    ])
    const { seen, fetchImpl } = gateway()
    const defectsFor = analysisModelFor(t.db, key, 'http://gateway.test', SILENT, { fetchImpl }, 'defects')
    // Enrichment alone is on.
    expect(await defectsFor('org_a')).toBeNull()

    await t.db.run(
      `INSERT INTO org_analysis (org_id, use, model, key_id, key, since)
       VALUES ('org_a', 'defects', 'bedrock/claude-opus-5-5', 'k_defects', $1, now())`,
      [JSON.stringify(key.seal('tlk_defects', 'org_a'))],
    )
    await ask(await defectsFor('org_a'))
    await ask(await analysisModelFor(t.db, key, 'http://gateway.test', SILENT, { fetchImpl })('org_a'))
    expect(seen.map((c) => [c.body.model, c.headers['x-api-key']])).toEqual([
      ['bedrock/claude-opus-5-5', 'tlk_defects'],
      ['bedrock/claude-sonnet-5', 'tlk_analysis'],
    ])
  })
})
