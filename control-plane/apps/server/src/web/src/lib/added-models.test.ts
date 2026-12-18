import { describe, expect, it } from 'vitest'
import type { ProviderRow, ProviderType } from './api'
import { isAddedModel, matchBuiltInModel, parseAddedModelDrafts, splitProviderModels } from './added-models'
import { ratesText } from './custom-rates'

const BEDROCK_TYPE: ProviderType = {
  id: 'bedrock',
  transport: 'bedrock',
  billing: 'metered',
  allow_client_credential: false,
  endpoint_example: null,
  custom_upstream_ids: false,
  models: ['claude-opus-5', 'amazon-ergo-1.0'],
  decision_models: [],
  decision_only_models: [],
  allows_added_models: true,
  selectable_wires: ['anthropic_messages', 'openai_responses', 'openai_chat_completions'],
  model_upstreams: {
    'claude-opus-5': 'us.anthropic.claude-opus-5',
    'amazon-ergo-1.0': 'global.amazon.ergo-1-0-v1:0',
  },
}

const FIREWORKS_TYPE: ProviderType = {
  id: 'fireworks',
  transport: 'http',
  billing: 'metered',
  allow_client_credential: false,
  endpoint_example: null,
  custom_upstream_ids: false,
  models: ['qwen3.8-max'],
  decision_models: [],
  decision_only_models: [],
  allows_added_models: true,
  selectable_wires: [],
  model_upstreams: {
    'qwen3.8-max': 'accounts/fireworks/models/qwen3p8-max',
  },
}

const AZURE_TYPE: ProviderType = {
  id: 'azure-foundry',
  transport: 'http',
  billing: 'metered',
  allow_client_credential: false,
  endpoint_example: 'https://NAME.services.ai.azure.com',
  custom_upstream_ids: true,
  models: ['claude-opus-5', 'gpt-5.5'],
  decision_models: [],
  decision_only_models: [],
  allows_added_models: true,
  selectable_wires: ['openai_chat_completions', 'anthropic_messages', 'openai_responses'],
  model_upstreams: {
    'claude-opus-5': 'claude-opus-5',
    'gpt-5.5': 'gpt-5.5',
  },
}

describe('matchBuiltInModel', () => {
  it('matches by remote upstream_id even when the user chose a different local id', () => {
    expect(matchBuiltInModel(FIREWORKS_TYPE, 'qwen-max', 'accounts/fireworks/models/qwen3p8-max')).toBe('qwen3.8-max')
    expect(matchBuiltInModel(FIREWORKS_TYPE, 'accounts/fireworks/models/qwen3p8-max', null)).toBe('qwen3.8-max')
    expect(matchBuiltInModel(FIREWORKS_TYPE, 'unlisted-v1', 'accounts/fireworks/models/unlisted-v1')).toBeNull()
  })

  it('normalizes regional inference-profile prefixes on Bedrock', () => {
    expect(matchBuiltInModel(BEDROCK_TYPE, 'opus-eu', 'eu.anthropic.claude-opus-5')).toBe('claude-opus-5')
    expect(matchBuiltInModel(BEDROCK_TYPE, 'opus-apac', 'apac.anthropic.claude-opus-5')).toBe('claude-opus-5')
    expect(matchBuiltInModel(BEDROCK_TYPE, 'ergo', 'global.amazon.ergo-1-0-v1:0')).toBe('amazon-ergo-1.0')
  })

  it('falls back to catalog id on custom_upstream_ids types like Azure Foundry', () => {
    expect(matchBuiltInModel(AZURE_TYPE, 'gpt-5.5', 'my-custom-gpt55-deployment')).toBe('gpt-5.5')
    expect(matchBuiltInModel(AZURE_TYPE, 'brand-new-gpt', 'my-custom-deployment')).toBeNull()
  })
})

describe('splitProviderModels', () => {
  it('separates built-in catalog rows from user-added rows carrying rates', () => {
    const provider: ProviderRow = {
      id: 'prv_1',
      providerKey: 'azure',
      providerType: 'azure-foundry',
      region: null,
      endpoint: 'https://acme.services.ai.azure.com',
      credentialSet: true,
      credentialKind: 'api_key',
      credentialKeyVersion: 1,
      credentialSetAt: null,
      credentialSetBy: null,
      position: 0,
      models: [
        { id: 'm1', modelId: 'gpt-5.5', upstreamId: 'gpt55-prod', position: 0, rates: null },
        {
          id: 'm2',
          modelId: 'claude-next',
          upstreamId: 'claude-next-deploy',
          position: 1,
          wires: ['anthropic_messages'],
          context1m: true,
          rates: { input: 3, output: 15 },
        },
      ],
    }
    expect(isAddedModel(provider.models[0]!)).toBe(false)
    expect(isAddedModel(provider.models[1]!)).toBe(true)
    const split = splitProviderModels(provider)
    expect(split.catalogModels).toEqual(['gpt-5.5'])
    expect(split.catalogUpstreamIds).toEqual({ 'gpt-5.5': 'gpt55-prod' })
    expect(split.addedModels.map((m) => m.modelId)).toEqual(['claude-next'])
  })
})

describe('parseAddedModelDrafts', () => {
  it('requires input and output rates and rejects duplicate model ids', () => {
    const missingRates = parseAddedModelDrafts(
      [
        {
          key: 'r1',
          id: 'claude-next',
          upstreamId: '',
          wire: null,
          context1m: false,
          rates: ratesText(null),
          open: false,
        },
      ],
      [],
      FIREWORKS_TYPE,
    )
    expect(missingRates.addedModels).toBeNull()
    expect(missingRates.problem).toBeTruthy()

    const missingCacheRead = parseAddedModelDrafts(
      [
        {
          key: 'r1',
          id: 'claude-next',
          upstreamId: '',
          wire: null,
          context1m: false,
          rates: { ...ratesText(null), input: '4', output: '20' },
          open: false,
        },
      ],
      [],
      FIREWORKS_TYPE,
    )
    expect(missingCacheRead.addedModels).toBeNull()
    expect(missingCacheRead.problem).toBeTruthy()

    const duplicate = parseAddedModelDrafts(
      [
        {
          key: 'r1',
          id: 'qwen3.8-max',
          upstreamId: '',
          wire: null,
          context1m: false,
          rates: { ...ratesText(null), input: '1', output: '4', cache_read: '0.1' },
          open: false,
        },
      ],
      ['qwen3.8-max'],
      FIREWORKS_TYPE,
    )
    expect(duplicate.addedModels).toBeNull()
    expect(duplicate.problem).toBeTruthy()

    const valid = parseAddedModelDrafts(
      [
        {
          key: 'r1',
          id: 'ergo-next',
          upstreamId: 'global.amazon.ergo-2-0-v1:0',
          wire: 'openai_responses',
          context1m: true,
          rates: { ...ratesText(null), input: '0.5', output: '2.0', cache_read: '0.05' },
          open: false,
        },
      ],
      ['claude-opus-5'],
      BEDROCK_TYPE,
    )
    expect(valid.problem).toBeNull()
    expect(valid.addedModels).toEqual([
      {
        id: 'ergo-next',
        upstreamId: 'global.amazon.ergo-2-0-v1:0',
        wire: 'openai_responses',
        context1m: true,
        rates: { input: 0.5, output: 2, cache_read: 0.05 },
      },
    ])
  })
})
