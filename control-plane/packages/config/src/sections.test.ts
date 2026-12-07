/**
 * Which screen a difference belongs to. The two keys that sit under another
 * section's heading in the document are the ones worth pinning.
 */
import { describe, expect, it } from 'vitest'
import { EMPTY_ROWS, unpublishedSections } from './sections'
import { DEFAULT_CLASSIFIER, type ConfigRows, type ProviderRow, type RoutingRow } from './rows'

const provider: ProviderRow = {
  id: 'prv_1',
  providerKey: 'anthropic',
  providerType: 'anthropic-platform',
  region: null,
  endpoint: null,
  credential: null,
  credentialKeyVersion: null,
  credentialSetAt: null,
  credentialSetBy: null,
  position: 0,
  models: [{ id: 'mdl_1', modelId: 'claude-opus-5', upstreamId: null, position: 0 }],
}

const routing: RoutingRow = {
  modelId: 'tuneloop-auto',
  horizonCalls: 3,
  outputTokensPerCall: 350,
  switchThresholdUsd: 0,
  healthCooldownMs: 60000,
  classifierKind: 'llm',
  classifierModel: 'anthropic/claude-opus-5',
  classifierTimeoutMs: 1200,
  classifierSystemPrompt: null,
  classifierUserTemplate: null,
  useSubscriptionModelsFirst: null,
  classifierRecheckEvery: null,
  classifierRecheckMax: null,
}

const running: ConfigRows = {
  ...EMPTY_ROWS,
  providers: [provider],
  routing,
  defaultModels: [{ model: 'anthropic/claude-opus-5', position: 0 }],
}

describe('unpublishedSections', () => {
  it('is nothing for rows that differ only in what the document does not carry', () => {
    const reread: ConfigRows = {
      ...running,
      providers: [{ ...provider, id: 'prv_2', position: 4, credentialSetAt: new Date(), models: [] }],
    }
    reread.providers[0]!.models = [{ id: 'mdl_9', modelId: 'claude-opus-5', upstreamId: null, position: 7 }]
    expect(unpublishedSections(reread, running)).toEqual([])
  })

  it('counts the bare-alias fallback as a provider change, though it is written under routing', () => {
    expect(unpublishedSections({ ...running, bareAliasFallback: 'any' }, running)).toEqual(['providers'])
  })

  it('counts the classifier as a signals change', () => {
    const changed = { ...running, routing: { ...routing, classifierTimeoutMs: 3000 } }
    expect(unpublishedSections(changed, running)).toEqual(['signals'])
  })

  it('counts decoupled classifier and signals changes even when routing is off', () => {
    const base: ConfigRows = {
      ...EMPTY_ROWS,
      providers: [provider],
      classifier: { ...DEFAULT_CLASSIFIER, model: 'anthropic/claude-opus-5', timeoutMs: 1200 },
    }
    const changed: ConfigRows = {
      ...base,
      classifier: { ...DEFAULT_CLASSIFIER, model: 'anthropic/claude-opus-5', timeoutMs: 2500 },
    }
    expect(unpublishedSections(changed, base)).toEqual(['signals'])
  })

  it('counts the default list as a routing change', () => {
    const changed = { ...running, defaultModels: [{ model: 'anthropic/claude-sonnet-5', position: 0 }] }
    expect(unpublishedSections(changed, running)).toEqual(['routing'])
  })

  it('against nothing running, is every section that has anything in it', () => {
    expect(unpublishedSections(EMPTY_ROWS, EMPTY_ROWS)).toEqual([])
    expect(unpublishedSections({ ...EMPTY_ROWS, providers: [provider] }, EMPTY_ROWS)).toEqual(['providers'])
  })
})
