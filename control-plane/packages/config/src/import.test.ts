/**
 * What a pasted document is allowed to say.
 *
 * These are about the mapping and the refusals, which are pure. Whether the
 * *result* is an acceptable configuration is the Rust validator's answer and is
 * exercised through the route; whether the YAML parsed is `serde_yaml`'s and is
 * exercised in `crates/core/src/validate.rs`.
 */
import { describe, expect, it } from 'vitest'
import { ImportRefused, planImport } from './import'
import type { Vocabulary } from './validator'

const vocabulary: Vocabulary = {
  method: ['llm', 'header'],
  reserved_signal_value: 'not-enough-data',
  classifier_defaults: { system_prompt: '{{signals}}', user_template: '{{conversation}}' },
  harness_prompt: ['security_monitor', 'conversation_title'],
  wire: ['anthropic_messages', 'openai_responses', 'openai_chat_completions'],
  transport: ['http', 'bedrock'],
  billing: ['metered', 'subscription'],
  credential_kind: ['api_key', 'bedrock_bearer', 'aws'],
  classifier_kind: ['llm', 'decision'],
  reasoning_effort: ['none', 'low', 'medium', 'high'],
  provider_type: [
    {
      id: 'anthropic-subscription',
      transport: 'http',
      billing: 'subscription',
      allow_client_credential: true,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['claude-opus-5', 'claude-haiku-4-5'],
      decision_models: [],
      decision_only_models: [],
    },
    {
      id: 'bedrock',
      transport: 'bedrock',
      billing: 'metered',
      allow_client_credential: false,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['claude-opus-5'],
      decision_models: [],
      decision_only_models: [],
    },
  ],
}

const plan = (document: unknown) => planImport(document, vocabulary)

function refusal(document: unknown): ImportRefused {
  try {
    plan(document)
  } catch (error) {
    if (error instanceof ImportRefused) return error
    throw error
  }
  throw new Error('expected a refusal')
}

const anthropic = { id: 'anthropic', type: 'anthropic-subscription' }

describe('providers', () => {
  it('reads a typed provider, taking the type from the vocabulary', () => {
    const [provider] = plan({ providers: [{ ...anthropic, models: ['claude-opus-5'] }] }).providers!
    expect(provider).toEqual({
      providerKey: 'anthropic',
      providerType: 'anthropic-subscription',
      transport: 'http',
      forwardsClientCredential: true,
      region: null,
      endpoint: null,
      models: ['claude-opus-5'],
      upstreamIds: {},
    })
  })

  it("reads a model entry that carries the account's own name for it", () => {
    const [provider] = plan({
      providers: [{ ...anthropic, models: ['claude-haiku-4-5', { id: 'claude-opus-5', upstream_id: 'opus-prod' }] }],
    }).providers!
    expect(provider).toMatchObject({
      models: ['claude-haiku-4-5', 'claude-opus-5'],
      upstreamIds: { 'claude-opus-5': 'opus-prod' },
    })
  })

  it('names an unnamed provider after its type, as the compiler would', () => {
    const [provider] = plan({ providers: [{ type: 'bedrock', region: 'us-east-1' }] }).providers!
    expect(provider).toMatchObject({ providerKey: 'bedrock', region: 'us-east-1', models: [] })
  })

  /** Every field a type fixes has no column any more, so it has nowhere to go.
   * The gateway's converter is what turns an untyped provider into a typed one,
   * before this runs; one that reaches here with `wire:` is refused by name. */
  it('refuses a field the type fixes rather than dropping it', () => {
    const error = refusal({ providers: [{ ...anthropic, wire: 'anthropic_messages' }] })
    expect(error.message).toContain('wire')
    expect(error.path).toBe('providers.0')
  })

  it('refuses a type the gateway does not know', () => {
    expect(() => plan({ providers: [{ id: 'x', type: 'vertex' }] })).toThrow(ImportRefused)
  })
})

describe('credentials', () => {
  it('strips the pre-R5 environment pointers and says which providers had them', () => {
    const result = plan({
      providers: [
        { ...anthropic, api_key_env: 'ANTHROPIC_API_KEY', models: ['claude-opus-5'] },
        {
          id: 'bedrock',
          type: 'bedrock',
          region: 'us-east-1',
          bearer_token_env: 'AWS_BEARER_TOKEN_BEDROCK',
          models: ['claude-opus-5'],
        },
      ],
    })
    expect(result.providers).toHaveLength(2)
    expect(result.warnings.join(' ')).toContain('anthropic')
    expect(result.warnings.join(' ')).toContain('bedrock')
    // Stripped, not stored: nothing on the row remembers a variable name.
    expect(JSON.stringify(result.providers)).not.toContain('ANTHROPIC_API_KEY')
  })

  /** Sealed material only opens for the organization it was sealed for, and
   * plaintext must not travel in a document. Neither spelling is accepted. */
  it('refuses a document carrying a credential block', () => {
    const error = refusal({
      providers: [{ ...anthropic, credential: { kind: 'api_key', key: { nonce: 'aa', ciphertext: 'bb' } } }],
    })
    expect(error.message).toContain('cannot carry a credential')
    expect(error.path).toBe('providers.0.credential')
  })
})

