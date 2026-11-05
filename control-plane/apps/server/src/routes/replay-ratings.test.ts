/**
 * What judging leaves for the Benchmarks pages (docs/task-replay.md §6, §11):
 * a dataset's latest ratings, routing evidence, each side's stats and each
 * task's latest scores; the datasets list's routing headline, the sides run
 * and the replay spend; a run's spend with its judging; a cell's comparisons.
 * The mining service writes all of it; here it is inserted directly.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { publishSnapshot } from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session

const OPUS = 'bedrock/claude-opus-5-5'
const HAIKU = 'bedrock/claude-haiku-5-5'
const side = (m: string) => `claude-code/${m}`

async function setUp(who: Session) {
  const credential = { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } }
  await publishSnapshot(h.db, {
    orgId: who.orgId,
    compiled: {
      providers: [{ id: 'bedrock', type: 'bedrock', credential, models: ['claude-opus-5-5', 'claude-haiku-5-5'] }],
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

/** A dataset of two tasks, one routine and one substantial, and a run of Opus and Haiku on both, graded and judged. */
async function judged(who: Session) {
  const { orgId } = who
  await h.db.run(
    `INSERT INTO datasets (org_id, id, name, created_by, size, status) VALUES ($1, 'ds_rated', 'Rated', $2, 2, 'done')`,
    [orgId, who.userId],
  )
  for (const [task, cx] of [
    ['tr-a', 'routine'],
    ['tr-b', 'substantial'],
  ]) {
    await h.db.run(
      `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo,
                             spec_version, sandbox, host, frozen_by)
       VALUES ($1, $2, $2, 1, 'h', 's1', 'coding:implement', $3, 'acme/api', 1, '{}', '{}', 'freeze v2')`,
      [orgId, task, JSON.stringify({ complexity: cx })],
    )
    await h.db.run(`INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, 'ds_rated', $2)`, [orgId, task])
  }
  const settings = { effort: null, parallel: 4, grader: OPUS, simulator: OPUS, environment: OPUS }
  await h.db.run(
    `INSERT INTO replay_runs (org_id, id, dataset_id, label, harness, models, settings, cells, created_by, status)
     VALUES ($1, 'run_rated', 'ds_rated', 'Rated · 1', 'claude-code', $2, $3, 4, $4, 'done')`,
    [orgId, [OPUS, HAIKU], JSON.stringify(settings), who.userId],
  )
  const cells: Array<[string, string, string, number, number, number]> = [
    ['c_a_opus', 'tr-a', OPUS, 1.0, 1.5, 300],
    ['c_a_haiku', 'tr-a', HAIKU, 0.9, 0.2, 100],
    ['c_b_opus', 'tr-b', OPUS, 0.8, 2.5, 500],
    ['c_b_haiku', 'tr-b', HAIKU, 0.4, 0.4, 200],
  ]
  for (const [id, task, model, score, cost, seconds] of cells) {
    await h.db.run(
      `INSERT INTO replay_cells (org_id, id, run_id, task_id, model, harness, status, score, verdict, agent_cost_usd,
                                 grade_cost_usd, replay_cost_usd, seconds, started_at, finished_at)
       VALUES ($1, $2, 'run_rated', $3, $4, 'claude-code', 'ok', $5, 'resolved', $6, 0.3, 0.1, $7, now(), now())`,
      [orgId, id, task, model, score, cost, seconds],
    )
  }
  await h.db.run(
    `INSERT INTO replay_comparisons (org_id, id, run_id, task_id, cell_a, cell_b, side_a, side_b, judge_model, judge_version,
                                     rubric, status, preference, criteria, analysis, cost_usd, finished_at)
     VALUES ($1, 'cmp_a', 'run_rated', 'tr-a', 'c_a_haiku', 'c_a_opus', $2, $3, $4, 'v1', 'implement', 'ok', 'B_slightly',
             $5, 'Opus also covered the error path.', 0.75, now())`,
    [orgId, side(HAIKU), side(OPUS), OPUS, JSON.stringify({ correctness: { preference: 'B', evidence: 'ran both' } })],
  )
  const rating = (elo: Record<string, number>) =>
    Object.fromEntries(
      Object.entries(elo).map(([s, e]) => [s, { elo: e, low: e - 40, high: e + 40, wins: 1, ties: 0, losses: 1 }]),
    )
  for (const [metric, scope, elo, at] of [
    ['combined', 'overall', { [side(OPUS)]: 1050, [side(HAIKU)]: 990 }, "now() - interval '1 day'"],
    ['combined', 'overall', { [side(OPUS)]: 1080, [side(HAIKU)]: 960 }, 'now()'],
    ['combined', 'complexity:routine', { [side(OPUS)]: 1010, [side(HAIKU)]: 1000 }, 'now()'],
  ] as const) {
    await h.db.run(
      `INSERT INTO replay_ratings (org_id, pool, metric, scope, ratings, comparisons, tasks, method, computed_at)
       VALUES ($1, 'dataset:ds_rated', $2, $3, $4, 2, 2, '{}', ${at})`,
      [orgId, metric, scope, JSON.stringify(rating(elo))],
    )
  }
  const quantiles = { '0.005': -30, '0.01': -25, '0.05': -20, '0.5': -5 }
  await h.db.run(
    `INSERT INTO replay_routing (org_id, pool, slice, baseline, candidate, tasks, gap, quantiles, parts, cost, method)
     VALUES ($1, 'dataset:ds_rated', '{}', $2, $3, 12, -5, $4, $5, $6, '{}')`,
    [
      orgId,
      side(OPUS),
      side(HAIKU),
      JSON.stringify(quantiles),
      JSON.stringify({
        pairwise: -10,
        per_cell: -3,
        judge: { wins: 2, ties: 6, losses: 4 },
        scores: { baseline: 0.9, candidate: 0.65 },
      }),
      JSON.stringify({ baseline: 2, candidate: 0.3, savings: 0.85 }),
    ],
  )
}

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@ratings.test', orgName: 'Ratings Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@ratings.test', role: 'member' })
  await setUp(owner)
  await judged(owner)
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe("a dataset's replay", () => {
  it('has the latest ratings per metric and scope, the routing evidence, and each side’s stats and scores', async () => {
    const d = (await as(h.app, owner, { method: 'GET', url: '/api/datasets/ds_rated' })).json()
    expect(d.replay.ratings.combined.overall[side(OPUS)].elo).toBe(1080)
    expect(d.replay.ratings.combined['complexity:routine'][side(HAIKU)]).toMatchObject({
      elo: 1000,
      low: 960,
      high: 1040,
    })
    expect(d.replay.routing).toEqual([
      expect.objectContaining({ slice: {}, baseline: side(OPUS), candidate: side(HAIKU), tasks: 12, gap: -5 }),
    ])
    const haiku = d.replay.stats.overall.find((s: { side: string }) => s.side === side(HAIKU))
    expect(haiku).toEqual({
      side: side(HAIKU),
      model: HAIKU,
      harness: 'claude-code',
      tasks: 2,
      meanScore: 0.65,
      costPerTask: 0.3,
      secondsPerTask: 150,
    })
    expect(
      d.replay.stats.byComplexity.routine.map((s: { side: string; meanScore: number }) => [s.side, s.meanScore]),
    ).toEqual([
      [side(OPUS), 1],
      [side(HAIKU), 0.9],
    ])
    expect(d.replay.scores['tr-b']).toEqual({
      [side(OPUS)]: { score: 0.8, cellId: 'c_b_opus' },
      [side(HAIKU)]: { score: 0.4, cellId: 'c_b_haiku' },
    })
    expect(d.runs[0].spentUsd).toBeCloseTo(1.5 + 0.2 + 2.5 + 0.4 + 4 * 0.4 + 0.75, 5)
  })
})

