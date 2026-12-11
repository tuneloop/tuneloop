import { describe, expect, it } from 'vitest'
import type { Draft, ModelRow, ProviderRow, Vocabulary } from './api'
import { buildHarnessConfig, resolveGatewayModels } from './onboarding-gateway'

const VOCAB: Vocabulary = {
  harness_prompt: [],
  method: ['llm', 'header'],
  reserved_signal_value: 'not-enough-data',
  classifier_defaults: { system_prompt: '', user_template: '' },
  wire: [],
  transport: [],
  billing: [],
  credential_kind: [],
  reasoning_effort: [],
  provider_type: [
    {
      id: 'anthropic-platform',
      transport: 'http',
      billing: 'metered',
      allow_client_credential: false,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'],
      decision_models: [],
      decision_only_models: [],
    },
    {
      id: 'openai-platform',
      transport: 'http',
      billing: 'metered',
      allow_client_credential: false,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-luna'],
      decision_models: [],
      decision_only_models: ['codex-auto-review'],
    },
    {
      id: 'anthropic-subscription',
      transport: 'http',
      billing: 'subscription',
      allow_client_credential: true,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['claude-opus-5', 'claude-sonnet-5'],
      decision_models: [],
      decision_only_models: [],
    },
    {
      id: 'openai-subscription',
      transport: 'http',
      billing: 'subscription',
      allow_client_credential: true,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['gpt-6-astra', 'gpt-5.6-sol'],
      decision_models: [],
      decision_only_models: [],
    },
  ],
}

function modelRows(ids: string[]): ModelRow[] {
  return ids.map((modelId, position) => ({
    id: `m_${position}_${modelId}`,
    modelId,
    upstreamId: null,
    position,
  }))
}

function makeProvider(
  partial: Partial<ProviderRow> & Pick<ProviderRow, 'id' | 'providerType' | 'providerKey'>,
): ProviderRow {
  return {
    position: 0,
    region: null,
    endpoint: null,
    credentialSet: false,
    credentialKind: null,
    credentialKeyVersion: null,
    credentialSetAt: null,
    credentialSetBy: null,
    models: [],
    ...partial,
  }
}

function makeDraft(providers: ProviderRow[], routingEnabled = false): Draft {
  return {
    rows: {
      providers,
      aliases: [],
      bareAliasFallback: 'none',
      classifier: {
        kind: 'llm',
        model: null,
        timeoutMs: 1200,
        systemPrompt: null,
        userTemplate: null,
        recheckEvery: null,
        recheckMax: null,
      },
      routing: routingEnabled
        ? {
            modelId: 'tuneloop-auto',
            horizonCalls: 4,
            outputTokensPerCall: 1000,
            switchThresholdUsd: 0.02,
            healthCooldownMs: 30000,
            classifierKind: 'llm',
            classifierModel: null,
            classifierTimeoutMs: 5000,
            useSubscriptionModelsFirst: null,
            classifierSystemPrompt: null,
            classifierUserTemplate: null,
            classifierRecheckEvery: null,
            classifierRecheckMax: null,
          }
        : null,
      defaultModels: [],
      rules: [],
      signals: [],
    },
    compiled: {},
    routingSource: 'template',
    activeConfigVersion: 1,
    templateVersion: null,
    versions: [],
    unpublished: [],
  }
}

describe('resolveGatewayModels', () => {
  it('picks a concrete ready model and small_model when auto-routing is not enabled', () => {
    const draft = makeDraft([
      makeProvider({
        id: 'p1',
        providerType: 'anthropic-platform',
        providerKey: 'anthropic',
        credentialSet: true,
        models: modelRows(['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5']),
      }),
    ])
    const resolved = resolveGatewayModels(draft, VOCAB)
    expect(resolved.routingEnabled).toBe(false)
    expect(resolved.defaultModel).toBe('anthropic/claude-sonnet-5')
    expect(resolved.smallModel).toBe('anthropic/claude-haiku-4-5')
    expect(resolved.exampleModels).toContain('anthropic/claude-sonnet-5')
  })

  it('uses tuneloop-auto as defaultModel when routing is enabled', () => {
    const draft = makeDraft(
      [
        makeProvider({
          id: 'p1',
          providerType: 'anthropic-platform',
          providerKey: 'anthropic',
          credentialSet: true,
          models: modelRows(['claude-sonnet-5']),
        }),
      ],
      true,
    )
    const resolved = resolveGatewayModels(draft, VOCAB)
    expect(resolved.routingEnabled).toBe(true)
    expect(resolved.defaultModel).toBe('tuneloop-auto')
    expect(resolved.exampleModels[0]).toBe('tuneloop-auto')
    expect(resolved.exampleModels).toContain('anthropic/claude-sonnet-5')
  })

  it('treats pass-through subscription providers as ready without an org credential', () => {
    const draft = makeDraft([
      makeProvider({
        id: 'p_sub',
        providerType: 'openai-subscription',
        providerKey: 'openai-subscription',
        credentialSet: false,
        models: modelRows(['gpt-6-astra', 'gpt-5.6-sol']),
      }),
    ])
    const resolved = resolveGatewayModels(draft, VOCAB)
    expect(resolved.hasOpenaiSubscription).toBe(true)
    expect(resolved.hasMeteredProvider).toBe(false)
    expect(resolved.defaultModel).toBe('gpt-5.6-sol')
  })
})

