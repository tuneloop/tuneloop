/**
 * Task replay's results (docs/task-replay.md §11): a task's cells on its page,
 * and one cell's result page with its blobs. The mining service writes a
 * cell's outcome; here it is updated directly, as the worker leaves it.
 *
 * Owners and admins only, as datasets are; another organization's task or
 * cell is a 404, and a blob the cell's row doesn't name is never read.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { publishSnapshot } from '@tuneloop/cp-store'
import {
  as,
  createHarness,
  fakeBlobs,
  inviteAndAccept,
  signup,
  type FakeBlobs,
  type Harness,
  type Session,
} from './harness'

let h: Harness
let blobs: FakeBlobs
let owner: Session
let member: Session
let rival: Session

const OPUS = 'bedrock/claude-opus-5-5'
const SONNET = 'bedrock/claude-sonnet-5-5'
const PATCH = 'a'.repeat(64)
const TRANSCRIPT = 'b'.repeat(64)
const UNNAMED = 'c'.repeat(64)

const USAGE = { input: 1, output: 1, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
const DOC = {
  id: 'cand',
  sessionId: 'cand',
  source: 'claude-code',
  provider: 'tuneloop',
  models: [OPUS],
  tokens: USAGE,
  events: [
    {
      kind: 'user',
      isSidechain: false,
      text: 'add a parser',
      requestId: 'q1',
      blocks: [{ type: 'text', text: 'add a parser' }],
    },
    {
      kind: 'assistant',
      isSidechain: false,
      blocks: [
        { type: 'text', text: 'Adding it.' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
      ],
      usage: USAGE,
    },
    {
      kind: 'user',
      isSidechain: false,
      text: '',
      blocks: [{ type: 'tool_result', toolUseId: 't1', isError: false, content: 'a.py' }],
    },
    { kind: 'assistant', isSidechain: false, blocks: [{ type: 'text', text: 'Done.' }], usage: USAGE },
  ],
  toolCalls: [
    {
      id: 't1',
      name: 'Bash',
      action: 'shell',
      input: { command: 'ls' },
      target: { command: 'ls' },
      result: { ok: true, isError: false, raw: 'a.py' },
      isSidechain: false,
    },
  ],
  subagents: [],
}

async function setUp(who: Session) {
  const credential = { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } }
  await publishSnapshot(h.db, {
    orgId: who.orgId,
    compiled: {
      providers: [{ id: 'bedrock', type: 'bedrock', credential, models: ['claude-opus-5-5', 'claude-sonnet-5-5'] }],
    },
    publishedBy: who.userId,
    label: null,
  })
  const res = await as(h.app, who, {
    method: 'PUT',
    url: '/api/sandbox',
    payload: {
      provider: 'modal',
      modalTokenId: 'ak-test',
      modalTokenSecret: 'as-test',
      miningModel: OPUS,
      maxSandboxes: 4,
    },
  })
  if (res.statusCode !== 200) throw new Error(`setting up failed: ${res.statusCode} ${res.body}`)
}

/** A dataset holding one frozen task, and a run of two models on it: (dataset, run, {model: cell}). */
async function ranOn(who: Session, task: string) {
  const ds = `ds_results_${task}`
  await h.db.run(
    `INSERT INTO datasets (org_id, id, name, created_by, size, status) VALUES ($1, $2, 'Results', $3, 1, 'done')`,
    [who.orgId, ds, who.userId],
  )
  await h.db.run(
    `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo,
                           spec_version, sandbox, host, frozen_by)
     VALUES ($1, $2, $2, 1, 'h', 's1', 'coding:implement', '{"complexity": "routine"}', 'acme/api', 1,
             '{"input": "add a parser"}', '{}', 'freeze v2')`,
    [who.orgId, task],
  )
  await h.db.run(`INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, $2, $3)`, [who.orgId, ds, task])
  const res = await as(h.app, who, {
    method: 'POST',
    url: `/api/datasets/${ds}/runs`,
    payload: { harness: 'claude-code', models: [OPUS, SONNET] },
  })
  const run = res.json().runs[0].id as string
  const cells = await h.db.all<{ id: string; model: string }>(`SELECT id, model FROM replay_cells WHERE run_id = $1`, [
    run,
  ])
  return { ds, run, cells: Object.fromEntries(cells.map((c) => [c.model, c.id])) as Record<string, string> }
}

const CHECKS = [
  {
    name: 'patch_nonempty',
    kind: 'deterministic',
    score: 1,
    weight: 0,
    passed: true,
    detail: '2 changed line(s)',
    informational: false,
  },
  {
    name: 'grader:implement',
    kind: 'judge',
    score: 0.9,
    weight: 3,
    passed: true,
    detail: 'implement rubric',
    informational: false,
  },
]

/** A cell as the worker leaves it graded. */
async function graded(cell: string) {
  await h.db.run(
    `UPDATE replay_cells SET status = 'ok', score = 0.9, verdict = 'resolved', stopped_reason = 'the simulated user ended',
            seconds = 312.5, agent_cost_usd = 1.25, grade_cost_usd = 0.4, replay_cost_usd = 0.1, checks = $2,
            detail = $3, blobs = $4, started_at = now() - interval '6 minutes', finished_at = now()
      WHERE id = $1`,
    [
      cell,
      JSON.stringify(CHECKS),
      JSON.stringify({ runs: [{ message: 'add a parser', reply: 'Done.' }], grade: { rubric: 'implement', ok: true } }),
      JSON.stringify({ 'verifier/agent.patch': PATCH, transcript: TRANSCRIPT }),
    ],
  )
}

