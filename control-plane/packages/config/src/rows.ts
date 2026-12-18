/**
 * The normalized rows, as the compiler sees them.
 *
 * Declared here rather than in `packages/store` so that `compile` is a **pure
 * function of data** with no database handle anywhere in its signature. The
 * store reads these shapes and hands them over; this package turns them into a
 * `Config` document. That seam is what lets the compiler's tests -- which are
 * the interesting ones, because the hazards live in the output shape -- run
 * without a Postgres.
 *
 * Field names are the column names, camel-cased. The *output* names are Rust's,
 * and the whole job of `compile.ts` is the translation between the two.
 */

import type { SealedCredential } from './sealed'

export type Wire = 'anthropic_messages' | 'openai_responses' | 'openai_chat_completions'
export type Transport = 'http' | 'bedrock'
export type Billing = 'metered' | 'subscription'
/** `routing.bare_alias_fallback`: which providers a generated alias may fall to
 * after its owner. `docs/internal/provider-types-and-catalog.md` §4. */
export type BareAliasFallback = 'none' | 'same_billing' | 'any'

export type { SealedCredential }

/**
 * A catalog model enabled on a provider.
 *
 * Only the id: what the model is -- its upstream id, its wire, what it refuses
 * -- is the catalog's, declared once for every provider serving it, and the
 * gateway's compiler writes it into the snapshot at publish.
 */
export interface ModelRow {
  id: string
  modelId: string
  /** What this account calls the model, on a type whose catalog lets the
   * customer name it (an Azure deployment), and on a custom provider. Null is
   * the model's own id. */
  upstreamId: string | null
  position: number
  /** A custom provider's model (docs/internal/custom-providers.md) or an added
   * model on a multi-wire catalog provider (`wires[0]`). Null on built-in catalog models. */
  wires?: Wire[] | null
  /** Custom or user-added model: advertised with a `[1m]` suffix. */
  context1m?: boolean
  /** A custom provider's model only: top-level fields set on every
   * generation to it, which is how a pin is written. */
  body?: Record<string, unknown> | null
  /** Custom or user-added model: its per-million-token USD rates. Non-null marks
   * a user-added model on a built-in catalog provider. */
  rates?: Rates | null
}

/** One user-added model on a built-in catalog provider. */
export interface AddedModelInput {
  id: string
  upstreamId: string | null
  wire: Wire | null
  context1m: boolean
  rates: Rates
}

/** Per-million-token USD rates, as the gateway's compiler takes them. */
export interface Rates {
  input: number
  output: number
  cache_read?: number
  cache_write_5m?: number
  cache_write_1h?: number
}

/** The one provider type the catalog does not hold: a gateway of the
 * customer's own, whose address, key and model names are all theirs. */
export const CUSTOM_PROVIDER_TYPE = 'custom'

export interface ProviderRow {
  id: string
  providerKey: string
  /** One of the vocabulary's `provider_type` ids. Fixes everything about the
   * provider except what is on this row. */
  providerType: string
  /** Bedrock only, where it is required. */
  region: string | null
  /** The customer's own resource, on a type reached at one (Azure AI
   * Foundry), where it is required. */
  endpoint: string | null
  /**
   * The sealed material, as the compiled document carries it.
   *
   * **This field never leaves the process.** `readConfigRows` selects it
   * because `compile` needs it; every route that answers with a provider goes
   * through `publicProvider` first. See `public.ts`.
   */
  credential: SealedCredential | null
  /**
   * Which master key sealed it, mirrored out of the blob into a column a
   * rotation can sweep on. Null exactly when `credential` is null -- the
   * migration's check constraint says so.
   */
  credentialKeyVersion: number | null
  credentialSetAt: Date | null
  credentialSetBy: string | null
  position: number
  models: ModelRow[]
  /** A custom provider's alone (docs/internal/custom-providers.md); null, or empty,
   * on every catalog provider, and absent on rows kept before custom
   * providers existed. The gateway's root. */
  baseUrl?: string | null
  /** The header its key goes in. Null is `Authorization: Bearer`. */
  authHeader?: string | null
  /** Fixed headers sent on every request to it. */
  headers?: Record<string, string> | null
  /** The wires its models are served on, the first being each one's own. */
  wires?: Wire[] | null
  /** Which form filled it in. The control plane's alone; never compiled. */
  preset?: string | null
}

/** A hand-written bare alias. The compiler generates the rest. */
export interface AliasRow {
  id: string
  aliasId: string
  context1m: boolean
  position: number
  options: Array<{ model: string; position: number }>
}

