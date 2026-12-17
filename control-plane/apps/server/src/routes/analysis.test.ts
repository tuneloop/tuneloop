/**
 * Settings → Analysis: two switches, each with its own model and key. Whether
 * the idle pass enriches an organization's sessions (docs/internal/artifacts.md §13), and
 * whether the defect sweep asks a model where blame can't settle a bug's origin
 * (docs/internal/metrics.md §6). A row per switch in `org_analysis` while it is on.
 *
 * What is checked: the default offered is the first of ours the published
 * configuration serves on a credential of its own; turning a switch on mints a
 * key of its own for whoever did ("Analysis", "Defect tracking"), sealed and
 * never shown, and starts from then, or, for enrichment, 30 days before with the
 * backfill; changing its model keeps both and leaves the other switch; a model
 * that isn't served is refused; turning one off revokes its key alone; and only
 * owners and admins reach any of it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashKey, publishSnapshot } from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session

let bare: Harness
let bareOwner: Session

const CREDENTIAL = { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } }
/**
 * Bedrock and Fireworks on credentials of their own, and a subscription that
 * forwards each caller's: its Sonnet 5.5 is no use to a call made on a key alone,
 * and Bedrock's Sonnet 5 is older than ours, so Luna is the default.
 */
const COMPILED = {
  providers: [
    {
      id: 'bedrock',
      type: 'bedrock',
      region: 'us-east-1',
      credential: CREDENTIAL,
      models: ['claude-opus-5-5', 'gpt-6-luna', 'claude-sonnet-5'],
    },
    { id: 'fireworks', type: 'fireworks', credential: CREDENTIAL, models: ['deepseek-v4.1-flash'] },
    { id: 'anthropic', type: 'anthropic-subscription', models: ['claude-sonnet-5-5'] },
  ],
}
/** Only models none of our defaults name. */
const RIVAL_COMPILED = {
  providers: [
    { id: 'bedrock', type: 'bedrock', region: 'us-east-1', credential: CREDENTIAL, models: ['claude-opus-5-5'] },
  ],
}

const DAY = 24 * 3600_000

type Use = 'sessions' | 'defects'

const shown = (who: Session, on = h) => as(on.app, who, { method: 'GET', url: '/api/analysis' })
const turnOn = (who: Session, use: Use, payload: Record<string, unknown>, on = h) =>
  as(on.app, who, { method: 'PUT', url: `/api/analysis/${use}`, payload })
const turnOff = (who: Session, use: Use, on = h) => as(on.app, who, { method: 'DELETE', url: `/api/analysis/${use}` })

/** The row as the idle pass or the defect sweep reads it. */
const row = (orgId: string, use: Use) =>
  h.db.get<Record<string, any>>(`SELECT * FROM org_analysis WHERE org_id = $1 AND use = $2`, [orgId, use])
const keyRow = (id: string) => h.db.get<Record<string, any>>(`SELECT * FROM api_keys WHERE id = $1`, [id])

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@analysis.test', orgName: 'Analysis Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@analysis.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@analysis.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-analysis.test', orgName: 'Rival Analysis Co' })
  await publishSnapshot(h.db, { orgId: owner.orgId, compiled: COMPILED, publishedBy: owner.userId, label: null })
  await publishSnapshot(h.db, { orgId: rival.orgId, compiled: RIVAL_COMPILED, publishedBy: rival.userId, label: null })

  bare = await createHarness({ configKey: null })
  bareOwner = await signup(bare.app, { email: 'owner@bare-analysis.test', orgName: 'Bare Analysis Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
  await bare?.close()
})

beforeEach(async () => {
  await h.db.run(`DELETE FROM org_analysis`)
})

