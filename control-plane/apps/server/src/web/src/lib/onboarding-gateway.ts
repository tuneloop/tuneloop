import type { Draft, Vocabulary } from './api'
import { isReady, typeOf } from './providers'

export type GatewayHarness = 'claude-code' | 'codex' | 'opencode' | 'pi' | 'antigravity'

export interface HarnessBlock {
  label: string
  text: string
  collapsible?: boolean
}

export interface HarnessConfig {
  harness: GatewayHarness
  blocks: HarnessBlock[]
  footnote?: string
}

export interface ResolvedGatewayModels {
  routingEnabled: boolean
  defaultModel: string
  smallModel: string
  exampleModels: string[]
  hasAnthropicSubscription: boolean
  hasOpenaiSubscription: boolean
  hasMeteredProvider: boolean
}

const DEFAULT_WORKHORSE_RE: readonly RegExp[] = [
  /^claude-sonnet-(5|4)/,
  /^gpt-(6(\.\d+)?|5\.6)-sol$/,
  /^gemini-4-carbon$/,
  /^gemini-3\.1-pro/,
  /^deepseek-v4-pro$/,
  /^qwen3\.8-max$/,
  /^kimi-k3(\.1-pro)?$/,
  /^glm-5\.3$/,
  /^claude-opus-/,
  /^gpt-6(\.\d+)?-astra$/,
  /^gpt-5\.5$/,
]

const SMALL_MODEL_RE: readonly RegExp[] = [/^claude-haiku-/, /flash/, /-luna$/, /mini/, /lite/]

function bareOf(modelRef: string): string {
  return modelRef.slice(modelRef.lastIndexOf('/') + 1)
}

function rankByPatterns(modelRef: string, patterns: readonly RegExp[]): number {
  const bare = bareOf(modelRef).toLowerCase()
  const idx = patterns.findIndex((re) => re.test(bare))
  return idx >= 0 ? idx : patterns.length
}

function isTextOnlyModel(modelRef: string): boolean {
  return bareOf(modelRef).toLowerCase() === 'glm-5.3'
}

export function cleanGatewayOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, '')
  return trimmed || 'http://localhost:4318'
}

export function resolveGatewayModels(draft: Draft | null, vocabulary: Vocabulary | null): ResolvedGatewayModels {
  const routingModelId = draft?.rows.routing?.modelId || 'tuneloop-auto'
  const routingEnabled = Boolean(draft?.rows.routing)
  let hasAnthropicSubscription = false
  let hasOpenaiSubscription = false
  let hasMeteredProvider = false
  const candidates: string[] = []

  for (const p of draft?.rows.providers ?? []) {
    const t = vocabulary ? typeOf(vocabulary, p.providerType) : undefined
    if (!isReady(p, t)) continue
    const isPassThroughSub = Boolean(t && t.allow_client_credential && t.billing === 'subscription')
    if (p.providerType === 'anthropic-subscription') hasAnthropicSubscription = true
    if (p.providerType === 'openai-subscription') hasOpenaiSubscription = true
    if (!isPassThroughSub) hasMeteredProvider = true

    const decisionOnly = new Set(t?.decision_only_models ?? [])
    for (const m of p.models) {
      if (decisionOnly.has(m.modelId)) continue
      // Pass-through subscriptions follow `deploy/CONNECT.md` bare model names (`claude-sonnet-5`, `gpt-6-astra`).
      candidates.push(isPassThroughSub ? m.modelId : `${p.providerKey}/${m.modelId}`)
    }
  }

  const unique = [...new Set(candidates)]
  const byWorkhorse = [...unique].sort((a, b) => {
    const ra = rankByPatterns(a, DEFAULT_WORKHORSE_RE)
    const rb = rankByPatterns(b, DEFAULT_WORKHORSE_RE)
    return ra !== rb ? ra - rb : a.localeCompare(b)
  })
  const bySmall = [...unique].sort((a, b) => {
    const ra = rankByPatterns(a, SMALL_MODEL_RE)
    const rb = rankByPatterns(b, SMALL_MODEL_RE)
    return ra !== rb ? ra - rb : a.localeCompare(b)
  })

  const concreteDefault = byWorkhorse[0] ?? 'claude-sonnet-5'
  const defaultModel = routingEnabled ? routingModelId : concreteDefault
  const smallModel = bySmall[0] ?? defaultModel
  const exampleModels = [...(routingEnabled ? [routingModelId] : []), ...byWorkhorse.slice(0, routingEnabled ? 2 : 3)]
  if (exampleModels.length === 0) exampleModels.push(defaultModel)

  return {
    routingEnabled,
    defaultModel,
    smallModel,
    exampleModels: [...new Set(exampleModels)],
    hasAnthropicSubscription,
    hasOpenaiSubscription,
    hasMeteredProvider,
  }
}

