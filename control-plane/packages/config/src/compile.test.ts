/**
 * The compiler, which is pure and so can be tested exhaustively without a
 * database.
 *
 * The assertions that matter are about **shape**, because the shape is a
 * contract with a Rust type: `ModelSpec` is an untagged enum whose mapped arm
 * flattens a capability map, so an entry that should have been bare and is not
 * -- or a `null` written where a field should have been omitted -- lands
 * somewhere that parses and means something else. `compiled-snapshots.test.ts`
 * and the Rust side check the other half: that what comes out is accepted by
 * the thing that will load it.
 */
import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import type { ConfigRows, ModelRow, ProviderRow, SealedCredential } from './rows'

function model(overrides: Partial<ModelRow> = {}): ModelRow {
  return {
    id: 'mdl_1',
    modelId: 'claude-opus-5',
    upstreamId: null,
    context1m: false,
    supportsEffort: null,
    supportsAdaptiveThinking: null,
    supportsNativeStructuredOutput: null,
    supportsMidConversationSystem: null,
    reasoningEffortLevels: null,
    maxInputTokens: null,
    position: 0,
    ...overrides,
  }
}

function provider(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: 'prv_1',
    providerKey: 'anthropic',
    wire: 'anthropic_messages',
    transport: 'http',
    baseUrl: 'https://api.anthropic.com',
    region: null,
    credential: null,
    credentialKeyVersion: null,
    credentialSetAt: null,
    credentialSetBy: null,
    allowClientCredential: false,
    stripPathPrefix: null,
    optional: false,
    billing: 'metered',
    priceList: null,
    position: 0,
    models: [model()],
    ...overrides,
  }
}

function rows(overrides: Partial<ConfigRows> = {}): ConfigRows {
  return { providers: [provider()], routing: null, tiers: [], rules: [], ...overrides }
}

describe('model entries', () => {
  it('a model with nothing to declare is a bare string', () => {
    // `ModelSpec::Bare` is the untagged enum's first arm. Emitting the narrow
    // form where it fits keeps the mapped arm -- the one with the flattened
    // capability map that can absorb a stray key -- off entries that need
    // nothing from it.
    const compiled = compile(rows()) as any
    expect(compiled.providers[0].models).toEqual(['claude-opus-5'])
  })

  it('any declared capability makes it a mapping', () => {
    const compiled = compile(
      rows({ providers: [provider({ models: [model({ supportsEffort: false })] })] }),
    ) as any
    expect(compiled.providers[0].models[0]).toEqual({
      id: 'claude-opus-5',
      supports_effort: false,
    })
  })

  it('null is omitted and false is written -- the polarity is the whole point', () => {
    // Absent means "no known restriction"; `false` means "this model refuses
    // it". Writing `false` for a column nobody filled in would invent a
    // restriction, and the reverse advertises a model for traffic it cannot
    // serve, which is the recorded incident.
    const compiled = compile(
      rows({
        providers: [
          provider({
            models: [
              model({
                supportsEffort: false,
                supportsNativeStructuredOutput: true,
                supportsAdaptiveThinking: null,
                supportsMidConversationSystem: null,
              }),
            ],
          }),
        ],
      }),
    ) as any
    const entry = compiled.providers[0].models[0]
    expect(entry).toHaveProperty('supports_effort', false)
    expect(entry).toHaveProperty('supports_native_structured_output', true)
    expect(entry).not.toHaveProperty('supports_adaptive_thinking')
    expect(entry).not.toHaveProperty('supports_mid_conversation_system')
  })

  it('carries an upstream rename, a 1M window and a token ceiling', () => {
    const compiled = compile(
      rows({
        providers: [
          provider({
            models: [
              model({
                modelId: 'bedrock-claude-sonnet-5',
                upstreamId: 'us.anthropic.claude-sonnet-5',
                context1m: true,
                maxInputTokens: 200000,
                reasoningEffortLevels: ['low', 'medium'],
              }),
            ],
          }),
        ],
      }),
    ) as any
    expect(compiled.providers[0].models[0]).toEqual({
      id: 'bedrock-claude-sonnet-5',
      upstream_id: 'us.anthropic.claude-sonnet-5',
      context_1m: true,
      reasoning_effort_levels: ['low', 'medium'],
      max_input_tokens: 200000,
    })
  })

  it('orders models by position, not by the order they arrived', () => {
    const compiled = compile(
      rows({
        providers: [
          provider({
            models: [
              model({ id: 'b', modelId: 'second', position: 1 }),
              model({ id: 'a', modelId: 'first', position: 0 }),
            ],
          }),
        ],
      }),
    ) as any
    expect(compiled.providers[0].models).toEqual(['first', 'second'])
  })
})

