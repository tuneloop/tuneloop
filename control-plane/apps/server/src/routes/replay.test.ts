/**
 * Task replay's runs (docs/task-replay.md §4): started on a dataset from the
 * Benchmarks tab, run by the mining service.
 *
 * Starting a run queues a cell per task for each model picked, in the harness
 * picked, for the tasks that model has no cell for there; models missing the
 * same tasks share a run. Nothing runs here: the mining service claims the
 * cells. What it would write back is inserted directly.
 *
 * Owners and admins only, as datasets are; another organization's dataset or
 * run is a 404.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { publishSnapshot } from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session
let unset: Session

const OPUS = 'bedrock/claude-opus-5-5'
const SONNET = 'bedrock/claude-sonnet-5-5'
const HAIKU = 'bedrock/claude-haiku-5-5'

/** A published configuration serving these models on a credential of its own, and a sandbox setup. */
async function setUp(who: Session) {
  const credential = { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } }
  await publishSnapshot(h.db, {
    orgId: who.orgId,
    compiled: {
      providers: [
        {
          id: 'bedrock',
          type: 'bedrock',
          credential,
          models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
        },
      ],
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
      maxSandboxes: 6,
    },
  })
  if (res.statusCode !== 200) throw new Error(`setting up failed: ${res.statusCode} ${res.body}`)
}

let n = 0
/** A dataset holding these frozen tasks, as the mining service leaves it. */
async function datasetWith(who: Session, tasks: string[], name = `Dataset ${++n}`): Promise<string> {
  const id = `ds_replay_${++n}`
  await h.db.run(
    `INSERT INTO datasets (org_id, id, name, created_by, size, status) VALUES ($1, $2, $3, $4, $5, 'done')`,
    [who.orgId, id, name, who.userId, Math.max(tasks.length, 1)],
  )
  for (const task of tasks) {
    await h.db.run(
      `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo,
                             spec_version, sandbox, host, frozen_by)
       VALUES ($1, $2, $2, 1, 'h', 's1', 'coding:implement', '{"complexity": "routine"}', 'acme/api', 1, '{}', '{}', 'freeze v1')
       ON CONFLICT DO NOTHING`,
      [who.orgId, task],
    )
    await h.db.run(`INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, $2, $3)`, [who.orgId, id, task])
  }
  return id
}

function start(who: Session, dataset: string, payload: Record<string, unknown>) {
  return as(h.app, who, { method: 'POST', url: `/api/datasets/${dataset}/runs`, payload })
}

const detail = async (who: Session, dataset: string) =>
  (await as(h.app, who, { method: 'GET', url: `/api/datasets/${dataset}` })).json()