describe('buildHarnessConfig', () => {
  it('formats base URLs per client wire convention (no /v1 on Claude Code & pi; /v1 on Codex & opencode)', () => {
    const draft = makeDraft([
      makeProvider({
        id: 'p1',
        providerType: 'anthropic-platform',
        providerKey: 'anthropic',
        credentialSet: true,
        models: modelRows(['claude-sonnet-5']),
      }),
    ])
    const params = { gatewayOrigin: 'http://localhost:4318/', apiKey: 'tl_sk_abc123', draft, vocabulary: VOCAB }

    const claude = buildHarnessConfig('claude-code', params)
    expect(claude.blocks[0]!.text).toContain('export ANTHROPIC_BASE_URL=http://localhost:4318')
    expect(claude.blocks[0]!.text).not.toContain('http://localhost:4318/v1')
    expect(claude.blocks[0]!.text).toContain('x-tuneloop-key: tl_sk_abc123')
    expect(claude.blocks[0]!.text).toContain('export ANTHROPIC_MODEL=anthropic/claude-sonnet-5')

    const codex = buildHarnessConfig('codex', params)
    expect(codex.blocks[0]!.text).toContain('model_catalog_json = "~/.codex/tuneloop-models.json"')
    expect(codex.blocks[0]!.text).toContain('base_url = "http://localhost:4318/v1"')
    expect(codex.blocks[0]!.text).toContain('wire_api = "responses"')
    expect(codex.blocks[0]!.text).toContain('env_key = "TUNELOOP_API_KEY"')
    expect(codex.blocks).toHaveLength(3)
    expect(codex.blocks[1]!.text).toContain('export TUNELOOP_API_KEY=tl_sk_abc123')
    expect(codex.blocks[1]!.text).toContain('codex debug models --bundled > /tmp/codex-bundled.json')
    expect(codex.blocks[1]!.text).toContain('deploy/codex-models.py --gateway http://localhost:4318')
    expect(codex.blocks[2]!.text).toContain('codex -m anthropic/claude-sonnet-5')
    expect(codex.footnote).toBeUndefined()

    const opencode = buildHarnessConfig('opencode', params)
    expect(opencode.blocks[0]!.text).toContain('"npm": "@ai-sdk/anthropic"')
    expect(opencode.blocks[0]!.text).toContain('"baseURL": "http://localhost:4318/v1"')

    const pi = buildHarnessConfig('pi', params)
    expect(pi.blocks[0]!.text).toContain('"baseUrl": "http://localhost:4318"')
    expect(pi.blocks[0]!.text).toContain('"sendSessionAffinityHeaders": true')
    expect(pi.blocks[0]!.text).toContain('"forceAdaptiveThinking": true')
  })

  it('uses env_http_headers + requires_openai_auth in Codex when only ChatGPT subscription is configured', () => {
    const draft = makeDraft([
      makeProvider({
        id: 'p_sub',
        providerType: 'openai-subscription',
        providerKey: 'openai-subscription',
        credentialSet: false,
        models: modelRows(['gpt-6-astra']),
      }),
    ])
    const codex = buildHarnessConfig('codex', {
      gatewayOrigin: 'http://localhost:4318',
      apiKey: 'tl_sk_sub',
      draft,
      vocabulary: VOCAB,
    })
    expect(codex.blocks[0]!.text).toContain('env_http_headers = { "x-tuneloop-key" = "TUNELOOP_API_KEY" }')
    expect(codex.blocks[0]!.text).toContain('requires_openai_auth = true')
    expect(codex.blocks[0]!.text).not.toContain('env_key = "TUNELOOP_API_KEY"')
    expect(codex.blocks[0]!.text).not.toContain('model_catalog_json')
    expect(codex.blocks).toHaveLength(2)
  })

  it('includes ~/.claude/settings.json snippet, ANTHROPIC_API_KEY when non-subscription, and env-override footnote (AL-327)', () => {
    const meteredDraft = makeDraft([
      makeProvider({
        id: 'p1',
        providerType: 'openai-platform',
        providerKey: 'openai',
        credentialSet: true,
        models: modelRows(['gpt-5.6-sol']),
      }),
    ])
    const metered = buildHarnessConfig('claude-code', {
      gatewayOrigin: 'http://localhost:4318',
      apiKey: 'tl_sk_metered',
      draft: meteredDraft,
      vocabulary: VOCAB,
    })
    expect(metered.blocks).toHaveLength(2)
    expect(metered.blocks[0]!.text).toContain('export ANTHROPIC_API_KEY="tl_sk_metered"')
    expect(metered.blocks[0]!.text).toContain('x-tuneloop-key: tl_sk_metered')
    const meteredSettings = JSON.parse(metered.blocks[1]!.text) as { env: Record<string, string> }
    expect(meteredSettings.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://localhost:4318',
      ANTHROPIC_API_KEY: 'tl_sk_metered',
      ANTHROPIC_CUSTOM_HEADERS: 'x-tuneloop-key: tl_sk_metered',
      ENABLE_TOOL_SEARCH: 'true',
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
      ANTHROPIC_MODEL: 'openai/gpt-5.6-sol',
    })
    expect(metered.footnote).toContain('~/.claude/settings.json')

    const subDraft = makeDraft([
      makeProvider({
        id: 'p_sub',
        providerType: 'anthropic-subscription',
        providerKey: 'anthropic-subscription',
        credentialSet: false,
        models: modelRows(['claude-sonnet-5']),
      }),
    ])
    const sub = buildHarnessConfig('claude-code', {
      gatewayOrigin: 'http://localhost:4318',
      apiKey: 'tl_sk_sub',
      draft: subDraft,
      vocabulary: VOCAB,
    })
    expect(sub.blocks).toHaveLength(2)
    expect(sub.blocks[0]!.text).not.toContain('ANTHROPIC_API_KEY')
    const subSettings = JSON.parse(sub.blocks[1]!.text) as { env: Record<string, string> }
    expect(subSettings.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://localhost:4318',
      ANTHROPIC_CUSTOM_HEADERS: 'x-tuneloop-key: tl_sk_sub',
      ENABLE_TOOL_SEARCH: 'true',
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    })
    expect(sub.footnote).toContain('~/.claude/settings.json')
    expect(sub.footnote).toContain('Claude Pro/Max')
  })

  it('builds Antigravity AGY_LLM_GATEWAY_* shell exports and collapsible admin_settings.json desktop snippet', () => {
    const draft = makeDraft(
      [
        makeProvider({
          id: 'p1',
          providerType: 'anthropic-platform',
          providerKey: 'anthropic',
          credentialSet: true,
          models: modelRows(['claude-sonnet-5', 'claude-haiku-4-5']),
        }),
      ],
      true,
    )
    const agy = buildHarnessConfig('antigravity', {
      gatewayOrigin: 'https://gateway.tuneloop.io/',
      apiKey: 'tl_sk_agy',
      draft,
      vocabulary: VOCAB,
    })
    expect(agy.blocks).toHaveLength(2)
    expect(agy.blocks[0]!.collapsible).toBeFalsy()
    expect(agy.blocks[0]!.text).toContain('export AGY_LLM_GATEWAY_URL=https://gateway.tuneloop.io')
    expect(agy.blocks[0]!.text).toContain('export AGY_LLM_GATEWAY_API_KEY="tl_sk_agy"')
    expect(agy.blocks[0]!.text).toContain('export AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai')
    expect(agy.blocks[0]!.text).toContain('export AGY_LLM_GATEWAY_TIER_PRO=tuneloop-auto')
    expect(agy.blocks[0]!.text).toContain('export AGY_LLM_GATEWAY_HEADERS="x-tuneloop-repo: $(basename "$PWD")"')
    // agy reads the models from the gateway's `/v1beta/models`; named in
    // `AGY_LLM_GATEWAY_MODELS`, `tuneloop-auto` would get 4,096 output tokens,
    // thinking off and no `--effort`. `/effort` never works through a gateway,
    // so the launch line sets it.
    expect(agy.blocks[0]!.text).not.toContain('AGY_LLM_GATEWAY_MODELS')
    expect(agy.blocks[0]!.text).toContain('agy --model tuneloop-auto --effort high')

    expect(agy.blocks[1]!.collapsible).toBe(true)
    expect(agy.blocks[1]!.label).toContain('admin_settings.json')
    const adminJson = JSON.parse(agy.blocks[1]!.text) as { gateway: Record<string, unknown> }
    expect(adminJson.gateway.url).toBe('https://gateway.tuneloop.io')
    expect(adminJson.gateway.wireProtocol).toBe('genai')
  })
})
