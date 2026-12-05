import { describe, expect, it } from 'vitest'
import type { Draft, ProviderType, Vocabulary } from './api'
import {
  applyAutoSelectedModels,
  defaultEnabledCatalogModels,
  isReplayProviderType,
  pickSupportAndJudgeModels,
  resolveBaseline,
  searchUnconfiguredCatalogModels,
  servableModelsFromDraft,
} from './onboarding-models'

function ptype(overrides: Partial<ProviderType> & { id: string }): ProviderType {
  return {
    transport: 'http',
    billing: 'metered',
    allow_client_credential: false,
    endpoint_example: null,
    custom_upstream_ids: false,
    models: ['claude-sonnet-5', 'claude-haiku-4-5'],
    decision_models: [],
    decision_only_models: [],
    ...overrides,
  }
}

describe('isReplayProviderType and defaultEnabledCatalogModels', () => {
  it('accepts metered API providers and excludes subscription providers', () => {
    expect(isReplayProviderType(ptype({ id: 'anthropic-platform', billing: 'metered' }))).toBe(true)
    expect(
      isReplayProviderType(
        ptype({ id: 'anthropic-subscription', billing: 'subscription', allow_client_credential: true }),
      ),
    ).toBe(false)
    expect(isReplayProviderType(ptype({ id: 'opencode-go', billing: 'subscription' }))).toBe(false)
  })

  it('enables traffic-serving catalog models automatically while omitting decision-only and Azure undeployed models', () => {
    expect(
      defaultEnabledCatalogModels(
        ptype({
          id: 'openai-platform',
          models: ['gpt-6-sol', 'gpt-5.6-luna', 'codex-auto-review'],
          decision_only_models: ['codex-auto-review'],
        }),
      ),
    ).toEqual(['gpt-6-sol', 'gpt-5.6-luna'])

    expect(
      defaultEnabledCatalogModels(
        ptype({
          id: 'azure',
          custom_upstream_ids: true,
          models: ['claude-opus-5'],
        }),
      ),
    ).toEqual([])
  })
})

describe('servableModelsFromDraft and resolveBaseline', () => {
  const vocab: Vocabulary = {
    harness_prompt: [],
    method: [],
    reserved_signal_value: 'not-enough-data',
    classifier_defaults: { system_prompt: '', user_template: '' },
    wire: [],
    transport: [],
    billing: [],
    credential_kind: [],
    reasoning_effort: [],
    provider_type: [
      ptype({ id: 'anthropic-platform', models: ['claude-opus-5', 'claude-sonnet-5'] }),
      ptype({ id: 'openai-platform', models: ['gpt-6-sol', 'gpt-5.6-luna'] }),
      ptype({ id: 'anthropic-subscription', billing: 'subscription', allow_client_credential: true }),
    ],
  }

  it('lists models only from providers that hold their own credential', () => {
    const draft = {
      rows: {
        providers: [
          {
            id: 'p1',
            providerKey: 'openai',
            providerType: 'openai-platform',
            credentialSet: true,
            models: [
              { modelId: 'gpt-6-sol', position: 0 },
              { modelId: 'gpt-5.6-luna', position: 1 },
            ],
          },
          {
            id: 'p2',
            providerKey: 'unsealed',
            providerType: 'anthropic-platform',
            credentialSet: false,
            models: [{ modelId: 'claude-sonnet-5', position: 0 }],
          },
          {
            id: 'p3',
            providerKey: 'sub',
            providerType: 'anthropic-subscription',
            credentialSet: false,
            models: [{ modelId: 'claude-opus-5', position: 0 }],
          },
        ],
      },
    } as unknown as Draft

    expect(servableModelsFromDraft(draft, vocab)).toEqual(['openai/gpt-5.6-luna', 'openai/gpt-6-sol'])
  })

  it('matches the chosen sessions usual model when served, and reports originalModel + fallback when unserved', () => {
    const chosen = [{ models: ['claude-opus-5'] }, { models: ['claude-opus-5'] }, { models: ['gpt-6-sol'] }]
    expect(resolveBaseline(chosen, ['anthropic/claude-opus-5', 'openai/gpt-6-sol'])).toEqual({
      matched: 'anthropic/claude-opus-5',
      originalModel: 'claude-opus-5',
      defaultBaseline: 'anthropic/claude-opus-5',
    })

    // User used Claude subscription locally, connected only OpenAI + Gemini:
    expect(resolveBaseline(chosen, ['openai/gpt-5.6-luna', 'openai/gpt-6-sol'])).toEqual({
      matched: null,
      originalModel: 'claude-opus-5',
      defaultBaseline: 'openai/gpt-6-sol',
    })
  })

  it('finds unconfigured catalog provider types matching a model search query', () => {
    const hits = searchUnconfiguredCatalogModels('sonnet', vocab, new Set(['openai-platform']), true)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.model).toBe('claude-sonnet-5')
    expect(hits[0]!.providerTypes.map((t) => t.id)).toEqual(['anthropic-platform'])
  })
})

