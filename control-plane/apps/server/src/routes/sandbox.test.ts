/**
 * How an organization's sandboxes run (docs/session-analytics.md, E5 "Setup"):
 * picked on the Benchmarks tab, kept in the gateway's `org_sandbox`.
 *
 * Two deployments: one offering Kubernetes and Docker, and a bare one offering
 * neither, with no master key either. Modal is offered by both, since it needs
 * only the organization's own token. What is checked: each provider is kept,
 * one the deployment does not offer is refused, Modal's secret is sealed under
 * the organization and never returned, an update that leaves it out keeps it,
 * a save clears the mining service's last check, and nobody outside owners and
 * admins of the organization can reach any of it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session

let bare: Harness
let bareOwner: Session

const TOKEN_ID = 'ak-acme0001'
const TOKEN_SECRET = 'as-acme-secret-0001'

const shown = (who: Session, on = h) => as(on.app, who, { method: 'GET', url: '/api/sandbox' })
const save = (who: Session, payload: Record<string, unknown>, on = h) =>
  as(on.app, who, { method: 'PUT', url: '/api/sandbox', payload })
const remove = (who: Session, on = h) => as(on.app, who, { method: 'DELETE', url: '/api/sandbox' })

/** The row as the mining service reads it. */
const row = (orgId: string, on = h) =>
  on.db.get<Record<string, any>>(`SELECT * FROM org_sandbox WHERE org_id = $1`, [orgId])

const modal = (extra: Record<string, unknown> = {}) => ({
  provider: 'modal',
  modalTokenId: TOKEN_ID,
  modalTokenSecret: TOKEN_SECRET,
  ...extra,
})