describe('reading', () => {
  it('off: the models it may ask, and the first of ours among them as the default', async () => {
    const res = await shown(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      sessions: null,
      defects: null,
      models: [
        'bedrock/claude-opus-5-5',
        'bedrock/claude-sonnet-5',
        'bedrock/gpt-6-luna',
        'fireworks/deepseek-v4.1-flash',
      ],
      defaultModel: 'bedrock/gpt-6-luna',
      backfillDays: 30,
    })
    // None of ours served: the admin chooses.
    expect((await shown(rival)).json()).toMatchObject({ models: ['bedrock/claude-opus-5-5'], defaultModel: null })
  })

  it('is for owners and admins only', async () => {
    expect((await shown(member)).statusCode).toBe(403)
    for (const use of ['sessions', 'defects'] as const) {
      expect((await turnOn(member, use, { model: 'bedrock/gpt-6-luna' })).statusCode).toBe(403)
      expect((await turnOff(member, use)).statusCode).toBe(403)
      expect(await row(owner.orgId, use)).toBeUndefined()
    }
  })

  it('knows only its two switches', async () => {
    const res = await as(h.app, owner, { method: 'PUT', url: '/api/analysis/tickets', payload: { model: 'x' } })
    expect(res.statusCode).toBe(404)
  })
})

