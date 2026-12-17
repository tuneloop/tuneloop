/**
 * The defect store (docs/internal/metrics.md §6): enterprise's defects.test.ts store
 * cases (fix-PR resolution, the blame ladder's session join, the row's round
 * trip), with an organization on every row, and this port's queue and sweep
 * claim.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  claimDefectSweeps,
  deleteDefect,
  dominantLineSession,
  dominantPrSession,
  dueDefectTraces,
  enqueueDefectTraces,
  failDefectTrace,
  findFixPrCandidates,
  findPrByShorthand,
  finishDefectSweep,
  finishDefectTrace,
  getDefect,
  upsertDefect,
  type DefectInput,
} from './defects'
import { lineHash, meaningful, normalizeLine } from './lines'
import { upsertPullRequest } from './pull-requests'
import { createTestDb, type TestDb } from './test-db'

const REPO = { repoOwner: 'acme', repoName: 'widgets' }

let t: TestDb
let orgs = 0

beforeAll(async () => {
  t = await createTestDb()
}, 120_000)

afterAll(async () => {
  await t?.close()
})

async function org(): Promise<string> {
  const id = `org_def_${++orgs}`
  await t.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [id])
  return id
}

async function seedSession(orgId: string, id: string, source: string): Promise<void> {
  await t.db.run(
    `INSERT INTO sessions (org_id, session_id, source, first_request_at, last_request_at, started_at, ended_at,
                           cost_usd, cost_source, content_hash)
     VALUES ($1, $2, $3, '2026-08-01T09:00:00Z', '2026-08-01T09:00:00Z', '2026-08-01T09:00:00Z',
             '2026-08-01T09:00:00Z', 0, 'gateway', 'h')`,
    [orgId, id, source],
  )
  await t.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [orgId, id, gzipSync('{}')])
}

async function seedMergedPr(
  orgId: string,
  number: number,
  mergedAt: string,
  over: Record<string, unknown> = {},
  repo = REPO,
): Promise<void> {
  await upsertPullRequest(t.db, orgId, { ...repo, number, state: 'merged', mergedAt, updatedAt: mergedAt, ...over })
}

async function seedLine(
  orgId: string,
  number: number,
  side: 'added' | 'removed',
  hash: string,
  sessionId: string | null = null,
  path = 'src/a.ts',
): Promise<void> {
  await t.db.run(
    `INSERT INTO pr_attribution_lines (org_id, repo_owner, repo_name, number, path, line_hash, side, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [orgId, REPO.repoOwner, REPO.repoName, number, path, hash, side, sessionId],
  )
}

describe('lines (authored-lines.test.ts)', () => {
  it('normalizeLine collapses whitespace and rejects trivial lines', () => {
    expect(normalizeLine('  const   x = 1  ')).toBe('const x = 1')
    expect(normalizeLine('   ')).toBe('')
    expect(normalizeLine('});')).toBe('')
    expect(normalizeLine('}')).toBe('')
    expect(meaningful(['a', '', '}', 'b'])).toEqual(['a', 'b'])
  })

  it('lineHash is deterministic and content-keyed, as the mining service writes it', () => {
    expect(lineHash('const x = 1')).toBe(lineHash('const x = 1'))
    expect(lineHash('const x = 1')).not.toBe(lineHash('const x = 2'))
    expect(lineHash('x')).toHaveLength(32)
    // sha256("const x = 1"), cut to 128 bits: the mining service's `line_hash` gives the same.
    expect(lineHash('const x = 1')).toBe('a0d94ca2b396bad05559134d3b87653f')
  })
})

describe('defect store', () => {
  it("dominantLineSession reads a PR's OWN rows for the given pairs, ties to human", async () => {
    const o = await org()
    await seedSession(o, 'agent1', 'claude-code')
    await seedMergedPr(o, 2, '2026-06-01T00:00:00Z') // inner (has the session)
    await seedMergedPr(o, 6, '2026-07-01T00:00:00Z') // outer carrier (sessionless re-record)
    for (const h of ['h1', 'h2']) {
      await seedLine(o, 2, 'added', h, 'agent1')
      await seedLine(o, 6, 'added', h, null)
    }
    await seedLine(o, 2, 'added', 'h3', null) // one human line on the inner PR
    const pairs = [
      { path: 'src/a.ts', lineHash: 'h1' },
      { path: 'src/a.ts', lineHash: 'h2' },
      { path: 'src/a.ts', lineHash: 'h3' },
    ]
    // The inner PR's own rows answer: 2 agent lines vs 1 human → attributed.
    expect(await dominantLineSession(t.db, o, { ...REPO, number: 2 }, pairs)).toMatchObject({
      sessionId: 'agent1',
      source: 'claude-code',
    })
    // The carrier's rows are all sessionless → honestly unattributed.
    expect(await dominantLineSession(t.db, o, { ...REPO, number: 6 }, pairs)).toBeNull()
    // Ties go to human: 1 agent vs 1 human.
    expect(
      await dominantLineSession(t.db, o, { ...REPO, number: 2 }, [
        { path: 'src/a.ts', lineHash: 'h1' },
        { path: 'src/a.ts', lineHash: 'h3' },
      ]),
    ).toBeNull()
    expect(await dominantLineSession(t.db, o, { ...REPO, number: 2 }, [])).toBeNull()
    // Another organization's rows, with the same PR, answer nothing here.
    const other = await org()
    expect(await dominantLineSession(t.db, other, { ...REPO, number: 2 }, pairs)).toBeNull()
  })

  it("dominantPrSession is the session that wrote most of a PR's added lines", async () => {
    const o = await org()
    await seedSession(o, 'a', 'claude-code')
    await seedSession(o, 'b', 'codex')
    await seedMergedPr(o, 3, '2026-06-01T00:00:00Z')
    await seedLine(o, 3, 'added', 'x1', 'a')
    await seedLine(o, 3, 'added', 'x2', 'b')
    await seedLine(o, 3, 'added', 'x3', 'b')
    await seedLine(o, 3, 'removed', 'x4', 'a')
    expect(await dominantPrSession(t.db, o, { ...REPO, number: 3 })).toMatchObject({ sessionId: 'b', source: 'codex' })
    expect(await dominantPrSession(t.db, o, { ...REPO, number: 4 })).toBeNull()
  })

  it('finds fix PRs by ticket key in branch or title, strongest tier first', async () => {
    const o = await org()
    await seedMergedPr(o, 5, '2026-08-01T00:00:00Z', { headRef: 'fix/AL-166-double-count' })
    await seedMergedPr(o, 6, '2026-08-02T00:00:00Z', { title: 'AL-166: stop double counting' })
    await seedMergedPr(o, 7, '2026-08-03T00:00:00Z', { title: 'AL-1667 unrelated (no word boundary match)' })
    const found = await findFixPrCandidates(t.db, o, 'AL-166')
    expect(found.map((f) => f.number).sort()).toEqual([5, 6])
    expect(found.every((f) => f.via === 'key')).toBe(true)
    expect(await findFixPrCandidates(t.db, await org(), 'AL-166')).toEqual([])
  })

  it('finds a fix PR through a session that worked on both the ticket and the PR', async () => {
    const o = await org()
    await seedSession(o, 's1', 'claude-code')
    await seedMergedPr(o, 8, '2026-08-01T00:00:00Z', { title: 'tidy up' })
    for (const artifact of ['jira:AL-9', 'pr:acme/widgets:8']) {
      await t.db.run(
        `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
         VALUES ($1, 's1', $2, 'created', 'explicit', 'outcomes-git')`,
        [o, artifact],
      )
    }
    expect((await findFixPrCandidates(t.db, o, 'AL-9')).map((f) => [f.number, f.via])).toEqual([[8, 'session']])
  })

  it('resolves PR shorthand by basename or owner/name, dropping ambiguity', async () => {
    const o = await org()
    await seedMergedPr(o, 7, '2026-08-01T00:00:00Z')
    expect(await findPrByShorthand(t.db, o, 'widgets', 7)).toMatchObject({ repoOwner: 'acme', repoName: 'widgets' })
    expect(await findPrByShorthand(t.db, o, 'acme/widgets', 7)).toMatchObject({ number: 7 })
    expect(await findPrByShorthand(t.db, o, 'widgets', 8)).toBeNull()
    // The same basename+number in a second owner's repo is ambiguous → null.
    await seedMergedPr(o, 7, '2026-08-02T00:00:00Z', {}, { repoOwner: 'other', repoName: 'widgets' })
    expect(await findPrByShorthand(t.db, o, 'widgets', 7)).toBeNull()
    expect(await findPrByShorthand(t.db, o, 'acme/widgets', 7)).toMatchObject({ repoOwner: 'acme' })
  })

  it('roundtrips a defect row, JSON fields included, and deletes it on a reopen', async () => {
    const o = await org()
    const input: DefectInput = {
      ticketKey: 'AL-166',
      ticketTitle: 'Skill tool calls double counted',
      ticketPriority: 'High',
      ticketCreatedAt: '2026-07-20T00:00:00.000Z',
      ticketClosedAt: '2026-07-25T00:00:00.000Z',
      status: 'linked',
      fixRepoOwner: 'acme',
      fixRepoName: 'widgets',
      fixNumber: 9,
      fixTitle: 'fix: dedupe tool calls',
      fixUrl: 'https://github.com/acme/widgets/pull/9',
      fixMergedAt: '2026-07-24T00:00:00.000Z',
      fixSessionId: null,
      fixUserId: null,
      originRepoOwner: 'acme',
      originRepoName: 'widgets',
      originNumber: 2,
      originTitle: 'feat: count tool calls',
      originUrl: 'https://github.com/acme/widgets/pull/2',
      originMergedAt: '2026-07-01T00:00:00.000Z',
      originSessionId: null,
      originUserId: null,
      originSource: 'traced',
      originResolver: 'gate',
      originKind: 'pr',
      originCommitSha: null,
      originCommitDate: null,
      originCommitMsg: null,
      originHarness: 'claude-code',
      aiIntroduced: true,
      tracedLines: 14,
      originCandidates: [{ repoOwner: 'acme', repoName: 'widgets', number: 2, lines: 14 }],
      latentDays: 19,
      timeToFixDays: 5,
      llmVerdict: { verdict: 'confirms', rationale: 'the counter landed in #2' },
      llmInsight: { category: 'logic', rootCause: 'double increment', preventability: 'unit test on the counter' },
      llmModel: 'anthropic/claude-sonnet-5-5',
      unblamedPaths: [],
      llmFailed: false,
    }
    await upsertDefect(t.db, o, input)
    // Replays converge: a second write with a changed status wins whole.
    await upsertDefect(t.db, o, { ...input, status: 'untraced' })
    expect(await getDefect(t.db, o, 'AL-166')).toMatchObject({
      ticketKey: 'AL-166',
      status: 'untraced',
      aiIntroduced: true,
      ticketCreatedAt: '2026-07-20T00:00:00.000Z',
      originMergedAt: '2026-07-01T00:00:00.000Z',
      originCandidates: [{ number: 2, lines: 14 }],
      llmVerdict: { verdict: 'confirms' },
      llmInsight: { category: 'logic' },
      llmModel: 'anthropic/claude-sonnet-5-5',
    })
    expect(await getDefect(t.db, await org(), 'AL-166')).toBeUndefined()
    await deleteDefect(t.db, o, 'AL-166')
    expect(await getDefect(t.db, o, 'AL-166')).toBeUndefined()
  })
})

describe('the sweep and the trace queue', () => {
  async function connected(): Promise<string> {
    const o = await org()
    await t.db.run(
      `INSERT INTO org_jira (org_id, site_url, email, api_token) VALUES ($1, 'https://x.atlassian.net', 'e@x', '{}')`,
      [o],
    )
    await t.db.run(
      `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, client_secret,
                               installation_id, installed_at, created_by)
       VALUES ($1, 1, 's', 'c', 'acme', 'Organization', '{}', '{}', 9, now(), 'u')`,
      [o],
    )
    return o
  }

  it('claims an organization with Jira and an installed App, once an interval', async () => {
    const o = await connected()
    const jiraOnly = await org()
    await t.db.run(
      `INSERT INTO org_jira (org_id, site_url, email, api_token) VALUES ($1, 'https://y.atlassian.net', 'e@y', '{}')`,
      [jiraOnly],
    )
    const first = await claimDefectSweeps(t.db, 600)
    expect(first.map((c) => c.orgId)).toContain(o)
    expect(first.map((c) => c.orgId)).not.toContain(jiraOnly)
    expect(first.find((c) => c.orgId === o)?.lastSweptAt).toBeNull()
    expect((await claimDefectSweeps(t.db, 600)).map((c) => c.orgId)).not.toContain(o)
    const started = first.find((c) => c.orgId === o)!.startedAt
    await finishDefectSweep(t.db, o, { startedAt: started })
    await t.db.run(`UPDATE org_defect_sweeps SET claimed_at = claimed_at - interval '1 hour' WHERE org_id = $1`, [o])
    const again = (await claimDefectSweeps(t.db, 600)).find((c) => c.orgId === o)
    expect(again?.lastSweptAt?.toISOString()).toBe(new Date(started).toISOString())
  })

  it('queues each ticket once, hands out the oldest first, and retries a failure later', async () => {
    const o = await connected()
    await enqueueDefectTraces(t.db, o, ['AL-1', 'AL-2'])
    await enqueueDefectTraces(t.db, o, ['AL-2', 'AL-3'])
    expect(await dueDefectTraces(t.db, o, 10)).toEqual(['AL-1', 'AL-2', 'AL-3'])
    expect(await dueDefectTraces(t.db, o, 2)).toEqual(['AL-1', 'AL-2'])
    await finishDefectTrace(t.db, o, 'AL-1')
    await failDefectTrace(t.db, o, 'AL-2', 'GitHub refused')
    // A failure waits before it is tried again.
    expect(await dueDefectTraces(t.db, o, 10)).toEqual(['AL-3'])
    await t.db.run(`UPDATE defect_queue SET tried_at = tried_at - interval '2 hours' WHERE org_id = $1`, [o])
    expect(await dueDefectTraces(t.db, o, 10)).toEqual(['AL-2', 'AL-3'])
    expect(await dueDefectTraces(t.db, await org(), 10)).toEqual([])
  })
})
