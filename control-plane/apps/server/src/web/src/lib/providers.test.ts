import { describe, expect, it } from 'vitest'
import { CUSTOM_TYPE, defaultProviderKey, isReady } from './providers'
import type { ProviderRow } from './api'

function makeProvider(partial: Partial<ProviderRow>): ProviderRow {
  return {
    id: 'p1',
    providerKey: 'anthropic-api',
    providerType: 'anthropic-platform',
    region: null,
    endpoint: null,
    credentialSet: false,
    credentialKind: null,
    credentialKeyVersion: null,
    credentialSetAt: null,
    credentialSetBy: null,
    position: 0,
    models: [],
    ...partial,
  }
}

describe('providers helpers', () => {
  it('defaults -platform catalog types to -api prefixes while preserving other catalog ids', () => {
    expect(defaultProviderKey('anthropic-platform')).toBe('anthropic-api')
    expect(defaultProviderKey('openai-platform')).toBe('openai-api')
    expect(defaultProviderKey('anthropic-subscription')).toBe('anthropic-subscription')
    expect(defaultProviderKey('openai-subscription')).toBe('openai-subscription')
    expect(defaultProviderKey('bedrock')).toBe('bedrock')
    expect(defaultProviderKey('azure-foundry')).toBe('azure-foundry')
    expect(defaultProviderKey('custom', 'openrouter')).toBe('openrouter')
    expect(defaultProviderKey('custom', 'litellm')).toBe('litellm')
    expect(defaultProviderKey('custom', 'other')).toBe('custom')
  })

  it('treats custom gateways and pass-through subscriptions as ready without a stored credential', () => {
    expect(isReady(makeProvider({ providerType: 'custom' }), CUSTOM_TYPE)).toBe(true)
    expect(
      isReady(makeProvider({ credentialSet: false }), {
        ...CUSTOM_TYPE,
        id: 'anthropic-subscription',
        allow_client_credential: true,
      }),
    ).toBe(true)
    expect(
      isReady(makeProvider({ credentialSet: false }), {
        ...CUSTOM_TYPE,
        id: 'anthropic-platform',
        allow_client_credential: false,
      }),
    ).toBe(false)
  })
})