const cellsOf = (run: string) =>
  h.db.all<{ task_id: string; model: string; harness: string; status: string }>(
    `SELECT task_id, model, harness, status FROM replay_cells WHERE run_id = $1 ORDER BY task_id, model`,
    [run],
  )

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@replay.test', orgName: 'Replay Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@replay.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@replay.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-replay.test', orgName: 'Rival Replay Co' })
  unset = await signup(h.app, { email: 'owner@unset-replay.test', orgName: 'Unset Replay Co' })
  await setUp(owner)
  await setUp(rival)
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('starting a run', () => {
  it('queues a cell per task for each model, in the harness picked, and the dataset shows it', async () => {
    const ds = await datasetWith(owner, ['tr-s1', 'tr-s2'], 'Plan study')
    const res = await start(owner, ds, { harness: 'claude-code', models: [OPUS, SONNET] })
    expect(res.statusCode).toBe(201)
    const { runs } = res.json()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ tasks: 2, models: [OPUS, SONNET] })
    expect(await cellsOf(runs[0].id)).toEqual([
      { task_id: 'tr-s1', model: OPUS, harness: 'claude-code', status: 'queued' },
      { task_id: 'tr-s1', model: SONNET, harness: 'claude-code', status: 'queued' },
      { task_id: 'tr-s2', model: OPUS, harness: 'claude-code', status: 'queued' },
      { task_id: 'tr-s2', model: SONNET, harness: 'claude-code', status: 'queued' },
    ])

    const d = await detail(owner, ds)
    expect(d.runs).toHaveLength(1)
    expect(d.runs[0]).toMatchObject({
      id: runs[0].id,
      status: 'queued',
      harness: 'claude-code',
      models: [OPUS, SONNET],
      cells: 4,
      done: 0,
      failed: 0,
      spentUsd: 0,
      createdBy: { id: owner.userId },
    })
    expect(d.runs[0].label).toMatch(/^Plan study · \d{4}-\d{2}-\d{2}$/)
    expect(d.runs[0].settings).toMatchObject({
      effort: null,
      parallel: 6,
      grader: OPUS,
      simulator: OPUS,
      environment: OPUS,
    })
    const s1 = d.tasks.find((t: { id: string }) => t.id === 'tr-s1')
    expect(s1.taken).toEqual(
      expect.arrayContaining([
        { model: OPUS, harness: 'claude-code' },
        { model: SONNET, harness: 'claude-code' },
      ]),
    )
  })

  it('takes the settings given: effort, parallel cells, the support models and a label', async () => {
    const ds = await datasetWith(owner, ['tr-set'])
    const res = await start(owner, ds, {
      harness: 'codex',
      models: [HAIKU],
      effort: 'high',
      parallel: 2,
      support: { grader: SONNET, simulator: HAIKU, environment: SONNET },
      label: 'Haiku on Codex',
    })
    expect(res.statusCode).toBe(201)
    const [run] = (await detail(owner, ds)).runs
    expect(run).toMatchObject({
      label: 'Haiku on Codex',
      harness: 'codex',
      settings: { effort: 'high', parallel: 2, grader: SONNET, simulator: HAIKU, environment: SONNET },
    })
  })

  it('gives a model only the tasks it has no cell for in that harness, in any run', async () => {
    const ds = await datasetWith(owner, ['tr-m1', 'tr-m2', 'tr-m3'])
    const first = (await start(owner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    // tr-m1 ran; tr-m2 failed; tr-m3 is still queued.
    await h.db.run(`UPDATE replay_cells SET status = 'ok', score = 0.8 WHERE run_id = $1 AND task_id = 'tr-m1'`, [
      first.id,
    ])
    await h.db.run(
      `UPDATE replay_cells SET status = 'error', error = 'sandbox died' WHERE run_id = $1 AND task_id = 'tr-m2'`,
      [first.id],
    )

    const again = await start(owner, ds, { harness: 'claude-code', models: [OPUS] })
    expect(again.statusCode).toBe(201)
    expect(again.json().runs).toEqual([expect.objectContaining({ tasks: 1, models: [OPUS] })])
    expect((await cellsOf(again.json().runs[0].id)).map((c) => c.task_id)).toEqual(['tr-m2'])

    // Another harness is another cell.
    const other = await start(owner, ds, { harness: 'opencode', models: [OPUS] })
    expect(other.json().runs).toEqual([expect.objectContaining({ tasks: 3 })])
  })

  it('counts a cell another dataset ran on the same task', async () => {
    const one = await datasetWith(owner, ['tr-shared', 'tr-only-one'])
    const two = await datasetWith(owner, ['tr-shared', 'tr-only-two'])
    await start(owner, one, { harness: 'claude-code', models: [OPUS] })
    const res = await start(owner, two, { harness: 'claude-code', models: [OPUS] })
    expect((await cellsOf(res.json().runs[0].id)).map((c) => c.task_id)).toEqual(['tr-only-two'])
  })

  it('puts models that miss the same tasks in one run, and the others in runs of their own', async () => {
    const ds = await datasetWith(owner, ['tr-g1', 'tr-g2'])
    await start(owner, ds, { harness: 'claude-code', models: [HAIKU] })
    await h.db.run(`UPDATE replay_cells SET status = 'ok' WHERE org_id = $1 AND task_id = 'tr-g1' AND model = $2`, [
      owner.orgId,
      HAIKU,
    ])
    await h.db.run(`DELETE FROM replay_cells WHERE org_id = $1 AND task_id = 'tr-g2' AND model = $2`, [
      owner.orgId,
      HAIKU,
    ])
    const res = await start(owner, ds, { harness: 'claude-code', models: [OPUS, SONNET, HAIKU] })
    expect(res.statusCode).toBe(201)
    const runs = res.json().runs
    expect(runs).toHaveLength(2)
    expect(runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tasks: 2, models: [OPUS, SONNET] }),
        expect.objectContaining({ tasks: 1, models: [HAIKU] }),
      ]),
    )
  })

  it('runs every task again when forced', async () => {
    const ds = await datasetWith(owner, ['tr-f1', 'tr-f2'])
    await start(owner, ds, { harness: 'claude-code', models: [SONNET] })
    expect((await start(owner, ds, { harness: 'claude-code', models: [SONNET] })).statusCode).toBe(400)
    const forced = await start(owner, ds, { harness: 'claude-code', models: [SONNET], force: true })
    expect(forced.statusCode).toBe(201)
    expect(forced.json().runs).toEqual([expect.objectContaining({ tasks: 2 })])
  })

  it('says so when every model picked already has every task', async () => {
    const ds = await datasetWith(owner, ['tr-full'])
    await start(owner, ds, { harness: 'pi', models: [OPUS] })
    const res = await start(owner, ds, { harness: 'pi', models: [OPUS] })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/already/)
  })

  it('refuses a model, or a support model, the published configuration does not serve, and a harness there is none of', async () => {
    const ds = await datasetWith(owner, ['tr-bad'])
    expect((await start(owner, ds, { harness: 'claude-code', models: ['openai/gpt-6-luna'] })).statusCode).toBe(400)
    expect(
      (await start(owner, ds, { harness: 'claude-code', models: [OPUS], support: { grader: 'openai/gpt-6-luna' } }))
        .statusCode,
    ).toBe(400)
    expect((await start(owner, ds, { harness: 'aider', models: [OPUS] })).statusCode).toBe(400)
    expect((await start(owner, ds, { harness: 'claude-code', models: [] })).statusCode).toBe(400)
    expect((await start(owner, ds, { harness: 'claude-code', models: [OPUS], effort: 'max' })).statusCode).toBe(400)
    expect(
      Number((await h.db.get<{ n: string }>(`SELECT count(*) AS n FROM replay_runs WHERE dataset_id = $1`, [ds]))!.n),
    ).toBe(0)
  })

  it('needs frozen tasks, and the sandbox setup', async () => {
    const empty = await datasetWith(owner, [])
    const res = await start(owner, empty, { harness: 'claude-code', models: [OPUS] })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/frozen/)

    const theirs = await datasetWith(unset, ['tr-unset'])
    const unready = await start(unset, theirs, { harness: 'claude-code', models: [OPUS] })
    expect(unready.statusCode).toBe(409)
    expect(unready.json().error).toMatch(/sandbox/i)
  })
})