describe('sections', () => {
  it('leaves a section the document does not mention alone', () => {
    const onlyRouting = plan({
      routing: { model_id: 'auto', default: ['m'] },
    })
    expect(onlyRouting.providers).toBeNull()
    expect(onlyRouting.routing).not.toBeNull()

    const onlyProviders = plan({ providers: [{ ...anthropic, models: ['claude-opus-5'] }] })
    expect(onlyProviders.routing).toBeNull()
    expect(onlyProviders.providers).toHaveLength(1)
  })

  /** Signals and classifier are decoupled from live auto-routing (migration 025). */
  it('accepts a classifier independently of routing', () => {
    const result = plan({ classifier: { model: 'claude-haiku-4-5', timeout_ms: 900 } })
    expect(result.routing).toBeNull()
    expect(result.classifier).toMatchObject({ model: 'claude-haiku-4-5', timeoutMs: 900 })
  })

  it('folds the classifier section onto the routing row', () => {
    const { routing } = plan({
      routing: { model_id: 'auto', default: ['m'] },
      classifier: { model: 'bedrock-claude-haiku-4-5', timeout_ms: 1200 },
    })
    expect(routing).toMatchObject({
      classifierModel: 'bedrock-claude-haiku-4-5',
      classifierTimeoutMs: 1200,
      classifierRecheckEvery: null,
      classifierRecheckMax: null,
    })
  })

  it('reads `classifier.recheck`, keeping what it leaves out as the gateway default', () => {
    const ladder = { model_id: 'auto', default: ['m'] }
    const defaults = plan({ routing: ladder, classifier: { model: 'h', recheck: { max: 2 } } }).routing
    expect(defaults).toMatchObject({ classifierRecheckEvery: null, classifierRecheckMax: 2 })
    const stated = plan({ routing: ladder, classifier: { model: 'h', recheck: { every: 4, max: 1 } } }).routing
    expect(stated).toMatchObject({ classifierRecheckEvery: 4, classifierRecheckMax: 1 })
    expect(() => plan({ routing: ladder, classifier: { model: 'h', recheck: { every: 0 } } })).toThrow(ImportRefused)
  })

  it('reads hand-written aliases, and replaces them only when the document has the section', () => {
    const { aliases } = plan({
      aliases: [{ id: 'glm', context_1m: true, options: [{ model: 'opencode-go/glm-5.3' }] }],
    })
    expect(aliases).toEqual([{ aliasId: 'glm', context1m: true, options: [{ model: 'opencode-go/glm-5.3' }] }])
    expect(plan({ providers: [] }).aliases).toBeNull()
  })

  it('sets the fallback policy from a routing block holding nothing else, leaving routing alone', () => {
    const result = plan({ routing: { bare_alias_fallback: 'same_billing' } })
    expect(result.bareAliasFallback).toBe('same_billing')
    expect(result.routing).toBeNull()
  })

  /** `routing:` arrives whole, like every section: routing with no policy
   * named is saying `none`, not "keep whatever was there". */
  it('resets the fallback policy with routing that does not name one', () => {
    const result = plan({
      routing: { model_id: 'auto', default: ['a/m'] },
    })
    expect(result.bareAliasFallback).toBe('none')
    expect(plan({ providers: [] }).bareAliasFallback).toBeNull()
  })

  it('refuses half a routing block', () => {
    const error = refusal({ routing: { default: ['a/m'] } })
    expect(error.message).toContain('model_id')
  })

  it('refuses a top-level key nothing reads', () => {
    expect(() => plan({ providers: [], sampling: { temperature: 0.7 } })).toThrow(ImportRefused)
  })
})

