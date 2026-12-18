/**
 * The compiler, which is pure and so can be tested exhaustively without a
 * database.
 *
 * The assertions are about **shape**: this writes the authored document, and
 * a typed provider refuses any field it does not take, so a key spelled wrong
 * here is a refusal at publish rather than a silent drop. `snapshots.ts` and
 * the Rust side check the other half -- that the gateway's compiler expands
 * what comes out into what the rows meant.
 */
import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import type { AliasRow, ConfigRows, ModelRow, ProviderRow, SealedCredential } from './rows'

function model(modelId: string, position = 0): ModelRow {
  return { id: `mdl_${modelId}`, modelId, upstreamId: null, position }
}

function provider(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: 'prv_1',
    providerKey: 'anthropic',
    providerType: 'anthropic-subscription',
    region: null,
    endpoint: null,
    credential: null,
    credentialKeyVersion: null,
    credentialSetAt: null,
    credentialSetBy: null,
    position: 0,
    models: [model('claude-opus-5')],
    ...overrides,
  }
}

function rows(overrides: Partial<ConfigRows> = {}): ConfigRows {
  return {
    providers: [provider()],
    aliases: [],
    bareAliasFallback: 'none',
    routing: null,
    defaultModels: [],
    rules: [],
    signals: [],
    ...overrides,
  }
}

describe('providers', () => {
  it('is its type, its name and its enabled catalog ids, and nothing it does not set', () => {
    const compiled = compile(rows()) as any
    expect(compiled.providers[0]).toEqual({
      id: 'anthropic',
      type: 'anthropic-subscription',
      models: ['claude-opus-5'],
    })
  })

  it('carries a region and the sealed credential verbatim', () => {
    const credential = {
      kind: 'bedrock_bearer',
      token: { nonce: 'aa', ciphertext: 'bb', key_version: 1 },
    } satisfies SealedCredential
    const compiled = compile(
      rows({
        providers: [provider({ providerKey: 'bedrock', providerType: 'bedrock', region: 'us-east-1', credential })],
      }),
    ) as any
    expect(compiled.providers[0]).toEqual({
      id: 'bedrock',
      type: 'bedrock',
      region: 'us-east-1',
      credential,
      models: ['claude-opus-5'],
    })
  })

  it("carries an endpoint, and a model's own upstream name as `{id, upstream_id}`", () => {
    const compiled = compile(
      rows({
        providers: [
          provider({
            providerKey: 'azure',
            providerType: 'azure-foundry',
            endpoint: 'https://acme.services.ai.azure.com',
            models: [model('gpt-5.4', 0), { ...model('claude-opus-5', 1), upstreamId: 'opus-prod' }],
          }),
        ],
      }),
    ) as any
    expect(compiled.providers[0]).toEqual({
      id: 'azure',
      type: 'azure-foundry',
      endpoint: 'https://acme.services.ai.azure.com',
      models: ['gpt-5.4', { id: 'claude-opus-5', upstream_id: 'opus-prod' }],
    })
  })

  it('orders models by position, not by the order they arrived', () => {
    const compiled = compile(
      rows({ providers: [provider({ models: [model('second', 1), model('first', 0)] })] }),
    ) as any
    expect(compiled.providers[0].models).toEqual(['first', 'second'])
  })

  it('orders providers by position -- the first to enable a model owns its bare name', () => {
    const compiled = compile(
      rows({
        providers: [
          provider({ id: 'p2', providerKey: 'second', position: 1 }),
          provider({ id: 'p1', providerKey: 'first', position: 0 }),
        ],
      }),
    ) as any
    expect(compiled.providers.map((p: any) => p.id)).toEqual(['first', 'second'])
  })
})

