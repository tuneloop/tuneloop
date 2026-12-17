/**
 * What a configuration looks like on the wire.
 *
 * `docs/internal/control-plane.md` states the rule plainly: *a provider serializes as
 * `{ credentialSet: true }`, never ciphertext and never plaintext.* **No API
 * path returns a credential.**
 *
 * Ciphertext rather than only plaintext, and the reason is worth writing down
 * because "it is encrypted" is the argument that would skip it. A sealed blob
 * is one AES key away from the material, that key is an environment variable in
 * two deployments, and a rotation cannot recall a blob somebody's browser cache
 * or a proxy log already has. The redaction is also what makes the rule
 * *checkable*: a test can assert no response body contains a ciphertext string,
 * which is a thing a machine can do, where "no response leaks a secret" is not.
 *
 * Two shapes are redacted here and both are reachable from a GET. The rows are
 * the editing surface; `compiled` is the preview of the document that will be
 * published, which carries the same blobs one level further in. They are kept
 * as separate functions rather than one recursive scrub because the preview
 * must stay *recognisable* -- the same field names, with `<sealed>` where the
 * material was -- and a scrubber that walked for anything hex-shaped would eat
 * a model id sooner or later.
 */
import type { CompiledConfig } from './compile'
import {
  DEFAULT_CLASSIFIER,
  effectiveClassifier,
  type AliasRow,
  type BareAliasFallback,
  type ClassifierRow,
  type ConfigRows,
  type ModelRow,
  type ProviderRow,
  type RoutingRow,
  type ListModelRow,
  type RuleRow,
  type SignalRow,
} from './rows'
import { credentialKeyVersion, sealedLegs, type CredentialKind, type Sealed } from './sealed'

/** What replaces sealed material in the compiled preview. */
export const SEALED_PLACEHOLDER = '<sealed>'

/**
 * A provider as the API serves it: everything about the credential except the
 * credential.
 *
 * `credentialKind` is here because the form needs it -- an API key and an AWS
 * triple are different inputs -- and because it is the field
 * `WrongCredentialKind` is about, so a person reading that refusal can see what
 * this provider actually holds without being shown it.
 */
export interface ProviderView extends Omit<ProviderRow, 'credential'> {
  credentialSet: boolean
  credentialKind: CredentialKind | null
  models: ModelRow[]
}

export interface ConfigRowsView {
  providers: ProviderView[]
  aliases: AliasRow[]
  bareAliasFallback: BareAliasFallback
  classifier: ClassifierRow
  routing: RoutingRow | null
  defaultModels: ListModelRow[]
  rules: RuleRow[]
  signals: SignalRow[]
}

export function publicProvider(provider: ProviderRow): ProviderView {
  const { credential, ...rest } = provider
  return {
    ...rest,
    credentialSet: credential !== null,
    credentialKind: credential?.kind ?? null,
    // Read from the blob rather than from the column, so a disagreement
    // between the two shows up here rather than being papered over. The
    // migration's check constraint keeps them paired; this keeps them equal.
    credentialKeyVersion: credential ? credentialKeyVersion(credential) : null,
  }
}

export function publicRows(rows: ConfigRows): ConfigRowsView {
  return {
    ...rows,
    classifier: effectiveClassifier(rows) ?? DEFAULT_CLASSIFIER,
    providers: rows.providers.map(publicProvider),
  }
}

/**
 * The compiled document with every sealed blob replaced by a marker.
 *
 * Shape-preserving on purpose: `{ kind: "aws", access_key: "<sealed>", ... }`
 * reads in a diff as the document that will be published, with one word where
 * the material is. Replacing the whole `credential` with `true` would make the
 * preview quietly disagree with the snapshot about how many legs a provider has.
 *
 * Not a validation input. The gateway's validator is handed the *real*
 * document, because a preview that validated and a document that published
 * would be two documents, which is the one thing this design is arranged to
 * prevent.
 */
export function redactCompiled(compiled: CompiledConfig): CompiledConfig {
  const providers = compiled.providers
  if (!Array.isArray(providers)) return compiled
  return {
    ...compiled,
    providers: providers.map((entry) => {
      const provider = entry as Record<string, unknown>
      if (!provider.credential || typeof provider.credential !== 'object') return provider
      const credential = provider.credential as Record<string, unknown>
      const redacted: Record<string, unknown> = { kind: credential.kind }
      for (const field of Object.keys(credential)) {
        if (field !== 'kind') redacted[field] = SEALED_PLACEHOLDER
      }
      return { ...provider, credential: redacted }
    }),
  }
}

export interface CredentialLeg {
  /** The provider's id in the compiled document, which is what a refusal names. */
  provider: string
  /** Which leg, for the sentence: an AWS triple has three. */
  leg: string
  sealed: Sealed
}

/**
 * Every sealed blob one organization's configuration carries, for the
 * pre-publish check.
 *
 * Reads the *rows* rather than the compiled document, because the rows are
 * where the credential is typed -- walking the compiled JSON would mean
 * re-deriving the union from untyped keys, and `sealedLegs` already exists for
 * exactly this.
 */
export function credentialLegs(rows: ConfigRows): CredentialLeg[] {
  return rows.providers.flatMap((provider) =>
    provider.credential
      ? sealedLegs(provider.credential).map(({ leg, sealed }) => ({
          provider: provider.providerKey,
          leg,
          sealed,
        }))
      : [],
  )
}