describe('turning enrichment on', () => {
  it('keeps the model, mints an Analysis key for whoever turned it on, and enriches sessions from then', async () => {
    const before = Date.now()
    const res = await turnOn(admin, 'sessions', { model: 'bedrock/gpt-6-luna' })
    expect(res.statusCode).toBe(200)
    const { sessions, defects } = res.json()
    expect(sessions).toMatchObject({ model: 'bedrock/gpt-6-luna', hasKey: true })
    expect(new Date(sessions.since).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(defects).toBeNull()

    const stored = (await row(owner.orgId, 'sessions'))!
    expect(stored.model).toBe('bedrock/gpt-6-luna')
    const key = await keyRow(stored.key_id)
    expect(key).toMatchObject({ org_id: owner.orgId, user_id: admin.userId, name: 'Analysis', revoked_at: null })
    const raw = h.configKey.open(stored.key, owner.orgId)
    expect(hashKey(raw)).toBe(key!.hash)
    expect(() => h.configKey.open(stored.key, rival.orgId)).toThrow()
    for (const body of [res.body, (await shown(owner)).body]) expect(body).not.toContain(raw)
  })

  it('with the backfill, from 30 days before', async () => {
    const before = Date.now()
    const { sessions } = (await turnOn(owner, 'sessions', { model: 'bedrock/claude-sonnet-5', backfill: true })).json()
    const from = new Date(sessions.since).getTime()
    expect(from).toBeGreaterThanOrEqual(before - 30 * DAY - 1000)
    expect(from).toBeLessThanOrEqual(Date.now() - 30 * DAY + 1000)
  })

  it('changing the model keeps its key and where enrichment starts: the backfill is for turning it on', async () => {
    await turnOn(owner, 'sessions', { model: 'bedrock/claude-sonnet-5' })
    const first = (await row(owner.orgId, 'sessions'))!
    const res = await turnOn(admin, 'sessions', { model: 'fireworks/deepseek-v4.1-flash', backfill: true })
    expect(res.statusCode).toBe(200)
    expect(await row(owner.orgId, 'sessions')).toMatchObject({
      model: 'fireworks/deepseek-v4.1-flash',
      key_id: first.key_id,
      since: first.since,
    })
  })

  it('mints another key once its own is revoked', async () => {
    await turnOn(owner, 'sessions', { model: 'bedrock/claude-sonnet-5' })
    const first = (await row(owner.orgId, 'sessions'))!.key_id
    await h.db.run(`UPDATE api_keys SET revoked_at = now() WHERE id = $1`, [first])
    await turnOn(admin, 'sessions', { model: 'bedrock/claude-sonnet-5' })
    const stored = (await row(owner.orgId, 'sessions'))!
    expect(stored.key_id).not.toBe(first)
    expect(await keyRow(stored.key_id)).toMatchObject({ user_id: admin.userId, name: 'Analysis', revoked_at: null })
  })

  it('is a model the published configuration serves on a credential of its own', async () => {
    const keys = () => h.db.get<{ n: string }>(`SELECT count(*) AS n FROM api_keys WHERE org_id = $1`, [owner.orgId])
    const before = (await keys())!.n
    for (const use of ['sessions', 'defects'] as const) {
      for (const model of [undefined, '', 'anthropic/claude-sonnet-5-5', 'bedrock/claude-opus-9', 'claude sonnet']) {
        const res = await turnOn(owner, use, { model })
        expect(res.statusCode, `${use} ${String(model)}`).toBe(400)
        expect(new Set(res.json().fields.map((f: { path: string }) => f.path))).toEqual(new Set(['model']))
      }
      expect(await row(owner.orgId, use)).toBeUndefined()
    }
    expect((await keys())!.n, 'a refused save mints no key').toBe(before)
  })

  it('needs the master key to keep its key', async () => {
    const res = await turnOn(bareOwner, 'sessions', { model: 'bedrock/claude-sonnet-5' }, bare)
    expect(res.statusCode).toBe(503)
    expect(res.json().error).toMatch(/TUNELOOP_CONFIG_KEY/)
  })
})

describe('defect origin tracking: a model and key of its own', () => {
  it('turns on alone, with a Defect tracking key, from then; the backfill is enrichment’s', async () => {
    const before = Date.now()
    const res = await turnOn(owner, 'defects', { model: 'bedrock/claude-opus-5-5', backfill: true })
    expect(res.statusCode).toBe(200)
    const { sessions, defects } = res.json()
    expect(sessions).toBeNull()
    expect(defects).toMatchObject({ model: 'bedrock/claude-opus-5-5', hasKey: true })
    expect(new Date(defects.since).getTime()).toBeGreaterThanOrEqual(before - 1000)
    const stored = (await row(owner.orgId, 'defects'))!
    expect(await keyRow(stored.key_id)).toMatchObject({ user_id: owner.userId, name: 'Defect tracking' })
    expect(await row(owner.orgId, 'sessions')).toBeUndefined()
  })

  it('beside enrichment, on another model and key; changing one leaves the other', async () => {
    await turnOn(owner, 'sessions', { model: 'fireworks/deepseek-v4.1-flash' })
    await turnOn(owner, 'defects', { model: 'bedrock/claude-opus-5-5' })
    const enrich = (await row(owner.orgId, 'sessions'))!
    const defects = (await row(owner.orgId, 'defects'))!
    expect(defects.key_id).not.toBe(enrich.key_id)

    const res = await turnOn(admin, 'defects', { model: 'bedrock/claude-sonnet-5' })
    expect(res.json()).toMatchObject({
      sessions: { model: 'fireworks/deepseek-v4.1-flash' },
      defects: { model: 'bedrock/claude-sonnet-5' },
    })
    expect(await row(owner.orgId, 'sessions')).toMatchObject({
      model: 'fireworks/deepseek-v4.1-flash',
      key_id: enrich.key_id,
      since: enrich.since,
    })
    expect(await row(owner.orgId, 'defects')).toMatchObject({ key_id: defects.key_id, since: defects.since })
  })

  it('turning one off revokes its key alone', async () => {
    await turnOn(owner, 'sessions', { model: 'fireworks/deepseek-v4.1-flash' })
    await turnOn(owner, 'defects', { model: 'bedrock/claude-opus-5-5' })
    const enrich = (await row(owner.orgId, 'sessions'))!
    const defects = (await row(owner.orgId, 'defects'))!

    expect((await turnOff(admin, 'defects')).json()).toEqual({ deleted: true })
    expect((await keyRow(defects.key_id))!.revoked_at).not.toBeNull()
    expect((await keyRow(enrich.key_id))!.revoked_at).toBeNull()
    expect((await shown(owner)).json()).toMatchObject({
      sessions: { model: 'fireworks/deepseek-v4.1-flash' },
      defects: null,
    })
  })
})

describe('turning it off', () => {
  it('forgets the model and revokes its key; turned on again, it starts from then', async () => {
    await turnOn(owner, 'sessions', { model: 'bedrock/claude-sonnet-5', backfill: true })
    const first = (await row(owner.orgId, 'sessions'))!
    const res = await turnOff(admin, 'sessions')
    expect(res.json()).toEqual({ deleted: true })
    expect((await keyRow(first.key_id))!.revoked_at).not.toBeNull()
    expect((await shown(owner)).json().sessions).toBeNull()
    expect((await turnOff(owner, 'sessions')).json()).toEqual({ deleted: false })

    const before = Date.now()
    await turnOn(owner, 'sessions', { model: 'bedrock/claude-sonnet-5' })
    const again = (await row(owner.orgId, 'sessions'))!
    expect(again.key_id).not.toBe(first.key_id)
    expect(new Date(again.since).getTime()).toBeGreaterThanOrEqual(before - 1000)
  })
})