describe('aliases', () => {
  const alias: AliasRow = {
    id: 'als_1',
    aliasId: 'glm',
    context1m: false,
    position: 0,
    options: [
      { model: 'zai/glm-5.3', position: 1 },
      { model: 'opencode-go/glm-5.3', position: 0 },
    ],
  }

  it('writes no `aliases:` key when nobody wrote one -- the compiler generates the table', () => {
    expect(compile(rows())).not.toHaveProperty('aliases')
  })

  it('writes hand-written ones with their options in order', () => {
    const compiled = compile(rows({ aliases: [{ ...alias, context1m: true }] })) as any
    expect(compiled.aliases).toEqual([
      {
        id: 'glm',
        context_1m: true,
        options: [{ model: 'opencode-go/glm-5.3' }, { model: 'zai/glm-5.3' }],
      },
    ])
  })
})

describe('bare alias fallback', () => {
  it('is omitted at its default', () => {
    expect(compile(rows())).not.toHaveProperty('routing')
  })

  it('is a `routing:` key, with or without the rest of routing', () => {
    const alone = compile(rows({ bareAliasFallback: 'same_billing' })) as any
    expect(alone.routing).toEqual({ bare_alias_fallback: 'same_billing' })
  })

  it('is not written for an organization with no providers, which should hear NoProviders', () => {
    expect(compile(rows({ providers: [], bareAliasFallback: 'any' }))).not.toHaveProperty('routing')
  })
})

