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

export type { SealedCredential }

export interface ModelRow {
  id: string
  modelId: string
  upstreamId: string | null
  context1m: boolean
  supportsEffort: boolean | null
  supportsAdaptiveThinking: boolean | null
  supportsNativeStructuredOutput: boolean | null
  supportsMidConversationSystem: boolean | null
  reasoningEffortLevels: string[] | null
  maxInputTokens: number | null
  position: number
}

export interface ProviderRow {
  id: string
  providerKey: string
  wire: Wire
  transport: Transport
  baseUrl: string | null
  region: string | null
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
  allowClientCredential: boolean
  stripPathPrefix: string | null
  optional: boolean
  billing: Billing
  priceList: string | null
  position: number
  models: ModelRow[]
}

export interface TierOptionRow {
  model: string
  position: number
}

export interface TierRow {
  id: string
  tierId: string
  position: number
  options: TierOptionRow[]
}

export interface RuleRow {
  id: string
  tierId: string
  matchTaskType: string[]
  matchHarnessPrompt: string[]
  matchComplexity: string[]
  position: number
}

export interface RoutingRow {
  modelId: string
  defaultTier: string
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  classifierModel: string | null
  classifierTimeoutMs: number
}

/** Everything one organization's snapshot is compiled from. */
export interface ConfigRows {
  providers: ProviderRow[]
  /** Null when this organization has not enabled routing. */
  routing: RoutingRow | null
  tiers: TierRow[]
  rules: RuleRow[]
}
