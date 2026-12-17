/**
 * Shared provider-type helpers, display labels, default instance prefixes, and
 * readiness predicate across Gateway -> Providers, Routing, and Onboarding.
 */
import type { CustomPreset, ProviderRow, ProviderType, Vocabulary } from '@/lib/api'

/** The one type the catalog does not hold: a gateway of the customer's own
 * (docs/internal/custom-providers.md). Its models are whatever its author lists. */
export const CUSTOM_TYPE: ProviderType = {
  id: 'custom',
  transport: 'http',
  billing: 'metered',
  allow_client_credential: false,
  endpoint_example: null,
  custom_upstream_ids: true,
  models: [],
  decision_models: [],
  decision_only_models: [],
}

export const PROVIDER_TYPE_LABELS: Record<string, string> = {
  'anthropic-platform': 'Anthropic API',
  'openai-platform': 'OpenAI API',
  gemini: 'Google Gemini',
  bedrock: 'AWS Bedrock',
  'azure-foundry': 'Azure AI Foundry',
  azure: 'Azure AI Foundry',
  together: 'Together AI',
  fireworks: 'Fireworks AI',
  moonshot: 'Moonshot AI',
  deepseek: 'DeepSeek',
  zai: 'Z.ai',
  meta: 'Meta AI',
  typesafe: 'TypeSafe',
  'anthropic-subscription': 'Claude Subscription',
  'openai-subscription': 'ChatGPT Subscription',
  'opencode-go': 'OpenCode Go',
  custom: 'Custom gateway',
}

export function providerTypeLabel(id: string): string {
  return PROVIDER_TYPE_LABELS[id] ?? id
}

/**
 * Default provider prefix when `Name` is left blank. `-platform` catalog types
 * default to `-api` (`anthropic-api`, `openai-api`) so direct API accounts read
 * clearly alongside `-subscription` pass-through accounts.
 */
export function defaultProviderKey(providerType: string, preset?: CustomPreset | null): string {
  if (providerType === CUSTOM_TYPE.id) {
    return preset && preset !== 'other' ? preset : 'custom'
  }
  if (providerType === 'anthropic-platform') return 'anthropic-api'
  if (providerType === 'openai-platform') return 'openai-api'
  return providerType
}

/** Plain-language billing label (`Pay-as-you-go` vs `Subscription`). */
export function billingLabel(billing: string): string {
  if (billing === 'metered') return 'Pay-as-you-go'
  if (billing === 'subscription') return 'Subscription'
  return billing
}

export function typeOf(vocabulary: Vocabulary, id: string): ProviderType | undefined {
  if (id === CUSTOM_TYPE.id) return CUSTOM_TYPE
  return vocabulary.provider_type.find((t) => t.id === id)
}

/** A credential is set, or the type forwards the caller's own -- or it is a
 * custom gateway, which may well take no key at all (a local LiteLLM). */
export function isReady(provider: ProviderRow, type: ProviderType | undefined): boolean {
  return provider.credentialSet || !!type?.allow_client_credential || type?.id === CUSTOM_TYPE.id
}