describe('routing', () => {
  it("keeps the document order of the default and of each rule's models", () => {
    const { routing } = plan({
      routing: {
        model_id: 'tuneloop-auto',
        default: ['opus', 'bedrock-opus'],
        rules: [{ match: { harness_prompt: ['security_monitor'] }, models: ['haiku', 'bedrock-haiku'] }],
      },
    })
    expect(routing!.defaultModels).toEqual(['opus', 'bedrock-opus'])
    expect(routing!.rules[0]).toMatchObject({
      models: ['haiku', 'bedrock-haiku'],
      matchHarnessPrompt: ['security_monitor'],
      matches: [],
    })
    // No `signals:` means the seed, which the store writes from the template.
    expect(routing!.signals).toBeNull()
  })

  it('takes the defaults a form would have taken', () => {
    const { routing } = plan({
      routing: { model_id: 'auto', default: ['m'] },
    })
    expect(routing).toMatchObject({
      horizonCalls: 3,
      outputTokensPerCall: 350,
      switchThresholdUsd: 0,
      healthCooldownMs: 60_000,
      classifierModel: null,
      useSubscriptionModelsFirst: null,
    })
  })

  it('reads `use_subscription_models_first` where the document says it', () => {
    const { routing } = plan({
      routing: {
        model_id: 'auto',
        default: ['m'],
        use_subscription_models_first: false,
      },
    })
    expect(routing!.useSubscriptionModelsFirst).toBe(false)
  })

  /**
   * Whether a pattern covers a value is a question about the document's own
   * signals, and the validator asks it at publish -- the organization, not
   * this package, owns the value list (`docs/internal/signals.md` §11). What import
   * still refuses is the shape: a bare `*`.
   */
  it('maps any signal a rule names and leaves coverage to the validator', () => {
    const ladder = (match: Record<string, string[]>) => ({
      routing: {
        model_id: 'auto',
        default: ['m'],
        rules: [{ match, models: ['m'] }],
      },
    })
    const { routing } = plan(ladder({ task_type: ['knitting:*'], repo: ['acme/*'] }))
    expect(routing!.rules[0]!.matches).toEqual([
      { signalName: 'task_type', patterns: ['knitting:*'] },
      { signalName: 'repo', patterns: ['acme/*'] },
    ])
    expect(() => plan(ladder({ repo: ['*'] }))).toThrow(ImportRefused)
  })

  it('carries a `signals:` block and the classifier templates', () => {
    const { routing } = plan({
      signals: [
        { name: 'repo', method: 'header' },
        { name: 'domain', method: 'llm', values: [{ name: 'billing', description: 'money' }] },
      ],
      routing: { model_id: 'auto', default: ['m'] },
      classifier: { model: 'h', user_template: '{{conversation}}' },
    })
    expect(routing!.signals).toEqual([
      { name: 'repo', method: 'header', description: '', values: [] },
      {
        name: 'domain',
        method: 'llm',
        description: '',
        values: [{ value: 'billing', description: 'money' }],
      },
    ])
    expect(routing!.classifierUserTemplate).toBe('{{conversation}}')
    expect(routing!.classifierSystemPrompt).toBeNull()
  })

  it('refuses a signal value the platform reserves', () => {
    const ladder = { model_id: 'auto', default: ['m'] }
    expect(() =>
      plan({
        signals: [{ name: 'domain', method: 'llm', values: [{ name: 'billing' }, { name: 'not-enough-data' }] }],
        routing: ladder,
        classifier: { model: 'h' },
      }),
    ).toThrow(ImportRefused)
  })

  it('accepts `signals:` independently of routing', () => {
    const result = plan({ signals: [{ name: 'repo', method: 'header' }] })
    expect(result.routing).toBeNull()
    expect(result.signals).toEqual([{ name: 'repo', method: 'header', description: '', values: [] }])
  })

  /** A list entry is a bare model id, so `effort:` has nowhere to go: there is
   * no column for it, and the gateway refuses the entry as not parsing. */
  it('refuses a list entry carrying `effort`', () => {
    expect(() => plan({ routing: { model_id: 'auto', default: [{ model: 'm', effort: 'high' }] } })).toThrow(
      ImportRefused,
    )
  })

  /** A published snapshot carries `rank_prices`; publishing writes it afresh. */
  it('sets aside the rank prices a published snapshot carries', () => {
    const { routing } = plan({ routing: { model_id: 'auto', default: ['m'], rank_prices: { m: 25 } } })
    expect(routing!.defaultModels).toEqual(['m'])
    expect(routing).not.toHaveProperty('rankPrices')
  })

  /**
   * docs/internal/tierless-routing.md: published tiered configurations stop loading,
   * and an import names the change rather than guessing a conversion -- a
   * ladder's order was its rank, and lists are ranked by price.
   */
  it('refuses the tiered shape and says what replaced it', () => {
    const tiered = refusal({
      routing: { model_id: 'auto', default_tier: 't1', tiers: [{ id: 't1', options: [{ model: 'm' }] }] },
    })
    expect(tiered.path).toBe('routing.tiers')
    expect(tiered.message).toContain('`models:`')
    expect(tiered.message).toContain('`default:`')

    const ruleOnly = refusal({
      routing: { model_id: 'auto', default: ['m'], rules: [{ match: { task_type: ['coding:plan'] }, tier: 't3' }] },
    })
    expect(ruleOnly.path).toBe('routing.rules.0.tier')
  })
})
