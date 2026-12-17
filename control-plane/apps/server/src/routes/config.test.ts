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
import { publishSnapshot } from '@tuneloop/cp-store'
import { as, createHarness, EXPANDED_MARKER, inviteAndAccept, signup, type Harness, type Session } from './harness'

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

/** The routing settings as the form sends them: the routing row and the
 * default list, which lives in its own table. */
function settingsOf(state: Awaited<ReturnType<typeof draft>>) {
  return { ...state.rows.routing, defaultModels: state.rows.defaultModels.map((m) => m.model) }
}

async function draft(session: Session) {
  const res = await as(h.app, session, { method: 'GET', url: '/api/config/draft' })
  expect(res.statusCode).toBe(200)
  return res.json() as {
    rows: {
      providers: unknown[]
      defaultModels: Array<{ model: string; position: number }>
      rules: unknown[]
      signals: unknown[]
      routing: any
      bareAliasFallback: string
    }
    compiled: any
    routingSource: string
    activeConfigVersion: number | null
    versions: Array<{ version: number; active: boolean; restorable: boolean }>
    unpublished: string[]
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

  it('names an unnamed provider after its type, using `-api` for `-platform` types', async () => {
    const org = await signup(h.app, { email: 'owner@unnamed.test', orgName: 'Unnamed Co' })
    const sub = await as(h.app, org, {
      method: 'POST',
      url: '/api/providers',
      payload: { providerType: 'anthropic-subscription', models: ['claude-opus-5'] },
    })
    expect(sub.statusCode).toBe(201)
    const apiProv = await as(h.app, org, {
      method: 'POST',
      url: '/api/providers',
      payload: { providerType: 'anthropic-platform', models: ['claude-opus-5'] },
    })
    expect(apiProv.statusCode).toBe(201)
    expect((await draft(org)).compiled.providers.map((p: any) => p.id)).toEqual([
      'anthropic-subscription',
      'anthropic-api',
    ])

    // Reorder providers so `anthropic-api` serves bare model names first.
    const ids = ((await draft(org)).rows.providers as Array<{ id: string }>).map((p) => p.id).reverse()
    const reordered = await as(h.app, org, { method: 'POST', url: '/api/providers/reorder', payload: { ids } })
    expect(reordered.statusCode).toBe(200)
    expect((await draft(org)).compiled.providers.map((p: any) => p.id)).toEqual([
      'anthropic-api',
      'anthropic-subscription',
    ])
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
    for (const payload of [{ providerType: 'vertex' }, { providerType: 'anthropic-platform', providerKey: 'a/b' }]) {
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

  it('enabling seeds the platform lists and is still tracking them', async () => {
    const res = await as(h.app, ladderOrg, { method: 'POST', url: '/api/routing/enable', payload: {} })
    expect(res.statusCode).toBe(201)

    const state = await draft(ladderOrg)
    expect(state.routingSource).toBe('template')
    expect(state.compiled.routing).not.toHaveProperty('tiers')
    expect(state.compiled.routing.default).toEqual(['claude-opus-5'])
    expect(state.compiled.routing.rules).toHaveLength(4)
    // Rule order is what file order means, so it has to survive the round trip.
    expect(state.compiled.routing.rules[0].match.harness_prompt).toEqual(['security_monitor', 'conversation_title'])
    expect(state.compiled.routing.rules.map((r: any) => r.models)).toEqual([
      ['claude-haiku-4-5'],
      ['claude-haiku-4-5'],
      ['claude-sonnet-5'],
      ['claude-opus-5'],
    ])
  })

  it('names each template model by the first provider serving it, and leaves the rest bare', async () => {
    const org = await signup(h.app, { email: 'owner@resolved.test', orgName: 'Resolved Co' })
    for (const payload of [
      {
        providerKey: 'anthropic',
        providerType: 'anthropic-subscription',
        models: ['claude-sonnet-5', 'claude-opus-5'],
      },
      {
        providerKey: 'bedrock',
        providerType: 'bedrock',
        region: 'us-east-1',
        models: ['claude-opus-5', 'claude-haiku-4-5'],
      },
    ]) {
      const res = await as(h.app, org, { method: 'POST', url: '/api/providers', payload })
      expect(res.statusCode).toBe(201)
    }
    await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })

    const routing = (await draft(org)).compiled.routing
    // A list may not name a bare alias, so the template's bare names are
    // resolved once, here, by the compiler's owner rule: first by position.
    expect(routing.default).toEqual(['anthropic/claude-opus-5'])
    expect(routing.rules.map((r: any) => r.models)).toEqual([
      ['bedrock/claude-haiku-4-5'],
      ['bedrock/claude-haiku-4-5'],
      ['anthropic/claude-sonnet-5'],
      ['anthropic/claude-opus-5'],
    ])

    // With no provider at all there is nothing to resolve against, and the
    // validator names each list at publish rather than this guessing.
    const bare = (await draft(ladderOrg)).compiled.routing
    expect(bare.rules[0].models).toEqual(['claude-haiku-4-5'])
  })

  it('is idempotent, so a double submit does not double the rules', async () => {
    const again = await as(h.app, ladderOrg, { method: 'POST', url: '/api/routing/enable', payload: {} })
    expect(again.statusCode).toBe(200)
    expect((again.json() as { created: boolean }).created).toBe(false)
    const state = await draft(ladderOrg)
    expect(state.compiled.routing.rules).toHaveLength(4)
    expect(state.compiled.routing.default).toEqual(['claude-opus-5'])
  })

  it('the first edit forks, and it never flips back', async () => {
    const before = await draft(ladderOrg)
    expect(before.routingSource).toBe('template')

    const edited = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { models: ['claude-haiku-4-5'], matches: [{ signalName: 'complexity', patterns: ['trivial'] }] },
    })
    expect(edited.statusCode).toBe(201)

    const after = await draft(ladderOrg)
    expect(after.routingSource).toBe('forked')

    // Removing the edit does not re-enrol the org in platform updates: it has
    // said it wants its own routing.
    const ruleId = (edited.json() as { id: string }).id
    await as(h.app, ladderOrg, { method: 'POST', url: `/api/rules/${ruleId}/delete`, payload: {} })
    expect((await draft(ladderOrg)).routingSource).toBe('forked')
  })

  /** docs/internal/tierless-routing.md: there are no tiers to edit, so `/api/tiers`
   * is gone rather than kept answering for a shape nothing reads. */
  it('has no tier routes', async () => {
    const res = await as(h.app, ladderOrg, { method: 'POST', url: '/api/tiers', payload: {} })
    expect(res.statusCode).toBe(404)
  })

  it('the routing settings replace the default list, in the order given', async () => {
    const state = await draft(ladderOrg)
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/routing',
      payload: { ...settingsOf(state), defaultModels: ['claude-sonnet-5', 'claude-opus-5'] },
    })
    expect(res.statusCode).toBe(200)
    const after = await draft(ladderOrg)
    expect(after.compiled.routing.default).toEqual(['claude-sonnet-5', 'claude-opus-5'])
    expect(after.rows.defaultModels.map((m) => m.model)).toEqual(['claude-sonnet-5', 'claude-opus-5'])
  })

  it("a rule's models are replaced in the order given", async () => {
    const created = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { models: ['claude-haiku-4-5'], matches: [{ signalName: 'task_type', patterns: ['other'] }] },
    })
    expect(created.statusCode).toBe(201)
    const id = (created.json() as { id: string }).id
    const updated = await as(h.app, ladderOrg, {
      method: 'POST',
      url: `/api/rules/${id}`,
      payload: {
        models: ['claude-sonnet-5', 'claude-haiku-4-5'],
        matches: [{ signalName: 'task_type', patterns: ['other'] }],
      },
    })
    expect(updated.statusCode).toBe(200)
    const rule = (await draft(ladderOrg)).compiled.routing.rules.find((r: any) => r.match.task_type?.[0] === 'other')
    expect(rule.models).toEqual(['claude-sonnet-5', 'claude-haiku-4-5'])
    await as(h.app, ladderOrg, { method: 'POST', url: `/api/rules/${id}/delete`, payload: {} })
  })

  it('refuses a rule that matches on nothing, names no model, or names one twice', async () => {
    const empty = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { models: ['claude-haiku-4-5'] },
    })
    expect(empty.statusCode).toBe(400)
    const match = [{ signalName: 'complexity', patterns: ['trivial'] }]
    for (const models of [[], ['claude-haiku-4-5', 'claude-haiku-4-5']]) {
      const res = await as(h.app, ladderOrg, { method: 'POST', url: '/api/rules', payload: { models, matches: match } })
      expect(res.statusCode, JSON.stringify(models)).toBe(400)
    }
  })

  it('refuses a rule on a signal the organization has not defined', async () => {
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { models: ['claude-haiku-4-5'], matches: [{ signalName: 'repo', patterns: ['acme/api'] }] },
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: string }).error).toMatch(/signal this document does not define/)
  })

  // ---- signals (docs/internal/signals.md §11) -----------------------------------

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
      payload: { models: ['claude-haiku-4-5'], matches: [{ signalName: 'repo', patterns: ['acme/infra'] }] },
    })
    expect(rule.statusCode).toBe(201)
    const state = await draft(ladderOrg)
    expect(state.compiled.signals.map((s: any) => s.name)).toContain('repo')
    expect(state.compiled.routing.rules.some((r: any) => r.match.repo?.[0] === 'acme/infra')).toBe(true)
  })

  it('refuses `not-enough-data` as a value, which every llm signal already answers', async () => {
    const res = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/signals',
      payload: { name: 'domain', method: 'llm', values: [{ value: 'billing' }, { value: 'not-enough-data' }] },
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.stringify(res.json())).toMatch(/reserved/)
  })

  it('takes a rule on `not-enough-data`, which no signal lists, into the draft', async () => {
    const rule = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/rules',
      payload: { models: ['claude-haiku-4-5'], matches: [{ signalName: 'complexity', patterns: ['not-enough-data'] }] },
    })
    expect(rule.statusCode).toBe(201)
    const state = await draft(ladderOrg)
    expect(state.compiled.routing.rules.some((r: any) => r.match.complexity?.[0] === 'not-enough-data')).toBe(true)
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

  // Null is "not chosen", which the gateway's compiler resolves at publish.
  it('stores subscriptions-first, and null leaves it to the compiler', async () => {
    const saved = settingsOf(await draft(ladderOrg))
    expect(saved.useSubscriptionModelsFirst).toBeNull()
    expect((await draft(ladderOrg)).compiled.routing).not.toHaveProperty('use_subscription_models_first')

    const off = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/routing',
      payload: { ...saved, useSubscriptionModelsFirst: false },
    })
    expect(off.statusCode).toBe(200)
    let state = await draft(ladderOrg)
    expect(state.rows.routing.useSubscriptionModelsFirst).toBe(false)
    expect(state.compiled.routing.use_subscription_models_first).toBe(false)

    await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/routing',
      payload: { ...saved, useSubscriptionModelsFirst: null },
    })
    state = await draft(ladderOrg)
    expect(state.rows.routing.useSubscriptionModelsFirst).toBeNull()
  })

  // docs/internal/classifier-not-enough-data.md §3: re-runs are always on, and an
  // organization only moves the numbers -- either one, or both.
  it('stores the re-run schedule, and compiles what was changed onto the classifier', async () => {
    const saved = settingsOf(await draft(ladderOrg))
    expect(saved.classifierRecheckEvery).toBeNull()
    const classified = { ...saved, classifierModel: 'anthropic/claude-haiku-4-5' }

    const on = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/routing',
      payload: { ...classified, classifierRecheckEvery: 2, classifierRecheckMax: 3 },
    })
    expect(on.statusCode).toBe(200)
    let state = await draft(ladderOrg)
    expect(state.rows.routing.classifierRecheckMax).toBe(3)
    expect(state.compiled.classifier.recheck).toEqual({ every: 2, max: 3 })

    const one = await as(h.app, ladderOrg, {
      method: 'POST',
      url: '/api/routing',
      payload: { ...classified, classifierRecheckEvery: 4, classifierRecheckMax: null },
    })
    expect(one.statusCode).toBe(200)
    state = await draft(ladderOrg)
    expect(state.compiled.classifier.recheck).toEqual({ every: 4 })

    await as(h.app, ladderOrg, { method: 'POST', url: '/api/routing', payload: saved })
    state = await draft(ladderOrg)
    expect(state.rows.routing.classifierRecheckEvery).toBeNull()
  })

  it('configures signals and classifier before auto-routing is enabled, and preserves them when routing is turned off', async () => {
    const org = await signup(h.app, { email: 'owner@signals-first.test', orgName: 'Signals First Co' })
    await addProvider(org, 'anthropic-api')

    const seeded = await as(h.app, org, { method: 'POST', url: '/api/signals/seed', payload: {} })
    expect(seeded.statusCode).toBe(201)

    const cls = await as(h.app, org, {
      method: 'POST',
      url: '/api/classifier',
      payload: {
        kind: 'llm',
        model: 'anthropic-api/claude-opus-5',
        timeoutMs: 1500,
        recheckEvery: null,
        recheckMax: null,
      },
    })
    expect(cls.statusCode).toBe(200)

    const beforeRouting = await draft(org)
    expect(beforeRouting.rows.routing).toBeNull()
    expect((beforeRouting.rows.signals as any[]).map((s) => s.name)).toEqual(['task_type', 'complexity'])
    expect(beforeRouting.compiled).not.toHaveProperty('routing')
    expect(beforeRouting.compiled.classifier).toEqual({ model: 'anthropic-api/claude-opus-5', timeout_ms: 1500 })
    expect(beforeRouting.unpublished).toEqual(['providers', 'signals'])

    // Enabling and later disabling routing keeps the configured signals & classifier intact.
    expect((await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })).statusCode).toBe(201)
    expect((await as(h.app, org, { method: 'POST', url: '/api/routing/disable', payload: {} })).statusCode).toBe(200)

    const afterDisable = await draft(org)
    expect(afterDisable.rows.routing).toBeNull()
    expect((afterDisable.rows.signals as any[]).map((s) => s.name)).toEqual(['task_type', 'complexity'])
    expect(afterDisable.compiled.classifier).toEqual({ model: 'anthropic-api/claude-opus-5', timeout_ms: 1500 })
  })
})

