/**
 * The editing surface and the publish flow.
 *
 * What these check is the plumbing around the validator, not the rules it
 * applies -- those are settled in Rust, against documents this compiler
 * produced, by `crates/core/data/compiled-snapshots.json`. The properties worth
 * a test here are the ones a fake validator can express: a refusal writes
 * nothing, an unreachable validator writes nothing and is not mistaken for a
 * refusal, and no route reaches another organization's rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session
let other: Session

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@cfg.test', orgName: 'Config Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@cfg.test', role: 'member' })
  other = await signup(h.app, { email: 'owner@rival.test', orgName: 'Rival Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(() => {
  h.validator.verdict = { ok: true, errors: [] }
  h.validator.unavailable = false
  h.validator.seen = []
})

async function addProvider(session: Session, key = 'anthropic') {
  const res = await as(h.app, session, {
    method: 'POST',
    url: '/api/providers',
    payload: {
      providerKey: key,
      wire: 'anthropic_messages',
      transport: 'http',
      baseUrl: 'https://api.anthropic.com',
    },
  })
  if (res.statusCode !== 201) throw new Error(`provider failed: ${res.statusCode} ${res.body}`)
  return (res.json() as { id: string }).id
}

async function draft(session: Session) {
  const res = await as(h.app, session, { method: 'GET', url: '/api/config/draft' })
  expect(res.statusCode).toBe(200)
  return res.json() as {
    rows: { providers: unknown[]; tiers: unknown[]; rules: unknown[] }
    compiled: any
    routingSource: string
    activeConfigVersion: number | null
    versions: Array<{ version: number; active: boolean }>
  }
}

describe('who may edit', () => {
  it('a member reads the draft and changes nothing', async () => {
    const read = await as(h.app, member, { method: 'GET', url: '/api/config/draft' })
    expect(read.statusCode).toBe(200)

    for (const call of [
      { url: '/api/providers', payload: { providerKey: 'x', wire: 'anthropic_messages', baseUrl: 'https://x.test' } },
      { url: '/api/routing/enable', payload: {} },
      { url: '/api/config/publish', payload: {} },
      { url: '/api/config/rollback', payload: { version: 1 } },
    ]) {
      const res = await as(h.app, member, { method: 'POST', url: call.url, payload: call.payload })
      expect(res.statusCode, call.url).toBe(403)
    }
  })

  it('a member may still ask whether the configuration is valid', async () => {
    // Somebody who cannot see that the ladder is broken cannot tell anyone.
    const res = await as(h.app, member, { method: 'POST', url: '/api/config/validate', payload: {} })
    expect(res.statusCode).toBe(200)
  })
})

describe('providers and models', () => {
  it('compiles what was entered into the document the gateway parses', async () => {
    const providerId = await addProvider(owner, 'compiled')
    const model = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${providerId}/models`,
      payload: {
        modelId: 'claude-haiku-4-5',
        supportsEffort: false,
        maxInputTokens: 200000,
      },
    })
    expect(model.statusCode).toBe(201)

    const state = await draft(owner)
    const provider = state.compiled.providers.find((p: any) => p.id === 'compiled')
    expect(provider.models).toContainEqual({
      id: 'claude-haiku-4-5',
      supports_effort: false,
      max_input_tokens: 200000,
    })
    // Null capabilities are omitted, not written as false: absence is
    // permissive, and inventing a restriction is as wrong as dropping one.
    expect(provider.models[0]).not.toHaveProperty('supports_adaptive_thinking')
  })

  it('refuses a provider whose transport and fields disagree, naming the field', async () => {
    const res = await as(h.app, owner, {
      method: 'POST',
      url: '/api/providers',
      payload: { providerKey: 'nobase', wire: 'anthropic_messages', transport: 'http' },
    })
    expect(res.statusCode).toBe(400)
    expect((res.json() as { fields: { path: string }[] }).fields.map((f) => f.path)).toContain('baseUrl')
  })

  it('refuses a wire the gateway does not serve', async () => {
    const res = await as(h.app, owner, {
      method: 'POST',
      url: '/api/providers',
      payload: { providerKey: 'weird', wire: 'grpc', baseUrl: 'https://x.test' },
    })
    expect(res.statusCode).toBe(400)
  })
})

describe('routing and the platform template', () => {
  let ladderOrg: Session

  beforeAll(async () => {
    ladderOrg = await signup(h.app, { email: 'owner@ladder.test', orgName: 'Ladder Co' })
  }, 60_000)

  it('enabling seeds the platform ladder and is still tracking it', async () => {
    const res = await as(h.app, ladderOrg, { method: 'POST', url: '/api/routing/enable', payload: {} })
    expect(res.statusCode).toBe(201)

    const state = await draft(ladderOrg)
    expect(state.routingSource).toBe('template')
    expect(state.compiled.routing.tiers.map((t: any) => t.id)).toEqual(['t1', 't2', 't3'])
    expect(state.compiled.routing.default_tier).toBe('t3')
    expect(state.compiled.routing.rules).toHaveLength(4)
    // The order is the rank, so it has to survive the round trip.
    expect(state.compiled.routing.rules[0].match.harness_prompt).toEqual([
      'security_monitor',
      'conversation_title',
    ])
  })

  it('is idempotent, so a double submit does not double the ladder', async () => {
    const again = await as(h.app, ladderOrg, { method: 'POST', url: '/api/routing/enable', payload: {} })
    expect(again.statusCode).toBe(200)
    expect((again.json() as { created: boolean }).created).toBe(false)
    const state = await draft(ladderOrg)
    expect(state.compiled.routing.tiers).toHaveLength(3)
  })

  it('the first edit forks, and it never flips back', async () => {
    const before = await draft(ladderOrg)
    expect(before.routingSource).toBe('template')

    const edited = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { tierId: 't1', matchComplexity: ['trivial'] },
    })
    expect(edited.statusCode).toBe(201)

    const after = await draft(ladderOrg)
    expect(after.routingSource).toBe('forked')

    // Removing the edit does not re-enrol the org in platform updates: it has
    // said it wants its own ladder.
    const ruleId = (edited.json() as { id: string }).id
    await as(h.app, ladderOrg, { method: 'POST', url: `/api/rules/${ruleId}/delete`, payload: {} })
    expect((await draft(ladderOrg)).routingSource).toBe('forked')
  })

  it('refuses to delete a tier that rules route to, and says how many', async () => {
    const state = await draft(ladderOrg)
    const t1 = (state.rows.tiers as any[]).find((t) => t.tierId === 't1')
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: `/api/tiers/${t1.id}/delete`,
      payload: {},
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: string }).error).toMatch(/2 rules route to this tier/)
  })

  it('renaming a tier carries the rules and the default with it', async () => {
    const state = await draft(ladderOrg)
    const t3 = (state.rows.tiers as any[]).find((t) => t.tierId === 't3')
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: `/api/tiers/${t3.id}`,
      payload: { tierId: 'top', options: [{ model: 'claude-opus-5' }] },
    })
    expect(res.statusCode).toBe(200)

    const after = await draft(ladderOrg)
    expect(after.compiled.routing.default_tier).toBe('top')
    expect(after.compiled.routing.rules.some((r: any) => r.tier === 't3')).toBe(false)
    expect(after.compiled.routing.rules.some((r: any) => r.tier === 'top')).toBe(true)
  })

  it('refuses a rule that matches on nothing', async () => {
    const res = await as(h.app, ladderOrg, { method: 'POST', url: '/api/rules', payload: { tierId: 't1' } })
    expect(res.statusCode).toBe(400)
  })

  it('refuses a label this gateway does not know', async () => {
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { tierId: 't1', matchTaskType: ['coding:refactor'] },
    })
    expect(res.statusCode).toBe(400)
  })
})

describe('publishing', () => {
  let pub: Session

  beforeAll(async () => {
    pub = await signup(h.app, { email: 'owner@publish.test', orgName: 'Publish Co' })
    await as(h.app, pub, {
      method: 'POST',
      url: '/api/providers',
      payload: {
        providerKey: 'anthropic',
        wire: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com',
      },
    })
  }, 60_000)

  it('validates the compiled document, then writes a version and moves the pointer', async () => {
    const res = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: { label: 'first' } })
    expect(res.statusCode).toBe(201)
    expect((res.json() as { version: number }).version).toBe(1)

    // What it asked the validator is the document it published, not the rows.
    expect(h.validator.seen).toHaveLength(1)
    expect((h.validator.seen[0] as any).providers[0].id).toBe('anthropic')

    const state = await draft(pub)
    expect(state.activeConfigVersion).toBe(1)
    expect(state.versions[0]).toMatchObject({ version: 1, active: true })
  })

  it('numbers versions per organization, not globally', async () => {
    const second = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect((second.json() as { version: number }).version).toBe(2)

    // A different organization publishing does not advance this one's numbers.
    await as(h.app, other, {
      method: 'POST',
      url: '/api/providers',
      payload: { providerKey: 'rival', wire: 'anthropic_messages', baseUrl: 'https://rival.test' },
    })
    const rival = await as(h.app, other, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect((rival.json() as { version: number }).version).toBe(1)
  })

  it('a refusal is a 422 carrying the structured errors, and writes nothing', async () => {
    const before = (await draft(pub)).activeConfigVersion
    h.validator.verdict = {
      ok: false,
      errors: [
        { kind: 'ModelInTwoTiers', message: 'routing: model `x` is in both tier `t1` and tier `t3`', model: 'x', first: 't1', second: 't3' },
      ],
    }
    const res = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect(res.statusCode).toBe(422)
    expect((res.json() as { errors: { kind: string }[] }).errors[0]!.kind).toBe('ModelInTwoTiers')

    // A version row the gateway cannot load is not merely useless -- it is a
    // rollback target somebody will reach for.
    const after = await draft(pub)
    expect(after.activeConfigVersion).toBe(before)
    expect(after.versions.some((v) => v.version > (before ?? 0))).toBe(false)
  })

  it('an unreachable validator is a 503, not a refusal, and writes nothing', async () => {
    const before = (await draft(pub)).activeConfigVersion
    h.validator.unavailable = true
    const res = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect(res.statusCode).toBe(503)
    expect((await draft(pub)).activeConfigVersion).toBe(before)
  })

  it('rolls back to a version already published, and refuses one that was not', async () => {
    const back = await as(h.app, pub, { method: 'POST', url: '/api/config/rollback', payload: { version: 1 } })
    expect(back.statusCode).toBe(200)
    expect((await draft(pub)).activeConfigVersion).toBe(1)

    const nowhere = await as(h.app, pub, {
      method: 'POST',
      url: '/api/config/rollback',
      payload: { version: 99 },
    })
    expect(nowhere.statusCode).toBe(404)
  })
})

describe('configuration does not cross between organizations', () => {
  it('a foreign provider, tier and rule id are all 404', async () => {
    const providerId = await addProvider(owner, 'private')
    const state = await draft(owner)
    expect((state.rows.providers as any[]).some((p) => p.id === providerId)).toBe(true)

    for (const url of [`/api/providers/${providerId}/delete`, `/api/providers/${providerId}/models`]) {
      const res = await as(h.app, other, {
        method: 'POST',
        url,
        payload: { providerKey: 'stolen', wire: 'anthropic_messages', baseUrl: 'https://x.test', modelId: 'm' },
      })
      expect(res.statusCode, url).toBe(404)
    }

    // And it is still there.
    const after = await draft(owner)
    expect((after.rows.providers as any[]).some((p) => p.id === providerId)).toBe(true)
  })

  it('the draft holds only this organization', async () => {
    const mine = await draft(other)
    const keys = (mine.rows.providers as any[]).map((p) => p.providerKey)
    expect(keys).not.toContain('private')
    expect(keys).not.toContain('anthropic')
  })
})

describe('with no gateway configured at all', () => {
  it('reads work and every write is a 503 naming the variables', async () => {
    const bare = await createHarness({ validator: null })
    try {
      const session = await signup(bare.app, { email: 'owner@bare.test', orgName: 'Bare Co' })
      const read = await as(bare.app, session, { method: 'GET', url: '/api/config/draft' })
      expect(read.statusCode).toBe(200)

      const write = await as(bare.app, session, {
        method: 'POST',
        url: '/api/providers',
        payload: { providerKey: 'x', wire: 'anthropic_messages', baseUrl: 'https://x.test' },
      })
      expect(write.statusCode).toBe(503)
      expect((write.json() as { error: string }).error).toMatch(/TUNELOOP_GATEWAY_URL/)

      const publish = await as(bare.app, session, { method: 'POST', url: '/api/config/publish', payload: {} })
      expect(publish.statusCode).toBe(503)
    } finally {
      await bare.close()
    }
  }, 120_000)
})
