/**
 * Whether a provider can serve traffic, from its row and its catalog type.
 * One definition, because Providers (the card's status and the header's
 * count) and Routing (a tier with nothing it can reach) must agree.
 */
import type { ProviderRow, ProviderType, Vocabulary } from '@/lib/api'

export function typeOf(vocabulary: Vocabulary, id: string): ProviderType | undefined {
  return vocabulary.provider_type.find((t) => t.id === id)
}

/** A credential is set, or the type forwards the caller's own. */
export function isReady(provider: ProviderRow, type: ProviderType | undefined): boolean {
  return provider.credentialSet || !!type?.allow_client_credential
}
