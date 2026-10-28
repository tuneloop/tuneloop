/**
 * The Benchmarks tab's datasets: created here, mined by `router mine`.
 *
 * Owners and admins create and read them; a member does neither, and another
 * organization's dataset is a 404. What mining wrote is inserted directly, as
 * the worker writes it, and read back through the routes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session

function create(who: Session, payload: Record<string, unknown>) {
  return as(h.app, who, { method: 'POST', url: '/api/datasets', payload })
}

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@datasets.test', orgName: 'Datasets Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@datasets.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@datasets.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-datasets.test', orgName: 'Rival Datasets Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('creating a dataset', () => {
  it('queues it for mining, with its window and whose sessions', async () => {
    const before = Date.now()
    const res = await create(owner, { name: 'Explore vs implement', size: 30, days: 30, owners: [member.userId] })
    expect(res.statusCode).toBe(201)
    const { dataset } = res.json()
    expect(dataset).toMatchObject({
      name: 'Explore vs implement',
      size: 30,
      status: 'queued',
      owners: [member.userId],
      until: null,
      sessions: 0,
      candidates: 0,
      createdBy: { id: owner.userId, email: 'owner@datasets.test' },
    })
    const since = new Date(dataset.since).getTime()
    expect(Math.abs(since - (before - 30 * 86_400_000))).toBeLessThan(60_000)

    const row = await h.db.get<{ org_id: string }>(`SELECT org_id FROM datasets WHERE id = $1`, [dataset.id])
    expect(row?.org_id).toBe(owner.orgId)
  })

  it('takes everyone and all time when it names neither', async () => {
    const res = await create(admin, { name: 'Everything', size: 60 })
    expect(res.statusCode).toBe(201)
    expect(res.json().dataset).toMatchObject({ since: null, until: null, owners: null })
  })

  it('refuses a person from outside the organization, and a size of nothing', async () => {
    expect((await create(owner, { name: 'x', size: 30, owners: [rival.userId] })).statusCode).toBe(400)
    expect((await create(owner, { name: 'x', size: 0 })).statusCode).toBe(400)
    expect((await create(owner, { name: '', size: 30 })).statusCode).toBe(400)
  })
})

describe('reading a dataset', () => {
  it('shows how far mining got, and the candidates under the question it was labelled with', async () => {
    const id = (await create(owner, { name: 'Mined', size: 10 })).json().dataset.id
    await h.db.run(`UPDATE datasets SET status = 'running', fingerprint = 'fp', segmenter_version = 1 WHERE id = $1`, [id])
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
        [owner.orgId, session, first, taskType, JSON.stringify({ task_type: taskType, complexity: 'routine' }), fingerprint],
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
    expect(body.candidates.map((c: { firstRequestId: string; taskType: string }) => [c.firstRequestId, c.taskType])).toEqual([
      ['r1', 'coding:implement'],
      ['r2', 'coding:explore'],
    ])
    expect(body.candidates[0]).toMatchObject({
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