describe('publishing', () => {
  let pub: Session

  beforeAll(async () => {
    pub = await signup(h.app, { email: 'owner@publish.test', orgName: 'Publish Co' })
    await addProvider(pub)
  }, 60_000)

  it('validates the compiled document, then writes a version and moves the pointer', async () => {
    const reconcilesBefore = h.validator.reconciles
    const res = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: { label: 'first' } })
    expect(res.statusCode).toBe(201)
    expect((res.json() as { version: number }).version).toBe(1)
    expect(h.validator.reconciles).toBe(reconcilesBefore + 1)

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
        {
          kind: 'DuplicateListModel',
          message: "routing: rule 0's `models` lists model `x` twice",
          rule: 0,
          model: 'x',
        },
      ],
    }
    const res = await as(h.app, pub, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect(res.statusCode).toBe(422)
    expect((res.json() as { errors: { kind: string }[] }).errors[0]!.kind).toBe('DuplicateListModel')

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
      aliases: [
        {
          id: 'claude-opus-5',
          source: 'generated',
          options: ['anthropic/claude-opus-5'],
          owner_position: 0,
          fallback: 'none',
        },
      ],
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

describe('what is unpublished, and restoring a version', () => {
  const publish = (session: Session) => as(h.app, session, { method: 'POST', url: '/api/config/publish', payload: {} })
  const rollback = (session: Session, version: number) =>
    as(h.app, session, { method: 'POST', url: '/api/config/rollback', payload: { version } })
  const providerKeys = async (session: Session) =>
    ((await draft(session)).rows.providers as Array<{ providerKey: string }>).map((p) => p.providerKey)

  it('names each section the draft changes from the running version, and nothing once published', async () => {
    const org = await signup(h.app, { email: 'owner@unpublished.test', orgName: 'Unpublished Co' })
    // Nothing published and nothing written: nothing to publish either.
    expect((await draft(org)).unpublished).toEqual([])

    await addProvider(org)
    expect((await draft(org)).unpublished).toEqual(['providers'])
    expect((await publish(org)).statusCode).toBe(201)
    expect((await draft(org)).unpublished).toEqual([])

    // Enabling routing seeds the signals and the classifier with the rules.
    await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })
    expect((await draft(org)).unpublished).toEqual(['signals', 'routing'])
    expect((await publish(org)).statusCode).toBe(201)
    expect((await draft(org)).unpublished).toEqual([])

    // An edit undone is no change: the comparison is of what would be
    // published, not of whether anybody pressed Save.
    const signal = ((await draft(org)).rows.signals as any[]).find((s) => s.name === 'task_type')
    const body = (description: string) => ({
      name: signal.name,
      method: signal.method,
      description,
      values: signal.values.map((v: any) => ({ value: v.value, description: v.description })),
    })
    const edit = (description: string) =>
      as(h.app, org, { method: 'POST', url: `/api/signals/${signal.id}`, payload: body(description) })
    expect((await edit('what the turn is for')).statusCode).toBe(200)
    expect((await draft(org)).unpublished).toEqual(['signals'])
    expect((await edit(signal.description)).statusCode).toBe(200)
    expect((await draft(org)).unpublished).toEqual([])
  })

  it('counts a credential set after publishing, since the gateway only sees it in a snapshot', async () => {
    const org = await signup(h.app, { email: 'owner@rotated.test', orgName: 'Rotated Co' })
    const providerId = await addProvider(org)
    expect((await publish(org)).statusCode).toBe(201)
    const set = await as(h.app, org, {
      method: 'POST',
      url: `/api/providers/${providerId}/credential`,
      payload: { kind: 'api_key', key: 'sk-rotated' },
    })
    expect(set.statusCode).toBe(200)
    expect((await draft(org)).unpublished).toEqual(['providers'])
  })

  it('rolling back restores the rows that version was published from', async () => {
    const org = await signup(h.app, { email: 'owner@restore.test', orgName: 'Restore Co' })
    await addProvider(org, 'first')
    expect((await publish(org)).statusCode).toBe(201)
    await addProvider(org, 'second')
    expect((await publish(org)).statusCode).toBe(201)
    await addProvider(org, 'never-published')

    expect((await rollback(org, 1)).statusCode).toBe(200)
    let state = await draft(org)
    expect(state.activeConfigVersion).toBe(1)
    expect(await providerKeys(org)).toEqual(['first'])
    expect(state.unpublished).toEqual([])

    // Forward again, to a version rolled away from: it is still whole.
    expect((await rollback(org, 2)).statusCode).toBe(200)
    state = await draft(org)
    expect(state.activeConfigVersion).toBe(2)
    expect(await providerKeys(org)).toEqual(['first', 'second'])
    expect(state.unpublished).toEqual([])
  })

  it('restores routing, and whether it was still the platform template', async () => {
    const org = await signup(h.app, { email: 'owner@restore-routing.test', orgName: 'Restore Routing Co' })
    await addProvider(org)
    await as(h.app, org, { method: 'POST', url: '/api/routing/enable', payload: {} })
    expect((await publish(org)).statusCode).toBe(201)
    const before = await draft(org)
    expect(before.routingSource).toBe('template')

    // Deleting a rule forks the routing.
    const rule = (before.rows.rules as Array<{ id: string }>)[0]!
    expect((await as(h.app, org, { method: 'POST', url: `/api/rules/${rule.id}/delete` })).statusCode).toBe(200)
    expect((await draft(org)).routingSource).toBe('forked')

    // Rolling back to the running version is discarding the draft's changes.
    expect((await rollback(org, 1)).statusCode).toBe(200)
    const after = await draft(org)
    expect(after.unpublished).toEqual([])
    expect(after.routingSource).toBe('template')
    expect(after.compiled).toEqual(before.compiled)
  })

  it('refuses a version it has nothing to restore from, and leaves the pointer where it was', async () => {
    const org = await signup(h.app, { email: 'owner@untracked.test', orgName: 'Untracked Co' })
    await addProvider(org)
    // Written the way a version was before the control plane kept its rows.
    await publishSnapshot(h.db, { orgId: org.orgId, compiled: { providers: [] }, publishedBy: org.userId, label: null })
    expect((await publish(org)).statusCode).toBe(201)

    const state = await draft(org)
    expect(state.versions.map((v) => [v.version, v.restorable])).toEqual([
      [2, true],
      [1, false],
    ])
    const refused = await rollback(org, 1)
    expect(refused.statusCode).toBe(409)
    expect((await draft(org)).activeConfigVersion).toBe(2)
  })
})

describe('configuration does not cross between organizations', () => {
  it('a foreign provider and rule id are all 404', async () => {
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
