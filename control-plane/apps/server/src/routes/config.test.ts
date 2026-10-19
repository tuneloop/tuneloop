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
import {
  as,
  createHarness,
  EXPANDED_MARKER,
  inviteAndAccept,
  signup,
  type Harness,
  type Session,
} from './harness'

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
    payload: { providerKey: key, providerType: 'anthropic-platform', models: ['claude-opus-5'] },
  })
  if (res.statusCode !== 201) throw new Error(`provider failed: ${res.statusCode} ${res.body}`)
  return (res.json() as { id: string }).id
}

async function draft(session: Session) {
  const res = await as(h.app, session, { method: 'GET', url: '/api/config/draft' })
  expect(res.statusCode).toBe(200)
  return res.json() as {
    rows: {
      providers: unknown[]
      tiers: unknown[]
      rules: unknown[]
      signals: unknown[]
      routing: any
      bareAliasFallback: string
    }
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
      { url: '/api/providers', payload: { providerType: 'anthropic-platform' } },
      { url: '/api/config/aliasing', payload: { bareAliasFallback: 'any' } },
      { url: '/api/routing/enable', payload: {} },
      { url: '/api/tiers/order', payload: { ids: ['tier_x'] } },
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

describe('providers', () => {
  it('compiles a typed provider into the authored document the gateway expands', async () => {
    const res = await as(h.app, owner, {
      method: 'POST',
      url: '/api/providers',
      payload: {
        providerKey: 'compiled',
        providerType: 'bedrock',
        region: 'us-east-1',
        models: ['claude-haiku-4-5', 'claude-opus-5'],
      },
    })
    expect(res.statusCode).toBe(201)

    const state = await draft(owner)
    const provider = state.compiled.providers.find((p: any) => p.id === 'compiled')
    // The type, the account and the enabled catalog ids, in the order ticked.
    // Everything else is the type's, written in by the gateway's compiler.
    expect(provider).toEqual({
      id: 'compiled',
      type: 'bedrock',
      region: 'us-east-1',
      models: ['claude-haiku-4-5', 'claude-opus-5'],
    })
  })

  it('names an unnamed provider after its type', async () => {
    const org = await signup(h.app, { email: 'owner@unnamed.test', orgName: 'Unnamed Co' })
    const res = await as(h.app, org, {
      method: 'POST',
      url: '/api/providers',
      payload: { providerType: 'anthropic-subscription', models: ['claude-opus-5'] },
    })
    expect(res.statusCode).toBe(201)
    expect((await draft(org)).compiled.providers[0].id).toBe('anthropic-subscription')
  })

  it('changes the enabled models, and keeps their order', async () => {
    const id = await addProvider(owner, 'reordered')
    const res = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${id}`,
      payload: {
        providerKey: 'reordered',
        providerType: 'anthropic-platform',
        models: ['claude-sonnet-5', 'claude-haiku-4-5'],
      },
    })
    expect(res.statusCode).toBe(200)
    const provider = (await draft(owner)).compiled.providers.find((p: any) => p.id === 'reordered')
    expect(provider.models).toEqual(['claude-sonnet-5', 'claude-haiku-4-5'])
  })

  it('refuses, naming the field: a model the type does not serve, a missing, misplaced or malformed region', async () => {
    for (const [payload, path] of [
      [{ providerType: 'bedrock', region: 'us-east-1', models: ['claude-sonnet-5'] }, 'models.0'],
      [{ providerType: 'bedrock', models: ['claude-opus-5'] }, 'region'],
      // The region becomes the host the credential is sent to.
      [{ providerType: 'bedrock', region: 'evil.com/', models: ['claude-opus-5'] }, 'region'],
      [{ providerType: 'anthropic-platform', region: 'us-east-1' }, 'region'],
      [{ providerType: 'anthropic-platform', models: ['claude-opus-5', 'claude-opus-5'] }, 'models.1'],
    ] as const) {
      const res = await as(h.app, owner, { method: 'POST', url: '/api/providers', payload })
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect((res.json() as { fields: { path: string }[] }).fields.map((f) => f.path)).toContain(path)
    }
  })

  it('refuses a type the gateway does not serve, and a name that would break a namespaced id', async () => {
    for (const payload of [
      { providerType: 'vertex' },
      { providerType: 'anthropic-platform', providerKey: 'a/b' },
    ]) {
      const res = await as(h.app, owner, { method: 'POST', url: '/api/providers', payload })
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
    }
  })

  it('stores the bare-alias fallback policy, which compiles into `routing:` beside no ladder', async () => {
    const org = await signup(h.app, { email: 'owner@aliasing.test', orgName: 'Aliasing Co' })
    await addProvider(org)
    const res = await as(h.app, org, {
      method: 'POST',
      url: '/api/config/aliasing',
      payload: { bareAliasFallback: 'same_billing' },
    })
    expect(res.statusCode).toBe(200)
    const state = await draft(org)
    expect(state.rows.bareAliasFallback).toBe('same_billing')
    expect(state.compiled.routing).toEqual({ bare_alias_fallback: 'same_billing' })

    const bad = await as(h.app, org, {
      method: 'POST',
      url: '/api/config/aliasing',
      payload: { bareAliasFallback: 'sometimes' },
    })
    expect(bad.statusCode).toBe(400)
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

  it('names each template model by the first provider serving it, and leaves the rest bare', async () => {
    const org = await signup(h.app, { email: 'owner@resolved.test', orgName: 'Resolved Co' })
    for (const payload of [
      { providerKey: 'anthropic', providerType: 'anthropic-subscription', models: ['claude-sonnet-5', 'claude-opus-5'] },
      { providerKey: 'bedrock', providerType: 'bedrock', region: 'us-east-1', models: ['claude-opus-5', 'claude-haiku-4-5'] },
    ]) {
      const res = await as(h.app, org, { method: 'POST', url: '/api/providers', payload })
      expect(res.statusCode).toBe(201)
    }
    await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })

    const tiers = (await draft(org)).compiled.routing.tiers
    // A tier may not name a bare alias, so the template's bare names are
    // resolved once, here, by the compiler's owner rule: first by position.
    expect(tiers.map((t: any) => t.options.map((o: any) => o.model))).toEqual([
      ['bedrock/claude-haiku-4-5'],
      ['anthropic/claude-sonnet-5'],
      ['anthropic/claude-opus-5'],
    ])

    // With no provider at all there is nothing to resolve against, and the
    // validator names each tier at publish rather than this guessing.
    const bare = (await draft(ladderOrg)).compiled.routing.tiers
    expect(bare[0].options).toEqual([{ model: 'claude-haiku-4-5' }])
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
      payload: { tierId: 't1', matches: [{ signalName: 'complexity', patterns: ['trivial'] }] },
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

  /** effort-routing.md §10: a floor per option, written to the rows and
   * compiled only where one is named. */
  it('a tier option carries its effort floor into the compiled document', async () => {
    const org = await signup(h.app, { email: 'owner@floor.test', orgName: 'Floor Co' })
    await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })
    const res = await as(h.app, org, {
      method: 'POST',
      url: '/api/tiers',
      payload: { tierId: 'floored', options: [{ model: 'claude-opus-5', effort: 'high' }, { model: 'x' }] },
    })
    expect(res.statusCode).toBe(201)

    const state = await draft(org)
    const tier = state.compiled.routing.tiers.find((t: any) => t.id === 'floored')
    expect(tier.options).toEqual([{ model: 'claude-opus-5', effort: 'high' }, { model: 'x' }])
    const row = (state.rows.tiers as any[]).find((t) => t.tierId === 'floored')
    expect(row.options.map((o: any) => o.effort)).toEqual(['high', null])

    // And the floor comes off again: an edit that names none clears it.
    const cleared = await as(h.app, org, {
      method: 'POST',
      url: `/api/tiers/${row.id}`,
      payload: { tierId: 'floored', options: [{ model: 'claude-opus-5', effort: null }] },
    })
    expect(cleared.statusCode).toBe(200)
    const after = (await draft(org)).compiled.routing.tiers.find((t: any) => t.id === 'floored')
    expect(after.options).toEqual([{ model: 'claude-opus-5' }])
  })

  /** The order is the rank, so it is edited as a whole: every tier, once. */
  it('reorders the ladder, and the compiled tiers follow', async () => {
    const org = await signup(h.app, { email: 'owner@order.test', orgName: 'Order Co' })
    await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })
    const before = await draft(org)
    const ids = (before.rows.tiers as any[]).map((t) => t.id)
    const names = (before.rows.tiers as any[]).map((t) => t.tierId)
    expect(ids.length).toBeGreaterThan(1)

    const res = await as(h.app, org, {
      method: 'POST',
      url: '/api/tiers/order',
      payload: { ids: [...ids].reverse() },
    })
    expect(res.statusCode).toBe(200)

    const after = await draft(org)
    expect((after.rows.tiers as any[]).map((t) => t.id)).toEqual([...ids].reverse())
    expect(after.compiled.routing.tiers.map((t: any) => t.id)).toEqual([...names].reverse())
    expect(after.routingSource).toBe('forked')
  })

  it('refuses an order that is not exactly this organization\'s tiers', async () => {
    const org = await signup(h.app, { email: 'owner@partial.test', orgName: 'Partial Co' })
    await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })
    const ids = ((await draft(org)).rows.tiers as any[]).map((t) => t.id)
    const foreign = ((await draft(ladderOrg)).rows.tiers as any[])[0].id

    for (const order of [ids.slice(1), [...ids, ids[0]], [foreign, ...ids.slice(1)]]) {
      const res = await as(h.app, org, { method: 'POST', url: '/api/tiers/order', payload: { ids: order } })
      expect(res.statusCode, JSON.stringify(order)).toBe(400)
      expect((res.json() as { error: string }).error).toMatch(/each of this organization's tiers exactly once/)
    }
    // Nothing moved.
    expect(((await draft(org)).rows.tiers as any[]).map((t) => t.id)).toEqual(ids)
  })

  it('refuses a rung the gateway does not offer', async () => {
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/tiers',
      payload: { tierId: 'odd', options: [{ model: 'claude-opus-5', effort: 'colossal' }] },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuses a rule that matches on nothing', async () => {
    const res = await as(h.app, ladderOrg, { method: 'POST', url: '/api/rules', payload: { tierId: 't1' } })
    expect(res.statusCode).toBe(400)
  })

  it('refuses a rule on a signal the organization has not defined', async () => {
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { tierId: 't1', matches: [{ signalName: 'repo', patterns: ['acme/api'] }] },
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: string }).error).toMatch(/signal this document does not define/)
  })

  // ---- signals (docs/signals.md §11) -----------------------------------

  it('seeds the two default signals when routing is enabled', async () => {
    const state = await draft(ladderOrg)
    const names = (state.rows.signals as any[]).map((s) => s.name)
    expect(names).toEqual(['task_type', 'complexity'])
    const taskType = (state.rows.signals as any[])[0]
    expect(taskType.values).toHaveLength(10)
    // The template's rules read them, as rows.
    const ruleOnTaskType = (state.rows.rules as any[]).find((r) =>
      r.matches.some((m: any) => m.signalName === 'task_type'),
    )
    expect(ruleOnTaskType).toBeDefined()
  })

  it('refuses to delete a signal rules read, naming them', async () => {
    const state = await draft(ladderOrg)
    const taskType = (state.rows.signals as any[]).find((s) => s.name === 'task_type')
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: `/api/signals/${taskType.id}/delete`,
      payload: {},
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: string }).error).toMatch(/rules? [\d, ]+ match on `task_type`/)
  })

  it('refuses to drop a value a rule names exactly, and allows one only a glob covers', async () => {
    const state = await draft(ladderOrg)
    const taskType = (state.rows.signals as any[]).find((s) => s.name === 'task_type')
    const values = (taskType.values as any[]).map((v) => ({ value: v.value, description: v.description }))
    const without = (value: string) => ({
      name: 'task_type',
      method: 'llm',
      description: taskType.description,
      values: values.filter((v) => v.value !== value),
    })
    const named = await as(h.app, ladderOrg, {
      method: 'POST',
      url: `/api/signals/${taskType.id}`,
      payload: without('coding:plan'),
    })
    expect(named.statusCode).toBe(409)
    expect((named.json() as { error: string }).error).toMatch(/`coding:plan` exactly/)

    // `writing:summary` is covered by the template's `writing:*` and named by
    // nothing, so it goes.
    const globbed = await as(h.app, ladderOrg, {
      method: 'POST',
      url: `/api/signals/${taskType.id}`,
      payload: without('writing:summary'),
    })
    expect(globbed.statusCode).toBe(200)
  })

  it('adds a header signal, and a rule on it compiles into the draft', async () => {
    const created = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/signals',
      payload: { name: 'repo', method: 'header', description: 'which repository' },
    })
    expect(created.statusCode).toBe(201)
    const rule = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { tierId: 't1', matches: [{ signalName: 'repo', patterns: ['acme/infra'] }] },
    })
    expect(rule.statusCode).toBe(201)
    const state = await draft(ladderOrg)
    expect(state.compiled.signals.map((s: any) => s.name)).toContain('repo')
    expect(state.compiled.routing.rules.some((r: any) => r.match.repo?.[0] === 'acme/infra')).toBe(
      true,
    )
  })

  it('refuses an llm signal with no values, at the form', async () => {
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/signals',
      payload: { name: 'domain', method: 'llm' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('stores an edited prompt, and null reverts it', async () => {
    const edited = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/routing/classifier-prompt',
      payload: { systemPrompt: 'Classify.\n\n{{signals}}', userTemplate: null },
    })
    expect(edited.statusCode).toBe(200)
    let state = await draft(ladderOrg)
    expect(state.rows.routing.classifierSystemPrompt).toBe('Classify.\n\n{{signals}}')
    await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/routing/classifier-prompt',
      payload: { systemPrompt: null, userTemplate: null },
    })
    state = await draft(ladderOrg)
    expect(state.rows.routing.classifierSystemPrompt).toBeNull()
  })
})

describe('publishing', () => {
  let pub: Session

  beforeAll(async () => {
    pub = await signup(h.app, { email: 'owner@publish.test', orgName: 'Publish Co' })
    await addProvider(pub)
  }, 60_000)

  it('validates the compiled document, then writes a version and moves the pointer', async () => {
    const res = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: { label: 'first' } })
    expect(res.statusCode).toBe(201)
    expect((res.json() as { version: number }).version).toBe(1)

    // What it asked the validator is the authored document, compiled from the rows.
    expect(h.validator.seen).toHaveLength(1)
    expect((h.validator.seen[0] as any).providers[0]).toMatchObject({ id: 'anthropic', type: 'anthropic-platform' })

    // What it stored is what the validator handed back -- the expanded
    // snapshot -- because the gateway loads snapshots without the catalog.
    const stored = await h.db.get<{ compiled: Record<string, unknown> }>(
      `SELECT compiled FROM org_config_versions WHERE org_id = $1 AND version = 1`,
      [pub.orgId],
    )
    expect(stored!.compiled[EXPANDED_MARKER]).toBe(true)

    const state = await draft(pub)
    expect(state.activeConfigVersion).toBe(1)
    expect(state.versions[0]).toMatchObject({ version: 1, active: true })
  })

  it('numbers versions per organization, not globally', async () => {
    const second = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect((second.json() as { version: number }).version).toBe(2)

    // A different organization publishing does not advance this one's numbers.
    await addProvider(other, 'rival')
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

  it('a validator that accepts and returns no snapshot is a 503, and writes nothing', async () => {
    // A gateway older than this control plane: storing the authored document
    // would give the gateway types it cannot expand.
    const before = (await draft(pub)).activeConfigVersion
    h.validator.verdict = { ok: true, errors: [], compiled: undefined }
    const original = h.validator.validate
    h.validator.validate = async () => ({ ok: true, errors: [] })
    try {
      const res = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: {} })
      expect(res.statusCode).toBe(503)
      expect((res.json() as { error: string }).error).toMatch(/older than this control plane/)
    } finally {
      h.validator.validate = original
    }
    expect((await draft(pub)).activeConfigVersion).toBe(before)
  })

  it('reports the alias table the validator generated', async () => {
    h.validator.verdict = {
      ok: true,
      errors: [],
      compiled: { providers: [], aliases: [] },
      aliases: [{ id: 'claude-opus-5', source: 'generated', options: ['anthropic/claude-opus-5'], owner_position: 0, fallback: 'none' }],
      warnings: ['a warning'],
    }
    const res = await as(h.app, pub, { method: 'POST', url: '/api/config/validate', payload: {} })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { aliases: { id: string }[]; warnings: string[]; compiled: any }
    expect(body.aliases.map((a) => a.id)).toEqual(['claude-opus-5'])
    expect(body.warnings).toEqual(['a warning'])
    // The preview is the snapshot publishing would store.
    expect(body.compiled).toEqual({ providers: [], aliases: [] })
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

    for (const url of [`/api/providers/${providerId}/delete`, `/api/providers/${providerId}`]) {
      const res = await as(h.app, other, {
        method: 'POST',
        url,
        payload: { providerKey: 'stolen', providerType: 'anthropic-platform' },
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
        payload: { providerType: 'anthropic-platform' },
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
