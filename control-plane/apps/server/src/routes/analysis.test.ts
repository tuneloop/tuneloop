/**
 * Settings → Analysis: whether the idle pass enriches an organization's sessions
 * (docs/artifacts.md §13), and the model it asks. Kept in `org_analysis` while
 * it is on.
 *
 * What is checked: the default offered is the first of ours the published
 * configuration serves on a credential of its own; turning it on mints an
 * "Analysis" key for whoever did, sealed and never shown, and starts from then,
 * or 30 days before with the backfill; changing the model keeps both; a model
 * that isn't served is refused; turning it off revokes the key; and only owners
 * and admins reach any of it.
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

const shown = (who: Session, on = h) => as(on.app, who, { method: 'GET', url: '/api/analysis' })
const turnOn = (who: Session, payload: Record<string, unknown>, on = h) =>
  as(on.app, who, { method: 'PUT', url: '/api/analysis', payload })
const turnOff = (who: Session, on = h) => as(on.app, who, { method: 'DELETE', url: '/api/analysis' })

/** The row as the idle pass reads it. */
const row = (orgId: string) => h.db.get<Record<string, any>>(`SELECT * FROM org_analysis WHERE org_id = $1`, [orgId])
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
      setup: null,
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
    expect((await turnOn(member, { model: 'bedrock/gpt-6-luna' })).statusCode).toBe(403)
    expect((await turnOff(member)).statusCode).toBe(403)
    expect(await row(owner.orgId)).toBeUndefined()
  })
})

describe('turning it on', () => {
  it('keeps the model, mints an Analysis key for whoever turned it on, and enriches sessions from then', async () => {
    const before = Date.now()
    const res = await turnOn(admin, { model: 'bedrock/gpt-6-luna' })
    expect(res.statusCode).toBe(200)
    const { setup } = res.json()
    // Saved without saying which, it is session enrichment that turns on.
    expect(setup).toMatchObject({ model: 'bedrock/gpt-6-luna', hasKey: true, defectsFrom: null })
    expect(new Date(setup.enrichFrom).getTime()).toBeGreaterThanOrEqual(before - 1000)

    const stored = (await row(owner.orgId))!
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
    const { setup } = (await turnOn(owner, { model: 'bedrock/claude-sonnet-5', backfill: true })).json()
    const from = new Date(setup.enrichFrom).getTime()
    expect(from).toBeGreaterThanOrEqual(before - 30 * DAY - 1000)
    expect(from).toBeLessThanOrEqual(Date.now() - 30 * DAY + 1000)
  })

  it('changing the model keeps its key and where enrichment starts: the backfill is for turning it on', async () => {
    await turnOn(owner, { model: 'bedrock/claude-sonnet-5' })
    const first = (await row(owner.orgId))!
    const res = await turnOn(admin, { model: 'fireworks/deepseek-v4.1-flash', backfill: true })
    expect(res.statusCode).toBe(200)
    expect(await row(owner.orgId)).toMatchObject({
      model: 'fireworks/deepseek-v4.1-flash',
      key_id: first.key_id,
      enrich_from: first.enrich_from,
    })
  })

  it('mints another key once its own is revoked', async () => {
    await turnOn(owner, { model: 'bedrock/claude-sonnet-5' })
    const first = (await row(owner.orgId))!.key_id
    await h.db.run(`UPDATE api_keys SET revoked_at = now() WHERE id = $1`, [first])
    await turnOn(admin, { model: 'bedrock/claude-sonnet-5' })
    const stored = (await row(owner.orgId))!
    expect(stored.key_id).not.toBe(first)
    expect(await keyRow(stored.key_id)).toMatchObject({ user_id: admin.userId, name: 'Analysis', revoked_at: null })
  })

  it('is a model the published configuration serves on a credential of its own', async () => {
    const keys = () => h.db.get<{ n: string }>(`SELECT count(*) AS n FROM api_keys WHERE org_id = $1`, [owner.orgId])
    const before = (await keys())!.n
    for (const model of [undefined, '', 'anthropic/claude-sonnet-5-5', 'bedrock/claude-opus-9', 'claude sonnet']) {
      const res = await turnOn(owner, { model })
      expect(res.statusCode, String(model)).toBe(400)
      expect(new Set(res.json().fields.map((f: { path: string }) => f.path))).toEqual(new Set(['model']))
    }
    expect(await row(owner.orgId)).toBeUndefined()
    expect((await keys())!.n, 'a refused save mints no key').toBe(before)
  })

  it('needs the master key to keep its key', async () => {
    const res = await turnOn(bareOwner, { model: 'bedrock/claude-sonnet-5' }, bare)
    expect(res.statusCode).toBe(503)
    expect(res.json().error).toMatch(/TUNELOOP_CONFIG_KEY/)
  })
})

