/**
 * The Benchmarks tab's datasets: created here, mined by the mining service.
 *
 * Owners and admins create and read them; a member does neither, and another
 * organization's dataset is a 404. What mining wrote is inserted directly, as
 * the worker writes it, and read back through the routes.
 *
 * A dataset can be created only once the organization's GitHub App is
 * installed and its sandboxes are set up (docs/session-analytics.md, E5
 * "Setup"): mining reads repo history through the one and replays tasks in
 * the other. The App is inserted directly, as GitHub's flow would leave it;
 * the sandbox is chosen through its route.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { publishSnapshot, replaceSignals } from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session
let gated: Session

/** The organization's GitHub App, as the manifest flow leaves it; installed or not yet. */
async function connectGithub(orgId: string, installed: boolean) {
  const seal = (plain: string) => JSON.stringify(h.configKey.seal(plain, orgId))
  await h.db.run(
    `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type,
                             private_key, client_secret, installation_id, installed_at, created_by)
     VALUES ($1, 123, 'tuneloop-acme', 'Iv23liFake', 'acme', 'Organization', $2, $3, $4, $5, 'u_test')
     ON CONFLICT (org_id) DO UPDATE SET installation_id = excluded.installation_id, installed_at = excluded.installed_at`,
    [orgId, seal('pem'), seal('client-secret'), installed ? 9001 : null, installed ? new Date() : null],
  )
}

/** Choose Modal, the one provider every deployment offers, and a mining
 * model its published configuration serves. */
async function chooseSandbox(who: Session) {
  const credential = { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } }
  await publishSnapshot(h.db, {
    orgId: who.orgId,
    compiled: { providers: [{ id: 'bedrock', type: 'bedrock', credential, models: ['claude-opus-5-5'] }] },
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
      miningModel: 'bedrock/claude-opus-5-5',
    },
  })
  if (res.statusCode !== 200) throw new Error(`choosing a sandbox failed: ${res.statusCode} ${res.body}`)
}

/** The mining service's task key: the span and the type, hashed (`db.task_key`). */
function taskKeyOf(session: string, first: string, last: string, type: string, agent = 'main') {
  return createHash('sha256').update([session, agent, first, last, type].join('|')).digest('hex').slice(0, 24)
}

/**
 * A task snapshot's key as the snapshot claim gives it (`db.snapshot_key`): the
 * span and type, the provider and Modal token (`chooseSandbox`'s), and the
 * planner's version, which migration 039 seeds `tr_mining_versions` with.
 */
function snapshotKey(session: string, first: string, last: string, type: string, provider = 'modal', version = 2) {
  const token = provider === 'modal' ? 'ak-test' : ''
  return createHash('sha256')
    .update([session, 'main', first, last, type, provider, token, String(version)].join('|'))
    .digest('hex')
    .slice(0, 24)
}

function create(who: Session, payload: Record<string, unknown>) {
  return as(h.app, who, { method: 'POST', url: '/api/datasets', payload })
}

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@datasets.test', orgName: 'Datasets Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@datasets.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@datasets.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-datasets.test', orgName: 'Rival Datasets Co' })
  gated = await signup(h.app, { email: 'owner@gated-datasets.test', orgName: 'Gated Datasets Co' })
  await connectGithub(owner.orgId, true)
  await chooseSandbox(owner)
}, 120_000)

afterAll(async () => {
  await h?.close()
})

const DAY = 86_400_000
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString()

describe('creating a dataset', () => {
  it('queues it for mining, with the range its sessions started in', async () => {
    const since = daysAgo(30)
    const until = daysAgo(2)
    const res = await create(owner, { name: 'Explore vs implement', size: 30, since, until })
    expect(res.statusCode).toBe(201)
    const { dataset } = res.json()
    expect(dataset).toMatchObject({
      name: 'Explore vs implement',
      size: 30,
      status: 'queued',
      since,
      until,
      filters: null,
      round: 1,
      shortReason: null,
      reused: 0,
      sessions: 0,
      candidates: 0,
      createdBy: { id: owner.userId, email: 'owner@datasets.test' },
    })
    const row = await h.db.get<{ org_id: string }>(`SELECT org_id FROM datasets WHERE id = $1`, [dataset.id])
    expect(row?.org_id).toBe(owner.orgId)
  })

  it('takes all time when it names no range, and an open end when it names no until', async () => {
    let res = await create(admin, { name: 'Everything', size: 60 })
    expect(res.statusCode).toBe(201)
    expect(res.json().dataset).toMatchObject({ since: null, until: null })
    res = await create(admin, { name: 'Lately', size: 60, since: daysAgo(7) })
    expect(res.json().dataset).toMatchObject({ until: null })
  })

  it('refuses a size of nothing, no name, and a range that ends before it starts', async () => {
    expect((await create(owner, { name: 'x', size: 0 })).statusCode).toBe(400)
    expect((await create(owner, { name: '', size: 30 })).statusCode).toBe(400)
    expect((await create(owner, { name: 'x', size: 30, since: daysAgo(1), until: daysAgo(3) })).statusCode).toBe(400)
  })
})