beforeAll(async () => {
  h = await createHarness({ sandboxProviders: ['kubernetes', 'docker'] })
  owner = await signup(h.app, { email: 'owner@sandbox.test', orgName: 'Sandbox Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@sandbox.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@sandbox.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-sandbox.test', orgName: 'Rival Sandbox Co' })

  bare = await createHarness({ sandboxProviders: [], configKey: null })
  bareOwner = await signup(bare.app, { email: 'owner@bare-sandbox.test', orgName: 'Bare Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
  await bare?.close()
})

beforeEach(async () => {
  await h.db.run(`DELETE FROM org_sandbox`)
  await bare.db.run(`DELETE FROM org_sandbox`)
})

describe('reading', () => {
  it('with nothing chosen: what the deployment offers, Modal last, and no setup', async () => {
    const res = await shown(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ offered: ['kubernetes', 'docker', 'modal'], setup: null })
    expect((await shown(bareOwner, bare)).json()).toEqual({ offered: ['modal'], setup: null })
  })
})

describe('choosing a provider', () => {
  it('kubernetes, with our image and four at once when it names neither', async () => {
    const before = Date.now()
    const res = await save(admin, { provider: 'kubernetes' })
    expect(res.statusCode).toBe(200)
    const { offered, setup } = res.json()
    expect(offered).toEqual(['kubernetes', 'docker', 'modal'])
    expect(setup).toEqual({
      provider: 'kubernetes',
      modalTokenId: null,
      hasModalSecret: false,
      baseImage: null,
      maxSandboxes: 4,
      checkedAt: null,
      checkError: null,
      updatedAt: expect.any(String),
    })
    expect(new Date(setup.updatedAt).getTime()).toBeGreaterThanOrEqual(before - 60_000)
    expect(await row(owner.orgId)).toMatchObject({ provider: 'kubernetes', updated_by: admin.userId })
    expect((await shown(owner)).json().setup).toEqual(setup)
  })

  it('docker, with an image of its own and a cap', async () => {
    const image = 'ghcr.io/acme/replay-base:1.2@sha256:' + 'a'.repeat(64)
    const res = await save(owner, { provider: 'docker', baseImage: image, maxSandboxes: 12 })
    expect(res.statusCode).toBe(200)
    expect(res.json().setup).toMatchObject({ provider: 'docker', baseImage: image, maxSandboxes: 12 })
    expect(await row(owner.orgId)).toMatchObject({ provider: 'docker', base_image: image, max_sandboxes: 12 })
  })

  it('an empty image is ours', async () => {
    const res = await save(owner, { provider: 'docker', baseImage: '' })
    expect(res.statusCode).toBe(200)
    expect(res.json().setup.baseImage).toBeNull()
  })

  it('modal, its secret sealed under the organization and never shown', async () => {
    const res = await save(owner, modal())
    expect(res.statusCode).toBe(200)
    expect(res.json().setup).toMatchObject({ provider: 'modal', modalTokenId: TOKEN_ID, hasModalSecret: true })
    expect(res.body).not.toContain(TOKEN_SECRET)

    const stored = await row(owner.orgId)
    expect(stored!.modal_token_id).toBe(TOKEN_ID)
    expect(JSON.stringify(stored!.modal_token_secret)).not.toContain(TOKEN_SECRET)
    expect(Object.keys(stored!.modal_token_secret).sort()).toEqual(['ciphertext', 'key_version', 'nonce'])
    expect(h.configKey.open(stored!.modal_token_secret, owner.orgId)).toBe(TOKEN_SECRET)
    // Sealed for this organization: lifted into another's row, it does not open.
    expect(() => h.configKey.open(stored!.modal_token_secret, rival.orgId)).toThrow()

    const read = (await shown(owner)).body
    for (const secret of [TOKEN_SECRET, 'ciphertext', 'nonce']) expect(read).not.toContain(secret)
  })

  it('is offered Modal even where the deployment offers nothing else, but needs a key to keep its secret', async () => {
    const res = await save(bareOwner, modal(), bare)
    expect(res.statusCode).toBe(503)
    expect(res.json().error).toMatch(/TUNELOOP_CONFIG_KEY/)
    expect(await row(bareOwner.orgId, bare)).toBeUndefined()
  })
})

describe('what is refused', () => {
  it('a provider the deployment does not offer, or none it knows', async () => {
    for (const provider of ['kubernetes', 'docker']) {
      const res = await save(bareOwner, { provider }, bare)
      expect(res.statusCode).toBe(400)
      expect(res.json().fields).toEqual([{ path: 'provider', message: expect.stringMatching(/not offer/) }])
    }
    expect((await save(owner, { provider: 'lambda' })).statusCode).toBe(400)
    expect(await row(bareOwner.orgId, bare)).toBeUndefined()
    expect(await row(owner.orgId)).toBeUndefined()
  })

  it('modal without a secret, or without a token id, when none is stored', async () => {
    const noSecret = await save(owner, { provider: 'modal', modalTokenId: TOKEN_ID })
    expect(noSecret.statusCode).toBe(400)
    expect(noSecret.json().fields).toEqual([{ path: 'modalTokenSecret', message: expect.any(String) }])
    const blank = await save(owner, modal({ modalTokenSecret: '' }))
    expect(blank.statusCode).toBe(400)
    const noId = await save(owner, { provider: 'modal', modalTokenSecret: TOKEN_SECRET })
    expect(noId.statusCode).toBe(400)
    expect(noId.json().fields).toEqual([{ path: 'modalTokenId', message: expect.any(String) }])
    expect(await row(owner.orgId)).toBeUndefined()
  })

  it('a cap outside 1 to 100, or not a whole number', async () => {
    for (const maxSandboxes of [0, 101, 2.5, -1, '4']) {
      const res = await save(owner, { provider: 'docker', maxSandboxes })
      expect(res.statusCode, `maxSandboxes ${maxSandboxes}`).toBe(400)
      expect(res.json().fields[0].path).toBe('maxSandboxes')
    }
    expect(await row(owner.orgId)).toBeUndefined()
    for (const maxSandboxes of [1, 100]) {
      expect((await save(owner, { provider: 'docker', maxSandboxes })).json().setup.maxSandboxes).toBe(maxSandboxes)
    }
  })

  it('an image that is not an image reference', async () => {
    for (const baseImage of ['ubuntu latest', 'ghcr.io/acme/base\t:1.2', 'acme/base;rm', 'acme/$(id)', 'a'.repeat(513)]) {
      const res = await save(owner, { provider: 'docker', baseImage })
      expect(res.statusCode, JSON.stringify(baseImage)).toBe(400)
      expect(res.json().fields[0].path).toBe('baseImage')
    }
    expect(await row(owner.orgId)).toBeUndefined()
  })
})

describe('changing it later', () => {
  it('keeps the stored secret when an update leaves it out, and never returns it', async () => {
    await save(owner, modal())
    const sealed = (await row(owner.orgId))!.modal_token_secret
    const res = await save(admin, { provider: 'modal', modalTokenId: TOKEN_ID, maxSandboxes: 8 })
    expect(res.statusCode).toBe(200)
    expect(res.json().setup).toMatchObject({ modalTokenId: TOKEN_ID, hasModalSecret: true, maxSandboxes: 8 })
    expect(res.body).not.toContain(TOKEN_SECRET)
    const stored = await row(owner.orgId)
    expect(stored!.modal_token_secret).toEqual(sealed)
    expect(h.configKey.open(stored!.modal_token_secret, owner.orgId)).toBe(TOKEN_SECRET)
    // Left out entirely, the token id is kept too.
    expect((await save(owner, { provider: 'modal' })).json().setup).toMatchObject({ modalTokenId: TOKEN_ID, hasModalSecret: true })
  })

  it('a new secret replaces the stored one', async () => {
    await save(owner, modal())
    expect((await save(owner, modal({ modalTokenSecret: 'as-rotated' }))).statusCode).toBe(200)
    expect(h.configKey.open((await row(owner.orgId))!.modal_token_secret, owner.orgId)).toBe('as-rotated')
  })

  it('a new token id needs its own secret: the stored one is another token’s', async () => {
    await save(owner, modal())
    const res = await save(owner, { provider: 'modal', modalTokenId: 'ak-other' })
    expect(res.statusCode).toBe(400)
    expect(res.json().fields[0].path).toBe('modalTokenSecret')
    expect((await row(owner.orgId))!.modal_token_id).toBe(TOKEN_ID)
  })

  it('switching away from Modal forgets its token', async () => {
    await save(owner, modal())
    const res = await save(owner, { provider: 'docker', modalTokenId: TOKEN_ID, modalTokenSecret: TOKEN_SECRET })
    expect(res.json().setup).toMatchObject({ provider: 'docker', modalTokenId: null, hasModalSecret: false })
    expect(await row(owner.orgId)).toMatchObject({ modal_token_id: null, modal_token_secret: null })
    expect((await save(owner, { provider: 'modal', modalTokenId: TOKEN_ID })).statusCode).toBe(400)
  })

  it('shows the mining service’s last check, and a change clears it for the next', async () => {
    await save(owner, { provider: 'kubernetes' })
    await h.db.run(
      `UPDATE org_sandbox SET checked_at = '2026-10-29T08:00:00Z', check_error = 'the sandbox namespace is missing'
        WHERE org_id = $1`,
      [owner.orgId],
    )
    expect((await shown(owner)).json().setup).toMatchObject({
      checkedAt: '2026-10-29T08:00:00.000Z',
      checkError: 'the sandbox namespace is missing',
    })
    const res = await save(owner, { provider: 'kubernetes', maxSandboxes: 6 })
    expect(res.json().setup).toMatchObject({ checkedAt: null, checkError: null })
    expect(await row(owner.orgId)).toMatchObject({ checked_at: null, check_error: null })
  })

  it('is removed, and then there is none', async () => {
    await save(owner, modal())
    const res = await remove(admin)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ deleted: true })
    expect((await shown(owner)).json().setup).toBeNull()
    expect(await row(owner.orgId)).toBeUndefined()
    expect((await remove(owner)).json()).toEqual({ deleted: false })
  })
})

