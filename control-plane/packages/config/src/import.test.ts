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
  task_type: ['coding:plan', 'coding:implement', 'coding:explore', 'writing:doc', 'other'],
  complexity: ['trivial', 'routine', 'substantial', 'open-ended'],
  harness_prompt: ['security_monitor', 'conversation_title'],
  wire: ['anthropic_messages', 'openai_responses', 'openai_chat_completions'],
  transport: ['http', 'bedrock'],
  billing: ['metered', 'subscription'],
  credential_kind: ['api_key', 'bedrock_bearer', 'aws'],
  reasoning_effort: ['none', 'low', 'medium', 'high'],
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

const anthropic = {
  id: 'anthropic',
  wire: 'anthropic_messages',
  base_url: 'https://api.anthropic.com',
}

describe('models', () => {
  it('reads a bare name and a glob as entries that restrict nothing', () => {
    const [provider] = plan({ providers: [{ ...anthropic, models: ['claude-opus-5', 'claude-*'] }] })
      .providers!
    expect(provider!.models.map((m) => m.modelId)).toEqual(['claude-opus-5', 'claude-*'])
    // Every capability absent, which is the permissive state and not a `false`
    // claim. Writing `false` here would invent a restriction the document
    // never made.
    expect(provider!.models[0]).toMatchObject({
      upstreamId: null,
      context1m: false,
      supportsEffort: null,
      supportsAdaptiveThinking: null,
      supportsNativeStructuredOutput: null,
      supportsMidConversationSystem: null,
      reasoningEffortLevels: null,
      maxInputTokens: null,
    })
  })

  it('keeps the difference between an absent capability and a false one', () => {
    const [provider] = plan({
      providers: [
        {
          ...anthropic,
          models: [
            {
              id: 'claude-haiku-4-5',
              supports_effort: false,
              supports_native_structured_output: true,
              max_input_tokens: 200000,
            },
          ],
        },
      ],
    }).providers!
    expect(provider!.models[0]).toMatchObject({
      supportsEffort: false,
      supportsNativeStructuredOutput: true,
      // Never stated, so it stays unstated.
      supportsAdaptiveThinking: null,
      maxInputTokens: 200000,
    })
  })

  /**
   * The test this module exists for.
   *
   * `ModelSpec` is `#[serde(untagged)]` with a flattened capability map, so
   * serde takes this key, puts it nowhere, and hands back a model entry that
   * declares nothing -- which then claims it can serve every request. The
   * gateway's validator sees a valid document and cannot help. Here it is a
   * refusal that names the key.
   */
  it('refuses a misspelled capability rather than absorbing it', () => {
    const error = refusal({
      providers: [{ ...anthropic, models: [{ id: 'claude-opus-5', supports_efort: false }] }],
    })
    expect(error.message).toContain('supports_efort')
    expect(error.path).toContain('models')
  })

  it('refuses a bare `*`, which would claim every model', () => {
    expect(() => plan({ providers: [{ ...anthropic, models: ['*'] }] })).toThrow(ImportRefused)
  })
})

describe('credentials', () => {
  it('strips the pre-R5 environment pointers and says which providers had them', () => {
    const result = plan({
      providers: [
        { ...anthropic, api_key_env: 'ANTHROPIC_API_KEY', models: ['claude-opus-5'] },
        {
          id: 'bedrock',
          wire: 'anthropic_messages',
          transport: 'bedrock',
          region: 'us-east-1',
          bearer_token_env: 'AWS_BEARER_TOKEN_BEDROCK',
          models: ['bedrock-claude-opus-5'],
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
      routing: { model_id: 'auto', default_tier: 't1', tiers: [{ id: 't1', options: [{ model: 'm' }] }] },
    })
    expect(onlyRouting.providers).toBeNull()
    expect(onlyRouting.routing).not.toBeNull()

    const onlyProviders = plan({ providers: [{ ...anthropic, models: ['claude-opus-5'] }] })
    expect(onlyProviders.routing).toBeNull()
    expect(onlyProviders.providers).toHaveLength(1)
  })

  /** The classifier is a column on the routing row, so it cannot arrive alone. */
  it('refuses a classifier with no routing to attach it to', () => {
    const error = refusal({ classifier: { model: 'claude-haiku-4-5' } })
    expect(error.message).toContain('routing')
  })

  it('folds the classifier section onto the routing row', () => {
    const { routing } = plan({
      routing: { model_id: 'auto', default_tier: 't1', tiers: [{ id: 't1', options: [{ model: 'm' }] }] },
      classifier: { model: 'bedrock-claude-haiku-4-5', timeout_ms: 1200 },
    })
    expect(routing).toMatchObject({
      classifierModel: 'bedrock-claude-haiku-4-5',
      classifierTimeoutMs: 1200,
    })
  })

  it('refuses a top-level key nothing reads', () => {
    expect(() => plan({ providers: [], sampling: { temperature: 0.7 } })).toThrow(ImportRefused)
  })
})

describe('routing', () => {
  it('keeps the document order of tiers and of options within a tier', () => {
    const { routing } = plan({
      routing: {
        model_id: 'tuneloop-auto',
        default_tier: 't3',
        tiers: [
          { id: 't1', options: [{ model: 'haiku' }, { model: 'bedrock-haiku' }] },
          { id: 't2', options: [{ model: 'sonnet' }] },
          { id: 't3', options: [{ model: 'opus' }] },
        ],
        rules: [{ match: { harness_prompt: ['security_monitor'] }, tier: 't1' }],
      },
    })
    expect(routing!.tiers.map((t) => t.tierId)).toEqual(['t1', 't2', 't3'])
    expect(routing!.tiers[0]!.options.map((o) => o.model)).toEqual(['haiku', 'bedrock-haiku'])
    expect(routing!.rules[0]).toMatchObject({
      tierId: 't1',
      matchHarnessPrompt: ['security_monitor'],
      // A dimension the rule did not state is empty, which is what the
      // compiler will omit again on the way back out.
      matchTaskType: [],
      matchComplexity: [],
    })
  })

  it('takes the defaults a form would have taken', () => {
    const { routing } = plan({
      routing: { model_id: 'auto', default_tier: 't1', tiers: [{ id: 't1', options: [{ model: 'm' }] }] },
    })
    expect(routing).toMatchObject({
      horizonCalls: 3,
      outputTokensPerCall: 350,
      switchThresholdUsd: 0,
      healthCooldownMs: 60_000,
      classifierModel: null,
    })
  })

  it('accepts a glob the classifier could emit and refuses one it could not', () => {
    expect(() =>
      plan({
        routing: {
          model_id: 'auto',
          default_tier: 't1',
          tiers: [{ id: 't1', options: [{ model: 'm' }] }],
          rules: [{ match: { task_type: ['writing:*'] }, tier: 't1' }],
        },
      }),
    ).not.toThrow()
    expect(() =>
      plan({
        routing: {
          model_id: 'auto',
          default_tier: 't1',
          tiers: [{ id: 't1', options: [{ model: 'm' }] }],
          rules: [{ match: { task_type: ['knitting:*'] }, tier: 't1' }],
        },
      }),
    ).toThrow(ImportRefused)
  })

  /** `effort:` parses in Rust only so the validator can refuse it by name.
   * There is no column for it, so it is refused here for the same reason every
   * other unknown key is: it would be stored nowhere. */
  it('refuses `effort` on a tier option', () => {
    expect(() =>
      plan({
        routing: {
          model_id: 'auto',
          default_tier: 't1',
          tiers: [{ id: 't1', options: [{ model: 'm', effort: 'high' }] }],
        },
      }),
    ).toThrow(ImportRefused)
  })
})