beforeAll(async () => {
  blobs = fakeBlobs({
    [PATCH]: 'diff --git a/a.py b/a.py\n-x = 1\n+x = 2\n',
    [TRANSCRIPT]: gzipSync(Buffer.from(JSON.stringify(DOC))),
    [UNNAMED]: 'another cell’s',
  })
  h = await createHarness({ blobs })
  owner = await signup(h.app, { email: 'owner@results.test', orgName: 'Results Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@results.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-results.test', orgName: 'Rival Results Co' })
  await setUp(owner)
  await setUp(rival)
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe("a task's results", () => {
  it('lists every cell that started on the task, newest first, with its score and costs', async () => {
    const { run, cells } = await ranOn(owner, 'tr-r1')
    await graded(cells[OPUS]!)
    const t = (await as(h.app, owner, { method: 'GET', url: '/api/tasks/tr-r1' })).json()
    expect(t.results).toEqual([
      expect.objectContaining({
        cellId: cells[OPUS],
        runId: run,
        model: OPUS,
        harness: 'claude-code',
        status: 'ok',
        score: 0.9,
        verdict: 'resolved',
        seconds: 312.5,
        costs: { agent: 1.25, grade: 0.4, replay: 0.1 },
      }),
    ])
    expect(t.results[0].runLabel).toMatch(/^Results · /)
  })
})

describe("a cell's result", () => {
  it('has its task, run, grade, checks and detail, and names its blobs without their digests', async () => {
    const { ds, run, cells } = await ranOn(owner, 'tr-r2')
    await graded(cells[OPUS]!)
    const res = await as(h.app, owner, { method: 'GET', url: `/api/replay-cells/${cells[OPUS]}` })
    expect(res.statusCode).toBe(200)
    const r = res.json()
    expect(r).toMatchObject({
      cellId: cells[OPUS],
      taskId: 'tr-r2',
      title: 'add a parser',
      taskType: 'coding:implement',
      complexity: 'routine',
      repo: 'acme/api',
      runId: run,
      datasetId: ds,
      datasetName: 'Results',
      model: OPUS,
      score: 0.9,
      stoppedReason: 'the simulated user ended',
      checks: CHECKS,
      detail: { grade: { rubric: 'implement', ok: true } },
      settings: { grader: OPUS, simulator: OPUS, environment: OPUS },
    })
    expect(r.blobs.sort()).toEqual(['transcript', 'verifier/agent.patch'])
    expect(JSON.stringify(r)).not.toContain(PATCH)
  })

  it('reads a blob its row names, by name', async () => {
    const { cells } = await ranOn(owner, 'tr-r3')
    await graded(cells[OPUS]!)
    const got = await as(h.app, owner, {
      method: 'GET',
      url: `/api/replay-cells/${cells[OPUS]}/blob?name=${encodeURIComponent('verifier/agent.patch')}`,
    })
    expect(got.statusCode).toBe(200)
    expect(got.json()).toMatchObject({ text: 'diff --git a/a.py b/a.py\n-x = 1\n+x = 2\n', truncated: false })
    const asked = blobs.asked.length
    const none = await as(h.app, owner, { method: 'GET', url: `/api/replay-cells/${cells[OPUS]}/blob?name=history` })
    expect(none.statusCode).toBe(404)
    expect(blobs.asked.length).toBe(asked)
  })

  it("serves the candidate's session as the viewer's transcript", async () => {
    const { cells } = await ranOn(owner, 'tr-r4')
    await graded(cells[OPUS]!)
    const got = await as(h.app, owner, { method: 'GET', url: `/api/replay-cells/${cells[OPUS]}/transcript` })
    expect(got.statusCode, got.body).toBe(200)
    const tx = got.json()
    expect(tx.turns.map((t: { role: string; text: string }) => [t.role, t.text])).toEqual([
      ['user', 'add a parser'],
      ['assistant', 'Adding it.'],
      ['assistant', 'Done.'],
    ])
    expect(tx.turns[1].tools[0]).toMatchObject({ name: 'Bash', command: 'ls' })
    const queued = await as(h.app, owner, { method: 'GET', url: `/api/replay-cells/${cells[SONNET]}/transcript` })
    expect(queued.statusCode).toBe(404)
  })
})

describe('who may', () => {
  it("a member reads nothing, and another organization's cell is a 404", async () => {
    const { cells } = await ranOn(owner, 'tr-r5')
    await graded(cells[OPUS]!)
    expect((await as(h.app, member, { method: 'GET', url: `/api/replay-cells/${cells[OPUS]}` })).statusCode).toBe(404)
    expect((await as(h.app, rival, { method: 'GET', url: `/api/replay-cells/${cells[OPUS]}` })).statusCode).toBe(404)
    const asked = blobs.asked.length
    expect(
      (await as(h.app, rival, { method: 'GET', url: `/api/replay-cells/${cells[OPUS]}/blob?name=transcript` }))
        .statusCode,
    ).toBe(404)
    expect(
      (await as(h.app, rival, { method: 'GET', url: `/api/replay-cells/${cells[OPUS]}/transcript` })).statusCode,
    ).toBe(404)
    expect(blobs.asked.length).toBe(asked)
  })
})