describe('what a run can be started with', () => {
  it('offers the harnesses, the published models, and the setup’s defaults', async () => {
    const ds = await datasetWith(owner, ['tr-opt'])
    const res = await as(h.app, owner, { method: 'GET', url: `/api/datasets/${ds}/run-options` })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      harnesses: ['claude-code', 'codex', 'opencode', 'pi'],
      models: [HAIKU, OPUS, SONNET],
      defaults: { harness: 'claude-code', parallel: 6, support: { grader: OPUS, simulator: OPUS, environment: OPUS } },
      unready: null,
    })
  })

  it('estimates from what the organization’s cells and comparisons cost so far', async () => {
    const planner = await signup(h.app, { email: 'owner@plan-replay.test', orgName: 'Plan Replay Co' })
    await setUp(planner)
    const ds = await datasetWith(planner, ['tr-p1', 'tr-p2', 'tr-p3'])
    const run = (await start(planner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    await h.db.run(
      `UPDATE replay_cells SET status = 'ok', score = 0.5, grade_cost_usd = 0.2, replay_cost_usd = 0.4,
              agent_cost_usd = CASE task_id WHEN 'tr-p1' THEN 1 ELSE 3 END
        WHERE run_id = $1 AND task_id <> 'tr-p3'`,
      [run.id],
    )
    await h.db.run(
      `UPDATE replay_cells SET status = 'error', agent_cost_usd = 50 WHERE run_id = $1 AND task_id = 'tr-p3'`,
      [run.id],
    )
    await h.db.run(
      `INSERT INTO replay_comparisons (org_id, id, run_id, task_id, cell_a, cell_b, side_a, side_b, judge_model,
                                       judge_version, status, cost_usd)
       VALUES ($1, 'cmp_plan', $2, 'tr-p1', 'x', 'y', 'a', 'b', $3, 'v1', 'ok', 0.1)`,
      [planner.orgId, run.id, OPUS],
    )
    const res = await as(h.app, planner, { method: 'GET', url: `/api/datasets/${ds}/run-options` })
    expect(res.json().planning).toEqual({
      agentCost: { [`claude-code/${OPUS}`]: { 'coding:implement': 2, '': 2 } },
      gradeCost: 0.2,
      replayCost: 0.4,
      judgeCost: 0.1,
    })
    const fresh = await as(h.app, unset, {
      method: 'GET',
      url: `/api/datasets/${await datasetWith(unset, ['tr-p9'])}/run-options`,
    })
    expect(fresh.json().planning).toEqual({ agentCost: {}, gradeCost: null, replayCost: null, judgeCost: null })
  })

  it('says what is missing before one can start', async () => {
    const ds = await datasetWith(unset, ['tr-opt-unset'])
    const res = await as(h.app, unset, { method: 'GET', url: `/api/datasets/${ds}/run-options` })
    expect(res.statusCode).toBe(200)
    expect(res.json().unready).toMatch(/sandbox/i)
  })
})

