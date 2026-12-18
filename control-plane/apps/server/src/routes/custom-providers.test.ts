/**
 * Custom providers on the provider routes (docs/internal/custom-providers.md): stored,
 * compiled into the draft, restored on rollback, and their model lists read
 * through the gateway with the key the form typed or the one the provider
 * holds.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session
let other: Session

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@custom.test', orgName: 'Custom Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@custom.test', role: 'member' })
  other = await signup(h.app, { email: 'owner@rival-custom.test', orgName: 'Rival Custom Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(() => {
  h.validator.verdict = { ok: true, errors: [] }
  h.validator.unavailable = false
  h.validator.customLists = {}
  h.validator.fetched = []
})

const LITELLM = {
  providerType: 'custom',
  providerKey: null,
  models: ['gpt-6-luna', 'opus-bedrock'],
  upstreamIds: { 'opus-bedrock': 'bedrock/us.anthropic.claude-opus-4-7' },
  custom: {
    baseUrl: 'http://host.docker.internal:4000',
    headers: { 'x-litellm-include-cost-in-streaming-usage': 'true' },
    wires: ['anthropic_messages', 'openai_responses'],
    preset: 'litellm',
    models: {
      'opus-bedrock': {
        context1m: true,
        body: { disable_fallbacks: true },
        rates: { input: 5, output: 25 },
      },
    },
  },
}

async function add(session: Session, payload: Record<string, unknown>): Promise<string> {
  const res = await as(h.app, session, { method: 'POST', url: '/api/providers', payload })
  if (res.statusCode !== 201) throw new Error(`provider failed: ${res.statusCode} ${res.body}`)
  return (res.json() as { id: string }).id
}

async function draftProvider(session: Session, key: string) {
  const res = await as(h.app, session, { method: 'GET', url: '/api/config/draft' })
  const draft = res.json() as { compiled: { providers: Array<Record<string, unknown>> } }
  return draft.compiled.providers.find((p) => p.id === key)
}

describe('a custom provider', () => {
  it("is stored as written and compiles to the gateway compiler's shape, named for its preset", async () => {
    await add(owner, LITELLM)
    expect(await draftProvider(owner, 'litellm')).toEqual({
      id: 'litellm',
      type: 'custom',
      base_url: 'http://host.docker.internal:4000',
      headers: { 'x-litellm-include-cost-in-streaming-usage': 'true' },
      wires: ['anthropic_messages', 'openai_responses'],
      models: [
        'gpt-6-luna',
        {
          id: 'opus-bedrock',
          upstream_id: 'bedrock/us.anthropic.claude-opus-4-7',
          context_1m: true,
          body: { disable_fallbacks: true },
          rates: { input: 5, output: 25 },
        },
      ],
    })
  })

  it('keeps what it was given when it is edited', async () => {
    const id = await add(owner, { ...LITELLM, providerKey: 'gw-edit' })
    const res = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${id}`,
      payload: {
        ...LITELLM,
        providerKey: 'gw-edit',
        models: ['gpt-6-luna'],
        upstreamIds: {},
        custom: { ...LITELLM.custom, models: {} },
      },
    })
    expect(res.statusCode).toBe(200)
    expect((await draftProvider(owner, 'gw-edit'))!.models).toEqual(['gpt-6-luna'])
  })

  it('needs its address and wires, and a catalog provider may not carry them', async () => {
    const without = await as(h.app, owner, {
      method: 'POST',
      url: '/api/providers',
      payload: { ...LITELLM, providerKey: 'no-custom', custom: null },
    })
    expect(without.statusCode).toBe(400)

    const catalog = await as(h.app, owner, {
      method: 'POST',
      url: '/api/providers',
      payload: { providerType: 'anthropic-platform', providerKey: 'typed', custom: LITELLM.custom },
    })
    expect(catalog.statusCode).toBe(400)
  })

  it('refuses a model described but not listed', async () => {
    const res = await as(h.app, owner, {
      method: 'POST',
      url: '/api/providers',
      payload: { ...LITELLM, providerKey: 'gw-unlisted', models: ['gpt-6-luna'] },
    })
    expect(res.statusCode).toBe(400)
    expect(res.body).toContain('opus-bedrock')
  })
})

describe("listing a custom gateway's models", () => {
  const list = (session: Session, payload: Record<string, unknown>) =>
    as(h.app, session, { method: 'POST', url: '/api/providers/custom/models', payload })

  it("reads the preset's lists through the gateway, with the typed key and the form's headers", async () => {
    h.validator.customLists['/model/info'] = {
      status: 200,
      body: {
        data: [{ model_name: 'gpt-6-luna', model_info: { input_cost_per_token: 1e-7, output_cost_per_token: 5e-7 } }],
      },
      problem: null,
    }
    const res = await list(owner, {
      preset: 'litellm',
      baseUrl: 'http://localhost:4000',
      headers: { 'x-litellm-include-cost-in-streaming-usage': 'true' },
      apiKey: 'sk-typed',
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      models: [{ id: 'gpt-6-luna', note: null, rates: { input: 0.1, output: 0.5 }, context1m: false }],
      source: '/model/info',
      problems: [],
    })
    expect(h.validator.fetched).toEqual([
      {
        baseUrl: 'http://localhost:4000',
        path: '/model/info',
        authHeader: null,
        headers: { 'x-litellm-include-cost-in-streaming-usage': 'true' },
        apiKey: 'sk-typed',
      },
    ])
  })

  it('reads with the key a saved provider holds, which never comes back', async () => {
    const id = await add(owner, { ...LITELLM, providerKey: 'gw-held' })
    const sealed = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${id}/credential`,
      payload: { kind: 'api_key', key: 'sk-held-secret' },
    })
    expect(sealed.statusCode).toBe(200)

    const res = await list(owner, { preset: 'litellm', baseUrl: 'http://localhost:4000', providerId: id })
    expect(res.statusCode).toBe(200)
    expect(h.validator.fetched[0]!.apiKey).toBe('sk-held-secret')
    expect(res.body).not.toContain('sk-held-secret')
  })

  it("will not open another organization's provider", async () => {
    const id = await add(owner, { ...LITELLM, providerKey: 'gw-private' })
    const res = await list(other, { preset: 'litellm', baseUrl: 'http://localhost:4000', providerId: id })
    expect(res.statusCode).toBe(404)
    expect(h.validator.fetched).toEqual([])
  })

  it('is for those who can edit configuration', async () => {
    const res = await list(member, { preset: 'openrouter', baseUrl: 'https://openrouter.ai/api' })
    expect(res.statusCode).toBe(403)
  })

  it('answers no models, with the reason, when no list does', async () => {
    const res = await list(owner, { preset: 'other', baseUrl: 'https://gateway.example' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ models: [], source: null, problems: ['/v1/models answered 404'] })
  })
})

describe('rolling back', () => {
  it('restores a custom provider with everything it was published with', async () => {
    const org = await signup(h.app, { email: 'owner@custom-restore.test', orgName: 'Custom Restore Co' })
    const id = await add(org, LITELLM)
    const published = await draftProvider(org, 'litellm')
    expect((await as(h.app, org, { method: 'POST', url: '/api/config/publish', payload: {} })).statusCode).toBe(201)

    await as(h.app, org, {
      method: 'POST',
      url: `/api/providers/${id}`,
      payload: {
        ...LITELLM,
        models: ['gpt-6-luna'],
        upstreamIds: {},
        custom: { ...LITELLM.custom, headers: {}, models: {} },
      },
    })
    expect(await draftProvider(org, 'litellm')).not.toEqual(published)

    const back = await as(h.app, org, { method: 'POST', url: '/api/config/rollback', payload: { version: 1 } })
    expect(back.statusCode).toBe(200)
    expect(await draftProvider(org, 'litellm')).toEqual(published)
  })
})

describe('added models on built-in providers', () => {
  it('stores added models with pricing, enforces wire rules, and rewrites draft references when switching to built-in', async () => {
    const org = await signup(h.app, { email: 'owner@added-models.test', orgName: 'Added Models Co' })
    const id = await add(org, {
      providerType: 'bedrock',
      providerKey: 'bedrock',
      region: 'us-east-1',
      models: ['claude-haiku-4-5'],
      addedModels: [
        {
          id: 'opus-next',
          upstreamId: 'us.anthropic.claude-opus-5',
          wire: 'anthropic_messages',
          context1m: true,
          rates: { input: 5, output: 25 },
        },
      ],
    })
    expect((await draftProvider(org, 'bedrock'))!.models).toEqual([
      'claude-haiku-4-5',
      {
        id: 'opus-next',
        upstream_id: 'us.anthropic.claude-opus-5',
        wire: 'anthropic_messages',
        context_1m: true,
        rates: { input: 5, output: 25 },
      },
    ])

    // Rejects wire selection on a single-wire built-in provider.
    const badWire = await as(h.app, org, {
      method: 'POST',
      url: '/api/providers',
      payload: {
        providerType: 'anthropic-platform',
        providerKey: 'anthropic-api',
        models: [],
        addedModels: [{ id: 'claude-next', wire: 'openai_responses', rates: { input: 3, output: 15 } }],
      },
    })
    expect(badWire.statusCode).toBe(400)

    // Configure classifier pointing at `bedrock/opus-next`, then switch `opus-next` to built-in `claude-opus-5`.
    expect(
      (
        await as(h.app, org, {
          method: 'POST',
          url: '/api/classifier',
          payload: { kind: 'llm', model: 'bedrock/opus-next', timeoutMs: 1200 },
        })
      ).statusCode,
    ).toBe(200)

    const switched = await as(h.app, org, {
      method: 'POST',
      url: `/api/providers/${id}`,
      payload: {
        providerType: 'bedrock',
        providerKey: 'bedrock',
        region: 'us-east-1',
        models: ['claude-haiku-4-5', 'claude-opus-5'],
        addedModels: [],
        renamedModels: { 'opus-next': 'claude-opus-5' },
      },
    })
    expect(switched.statusCode).toBe(200)
    expect((await draftProvider(org, 'bedrock'))!.models).toEqual(['claude-haiku-4-5', 'claude-opus-5'])

    const draft = (await as(h.app, org, { method: 'GET', url: '/api/config/draft' })).json() as {
      rows: { classifier: { model: string | null } }
    }
    expect(draft.rows.classifier.model).toBe('bedrock/claude-opus-5')
  })
})