describe('the datasets list', () => {
  it('says the routing headline, the sides run, and what replays spent', async () => {
    const list = (await as(h.app, owner, { method: 'GET', url: '/api/datasets' })).json()
    const d = list.datasets.find((x: { id: string }) => x.id === 'ds_rated')
    expect(d.replay).toEqual({
      sides: [side(HAIKU), side(OPUS)],
      spentUsd: expect.closeTo(6.95, 5),
      headline: { kind: 'route', slice: {}, baseline: side(OPUS), candidate: side(HAIKU), savings: 0.85, rules: 1 },
    })
  })
})

describe("a cell's comparisons", () => {
  it('are each judge’s verdict seen from this cell’s side', async () => {
    const opus = (await as(h.app, owner, { method: 'GET', url: '/api/replay-cells/c_a_opus' })).json()
    expect(opus.comparisons).toEqual([
      {
        id: 'cmp_a',
        other: side(HAIKU),
        otherCellId: 'c_a_haiku',
        side: 'B',
        preference: 'slightly',
        criteria: { correctness: { preference: 'B', evidence: 'ran both' } },
        analysis: 'Opus also covered the error path.',
        judgeModel: OPUS,
      },
    ])
    const haiku = (await as(h.app, owner, { method: 'GET', url: '/api/replay-cells/c_a_haiku' })).json()
    expect(haiku.comparisons[0]).toMatchObject({ other: side(OPUS), side: 'A', preference: 'slightly_other' })
  })

  it('a member reads none of it', async () => {
    expect((await as(h.app, member, { method: 'GET', url: '/api/datasets/ds_rated' })).statusCode).toBe(404)
  })
})