describe('pickSupportAndJudgeModels', () => {
  it('prefers Tier 1 mid-tier workhorses over lightweight haiku/flash and ultra-costly opus for miningModel', () => {
    const picked = pickSupportAndJudgeModels([
      'anthropic/claude-haiku-4-5',
      'anthropic/claude-opus-5-5',
      'anthropic/claude-sonnet-5',
    ])
    expect(picked.miningModel).toBe('anthropic/claude-sonnet-5')
    // Single model family (`claude`) -> empty `judges` so miningModel judges without pretending to be a panel.
    expect(picked.judges).toEqual([])
  })

  it('forms a balanced cross-family judge panel (up to 3 families) when multiple model families are configured', () => {
    const picked = pickSupportAndJudgeModels([
      'anthropic/claude-haiku-4-5',
      'anthropic/claude-sonnet-5',
      'openai/gpt-5.6-luna',
      'openai/gpt-6-sol',
      'gemini/gemini-3.8-flash',
      'gemini/gemini-4-carbon',
      'together/deepseek-v4-pro',
    ])
    expect(picked.miningModel).toBe('anthropic/claude-sonnet-5')
    expect(picked.judges).toEqual(['anthropic/claude-sonnet-5', 'openai/gpt-6-sol', 'gemini/gemini-4-carbon'])
  })

  it('ranks newer model versions ahead of older ones within each family (AL-324)', () => {
    // Bedrock + Gemini scenario from AL-324: claude-sonnet-5-5 > claude-sonnet-5 and gpt-6-sol > gpt-5.6-sol.
    const bedrockGemini = pickSupportAndJudgeModels([
      'bedrock/claude-haiku-4-5',
      'bedrock/claude-sonnet-5',
      'bedrock/claude-sonnet-5-5',
      'bedrock/gpt-5.6-sol',
      'bedrock/gpt-6-sol',
      'gemini/gemini-3.8-flash',
      'gemini/gemini-4-carbon',
    ])
    expect(bedrockGemini.miningModel).toBe('bedrock/claude-sonnet-5-5')
    expect(bedrockGemini.judges).toEqual(['bedrock/claude-sonnet-5-5', 'bedrock/gpt-6-sol', 'gemini/gemini-4-carbon'])

    // Full catalog version ordering across Tier 1 & Tier 2 families:
    const full = pickSupportAndJudgeModels([
      'anthropic/claude-sonnet-4-5',
      'anthropic/claude-sonnet-4-6',
      'anthropic/claude-sonnet-5',
      'anthropic/claude-sonnet-5-5',
      'openai/gpt-5.6-sol',
      'openai/gpt-6-sol',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.2-sol',
      'moonshot/kimi-k3',
      'moonshot/kimi-k3.1-pro',
    ])
    expect(full.miningModel).toBe('anthropic/claude-sonnet-5-5')
    expect(full.judges).toEqual(['anthropic/claude-sonnet-5-5', 'openai/gpt-6.2-sol', 'moonshot/kimi-k3.1-pro'])

    // Tier 2 frontier families also rank newer versions first:
    const tier2 = pickSupportAndJudgeModels([
      'anthropic/claude-opus-4-8',
      'anthropic/claude-opus-5',
      'anthropic/claude-opus-5-5',
      'openai/gpt-6-astra',
      'openai/gpt-6.2-astra',
      'bedrock/grok-4.6',
      'bedrock/grok-4.7',
    ])
    expect(tier2.miningModel).toBe('anthropic/claude-opus-5-5')
    expect(tier2.judges).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-6.2-astra', 'bedrock/grok-4.7'])
  })
})