describe('providers', () => {
  it('omits what is not set rather than writing null', () => {
    const compiled = compile(rows()) as any
    expect(compiled.providers[0]).toEqual({
      id: 'anthropic',
      wire: 'anthropic_messages',
      transport: 'http',
      base_url: 'https://api.anthropic.com',
      models: ['claude-opus-5'],
    })
  })

  it('carries the flags that are set, and the sealed credential verbatim', () => {
    const credential = {
      kind: 'api_key',
      key: { nonce: 'aa', ciphertext: 'bb', key_version: 1 },
    } satisfies SealedCredential
    const compiled = compile(
      rows({
        providers: [
          provider({
            transport: 'bedrock',
            baseUrl: null,
            region: 'us-east-1',
            credential,
            allowClientCredential: true,
            optional: true,
            billing: 'subscription',
            priceList: 'anthropic',
            stripPathPrefix: '/v1',
          }),
        ],
      }),
    ) as any
    expect(compiled.providers[0]).toMatchObject({
      transport: 'bedrock',
      region: 'us-east-1',
      credential,
      allow_client_credential: true,
      optional: true,
      billing: 'subscription',
      price_list: 'anthropic',
      strip_path_prefix: '/v1',
    })
    expect(compiled.providers[0]).not.toHaveProperty('base_url')
  })

  it('orders providers by position -- the registry ranks by it', () => {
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

describe('routing', () => {
  const routing = {
    modelId: 'tuneloop-auto',
    defaultTier: 't3',
    horizonCalls: 3,
    outputTokensPerCall: 350,
    switchThresholdUsd: 0,
    healthCooldownMs: 60000,
    classifierModel: null,
    classifierTimeoutMs: 1200,
  }

  it('is absent when the organization has not enabled it', () => {
    const compiled = compile(rows()) as any
    expect(compiled).not.toHaveProperty('routing')
    expect(compiled).not.toHaveProperty('classifier')
  })

  it('orders tiers, options and rules by position', () => {
    const compiled = compile(
      rows({
        routing,
        tiers: [
          {
            id: 'x',
            tierId: 't3',
            position: 1,
            options: [
              { model: 'fallback', position: 1 },
              { model: 'primary', position: 0 },
            ],
          },
          { id: 'y', tierId: 't1', position: 0, options: [{ model: 'cheap', position: 0 }] },
        ],
        rules: [
          { id: 'r2', tierId: 't3', matchTaskType: ['coding:plan'], matchHarnessPrompt: [], matchComplexity: [], position: 1 },
          { id: 'r1', tierId: 't1', matchTaskType: [], matchHarnessPrompt: ['security_monitor'], matchComplexity: [], position: 0 },
        ],
      }),
    ) as any
    expect(compiled.routing.tiers.map((t: any) => t.id)).toEqual(['t1', 't3'])
    expect(compiled.routing.tiers[1].options).toEqual([{ model: 'primary' }, { model: 'fallback' }])
    expect(compiled.routing.rules.map((r: any) => r.tier)).toEqual(['t1', 't3'])
  })

  it('omits a match dimension that states nothing', () => {
    const compiled = compile(
      rows({
        routing,
        tiers: [{ id: 'y', tierId: 't3', position: 0, options: [{ model: 'm', position: 0 }] }],
        rules: [
          {
            id: 'r1',
            tierId: 't3',
            matchTaskType: ['coding:plan'],
            matchHarnessPrompt: [],
            matchComplexity: [],
            position: 0,
          },
        ],
      }),
    ) as any
    expect(compiled.routing.rules[0].match).toEqual({ task_type: ['coding:plan'] })
  })

  it('publishes a classifier only when one is named', () => {
    const withClassifier = compile(
      rows({ routing: { ...routing, classifierModel: 'claude-haiku-4-5', classifierTimeoutMs: 900 } }),
    ) as any
    expect(withClassifier.classifier).toEqual({ model: 'claude-haiku-4-5', timeout_ms: 900 })

    const without = compile(rows({ routing })) as any
    expect(without).not.toHaveProperty('classifier')
  })
})