describe('cancelling and resuming', () => {
  it('cancels a live run and its queued cells, and leaves a cell that ran', async () => {
    const ds = await datasetWith(owner, ['tr-c1', 'tr-c2'])
    const run = (await start(owner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    await h.db.run(`UPDATE replay_runs SET status = 'running', started_at = now() WHERE id = $1`, [run.id])
    await h.db.run(`UPDATE replay_cells SET status = 'ok', score = 0.5 WHERE run_id = $1 AND task_id = 'tr-c1'`, [
      run.id,
    ])

    const res = await as(h.app, owner, { method: 'POST', url: `/api/replay-runs/${run.id}/cancel` })
    expect(res.statusCode).toBe(200)
    expect(res.json().run).toMatchObject({ status: 'cancelled' })
    expect((await cellsOf(run.id)).map((c) => [c.task_id, c.status])).toEqual([
      ['tr-c1', 'ok'],
      ['tr-c2', 'cancelled'],
    ])
    expect((await as(h.app, owner, { method: 'POST', url: `/api/replay-runs/${run.id}/cancel` })).statusCode).toBe(409)
  })

  it('resumes a run that ended short: its cells that did not finish, and those left ungraded, go back in the queue', async () => {
    const ds = await datasetWith(owner, ['tr-r1', 'tr-r2', 'tr-r3', 'tr-r4'])
    const run = (await start(owner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    await h.db.run(`UPDATE replay_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [run.id])
    await h.db.run(`UPDATE replay_cells SET status = 'ok', score = 0.9 WHERE run_id = $1 AND task_id = 'tr-r1'`, [
      run.id,
    ])
    await h.db.run(`UPDATE replay_cells SET status = 'ok', score = NULL WHERE run_id = $1 AND task_id = 'tr-r2'`, [
      run.id,
    ])
    await h.db.run(
      `UPDATE replay_cells SET status = 'error', error = 'timed out', attempts = 2 WHERE run_id = $1 AND task_id = 'tr-r3'`,
      [run.id],
    )
    await h.db.run(`UPDATE replay_cells SET status = 'cancelled' WHERE run_id = $1 AND task_id = 'tr-r4'`, [run.id])

    const res = await as(h.app, admin, { method: 'POST', url: `/api/replay-runs/${run.id}/resume` })
    expect(res.statusCode).toBe(200)
    expect(res.json().run).toMatchObject({ status: 'queued' })
    expect((await cellsOf(run.id)).map((c) => [c.task_id, c.status])).toEqual([
      ['tr-r1', 'ok'],
      ['tr-r2', 'queued'],
      ['tr-r3', 'queued'],
      ['tr-r4', 'queued'],
    ])
    const r3 = await h.db.get<{ error: string | null; attempts: number }>(
      `SELECT error, attempts FROM replay_cells WHERE run_id = $1 AND task_id = 'tr-r3'`,
      [run.id],
    )
    expect(r3).toEqual({ error: null, attempts: 0 })
  })

  /** A run whose cells are all graded, judging these comparisons: [id, status]. */
  async function judgingWith(tasks: string[], comparisons: Array<[string, string]>) {
    const ds = await datasetWith(owner, tasks)
    const run = (await start(owner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    await h.db.run(`UPDATE replay_runs SET status = 'judging', started_at = now() WHERE id = $1`, [run.id])
    await h.db.run(`UPDATE replay_cells SET status = 'ok', score = 0.5 WHERE run_id = $1`, [run.id])
    for (const [id, status] of comparisons)
      await h.db.run(
        `INSERT INTO replay_comparisons (org_id, id, run_id, task_id, cell_a, cell_b, side_a, side_b, judge_model,
                                         judge_version, status, attempts, claimed_at, error)
         VALUES ($1, $2, $3, $4, $2 || '-a', $2 || '-b', 'a', 'b', $5, 'v1', $6, $7, $8, $9)`,
        [
          owner.orgId,
          id,
          run.id,
          tasks[0],
          OPUS,
          status,
          status === 'queued' ? 0 : 1,
          status === 'running' ? new Date() : null,
          status === 'error' ? 'the judge gave no answer' : null,
        ],
      )
    return run.id as string
  }
  const comparisonsOf = (run: string) =>
    h.db.all<{ id: string; status: string }>(
      `SELECT id, status FROM replay_comparisons WHERE run_id = $1 ORDER BY id`,
      [run],
    )

  it('cancels a run while it judges: its comparisons not yet started too, and leaves one judging to finish', async () => {
    const run = await judgingWith(
      ['tr-j1'],
      [
        ['cmp_j1', 'ok'],
        ['cmp_j2', 'running'],
        ['cmp_j3', 'queued'],
      ],
    )
    const res = await as(h.app, owner, { method: 'POST', url: `/api/replay-runs/${run}/cancel` })
    expect(res.statusCode).toBe(200)
    expect(res.json().run).toMatchObject({ status: 'cancelled', unjudged: 1 })
    expect(await comparisonsOf(run)).toEqual([
      { id: 'cmp_j1', status: 'ok' },
      { id: 'cmp_j2', status: 'running' },
      { id: 'cmp_j3', status: 'cancelled' },
    ])
  })

  it('resumes a run cancelled while it judged: with its cells all graded, it judges what it did not finish', async () => {
    const run = await judgingWith(
      ['tr-j2'],
      [
        ['cmp_k1', 'ok'],
        ['cmp_k2', 'error'],
        ['cmp_k3', 'cancelled'],
      ],
    )
    await h.db.run(`UPDATE replay_runs SET status = 'cancelled', finished_at = now(), rated_at = now() WHERE id = $1`, [
      run,
    ])
    const res = await as(h.app, owner, { method: 'POST', url: `/api/replay-runs/${run}/resume` })
    expect(res.statusCode).toBe(200)
    expect(res.json().run).toMatchObject({ status: 'judging' })
    expect(await comparisonsOf(run)).toEqual([
      { id: 'cmp_k1', status: 'ok' },
      { id: 'cmp_k2', status: 'queued' },
      { id: 'cmp_k3', status: 'queued' },
    ])
    const after = await h.db.get<{
      rated_at: Date | null
      finished_at: Date | null
      attempts: number
      error: string | null
    }>(
      `SELECT r.rated_at, r.finished_at, c.attempts, c.error FROM replay_runs r
         JOIN replay_comparisons c ON c.run_id = r.id WHERE r.id = $1 AND c.id = 'cmp_k2'`,
      [run],
    )
    expect(after).toEqual({ rated_at: null, finished_at: null, attempts: 0, error: null })
  })

  it('refuses to resume a live run, or one with nothing left to run', async () => {
    const ds = await datasetWith(owner, ['tr-x1'])
    const run = (await start(owner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    expect((await as(h.app, owner, { method: 'POST', url: `/api/replay-runs/${run.id}/resume` })).statusCode).toBe(409)
    await h.db.run(`UPDATE replay_runs SET status = 'done', finished_at = now() WHERE id = $1`, [run.id])
    await h.db.run(`UPDATE replay_cells SET status = 'ok', score = 1 WHERE run_id = $1`, [run.id])
    expect((await as(h.app, owner, { method: 'POST', url: `/api/replay-runs/${run.id}/resume` })).statusCode).toBe(409)
  })
})

describe('who may', () => {
  it('a member starts, cancels and resumes nothing', async () => {
    const ds = await datasetWith(owner, ['tr-w1'])
    expect((await start(member, ds, { harness: 'claude-code', models: [OPUS] })).statusCode).toBe(403)
    expect((await as(h.app, member, { method: 'GET', url: `/api/datasets/${ds}/run-options` })).statusCode).toBe(403)
    const run = (await start(owner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    expect((await as(h.app, member, { method: 'POST', url: `/api/replay-runs/${run.id}/cancel` })).statusCode).toBe(403)
    expect((await as(h.app, member, { method: 'POST', url: `/api/replay-runs/${run.id}/resume` })).statusCode).toBe(403)
  })

  it("another organization's dataset and runs are a 404, and are left as they were", async () => {
    const ds = await datasetWith(owner, ['tr-w2'])
    expect((await start(rival, ds, { harness: 'claude-code', models: [OPUS] })).statusCode).toBe(404)
    expect((await as(h.app, rival, { method: 'GET', url: `/api/datasets/${ds}/run-options` })).statusCode).toBe(404)
    const run = (await start(owner, ds, { harness: 'claude-code', models: [OPUS] })).json().runs[0]
    expect((await as(h.app, rival, { method: 'POST', url: `/api/replay-runs/${run.id}/cancel` })).statusCode).toBe(404)
    expect((await cellsOf(run.id)).map((c) => c.status)).toEqual(['queued'])
    expect((await as(h.app, owner, { method: 'POST', url: '/api/replay-runs/run_nonesuch/cancel' })).statusCode).toBe(
      404,
    )
  })
})
