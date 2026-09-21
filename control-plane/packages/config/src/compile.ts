/**
 * Normalized rows -> the `Config` document, as JSON.
 *
 * **The output is the existing Rust `Config` struct**, field for field: the
 * same `providers` / `classifier` / `routing` keys, the same `Provider`,
 * `ModelSpec`, `Routing` and `Classifier` shapes that `Config::from_yaml`
 * parses, with a sealed credential where the file used to name an environment
 * variable. That is the load-bearing property of the whole design -- it is why
 * the gateway reads a snapshot instead of these rows, and why `resolve`,
 * `Registry::build`, `check_models` and `Routing::check` are reused rather than
 * reimplemented here.
 *
 * So this file has exactly one job and must not grow a second: **translate
 * names, and decide nothing.** Every invariant -- a model in at most one tier,
 * comparable rules, a servable tier model -- is the Rust validator's, called at
 * publish. A check implemented here as well would be the second implementation
 * this design exists to avoid.
 *
 * Pure, and takes no database handle. The store reads the rows; this turns them
 * into a document.
 */
import type { ConfigRows, ModelRow, ProviderRow, SealedCredential } from './rows'

/** The compiled document. Deliberately `unknown`-ish: its shape is Rust's. */
export type CompiledConfig = Record<string, unknown>

/**
 * Whether a model entry says anything beyond its own name.
 *
 * `ModelSpec` is an untagged enum whose first arm is a bare string, so an entry
 * with nothing to declare is emitted as one. Not cosmetic: the mapped arm
 * carries a `#[serde(flatten)]` capability map, and a mapped entry is the shape
 * where a stray key gets absorbed in silence. Emitting the narrow form where it
 * fits keeps the surface for that smaller.
 */
function isBare(model: ModelRow): boolean {
  return (
    model.upstreamId === null &&
    !model.context1m &&
    model.supportsEffort === null &&
    model.supportsAdaptiveThinking === null &&
    model.supportsNativeStructuredOutput === null &&
    model.supportsMidConversationSystem === null &&
    model.reasoningEffortLevels === null &&
    model.maxInputTokens === null
  )
}

function compileModel(model: ModelRow): unknown {
  if (isBare(model)) return model.modelId

  const entry: Record<string, unknown> = { id: model.modelId }
  if (model.upstreamId !== null) entry.upstream_id = model.upstreamId
  if (model.context1m) entry.context_1m = true

  // **Null is omitted, never emitted as `false`.** The polarity is the whole
  // point: absent means "no known restriction" and `false` means "this model
  // refuses it". Writing `false` for a column nobody filled in would invent a
  // restriction, and writing `true` for one would invent a permission --
  // `Capabilities` already treats absence as permissive, so omission is the
  // faithful translation of a null column.
  const flags: Array<[string, boolean | null]> = [
    ['supports_effort', model.supportsEffort],
    ['supports_adaptive_thinking', model.supportsAdaptiveThinking],
    ['supports_native_structured_output', model.supportsNativeStructuredOutput],
    ['supports_mid_conversation_system', model.supportsMidConversationSystem],
  ]
  for (const [name, value] of flags) {
    if (value !== null) entry[name] = value
  }
  if (model.reasoningEffortLevels !== null) {
    entry.reasoning_effort_levels = model.reasoningEffortLevels
  }
  if (model.maxInputTokens !== null) entry.max_input_tokens = model.maxInputTokens
  return entry
}

function compileProvider(provider: ProviderRow): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    id: provider.providerKey,
    wire: provider.wire,
    transport: provider.transport,
  }
  // Omitted rather than emitted as null. `Provider` denies unknown fields but
  // accepts a missing optional, and a document that says only what is true is
  // one a person can read in a diff.
  if (provider.baseUrl) entry.base_url = provider.baseUrl
  if (provider.region) entry.region = provider.region
  if (provider.credential) entry.credential = provider.credential as SealedCredential
  if (provider.allowClientCredential) entry.allow_client_credential = true
  if (provider.stripPathPrefix) entry.strip_path_prefix = provider.stripPathPrefix
  if (provider.optional) entry.optional = true
  if (provider.billing !== 'metered') entry.billing = provider.billing
  if (provider.priceList) entry.price_list = provider.priceList

  entry.models = [...provider.models]
    .sort((a, b) => a.position - b.position)
    .map(compileModel)
  return entry
}

export function compile(rows: ConfigRows): CompiledConfig {
  const compiled: CompiledConfig = {
    providers: [...rows.providers]
      .sort((a, b) => a.position - b.position)
      .map(compileProvider),
  }

  const routing = rows.routing
  if (routing) {
    // `tiers` and `rules` are ordered here and nowhere else. The order **is**
    // the rank -- escalation compares positions in the tier list -- so a
    // compiler that emitted them in whatever order the query returned would
    // reorder an organization's ladder on a re-publish.
    compiled.routing = {
      model_id: routing.modelId,
      default_tier: routing.defaultTier,
      horizon_calls: routing.horizonCalls,
      output_tokens_per_call: routing.outputTokensPerCall,
      switch_threshold_usd: routing.switchThresholdUsd,
      health_cooldown_ms: routing.healthCooldownMs,
      tiers: [...rows.tiers]
        .sort((a, b) => a.position - b.position)
        .map((tier) => ({
          id: tier.tierId,
          options: [...tier.options]
            .sort((a, b) => a.position - b.position)
            .map((option) => ({ model: option.model })),
        })),
      rules: [...rows.rules]
        .sort((a, b) => a.position - b.position)
        .map((rule) => ({
          match: compileMatch(rule),
          tier: rule.tierId,
        })),
    }

    // A sibling section rather than part of `routing:`, matching the Rust
    // document. It lives on the same row because an organization has at most
    // one and it is edited on the same screen.
    if (routing.classifierModel) {
      compiled.classifier = {
        model: routing.classifierModel,
        timeout_ms: routing.classifierTimeoutMs,
      }
    }
  }

  return compiled
}

/**
 * An empty dimension is omitted, not emitted as `[]`.
 *
 * The two mean the same thing to `Match` -- a dimension it does not state
 * matches anything -- so this is about what the document *says*. `{}` is the
 * shape the validator refuses as a catch-all, and a rule that reaches it with
 * three empty arrays should be refused for matching nothing rather than look
 * like it stated three dimensions.
 */
function compileMatch(rule: {
  matchTaskType: string[]
  matchHarnessPrompt: string[]
  matchComplexity: string[]
}): Record<string, string[]> {
  const match: Record<string, string[]> = {}
  if (rule.matchTaskType.length > 0) match.task_type = rule.matchTaskType
  if (rule.matchHarnessPrompt.length > 0) match.harness_prompt = rule.matchHarnessPrompt
  if (rule.matchComplexity.length > 0) match.complexity = rule.matchComplexity
  return match
}
