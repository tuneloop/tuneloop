/**
 * Whether a provider can serve traffic, from its row and its catalog type.
 * One definition, because Providers (the card's status and the header's
 * count) and Routing (a list with nothing it can reach) must agree.
 */
import type { ProviderRow, ProviderType, Vocabulary } from '@/lib/api'

/** The one type the catalog does not hold: a gateway of the customer's own
 * (docs/custom-providers.md). Its models are whatever its author lists. */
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

export function typeOf(vocabulary: Vocabulary, id: string): ProviderType | undefined {
  if (id === CUSTOM_TYPE.id) return CUSTOM_TYPE
  return vocabulary.provider_type.find((t) => t.id === id)
}

/** A credential is set, or the type forwards the caller's own -- or it is a
 * custom gateway, which may well take no key at all (a local LiteLLM). */
export function isReady(provider: ProviderRow, type: ProviderType | undefined): boolean {
  return provider.credentialSet || !!type?.allow_client_credential || type?.id === CUSTOM_TYPE.id
}