export function buildHarnessConfig(
  harness: GatewayHarness,
  params: {
    gatewayOrigin: string
    apiKey: string
    draft: Draft | null
    vocabulary: Vocabulary | null
  },
): HarnessConfig {
  const origin = cleanGatewayOrigin(params.gatewayOrigin)
  const key = params.apiKey || '<your-gateway-key>'
  const resolved = resolveGatewayModels(params.draft, params.vocabulary)

  if (harness === 'claude-code') {
    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: origin,
      ...(!resolved.hasAnthropicSubscription ? { ANTHROPIC_API_KEY: key } : {}),
      ANTHROPIC_CUSTOM_HEADERS: `x-tuneloop-key: ${key}`,
      ENABLE_TOOL_SEARCH: 'true',
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    }
    if (resolved.routingEnabled) {
      env.CLAUDE_CODE_SUBAGENT_MODEL = resolved.defaultModel
      env.ANTHROPIC_MODEL = resolved.defaultModel
    } else if (!resolved.hasAnthropicSubscription) {
      env.ANTHROPIC_MODEL = resolved.defaultModel
    }

    const lines = [
      'unset CLAUDE_CODE_USE_BEDROCK',
      `export ANTHROPIC_BASE_URL=${origin}`,
      ...(!resolved.hasAnthropicSubscription ? [`export ANTHROPIC_API_KEY="${key}"`] : []),
      `export ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: ${key}"`,
      'export ENABLE_TOOL_SEARCH=true',
      'export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1',
    ]
    if (resolved.routingEnabled) {
      lines.push(`export CLAUDE_CODE_SUBAGENT_MODEL=${resolved.defaultModel}`)
      lines.push(`export ANTHROPIC_MODEL=${resolved.defaultModel}`)
    } else if (!resolved.hasAnthropicSubscription) {
      lines.push(`export ANTHROPIC_MODEL=${resolved.defaultModel}`)
    }
    lines.push('', 'claude')

    const settingsJson = JSON.stringify({ env }, null, 2)
    const overrideNote =
      '"env" entries in ~/.claude/settings.json override shell exports — check it for conflicting ANTHROPIC_BASE_URL or CLAUDE_CODE_USE_BEDROCK entries if traffic does not appear below.'
    return {
      harness,
      blocks: [
        { label: 'Run in your terminal (or add exports to ~/.zshrc)', text: lines.join('\n') },
        { label: 'Or persist in ~/.claude/settings.json (merge into "env")', text: settingsJson },
      ],
      footnote: resolved.hasAnthropicSubscription
        ? `Your Claude Pro/Max login is forwarded automatically for claude-* models while Tuneloop captures your session. Note: ${overrideNote}`
        : `Note: ${overrideNote}`,
    }
  }

  if (harness === 'codex') {
    const useOpenaiSubAuth = resolved.hasOpenaiSubscription && !resolved.hasMeteredProvider && !resolved.routingEnabled
    const codexModel = useOpenaiSubAuth
      ? (resolved.exampleModels.find((m) => m.startsWith('gpt-')) ?? 'gpt-6-astra')
      : resolved.defaultModel
    const needsCatalog = !useOpenaiSubAuth
    const tomlLines = [
      'model_provider = "tuneloop"',
      `model = "${codexModel}"`,
      ...(needsCatalog ? ['model_catalog_json = "~/.codex/tuneloop-models.json"'] : []),
      '',
      '[model_providers.tuneloop]',
      'name = "tuneloop"',
      `base_url = "${origin}/v1"`,
      useOpenaiSubAuth
        ? 'env_http_headers = { "x-tuneloop-key" = "TUNELOOP_API_KEY" }'
        : 'env_key = "TUNELOOP_API_KEY"',
      'wire_api = "responses"',
      'stream_idle_timeout_ms = 7200000',
      ...(useOpenaiSubAuth ? ['requires_openai_auth = true'] : []),
    ]
    if (needsCatalog) {
      return {
        harness,
        blocks: [
          { label: '1. Add to ~/.codex/config.toml', text: tomlLines.join('\n') },
          {
            label: '2. Export your gateway key and generate the model catalog',
            text: [
              `export TUNELOOP_API_KEY=${key}`,
              'codex debug models --bundled > /tmp/codex-bundled.json',
              `deploy/codex-models.py --gateway ${origin} \\`,
              '  --bundled /tmp/codex-bundled.json > ~/.codex/tuneloop-models.json',
            ].join('\n'),
          },
          {
            label: '3. Run Codex',
            text: `codex -m ${codexModel}`,
          },
        ],
      }
    }
    return {
      harness,
      blocks: [
        { label: '1. Add to ~/.codex/config.toml', text: tomlLines.join('\n') },
        {
          label: '2. Export your gateway key and run Codex',
          text: `export TUNELOOP_API_KEY=${key}\ncodex -m ${codexModel}`,
        },
      ],
    }
  }

  if (harness === 'opencode') {
    const modelsObj: Record<string, Record<string, unknown>> = {}
    for (const m of resolved.exampleModels) {
      const entry: Record<string, unknown> = {
        ...(m === 'tuneloop-auto' ? { name: 'auto' } : {}),
        reasoning: true,
        limit: { context: 200000, output: 32000 },
      }
      if (!isTextOnlyModel(m)) {
        entry.modalities = { input: ['text', 'image'], output: ['text'] }
      }
      modelsObj[m] = entry
    }
    const jsonConfig = JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        model: `tuneloop/${resolved.defaultModel}`,
        small_model: `tuneloop/${resolved.smallModel}`,
        provider: {
          tuneloop: {
            name: 'Tuneloop',
            npm: '@ai-sdk/anthropic',
            options: {
              baseURL: `${origin}/v1`,
              apiKey: '{env:TUNELOOP_API_KEY}',
            },
            models: modelsObj,
          },
        },
      },
      null,
      2,
    )
    return {
      harness,
      blocks: [
        { label: '1. Save to ~/.config/opencode/opencode.jsonc', text: jsonConfig },
        {
          label: '2. Export your gateway key and launch opencode',
          text: `export TUNELOOP_API_KEY=${key}\nopencode`,
        },
      ],
    }
  }

  if (harness === 'antigravity') {
    // No `AGY_LLM_GATEWAY_MODELS`: agy reads the models from the gateway's
    // `/v1beta/models`. Named here, `tuneloop-auto` and OpenAI models would get
    // 4,096 output tokens with thinking off. `/effort` never works through a gateway,
    // so the launch line sets it (deploy/CONNECT.md).
    const lines = [
      `export AGY_LLM_GATEWAY_URL=${origin}`,
      `export AGY_LLM_GATEWAY_API_KEY="${key}"`,
      'export AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai',
      `export AGY_LLM_GATEWAY_TIER_PRO=${resolved.defaultModel}`,
      `export AGY_LLM_GATEWAY_TIER_FLASH=${resolved.smallModel}`,
      `export AGY_LLM_GATEWAY_TIER_FLASH_LITE=${resolved.smallModel}`,
      'export AGY_LLM_GATEWAY_HEADERS="x-tuneloop-repo: $(basename "$PWD")"',
      '',
      `agy --model ${resolved.defaultModel} --effort high`,
    ]
    const adminSettings = JSON.stringify(
      {
        gateway: {
          url: origin,
          apiKey: key,
          wireProtocol: 'genai',
          models: resolved.exampleModels,
          tiers: {
            pro: resolved.defaultModel,
            flash: resolved.smallModel,
            flashLite: resolved.smallModel,
          },
        },
      },
      null,
      2,
    )
    return {
      harness,
      blocks: [
        {
          label: 'Run in your terminal for agy CLI & Antigravity IDE (or add exports to ~/.zshrc)',
          text: lines.join('\n'),
        },
        {
          label:
            'Antigravity 2.0 desktop app — admin_settings.json (macOS: ~/Library/Application Support/Antigravity/admin_settings.json)',
          text: adminSettings,
          collapsible: true,
        },
      ],
      footnote:
        'Antigravity requires https:// for non-loopback gateway URLs (plain http:// is accepted only for localhost / 127.0.0.1).',
    }
  }

  // pi (`~/.pi/agent/models.json`)
  const piModels = resolved.exampleModels.map((id) => ({
    id,
    reasoning: true,
    contextWindow: 200000,
    maxTokens: 32000,
    ...(isTextOnlyModel(id) ? {} : { input: ['text', 'image'] }),
  }))
  const piJson = JSON.stringify(
    {
      providers: {
        tuneloop: {
          baseUrl: origin,
          api: 'anthropic-messages',
          apiKey: '$TUNELOOP_API_KEY',
          compat: {
            sendSessionAffinityHeaders: true,
            forceAdaptiveThinking: true,
          },
          models: piModels,
        },
      },
    },
    null,
    2,
  )
  return {
    harness,
    blocks: [
      { label: '1. Add to ~/.pi/agent/models.json', text: piJson },
      {
        label: '2. Export your gateway key and launch pi',
        text: `export TUNELOOP_API_KEY=${key}\npi --provider tuneloop --model ${resolved.defaultModel}`,
      },
    ],
  }
}