describe('routing', () => {
  const routing = {
    modelId: 'tuneloop-auto',
    horizonCalls: 3,
    outputTokensPerCall: 350,
    switchThresholdUsd: 0,
    healthCooldownMs: 60000,
    classifierKind: 'llm' as const,
    classifierModel: null,
    classifierTimeoutMs: 1200,
    classifierSystemPrompt: null,
    classifierUserTemplate: null,
    useSubscriptionModelsFirst: null,
    classifierRecheckEvery: null,
    classifierRecheckMax: null,
  }

  it('is absent when the organization has not enabled it', () => {
    const compiled = compile(rows()) as any
    expect(compiled).not.toHaveProperty('routing')
    expect(compiled).not.toHaveProperty('classifier')
  })

  it('carries the fallback policy beside the lists', () => {
    const compiled = compile(rows({ routing, bareAliasFallback: 'any' })) as any
    expect(compiled.routing).toMatchObject({ model_id: 'tuneloop-auto', bare_alias_fallback: 'any' })
  })

  // docs/internal/tierless-routing.md: a list's order is its fallback order, so
  // emitting one in query order would change which model serves when the
  // first is down. Rank is the gateway's to write, never this compiler's.
  it("orders the default, each rule and each rule's models by position, and writes no rank", () => {
    const compiled = compile(
      rows({
        routing,
        defaultModels: [
          { model: 'fallback', position: 1 },
          { model: 'primary', position: 0 },
        ],
        rules: [
          {
            id: 'r2',
            models: [
              { model: 'second', position: 1 },
              { model: 'first', position: 0 },
            ],
            matchHarnessPrompt: [],
            matches: [{ signalName: 'task_type', patterns: ['coding:plan'], position: 0 }],
            position: 1,
          },
          {
            id: 'r1',
            models: [{ model: 'cheap', position: 0 }],
            matchHarnessPrompt: ['security_monitor'],
            matches: [],
            position: 0,
          },
        ],
      }),
    ) as any
    expect(compiled.routing.default).toEqual(['primary', 'fallback'])
    expect(compiled.routing.rules.map((r: any) => r.models)).toEqual([['cheap'], ['first', 'second']])
    expect(compiled.routing).not.toHaveProperty('tiers')
    expect(compiled.routing).not.toHaveProperty('default_tier')
    expect(compiled.routing).not.toHaveProperty('rank_prices')
  })

  it('omits a match dimension that states nothing', () => {
    const compiled = compile(
      rows({
        routing,
        defaultModels: [{ model: 'm', position: 0 }],
        rules: [
          {
            id: 'r1',
            models: [{ model: 'm', position: 0 }],
            matchHarnessPrompt: [],
            matches: [
              { signalName: 'repo', patterns: ['acme/*'], position: 1 },
              { signalName: 'task_type', patterns: ['coding:plan'], position: 0 },
              { signalName: 'complexity', patterns: [], position: 2 },
            ],
            position: 0,
          },
        ],
      }),
    ) as any
    expect(compiled.routing.rules[0].match).toEqual({ task_type: ['coding:plan'], repo: ['acme/*'] })
  })

  it('publishes every signal, values only where the method takes them', () => {
    const compiled = compile(
      rows({
        routing,
        signals: [
          {
            id: 's2',
            name: 'repo',
            method: 'header',
            description: 'which repository',
            position: 1,
            values: [],
          },
          {
            id: 's1',
            name: 'domain',
            method: 'llm',
            description: 'product area',
            position: 0,
            values: [
              { value: 'search', description: '', position: 1 },
              { value: 'billing', description: 'money', position: 0 },
            ],
          },
        ],
      }),
    ) as any
    expect(compiled.signals).toEqual([
      {
        name: 'domain',
        method: 'llm',
        description: 'product area',
        values: [
          { name: 'billing', description: 'money' },
          { name: 'search', description: '' },
        ],
      },
      { name: 'repo', method: 'header', description: 'which repository' },
    ])
  })

  /** An organization that deleted every signal must not get the seed back by
   * the key going missing: absent means the seed to the gateway. */
  it('publishes an empty signal list as empty, not absent', () => {
    expect((compile(rows({ routing })) as any).signals).toEqual([])
    expect(compile(rows())).not.toHaveProperty('signals')
  })

  it('publishes a classifier only when one is named, with or without routing', () => {
    const withClassifier = compile(
      rows({ routing: { ...routing, classifierModel: 'claude-haiku-4-5', classifierTimeoutMs: 900 } }),
    ) as any
    expect(withClassifier.classifier).toEqual({ model: 'claude-haiku-4-5', timeout_ms: 900 })

    const decoupled = compile(
      rows({
        routing: null,
        classifier: {
          kind: 'llm',
          model: 'anthropic-api/claude-haiku-4-5',
          timeoutMs: 1200,
          systemPrompt: null,
          userTemplate: null,
          recheckEvery: null,
          recheckMax: null,
        },
        signals: [
          {
            id: 's1',
            name: 'repo',
            method: 'header',
            description: '',
            position: 0,
            values: [],
          },
        ],
      }),
    ) as any
    expect(decoupled).not.toHaveProperty('routing')
    expect(decoupled.classifier).toEqual({ model: 'anthropic-api/claude-haiku-4-5', timeout_ms: 1200 })
    expect(decoupled.signals).toEqual([{ name: 'repo', method: 'header', description: '' }])

    const without = compile(rows({ routing })) as any
    expect(without).not.toHaveProperty('classifier')
  })

  // Null leaves it to the gateway's compiler, which turns it on for a
  // configuration with a subscription provider -- so a setting nobody chose
  // follows the providers rather than whatever was true when routing was enabled.
  it('writes `use_subscription_models_first` only where the organization chose', () => {
    const unset = compile(rows({ routing })) as any
    expect(unset.routing).not.toHaveProperty('use_subscription_models_first')
    for (const chosen of [true, false]) {
      const compiled = compile(rows({ routing: { ...routing, useSubscriptionModelsFirst: chosen } })) as any
      expect(compiled.routing.use_subscription_models_first).toBe(chosen)
    }
  })

  // docs/internal/classifier-not-enough-data.md §3. Re-runs are always on; a null
  // column is the gateway's own number, so only what was changed is written.
  it('writes only the parts of `recheck` the organization changed', () => {
    const named = { ...routing, classifierModel: 'bedrock/claude-haiku-4-5' }
    const seeded = compile(rows({ routing: named })) as any
    expect(seeded.classifier).not.toHaveProperty('recheck')

    const both = compile(rows({ routing: { ...named, classifierRecheckEvery: 2, classifierRecheckMax: 3 } })) as any
    expect(both.classifier.recheck).toEqual({ every: 2, max: 3 })

    const one = compile(rows({ routing: { ...named, classifierRecheckMax: 5 } })) as any
    expect(one.classifier.recheck).toEqual({ max: 5 })
  })

  it('writes `kind` only for a decision classifier, its one non-default', () => {
    const decision = compile(
      rows({ routing: { ...routing, classifierKind: 'decision', classifierModel: 'typesafe/jev-1.13' } }),
    ) as any
    expect(decision.classifier).toMatchObject({ kind: 'decision', model: 'typesafe/jev-1.13' })

    const llm = compile(rows({ routing: { ...routing, classifierModel: 'bedrock/claude-haiku-4-5' } })) as any
    expect(llm.classifier).not.toHaveProperty('kind')
  })

  it('writes a prompt template only where the organization changed it', () => {
    const edited = compile(
      rows({
        routing: {
          ...routing,
          classifierModel: 'claude-haiku-4-5',
          classifierUserTemplate: '{{conversation}}\n\nWhich one?',
        },
      }),
    ) as any
    expect(edited.classifier.user_template).toBe('{{conversation}}\n\nWhich one?')
    expect(edited.classifier).not.toHaveProperty('system_prompt')
  })
})