describe('who may', () => {
  it('nobody without a session', async () => {
    await save(owner, { provider: 'docker' })
    expect((await h.app.inject({ method: 'GET', url: '/api/sandbox' })).statusCode).toBe(401)
    expect((await h.app.inject({ method: 'PUT', url: '/api/sandbox', payload: { provider: 'kubernetes' } })).statusCode).toBe(401)
    expect((await h.app.inject({ method: 'DELETE', url: '/api/sandbox' })).statusCode).toBe(401)
    expect(await row(owner.orgId)).toMatchObject({ provider: 'docker' })
  })

  it('a member can neither see, choose, nor remove it', async () => {
    await save(owner, { provider: 'docker' })
    expect((await shown(member)).statusCode).toBe(403)
    expect((await save(member, { provider: 'kubernetes' })).statusCode).toBe(403)
    expect((await remove(member)).statusCode).toBe(403)
    expect(await row(owner.orgId)).toMatchObject({ provider: 'docker' })
  })

  it('another organization sees none of ours, and its changes are its own', async () => {
    await save(owner, modal())
    expect((await shown(rival)).json().setup).toBeNull()
    await remove(rival)
    expect(await row(owner.orgId)).toMatchObject({ provider: 'modal' })
    // Its own Modal setup can lean on no stored secret: ours is not its.
    expect((await save(rival, { provider: 'modal', modalTokenId: TOKEN_ID })).statusCode).toBe(400)
    expect((await save(rival, { provider: 'docker' })).statusCode).toBe(200)
    expect(await row(owner.orgId)).toMatchObject({ provider: 'modal', modal_token_id: TOKEN_ID })
    expect((await shown(owner)).json().setup).toMatchObject({ provider: 'modal' })
  })
})
