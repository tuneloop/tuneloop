/**
 * Routing drafts (docs/internal/draft-routing-configs.md): a routing block served
 * beside the published configuration on the organization's Mining key.
 *
 * What is checked is the control plane's half. A draft is validated by the
 * gateway as the published snapshot with its routing block in place of the
 * published one, served as `<model_id>-<id>` with subscription-first off, and
 * stored as the validator returned it. It is bound to the Mining key, and
 * refused, with nothing written, when there is no key, nothing published, or
 * the validator says no or cannot be reached. Retiring is the only change a
 * row takes, and only the organization's owners and admins can do either.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { publishSnapshot } from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session
let rival: Session
let unpublished: Session
let keyless: Session

const MINING_MODEL = 'bedrock/claude-opus-5-5'

/** A published snapshot: Bedrock on a credential of its own, and routing. */
const COMPILED = {
  providers: [
    {
      id: 'bedrock',
      type: 'bedrock',
      region: 'us-east-1',
      credential: { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } },
      models: ['claude-opus-5-5', 'claude-haiku-4-5'],
    },
  ],
  routing: {
    model_id: 'tuneloop-auto',
    default: ['bedrock/claude-opus-5-5'],
    rules: [{ match: { task_type: ['coding:explore'] }, models: ['bedrock/claude-haiku-4-5'] }],
    rank_prices: { 'bedrock/claude-opus-5-5': 25, 'bedrock/claude-haiku-4-5': 5 },
    use_subscription_models_first: true,
  },
}

/** A candidate: everything on haiku. */
const ON_HAIKU = {
  model_id: 'anything',
  default: ['bedrock/claude-haiku-4-5'],
  // Never authored: compile writes them.
  rank_prices: { 'bedrock/claude-haiku-4-5': 999 },
  use_subscription_models_first: true,
}

const create = (who: Session, payload: Record<string, unknown>) =>
  as(h.app, who, { method: 'POST', url: '/api/routing-drafts', payload })
const retire = (who: Session, id: string) =>
  as(h.app, who, { method: 'POST', url: `/api/routing-drafts/${id}/retire`, payload: {} })

const drafts = (orgId: string) =>
  h.db.all<Record<string, any>>(`SELECT * FROM routing_drafts WHERE org_id = $1 ORDER BY created_at`, [orgId])

const miningKeyOf = async (orgId: string) =>
  (await h.db.get<{ id: string }>(`SELECT mining_key_id AS id FROM org_sandbox WHERE org_id = $1`, [orgId]))!.id

/** The validator as the gateway's behaves for an accepted draft: it hands back
 * the document it was sent, with the rank prices compile writes. */
function ranking(prices: Record<string, number>) {
  h.validator.validate = async (compiled) => {
    h.validator.seen.push(compiled)
    const doc = compiled as Record<string, any>
    return { ok: true, errors: [], compiled: { ...doc, routing: { ...doc.routing, rank_prices: prices } } }
  }
}

/** The fake's own `validate`, put back after a test that replaces it. */
let validate: Harness['validator']['validate']

beforeAll(async () => {
  h = await createHarness({ sandboxProviders: ['kubernetes'] })
  validate = h.validator.validate
  owner = await signup(h.app, { email: 'owner@drafts.test', orgName: 'Drafts Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@drafts.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-drafts.test', orgName: 'Rival Drafts Co' })
  unpublished = await signup(h.app, { email: 'owner@unpublished-drafts.test', orgName: 'Unpublished Co' })
  keyless = await signup(h.app, { email: 'owner@keyless-drafts.test', orgName: 'Keyless Co' })
  for (const who of [owner, rival, keyless]) {
    await publishSnapshot(h.db, { orgId: who.orgId, compiled: COMPILED, publishedBy: who.userId, label: null })
  }
  // The first save mints the Mining key a draft is bound to.
  for (const who of [owner, rival]) {
    const saved = await as(h.app, who, {
      method: 'PUT',
      url: '/api/sandbox',
      payload: { provider: 'kubernetes', miningModel: MINING_MODEL },
    })
    expect(saved.statusCode).toBe(200)
  }
}, 120_000)

afterAll(async () => {
  await h.close()
})

beforeEach(() => {
  h.validator.validate = validate
  h.validator.verdict = { ok: true, errors: [] }
  h.validator.unavailable = false
  h.validator.seen.length = 0
})