describe('a custom provider (docs/internal/custom-providers.md)', () => {
  const custom = provider({
    providerKey: 'litellm',
    providerType: 'custom',
    baseUrl: 'http://host.docker.internal:4000',
    authHeader: null,
    headers: { 'x-litellm-include-cost-in-streaming-usage': 'true' },
    wires: ['anthropic_messages', 'openai_responses'],
    preset: 'litellm',
    models: [
      model('gpt-6-luna', 0),
      {
        id: 'mdl_pinned',
        modelId: 'opus-bedrock',
        upstreamId: 'bedrock/us.anthropic.claude-opus-4-7',
        position: 1,
        wires: ['anthropic_messages'],
        context1m: true,
        body: { disable_fallbacks: true },
        rates: { input: 5, output: 25, cache_read: 0.5 },
      },
    ],
  })

  it('writes what its author wrote, and a model as its id when it says nothing more', () => {
    expect(compile(rows({ providers: [custom] })).providers).toEqual([
      {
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
            wires: ['anthropic_messages'],
            context_1m: true,
            body: { disable_fallbacks: true },
            rates: { input: 5, output: 25, cache_read: 0.5 },
          },
        ],
      },
    ])
  })

  it("never writes the preset, which is the form's alone", () => {
    expect(JSON.stringify(compile(rows({ providers: [custom] })))).not.toContain('preset')
  })

  it('writes its key header and its credential when it has them', () => {
    const credential = { kind: 'api_key', key: { nonce: '00', ciphertext: '00' } } as unknown as SealedCredential
    const [entry] = compile(rows({ providers: [{ ...custom, authHeader: 'x-litellm-api-key', credential }] }))
      .providers as Array<Record<string, unknown>>
    expect(entry!.auth_header).toBe('x-litellm-api-key')
    expect(entry!.credential).toEqual(credential)
  })
})

describe('added models on built-in providers', () => {
  it('writes user-added models with rates, wire, upstream_id and context_1m alongside built-in ids', () => {
    const compiled = compile(
      rows({
        providers: [
          provider({
            providerKey: 'bedrock',
            providerType: 'bedrock',
            region: 'us-east-1',
            models: [
              model('claude-opus-5', 0),
              {
                id: 'mdl_added',
                modelId: 'open-preview',
                upstreamId: 'global.vendor.open-preview-v1:0',
                position: 1,
                wires: ['openai_responses'],
                context1m: true,
                rates: { input: 0.4, output: 1.6 },
              },
            ],
          }),
        ],
      }),
    ) as any
    expect(compiled.providers[0].models).toEqual([
      'claude-opus-5',
      {
        id: 'open-preview',
        upstream_id: 'global.vendor.open-preview-v1:0',
        wire: 'openai_responses',
        context_1m: true,
        rates: { input: 0.4, output: 1.6 },
      },
    ])
  })
})