describe('applyAutoSelectedModels', () => {
  it('auto-selects a searched catalog model under its connected provider key when distinct from baseline', () => {
    const servableSet = new Set(['gemini/gemini-3.8-flash', 'gemini/gemini-4-carbon', 'gemini/gemini-4-neon'])
    expect(
      applyAutoSelectedModels({
        providerKey: 'gemini',
        modelIds: ['gemini-4-neon'],
        servableSet,
        baseline: 'gemini/gemini-4-carbon',
        candidates: [],
        maxCandidates: 8,
      }),
    ).toEqual(['gemini/gemini-4-neon'])
  })

  it('skips auto-selection when the matched model is the sole servable model or becomes the baseline', () => {
    expect(
      applyAutoSelectedModels({
        providerKey: 'gemini',
        modelIds: ['gemini-4-carbon'],
        servableSet: new Set(['gemini/gemini-4-carbon', 'gemini/gemini-4-neon']),
        baseline: 'gemini/gemini-4-carbon',
        candidates: [],
        maxCandidates: 8,
      }),
    ).toEqual([])

    expect(
      applyAutoSelectedModels({
        providerKey: 'azure',
        modelIds: ['claude-opus-5'],
        servableSet: new Set(['azure/claude-opus-5']),
        baseline: 'azure/claude-opus-5',
        candidates: [],
        maxCandidates: 8,
      }),
    ).toEqual([])
  })

  it('appends without duplicating existing candidates, handles custom provider keys, and respects maxCandidates', () => {
    const servableSet = new Set([
      'anthropic/claude-opus-5',
      'openai/gpt-6-sol',
      'gemini-2/gemini-4-neon',
      'gemini-2/gemini-4-argon',
    ])

    expect(
      applyAutoSelectedModels({
        providerKey: 'gemini-2',
        modelIds: ['gemini-4-neon', 'not-enabled'],
        servableSet,
        baseline: 'anthropic/claude-opus-5',
        candidates: ['openai/gpt-6-sol'],
        maxCandidates: 8,
      }),
    ).toEqual(['openai/gpt-6-sol', 'gemini-2/gemini-4-neon'])

    // Already selected -> no duplicate:
    expect(
      applyAutoSelectedModels({
        providerKey: 'gemini-2',
        modelIds: ['gemini-4-neon'],
        servableSet,
        baseline: 'anthropic/claude-opus-5',
        candidates: ['gemini-2/gemini-4-neon'],
        maxCandidates: 8,
      }),
    ).toEqual(['gemini-2/gemini-4-neon'])

    // Respects maxCandidates cap:
    expect(
      applyAutoSelectedModels({
        providerKey: 'gemini-2',
        modelIds: ['gemini-4-neon', 'gemini-4-argon'],
        servableSet,
        baseline: 'anthropic/claude-opus-5',
        candidates: ['openai/gpt-6-sol'],
        maxCandidates: 2,
      }),
    ).toEqual(['openai/gpt-6-sol', 'gemini-2/gemini-4-neon'])
  })
})