describe('creating a draft', () => {
  it('is for owners and admins', async () => {
    const res = await create(member, { routing: ON_HAIKU })
    expect(res.statusCode).toBe(403)
    expect(await drafts(owner.orgId)).toHaveLength(0)
  })

  it('validates the draft in place of the published routing, and keeps what the validator returned', async () => {
    ranking({ 'bedrock/claude-haiku-4-5': 5 })
    const res = await create(owner, { routing: ON_HAIKU, label: 'everything on haiku' })
    expect(res.statusCode).toBe(201)
    const { draft } = res.json() as { draft: Record<string, any> }
    expect(draft.id).toMatch(/^[0-9a-z]{8}$/)
    expect(draft.servedAs).toBe(`tuneloop-auto-${draft.id}`)
    expect(draft.keyId).toBe(await miningKeyOf(owner.orgId))

    // The published snapshot with the draft's block in place of its own,
    // served under its own id, with subscription-first off and no rank prices
    // of its own.
    expect(h.validator.seen).toHaveLength(1)
    const sent = h.validator.seen[0] as Record<string, any>
    expect(sent.providers).toEqual(COMPILED.providers)
    expect(sent.routing).toEqual({
      model_id: draft.servedAs,
      default: ['bedrock/claude-haiku-4-5'],
      use_subscription_models_first: false,
    })

    const [row] = await drafts(owner.orgId)
    expect(row).toMatchObject({
      id: draft.id,
      key_id: draft.keyId,
      label: 'everything on haiku',
      created_by: owner.userId,
      retired_at: null,
    })
    expect(row!.routing).toEqual({ ...sent.routing, rank_prices: { 'bedrock/claude-haiku-4-5': 5 } })
  })

  it('copies the published routing when given none: a study’s baseline', async () => {
    const res = await create(owner, {})
    expect(res.statusCode).toBe(201)
    const { draft } = res.json() as { draft: Record<string, any> }
    const sent = h.validator.seen.at(-1) as Record<string, any>
    const { rank_prices: _, ...published } = COMPILED.routing
    expect(sent.routing).toEqual({
      ...published,
      model_id: `tuneloop-auto-${draft.id}`,
      use_subscription_models_first: false,
    })
  })

  it('gives every draft an id of its own', async () => {
    const ids = new Set<string>()
    for (let i = 0; i < 3; i++) {
      const res = await create(owner, { routing: ON_HAIKU })
      ids.add((res.json() as { draft: { id: string } }).draft.id)
    }
    expect(ids.size).toBe(3)
  })

  it('is refused with the validator’s errors, and writes nothing', async () => {
    const before = (await drafts(owner.orgId)).length
    h.validator.verdict = {
      ok: false,
      errors: [{ kind: 'UnservableListModel', message: 'routing: default names model `glm-5.3` …' }],
    }
    const res = await create(owner, { routing: { default: ['glm-5.3'] } })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ errors: [{ kind: 'UnservableListModel' }] })
    expect(await drafts(owner.orgId)).toHaveLength(before)
  })

  it('is a 503 when the validator cannot be reached, and writes nothing', async () => {
    const before = (await drafts(owner.orgId)).length
    h.validator.unavailable = true
    const res = await create(owner, { routing: ON_HAIKU })
    expect(res.statusCode).toBe(503)
    expect(await drafts(owner.orgId)).toHaveLength(before)
  })

  it('needs a published configuration', async () => {
    const res = await create(unpublished, { routing: ON_HAIKU })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/publish/i)
    expect(h.validator.seen).toHaveLength(0)
  })

  it('needs a Mining key, since that is the key it is served on', async () => {
    const res = await create(keyless, { routing: ON_HAIKU })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/Mining key/)
    expect(await drafts(keyless.orgId)).toHaveLength(0)
  })

  it('does not take a Mining key that has been revoked', async () => {
    const keyId = await miningKeyOf(rival.orgId)
    await h.db.run(`UPDATE api_keys SET revoked_at = now() WHERE id = $1`, [keyId])
    try {
      const res = await create(rival, { routing: ON_HAIKU })
      expect(res.statusCode).toBe(409)
      expect(await drafts(rival.orgId)).toHaveLength(0)
    } finally {
      await h.db.run(`UPDATE api_keys SET revoked_at = NULL WHERE id = $1`, [keyId])
    }
  })
})

describe('retiring a draft', () => {
  it('stops it being served and keeps the row; once', async () => {
    const made = await create(owner, { routing: ON_HAIKU })
    const { id } = (made.json() as { draft: { id: string } }).draft

    expect((await retire(member, id)).statusCode).toBe(403)
    expect((await retire(rival, id)).statusCode).toBe(404)

    const res = await retire(owner, id)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ retired: true })
    const row = (await drafts(owner.orgId)).find((d) => d.id === id)
    expect(row?.retired_at).not.toBeNull()

    expect((await retire(owner, id)).statusCode).toBe(404)
    expect((await retire(owner, 'nosuchid')).statusCode).toBe(404)
  })
})