describe('two switches, one model', () => {
  it('defect origin tracking turns on alone, on the same model and key, from then', async () => {
    await turnOff(owner)
    const before = Date.now()
    // Naming only the defect switch, as the panel does.
    const res = await turnOn(owner, { model: 'bedrock/claude-sonnet-5', defects: true })
    expect(res.statusCode).toBe(200)
    const { setup } = res.json()
    expect(setup).toMatchObject({ model: 'bedrock/claude-sonnet-5', enrichFrom: null, hasKey: true })
    expect(new Date(setup.defectsFrom).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(await row(owner.orgId)).toMatchObject({ enrich_from: null })
  })

  it('a save that names one switch leaves the other; turning one on later keeps its own start', async () => {
    await turnOff(owner)
    await turnOn(owner, { model: 'bedrock/claude-sonnet-5', sessions: false, defects: true })
    const first = (await row(owner.orgId))!
    // Session enrichment, turned on later, with its backfill.
    const { setup } = (await turnOn(owner, { model: 'bedrock/claude-sonnet-5', sessions: true, backfill: true })).json()
    expect(new Date(setup.enrichFrom).getTime()).toBeLessThanOrEqual(Date.now() - 30 * DAY + 1000)
    expect(await row(owner.orgId)).toMatchObject({ key_id: first.key_id, defects_from: first.defects_from })
    // The model changed alone: both stay as they were.
    const again = (await row(owner.orgId))!
    await turnOn(owner, { model: 'fireworks/deepseek-v4.1-flash' })
    expect(await row(owner.orgId)).toMatchObject({
      model: 'fireworks/deepseek-v4.1-flash',
      enrich_from: again.enrich_from,
      defects_from: first.defects_from,
    })
  })

  it('either turns off while the other stays on; with both off, the key is revoked', async () => {
    await turnOff(owner)
    await turnOn(owner, { model: 'bedrock/claude-sonnet-5', sessions: true, defects: true })
    const first = (await row(owner.orgId))!
    const { setup } = (await turnOn(owner, { model: 'bedrock/claude-sonnet-5', defects: false })).json()
    expect(setup).toMatchObject({ defectsFrom: null })
    expect(setup.enrichFrom).not.toBeNull()
    expect((await keyRow(first.key_id))!.revoked_at).toBeNull()

    const off = await turnOn(owner, { model: 'bedrock/claude-sonnet-5', sessions: false })
    expect(off.statusCode).toBe(200)
    expect(off.json().setup).toBeNull()
    expect(await row(owner.orgId)).toBeUndefined()
    expect((await keyRow(first.key_id))!.revoked_at).not.toBeNull()
  })
})

describe('turning it off', () => {
  it('forgets the model and revokes its key; turned on again, it starts from then', async () => {
    await turnOn(owner, { model: 'bedrock/claude-sonnet-5', backfill: true })
    const first = (await row(owner.orgId))!
    const res = await turnOff(admin)
    expect(res.json()).toEqual({ deleted: true })
    expect((await keyRow(first.key_id))!.revoked_at).not.toBeNull()
    expect((await shown(owner)).json().setup).toBeNull()
    expect((await turnOff(owner)).json()).toEqual({ deleted: false })

    const before = Date.now()
    await turnOn(owner, { model: 'bedrock/claude-sonnet-5' })
    const again = (await row(owner.orgId))!
    expect(again.key_id).not.toBe(first.key_id)
    expect(new Date(again.enrich_from).getTime()).toBeGreaterThanOrEqual(before - 1000)
  })
})