/**
 * A published configuration that serves the mining model `chooseSandbox`
 * picked, with these signals; `signals` absent publishes none, which the
 * gateway's compiler leaves out when they are its seed.
 */
async function publishSignals(who: Session, signals?: unknown[]) {
  const credential = { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } }
  await publishSnapshot(h.db, {
    orgId: who.orgId,
    compiled: {
      providers: [{ id: 'bedrock', type: 'bedrock', credential, models: ['claude-opus-5-5'] }],
      ...(signals ? { signals } : {}),
    },
    publishedBy: who.userId,
    label: null,
  })
}

const SIGNALS = [
  {
    name: 'task_type',
    method: 'llm',
    description: '',
    values: [{ name: 'coding:plan' }, { name: 'coding:implement' }, { name: 'coding:debug' }],
  },
  { name: 'complexity', method: 'llm', description: '', values: [{ name: 'routine' }, { name: 'substantial' }] },
  { name: 'repo', method: 'header', description: '' },
]

/** A session as the rebuild leaves it, started `days` ago, its document written. */
async function session(orgId: string, id: string, days: number) {
  await h.db.run(
    `INSERT INTO sessions (org_id, session_id, source, first_request_at, last_request_at, started_at)
     VALUES ($1, $2, 'claude-code', now() - make_interval(days => $3), now() - make_interval(days => $3),
             now() - make_interval(days => $3))`,
    [orgId, id, days],
  )
  await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, '\\x1f8b'::bytea)`, [orgId, id])
}

/**
 * A task frozen from `sessionId`, with these labels, under the snapshot and
 * verify versions migration 039 seeds `tr_mining_versions` with: one mining
 * would make now, so a dataset may reuse it (migration 046).
 */
function frozenTask(orgId: string, id: string, sessionId: string, labels: Record<string, string>) {
  return h.db.run(
    `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo,
                           spec_version, sandbox, host, frozen_by, snapshot_version, verify_version)
     VALUES ($1, $2, $3, 1, 'h', $4, $5, $6, 'acme/api', 1, $7, '{}', 'freeze v1', 2, 1)`,
    [
      orgId,
      id,
      `key-${id}`,
      sessionId,
      labels.task_type,
      JSON.stringify(labels),
      JSON.stringify({ input: `${id}: make the plan\nand more` }),
    ],
  )
}

describe('filtering by signals', () => {
  beforeAll(async () => {
    await publishSignals(owner, SIGNALS)
  })

  it('keeps filters on published signals: declared values, and header values typed in full', async () => {
    const filters = { task_type: ['coding:plan', 'coding:debug'], repo: ['acme/api'] }
    const res = await create(owner, { name: 'Plans', size: 10, filters })
    expect(res.statusCode).toBe(201)
    expect(res.json().dataset.filters).toEqual(filters)
  })

  it('trims a typed header value, as the gateway trims the header', async () => {
    const res = await create(owner, { name: 'Trimmed', size: 10, filters: { repo: ['  acme/api '] } })
    expect(res.json().dataset.filters).toEqual({ repo: ['acme/api'] })
  })

  it('refuses a signal not published, a value not declared, no values, and a header value never recorded', async () => {
    for (const filters of [
      { team: ['core'] },
      { task_type: ['coding:review'] },
      { task_type: [] },
      { repo: ['x'.repeat(201)] },
      { repo: ['acme/é'] },
      { repo: ['   '] },
    ]) {
      const res = await create(owner, { name: 'Refused', size: 10, filters })
      expect(res.statusCode, JSON.stringify(filters)).toBe(400)
    }
  })
})

describe('reusing frozen tasks', () => {
  beforeAll(async () => {
    await session(owner.orgId, 's_new', 1)
    await session(owner.orgId, 's_old', 40)
    await session(rival.orgId, 's_rival', 1)
    await frozenTask(owner.orgId, 'tr-plan', 's_new', { task_type: 'coding:plan', complexity: 'routine' })
    await frozenTask(owner.orgId, 'tr-impl', 's_new', { task_type: 'coding:implement', complexity: 'routine' })
    await frozenTask(owner.orgId, 'tr-old', 's_old', { task_type: 'coding:plan', complexity: 'routine' })
    await frozenTask(rival.orgId, 'tr-rival', 's_rival', { task_type: 'coding:plan', complexity: 'routine' })
  })

  const pool = (who: Session, query = '') => as(h.app, who, { method: 'GET', url: `/api/datasets/pool${query}` })
  const datasetsOf = async (orgId: string) =>
    Number((await h.db.get<{ n: string }>(`SELECT count(*) AS n FROM datasets WHERE org_id = $1`, [orgId]))!.n)

  it("lists the frozen tasks whose sessions started in the range, and no other organization's", async () => {
    const res = await pool(owner, `?since=${encodeURIComponent(daysAgo(30))}`)
    expect(res.statusCode).toBe(200)
    const { tasks } = res.json()
    expect(tasks.map((t: { id: string }) => t.id).sort()).toEqual(['tr-impl', 'tr-plan'])
    expect(tasks.find((t: { id: string }) => t.id === 'tr-plan')).toMatchObject({
      title: 'tr-plan: make the plan',
      taskType: 'coding:plan',
      labels: { task_type: 'coding:plan', complexity: 'routine' },
      repo: 'acme/api',
      sessionId: 's_new',
    })
    expect(
      (await pool(owner))
        .json()
        .tasks.map((t: { id: string }) => t.id)
        .sort(),
    ).toEqual(['tr-impl', 'tr-old', 'tr-plan'])
  })

  it('lists the published signals, each llm one with its declared values', async () => {
    const { signals } = (await pool(owner)).json()
    expect(signals).toEqual([
      { name: 'task_type', method: 'llm', values: ['coding:plan', 'coding:implement', 'coding:debug'] },
      { name: 'complexity', method: 'llm', values: ['routine', 'substantial'] },
      { name: 'repo', method: 'header', values: [] },
    ])
  })

  it('leaves out a synthetic session and the tasks frozen from it', async () => {
    await session(owner.orgId, 's_replay', 1)
    await h.db.run(`UPDATE sessions SET synthetic = 'replay' WHERE org_id = $1 AND session_id = 's_replay'`, [
      owner.orgId,
    ])
    await frozenTask(owner.orgId, 'tr-replay', 's_replay', { task_type: 'coding:plan', complexity: 'routine' })
    const body = (await pool(owner, `?since=${encodeURIComponent(daysAgo(30))}`)).json()
    expect(body.tasks.map((t: { id: string }) => t.id)).not.toContain('tr-replay')
    expect(body.unmined).toBe(1)
    const res = await create(owner, { name: 'Replayed', size: 5, tasks: ['tr-replay'] })
    expect(res.statusCode).toBe(400)
  })

  it('says how many sessions in the range no dataset has picked yet', async () => {
    expect((await pool(owner, `?since=${encodeURIComponent(daysAgo(30))}`)).json().unmined).toBe(1)
    expect((await pool(owner)).json().unmined).toBe(2)
  })

  it('is for owners and admins, as datasets are', async () => {
    expect((await pool(member)).statusCode).toBe(403)
  })

  it('holds the reused tasks it was sent, and mines the rest', async () => {
    const res = await create(owner, {
      name: 'Plans, reused',
      size: 5,
      since: daysAgo(30),
      filters: { task_type: ['coding:plan'] },
      tasks: ['tr-plan'],
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().dataset).toMatchObject({ status: 'queued', tasks: 1, reused: 1 })
    const row = await h.db.get<{ round_started_with: number }>(
      `SELECT round_started_with FROM datasets WHERE id = $1`,
      [res.json().dataset.id],
    )
    expect(row?.round_started_with).toBe(1)
  })

  it('is done at once when the reused tasks fill it, needing neither GitHub nor sandboxes', async () => {
    const pooled = await signup(h.app, { email: 'owner@pooled-datasets.test', orgName: 'Pooled Datasets Co' })
    await session(pooled.orgId, 's_pooled', 1)
    await frozenTask(pooled.orgId, 'tr-pooled', 's_pooled', { task_type: 'coding:plan', complexity: 'routine' })
    const res = await create(pooled, { name: 'From the pool', size: 1, tasks: ['tr-pooled'] })
    expect(res.statusCode).toBe(201)
    expect(res.json().dataset).toMatchObject({ status: 'done', tasks: 1, reused: 1 })
    expect((await create(pooled, { name: 'Mined', size: 2, tasks: ['tr-pooled'] })).statusCode).toBe(409)
  })

  it("refuses a task its filters or range don't take, or another organization's, and creates nothing", async () => {
    const before = await datasetsOf(owner.orgId)
    const plans = { name: 'Refused', size: 5, since: daysAgo(30), filters: { task_type: ['coding:plan'] } }
    for (const tasks of [['tr-impl'], ['tr-old'], ['tr-rival'], ['tr-nothing']]) {
      const res = await create(owner, { ...plans, tasks })
      expect(res.statusCode, tasks[0]).toBe(400)
    }
    expect((await create(owner, { name: 'Too many', size: 1, tasks: ['tr-plan', 'tr-impl'] })).statusCode).toBe(400)
    expect(await datasetsOf(owner.orgId)).toBe(before)
  })
})

describe("an organization's signals when its published configuration names none", () => {
  it('are its own signal rows, the seed it published', async () => {
    await replaceSignals(h.db, rival.orgId, [
      { name: 'task_type', method: 'llm', description: '', values: [{ value: 'coding:plan', description: '' }] },
    ])
    await publishSignals(rival)
    const { signals } = (await as(h.app, rival, { method: 'GET', url: '/api/datasets/pool' })).json()
    expect(signals).toEqual([{ name: 'task_type', method: 'llm', values: ['coding:plan'] }])
  })
})

describe('what a dataset needs first', () => {
  beforeEach(async () => {
    await h.db.run(`DELETE FROM org_github WHERE org_id = $1`, [gated.orgId])
    await h.db.run(`DELETE FROM org_sandbox WHERE org_id = $1`, [gated.orgId])
  })

  const datasetsOf = async (orgId: string) =>
    Number((await h.db.get<{ n: string }>(`SELECT count(*) AS n FROM datasets WHERE org_id = $1`, [orgId]))!.n)

  it('with neither GitHub nor a sandbox, it is refused, saying both', async () => {
    const res = await create(gated, { name: 'Too soon', size: 30 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ missing: ['github', 'sandbox'] })
    expect(res.json().error).toMatch(/GitHub/)
    expect(res.json().error).toMatch(/sandbox/)
    expect(await datasetsOf(gated.orgId)).toBe(0)
  })

  it('with a sandbox and no GitHub App, it is refused, saying to connect GitHub', async () => {
    await chooseSandbox(gated)
    const res = await create(gated, { name: 'Too soon', size: 30 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ missing: ['github'] })
    expect(res.json().error).toMatch(/Connect GitHub in Settings/)
    expect(await datasetsOf(gated.orgId)).toBe(0)
  })

  it('with an App registered but not installed, it is refused, saying to install it', async () => {
    await chooseSandbox(gated)
    await connectGithub(gated.orgId, false)
    const res = await create(gated, { name: 'Too soon', size: 30 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ missing: ['github'] })
    expect(res.json().error).toMatch(/Install/)
    expect(await datasetsOf(gated.orgId)).toBe(0)
  })

  it('with GitHub and no sandbox, it is refused, saying to choose how sandboxes run', async () => {
    await connectGithub(gated.orgId, true)
    const res = await create(gated, { name: 'Too soon', size: 30 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ missing: ['sandbox'] })
    expect(res.json().error).toMatch(/sandboxes run/)
    expect(await datasetsOf(gated.orgId)).toBe(0)
  })

  it('with both, it is created', async () => {
    await connectGithub(gated.orgId, true)
    await chooseSandbox(gated)
    const res = await create(gated, { name: 'Ready', size: 30 })
    expect(res.statusCode).toBe(201)
    expect(res.json().dataset).toMatchObject({ name: 'Ready', status: 'queued' })
  })

  it('another organization’s setup does not count for this one', async () => {
    // The owner's organization has both; this one has neither.
    expect((await create(gated, { name: 'Borrowed', size: 30 })).statusCode).toBe(409)
  })
})

describe('reading a dataset', () => {
  it('shows how far mining got, and each candidate under the question it was labelled with', async () => {
    const id = (await create(owner, { name: 'Mined', size: 10 })).json().dataset.id
    await h.db.run(`UPDATE datasets SET status = 'running', fingerprint = 'fp', segmenter_version = 1 WHERE id = $1`, [
      id,
    ])
    await h.db.run(
      `INSERT INTO dataset_sessions (org_id, dataset_id, session_id, segmented_at)
       VALUES ($1, $2, 's_done', now()), ($1, $2, 's_in_hand', NULL)`,
      [owner.orgId, id],
    )
    const candidate = (session: string, first: string, fingerprint: string, taskType: string) =>
      h.db.run(
        `INSERT INTO tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns,
                                    task_type, labels, first_prompt, fingerprint, segmenter_version)
         VALUES ($1, $2, 'main', $3, $3, 2, $4, $5, 'add the endpoint', $6, 1)`,
        [
          owner.orgId,
          session,
          first,
          taskType,
          JSON.stringify({ task_type: taskType, complexity: 'routine' }),
          fingerprint,
        ],
      )
    await candidate('s_done', 'r1', 'fp', 'coding:implement')
    await candidate('s_done', 'r2', 'fp', 'coding:explore')
    // Another question's, and a session the dataset did not pick.
    await candidate('s_done', 'r1', 'fp_other', 'coding:plan')
    await candidate('s_elsewhere', 'r9', 'fp', 'coding:debug')

    const res = await as(h.app, admin, { method: 'GET', url: `/api/datasets/${id}` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.dataset).toMatchObject({ status: 'running', sessions: 2, segmented: 1, candidates: 2 })
    expect(
      body.progress.map((c: { firstRequestId: string; taskType: string }) => [c.firstRequestId, c.taskType]),
    ).toEqual([
      ['r1', 'coding:implement'],
      ['r2', 'coding:explore'],
    ])
    expect(body.progress[0]).toMatchObject({
      sessionId: 's_done',
      agentId: 'main',
      turns: 2,
      labels: { task_type: 'coding:implement', complexity: 'routine' },
      firstPrompt: 'add the endpoint',
    })

    const list = await as(h.app, owner, { method: 'GET', url: '/api/datasets' })
    expect(list.statusCode).toBe(200)
    const listed = list.json().datasets.find((d: { id: string }) => d.id === id)
    expect(listed).toMatchObject({ name: 'Mined', candidates: 2 })
  })

  it('counts the tasks frozen into it, and says when it is done', async () => {
    const id = (await create(owner, { name: 'Frozen', size: 2 })).json().dataset.id
    const freeze = (task: string) =>
      h.db.run(
        `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo,
                               spec_version, sandbox, host, frozen_by)
         VALUES ($1, $2, $2, 1, 'h', 's1', 'coding:implement', '{}', 'acme/api', 1, '{}', '{}', 'freeze v1')`,
        [owner.orgId, task],
      )
    await freeze('tr-a')
    await freeze('tr-b')
    await h.db.run(`INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, $2, 'tr-a')`, [owner.orgId, id])
    await h.db.run(`UPDATE datasets SET status = 'ready' WHERE id = $1`, [id])
    let res = await as(h.app, owner, { method: 'GET', url: `/api/datasets/${id}` })
    expect(res.json().dataset).toMatchObject({ status: 'ready', tasks: 1 })

    await h.db.run(`INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, $2, 'tr-b')`, [owner.orgId, id])
    await h.db.run(`UPDATE datasets SET status = 'done', done_at = now() WHERE id = $1`, [id])
    res = await as(h.app, owner, { method: 'GET', url: '/api/datasets' })
    expect(res.json().datasets.find((d: { id: string }) => d.id === id)).toMatchObject({ status: 'done', tasks: 2 })
  })
})

describe('what mining made after candidates', () => {
  it("counts the tasks snapshotted and drafted, on the organization's provider, as the claims see them", async () => {
    const id = (await create(owner, { name: 'Downstream', size: 2 })).json().dataset.id
    await h.db.run(
      `UPDATE datasets SET status = 'ready', fingerprint = 'fp_down', segmenter_version = 1 WHERE id = $1`,
      [id],
    )
    await h.db.run(
      `INSERT INTO dataset_sessions (org_id, dataset_id, session_id, segmented_at)
       VALUES ($1, $2, 's_down', now())`,
      [owner.orgId, id],
    )
    for (const [first, type] of [
      ['d1', 'coding:implement'],
      ['d2', 'coding:explore'],
    ]) {
      await h.db.run(
        `INSERT INTO tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns, task_type,
                                    labels, fingerprint, segmenter_version)
         VALUES ($1, 's_down', 'main', $2, $2, 1, $3, '{}', 'fp_down', 1)`,
        [owner.orgId, first, type],
      )
    }
    // The organization chose Modal (`chooseSandbox`): a snapshot another provider made is no use to it.
    const snapshot = (first: string, last: string, type: string, status: string, provider = 'modal') =>
      h.db.run(
        `INSERT INTO tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type,
                                   provider, status, version)
         VALUES ($1, $2, 's_down', 'main', $3, $4, $5, $6, $7, 2)
         ON CONFLICT (org_id, key) DO UPDATE SET status = excluded.status`,
        [owner.orgId, snapshotKey('s_down', first, last, type, provider), first, last, type, provider, status],
      )
    const taskKey = (first: string, last: string, type: string) => taskKeyOf('s_down', first, last, type)
    // Drafted on the task's snapshot, as the draft claim records it: one drafted on another stands for nothing.
    const draft = (first: string, last: string, type: string, status: string) =>
      h.db.run(
        `INSERT INTO tr_draft_jobs (org_id, task_key, draft_version, session_id, agent_id, first_request_id,
                                    last_request_id, snapshot_key, dataset_id, status)
         VALUES ($1, $2, 1, 's_down', 'main', $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, task_key, draft_version) DO UPDATE SET status = excluded.status`,
        [owner.orgId, taskKey(first, last, type), first, last, snapshotKey('s_down', first, last, type), id, status],
      )
    const shown = async () => {
      const listed = (await as(h.app, owner, { method: 'GET', url: '/api/datasets' })).json()
      const d = listed.datasets.find((x: { id: string }) => x.id === id)
      return [d.snapshotted, d.drafted]
    }

    expect(await shown()).toEqual([0, 0])
    await snapshot('d1', 'd1', 'coding:implement', 'ok')
    await snapshot('d2', 'd2', 'coding:explore', 'running')
    await draft('d1', 'd1', 'coding:implement', 'ok')
    expect(await shown()).toEqual([1, 1])
    await snapshot('d2', 'd2', 'coding:explore', 'ok', 'docker') // newer, but another provider's
    expect(await shown()).toEqual([1, 1])
    // A fix merged both into one span (tr_fix_spans): the two are replaced, and the span not snapshotted yet.
    await h.db.run(
      `INSERT INTO tr_fix_spans (org_id, task_key, session_id, agent_id, first_request_id, last_request_id, turns,
                                 task_type, labels, fingerprint, segmenter_version, derived_from, fix_version,
                                 fix_root, supersedes)
       VALUES ($1, $2, 's_down', 'main', 'd1', 'd2', 2, 'coding:implement', '{}', 'fp_down', 1, $3, 1, $3, $4)`,
      [
        owner.orgId,
        taskKey('d1', 'd2', 'coding:implement'),
        taskKey('d1', 'd1', 'coding:implement'),
        [taskKey('d1', 'd1', 'coding:implement'), taskKey('d2', 'd2', 'coding:explore')],
      ],
    )
    expect(await shown()).toEqual([0, 0])
    await snapshot('d1', 'd2', 'coding:implement', 'ok')
    expect(await shown()).toEqual([1, 0])
    const listed = (await as(h.app, owner, { method: 'GET', url: '/api/datasets' })).json()
    expect(listed.datasets.find((x: { id: string }) => x.id === id)).not.toHaveProperty('working')
  })
})

describe("a dataset's tasks", () => {
  it('lists the tasks frozen into it, with their titles, and counts them by type', async () => {
    const id = (await create(owner, { name: 'Held', size: 5 })).json().dataset.id
    await h.db.run(
      `UPDATE datasets SET status = 'ready', fingerprint = 'fp_held', segmenter_version = 1 WHERE id = $1`,
      [id],
    )
    const freeze = (task: string, first: string, type: string, input: string, verdict: string) =>
      h.db.run(
        `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo,
                               spec_version, sandbox, host, frozen_by, frozen_at)
         VALUES ($1, $2, $3, 1, 'h', 's_held', $4, $5, 'acme/api', 1, $6, $7, 'freeze v1', $8)`,
        [
          owner.orgId,
          task,
          taskKeyOf('s_held', first, first, type),
          type,
          JSON.stringify({ task_type: type, complexity: 'routine' }),
          JSON.stringify({ input, labels: { task_type: type, complexity: 'routine' }, harness: 'claude-code' }),
          JSON.stringify({
            source: {
              session_id: 's_held',
              agent_id: 'main',
              first_request_id: first,
              last_request_id: first,
              turns: 3,
            },
            verification: { verdict },
          }),
          task === 'tr-held-a' ? '2026-10-01T00:00:00Z' : '2026-10-02T00:00:00Z',
        ],
      )
    await freeze('tr-held-a', 'h1', 'coding:implement', '\n  Add the users endpoint\nwith paging', 'pass')
    await freeze('tr-held-b', 'h2', 'coding:explore', 'Where is auth checked?', 'pass')
    await h.db.run(
      `INSERT INTO tr_task_titles (org_id, task_id, title, produced_by) VALUES ($1, 'tr-held-b', 'Find the auth check', 'titles v1')`,
      [owner.orgId],
    )
    for (const task of ['tr-held-a', 'tr-held-b']) {
      await h.db.run(`INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, $2, $3)`, [
        owner.orgId,
        id,
        task,
      ])
    }

    const body = (await as(h.app, owner, { method: 'GET', url: `/api/datasets/${id}` })).json()
    expect(body.tasks).toEqual([
      {
        id: 'tr-held-a',
        title: 'Add the users endpoint',
        taskType: 'coding:implement',
        complexity: 'routine',
        repo: 'acme/api',
        sessionId: 's_held',
        agentId: 'main',
        turns: 3,
        verdict: 'pass',
        frozenAt: '2026-10-01T00:00:00.000Z',
        taken: [],
      },
      expect.objectContaining({ id: 'tr-held-b', title: 'Find the auth check', taskType: 'coding:explore' }),
    ])
    const listed = (await as(h.app, owner, { method: 'GET', url: '/api/datasets' }))
      .json()
      .datasets.find((d: { id: string }) => d.id === id)
    expect(listed).toMatchObject({ tasks: 2, byType: { 'coding:implement': 1, 'coding:explore': 1 } })
  })

  it('says where each candidate stands in mining, and why one stopped', async () => {
    const id = (await create(owner, { name: 'Standing', size: 5 })).json().dataset.id
    await h.db.run(
      `UPDATE datasets SET status = 'ready', fingerprint = 'fp_stand', segmenter_version = 1 WHERE id = $1`,
      [id],
    )
    await h.db.run(
      `INSERT INTO dataset_sessions (org_id, dataset_id, session_id, segmented_at) VALUES ($1, $2, 's_stand', now())`,
      [owner.orgId, id],
    )
    for (const [first, type] of [
      ['p1', 'coding:implement'],
      ['p2', 'coding:explore'],
      ['p3', 'coding:debug'],
    ]) {
      await h.db.run(
        `INSERT INTO tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns, task_type,
                                    labels, first_prompt, fingerprint, segmenter_version)
         VALUES ($1, 's_stand', 'main', $2, $2, 2, $3, $4, $5, 'fp_stand', 1)`,
        [owner.orgId, first, type, JSON.stringify({ task_type: type, complexity: 'routine' }), `do ${first}`],
      )
    }
    const snapshot = (first: string, type: string, status: string, reasons: string[]) =>
      h.db.run(
        `INSERT INTO tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type,
                                   provider, status, version, reasons)
         VALUES ($1, $2, 's_stand', 'main', $3, $3, $4, 'modal', $5, 2, $6)`,
        [owner.orgId, snapshotKey('s_stand', first, first, type), first, type, status, JSON.stringify(reasons)],
      )
    await snapshot('p1', 'coding:implement', 'ok', [])
    await snapshot('p2', 'coding:explore', 'dropped', [
      'the session recorded no start (rebuilt before parse version 4?)',
    ])
    await h.db.run(
      `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo,
                             spec_version, sandbox, host, frozen_by)
       VALUES ($1, 'tr-stand', $2, 1, 'h', 's_stand', 'coding:implement', '{}', 'acme/api', 1, '{}', '{}', 'freeze v1')`,
      [owner.orgId, taskKeyOf('s_stand', 'p1', 'p1', 'coding:implement')],
    )
    await h.db.run(`INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, $2, 'tr-stand')`, [
      owner.orgId,
      id,
    ])

    const body = (await as(h.app, admin, { method: 'GET', url: `/api/datasets/${id}` })).json()
    const stood = (first: string) => body.progress.find((p: { firstRequestId: string }) => p.firstRequestId === first)
    expect(stood('p1')).toMatchObject({ stage: 'frozen', status: 'frozen', ended: true, taskId: 'tr-stand' })
    expect(stood('p2')).toEqual({
      taskKey: taskKeyOf('s_stand', 'p2', 'p2', 'coding:explore'),
      sessionId: 's_stand',
      agentId: 'main',
      firstRequestId: 'p2',
      lastRequestId: 'p2',
      turns: 2,
      taskType: 'coding:explore',
      labels: { task_type: 'coding:explore', complexity: 'routine' },
      origin: 'labels',
      firstPrompt: 'do p2',
      stage: 'snapshot',
      status: 'dropped',
      ended: true,
      reasons: ['the session recorded no start (rebuilt before parse version 4?)'],
      droppedBy: null,
      verdictSummary: null,
      taskId: null,
      reused: false,
    })
    expect(stood('p3')).toMatchObject({ stage: 'snapshot', status: 'waiting', ended: false, reasons: [] })
    expect(body).not.toHaveProperty('candidates')
  })
})

describe('what mining spent', () => {
  it('counts its model calls: on the Mining key, tagged with the dataset', async () => {
    const id = (await create(owner, { name: 'Spent', size: 5 })).json().dataset.id
    const mining = (await h.db.get<{ id: string }>(`SELECT mining_key_id AS id FROM org_sandbox WHERE org_id = $1`, [
      owner.orgId,
    ]))!.id
    let n = 0
    const called = (keyId: string, dataset: string, cost: number) =>
      h.db.run(
        `INSERT INTO requests (id, org_id, key_id, turn_kind, received_at, key_prefix, provider_id, upstream,
                               model_upstream, path, stream, status, duration_ms, usage_source, request_bytes,
                               response_bytes, record, cost_usd)
         VALUES ($1, $2, $3, 'user', now(), 'tl_sk_', 'bedrock', 'u', 'm', '/v1/messages', true, 200, 1, 'provider',
                 1, 1, $4, $5)`,
        [
          `spent-${++n}`,
          owner.orgId,
          keyId,
          JSON.stringify({ request_headers: { 'x-tuneloop-dataset': dataset } }),
          cost,
        ],
      )
    await called(mining, id, 0.25)
    await called(mining, id, 0.5)
    await called(mining, 'ds_another', 9) // another dataset's
    await called('k_developer', id, 7) // a developer's key, with the header: not mining's
    const listed = (await as(h.app, owner, { method: 'GET', url: '/api/datasets' }))
      .json()
      .datasets.find((d: { id: string }) => d.id === id)
    expect(listed).toMatchObject({ spentUsd: 0, modelSpentUsd: 0.75 })
  })
})

describe('who may', () => {
  it('a member can neither create nor read datasets', async () => {
    const id = (await create(owner, { name: 'Private', size: 10 })).json().dataset.id
    expect((await create(member, { name: 'Mine', size: 10 })).statusCode).toBe(403)
    expect((await as(h.app, member, { method: 'GET', url: '/api/datasets' })).statusCode).toBe(403)
    expect((await as(h.app, member, { method: 'GET', url: `/api/datasets/${id}` })).statusCode).toBe(404)
  })

  it("another organization's dataset is a 404, and not in its list", async () => {
    const id = (await create(owner, { name: 'Ours', size: 10 })).json().dataset.id
    expect((await as(h.app, rival, { method: 'GET', url: `/api/datasets/${id}` })).statusCode).toBe(404)
    const list = await as(h.app, rival, { method: 'GET', url: '/api/datasets' })
    expect(list.statusCode).toBe(200)
    expect(list.json().datasets).toEqual([])
  })
})