/**
 * A model in a list -- a rule's, or the default -- at its place in the
 * fallback order. The order is only the fallback order: a model's rank is its
 * output price, which the gateway's compiler writes at publish
 * (docs/internal/tierless-routing.md).
 */
export interface ListModelRow {
  model: string
  position: number
}

/** Whether the classifier is asked as an LLM or as a decision model. */
export type ClassifierKind = 'llm' | 'decision'

/**
 * The organization's turn classifier, stored independently of `org_routing` so
 * signals can be configured, published, and benchmarked before live
 * auto-routing is enabled (migration 025).
 */
export interface ClassifierRow {
  kind: ClassifierKind
  model: string | null
  timeoutMs: number
  /** Null is the gateway's default template. */
  systemPrompt: string | null
  userTemplate: string | null
  /** Null is the gateway's own re-run schedule (2, and 3). */
  recheckEvery: number | null
  recheckMax: number | null
}

export const DEFAULT_CLASSIFIER: ClassifierRow = {
  kind: 'llm',
  model: null,
  timeoutMs: 1200,
  systemPrompt: null,
  userTemplate: null,
  recheckEvery: null,
  recheckMax: null,
}

/** `llm`: one field of the classifier's tool call. `header`: read from
 * `x-tuneloop-<name>` on the request. `docs/internal/signals.md` §2. */
export type SignalMethod = 'llm' | 'header'

export interface SignalValueRow {
  value: string
  description: string
  position: number
}

/**
 * A dimension rules match on, as this organization defines it.
 *
 * `task_type` and `complexity` are seeded into every organization that routes,
 * and are ordinary rows from then on: an organization may edit their values,
 * rename them, or delete them.
 */
export interface SignalRow {
  id: string
  name: string
  method: SignalMethod
  description: string
  position: number
  /** The closed set an `llm` signal's value comes from. Empty for `header`. */
  values: SignalValueRow[]
}

/** What one rule states about one signal. */
export interface RuleMatchRow {
  signalName: string
  patterns: string[]
  position: number
}

export interface RuleRow {
  id: string
  /** The models this rule routes to, in fallback order. */
  models: ListModelRow[]
  /** Still its own field: derived by the gateway, not defined by anyone. */
  matchHarnessPrompt: string[]
  matches: RuleMatchRow[]
  position: number
}

export interface RoutingRow {
  modelId: string
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  /** `llm` or `decision`. See migration 010. */
  classifierKind: ClassifierKind
  classifierModel: string | null
  classifierTimeoutMs: number
  /** Null is the gateway's default template. See migration 008. */
  classifierSystemPrompt: string | null
  classifierUserTemplate: string | null
  /** Null is not chosen: on exactly when a provider forwards the caller's own
   * subscription, decided by the gateway's compiler. See migration 012. */
  useSubscriptionModelsFirst: boolean | null
  /** A turn short of data is re-run on every `every`th continuation, at most
   * `max` times -- always. Null is the gateway's own number (2, and 3). See
   * migration 013. */
  classifierRecheckEvery: number | null
  classifierRecheckMax: number | null
}

/** Everything one organization's snapshot is compiled from. */
export interface ConfigRows {
  providers: ProviderRow[]
  aliases: AliasRow[]
  bareAliasFallback: BareAliasFallback
  /** Independent classifier settings; optional on snapshots stored before 025. */
  classifier?: ClassifierRow | null
  /** Null when this organization has not enabled routing. */
  routing: RoutingRow | null
  /** `routing.default`: where everything goes that nothing else decides, in
   * fallback order. Empty when this organization has not enabled routing. */
  defaultModels: ListModelRow[]
  rules: RuleRow[]
  signals: SignalRow[]
}

/**
 * Resolve the classifier from `rows.classifier` when present, falling back to
 * `rows.routing`'s legacy columns for version sources stored before migration 025.
 */
export function effectiveClassifier(rows: Pick<ConfigRows, 'classifier' | 'routing'>): ClassifierRow | null {
  if (rows.classifier != null) return rows.classifier
  if (!rows.routing) return null
  return {
    kind: rows.routing.classifierKind,
    model: rows.routing.classifierModel,
    timeoutMs: rows.routing.classifierTimeoutMs,
    systemPrompt: rows.routing.classifierSystemPrompt,
    userTemplate: rows.routing.classifierUserTemplate,
    recheckEvery: rows.routing.classifierRecheckEvery,
    recheckMax: rows.routing.classifierRecheckMax,
  }
}
