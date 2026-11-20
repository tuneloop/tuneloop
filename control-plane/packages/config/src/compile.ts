/**
 * Normalized rows -> the authored `Config` document, as JSON.
 *
 * **The output is what `docs/provider-types-and-catalog.md` calls authored
 * config**: each provider as its type, instance name, credential, region and
 * enabled catalog models, plus any hand-written `aliases:` and the
 * `routing.bare_alias_fallback` policy. It is *not* the snapshot. The gateway's
 * validator expands it -- every type into the full `Provider` it fixes, every
 * catalog model into its upstream id, wire and capabilities, and the generated
 * alias table -- and hands the expanded document back. That document, and not
 * this one, is what publishing stores; see the publish route.
 *
 * So this file has exactly one job and must not grow a second: **translate
 * names, and decide nothing.** Every invariant -- a list naming each model
 * once, a type serving the models enabled on it, every model priced and ranked
 * -- is the Rust
 * compiler's and validator's, called at publish. A check implemented here as
 * well would be the second implementation this design exists to avoid, and the
 * catalog it would need lives in the gateway binary anyway.
 *
 * Pure, and takes no database handle. The store reads the rows; this turns them
 * into a document.
 */
import {
  CUSTOM_PROVIDER_TYPE,
  type AliasRow,
  type ConfigRows,
  type ModelRow,
  type ProviderRow,
  type RuleMatchRow,
  type SealedCredential,
  type SignalRow,
} from './rows'

/** The compiled document. Deliberately `unknown`-ish: its shape is Rust's. */
export type CompiledConfig = Record<string, unknown>

const byPosition = <T extends { position: number }>(items: T[]): T[] =>
  [...items].sort((a, b) => a.position - b.position)

/**
 * A custom provider (docs/custom-providers.md): everything a catalog type
 * would fix is on the row, because its author wrote it. Each model is written
 * as a mapping only when it says more than its id.
 */
function compileCustom(provider: ProviderRow): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    id: provider.providerKey,
    type: CUSTOM_PROVIDER_TYPE,
    base_url: provider.baseUrl,
  }
  if (provider.credential) entry.credential = provider.credential as SealedCredential
  if (provider.authHeader) entry.auth_header = provider.authHeader
  if (provider.headers && Object.keys(provider.headers).length > 0) entry.headers = provider.headers
  entry.wires = provider.wires ?? []
  entry.models = byPosition(provider.models).map(compileCustomModel)
  return entry
}

function compileCustomModel(model: ModelRow): Record<string, unknown> | string {
  const entry: Record<string, unknown> = { id: model.modelId }
  if (model.upstreamId) entry.upstream_id = model.upstreamId
  if (model.wires && model.wires.length > 0) entry.wires = model.wires
  if (model.context1m) entry.context_1m = true
  if (model.body && Object.keys(model.body).length > 0) entry.body = model.body
  if (model.rates) entry.rates = model.rates
  return Object.keys(entry).length === 1 ? model.modelId : entry
}

function compileProvider(provider: ProviderRow): Record<string, unknown> {
  if (provider.providerType === CUSTOM_PROVIDER_TYPE) return compileCustom(provider)
  // `id` is always written, even where it equals the type's name and the
  // compiler would default it: the rows name every provider, and a document
  // that relied on the default would change meaning if the type were renamed.
  const entry: Record<string, unknown> = {
    id: provider.providerKey,
    type: provider.providerType,
  }
  // Omitted rather than emitted as null. A typed provider refuses any field it
  // does not take, and a document that says only what is true is one a person
  // can read in a diff.
  if (provider.region) entry.region = provider.region
  if (provider.endpoint) entry.endpoint = provider.endpoint
  if (provider.credential) entry.credential = provider.credential as SealedCredential
  // A bare catalog id unless this account names the model itself -- the one
  // case where an entry carries more than which model is enabled.
  entry.models = byPosition(provider.models).map((model) =>
    model.upstreamId ? { id: model.modelId, upstream_id: model.upstreamId } : model.modelId,
  )
  return entry
}

function compileAlias(alias: AliasRow): Record<string, unknown> {
  const entry: Record<string, unknown> = { id: alias.aliasId }
  if (alias.context1m) entry.context_1m = true
  entry.options = byPosition(alias.options).map((option) => ({ model: option.model }))
  return entry
}

export function compile(rows: ConfigRows): CompiledConfig {
  const compiled: CompiledConfig = {
    providers: byPosition(rows.providers).map(compileProvider),
  }
  // Only when there are any. The expanded snapshot always carries `aliases:`
  // -- it is what marks a snapshot namespaced -- but that key is the
  // compiler's to write; here it holds only what a person wrote.
  if (rows.aliases.length > 0) compiled.aliases = byPosition(rows.aliases).map(compileAlias)

  const routing = rows.routing
  if (routing) {
    // Each list is ordered here and nowhere else. A list's order is its
    // fallback order, so a compiler that emitted it in whatever order the query
    // returned would change which model serves when the first is down. Rank is
    // not written here at all: it is each model's output price, which the
    // gateway's compiler reads from its price table and writes as
    // `rank_prices` at publish (docs/tierless-routing.md).
    const lists: Record<string, unknown> = {
      model_id: routing.modelId,
      default: byPosition(rows.defaultModels).map((entry) => entry.model),
      horizon_calls: routing.horizonCalls,
      output_tokens_per_call: routing.outputTokensPerCall,
      switch_threshold_usd: routing.switchThresholdUsd,
      health_cooldown_ms: routing.healthCooldownMs,
      rules: byPosition(rows.rules).map((rule) => ({
        match: compileMatch(rule),
        models: byPosition(rule.models).map((entry) => entry.model),
      })),
    }
    // Omitted when null: the gateway's compiler then writes it, on exactly
    // when a provider forwards the caller's own subscription.
    if (routing.useSubscriptionModelsFirst !== null) {
      lists.use_subscription_models_first = routing.useSubscriptionModelsFirst
    }
    compiled.routing = lists

    // A sibling section rather than part of `routing:`, matching the Rust
    // document. It lives on the same row because an organization has at most
    // one and it is edited on the same screen.
    if (routing.classifierModel) {
      const classifier: Record<string, unknown> = {
        model: routing.classifierModel,
        timeout_ms: routing.classifierTimeoutMs,
      }
      // Omitted at its default, as the gateway reads an absent kind.
      if (routing.classifierKind === 'decision') classifier.kind = 'decision'
      // Omitted when null, which is the gateway's own default -- and the
      // gateway drops one equal to the default too, so "modified from
      // default" is a null test on the row and nothing else.
      if (routing.classifierSystemPrompt !== null) {
        classifier.system_prompt = routing.classifierSystemPrompt
      }
      if (routing.classifierUserTemplate !== null) {
        classifier.user_template = routing.classifierUserTemplate
      }
      // Re-runs are always on. Only the numbers the organization changed are
      // written; the gateway fills in its own for the rest, so an untouched
      // row follows the gateway's defaults if they move.
      const recheck: Record<string, number> = {}
      if (routing.classifierRecheckEvery !== null) recheck.every = routing.classifierRecheckEvery
      if (routing.classifierRecheckMax !== null) recheck.max = routing.classifierRecheckMax
      if (Object.keys(recheck).length > 0) classifier.recheck = recheck
      compiled.classifier = classifier
    }

    // Every signal the organization has, always -- including none at all,
    // which is an organization that deleted the seed and must not silently
    // get it back. A list equal to the seed is dropped by the gateway's own
    // compiler, which is the one place that knows what the seed is; copying
    // it here to compare against would be a second definition.
    compiled.signals = byPosition(rows.signals).map(compileSignal)
  }

  // An input to alias generation, which the compiler consumes and removes --
  // with the whole `routing:` section when it held nothing else. Written only
  // when it is not the default, and only beside a provider: the compiler
  // refuses the key in a document with no typed provider to apply it to, and
  // an organization with none should hear `NoProviders`, not that.
  if (rows.bareAliasFallback !== 'none' && rows.providers.length > 0) {
    compiled.routing = {
      ...((compiled.routing as Record<string, unknown> | undefined) ?? {}),
      bare_alias_fallback: rows.bareAliasFallback,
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
function compileMatch(rule: { matchHarnessPrompt: string[]; matches: RuleMatchRow[] }): Record<string, string[]> {
  const match: Record<string, string[]> = {}
  for (const row of byPosition(rule.matches)) {
    if (row.patterns.length > 0) match[row.signalName] = row.patterns
  }
  if (rule.matchHarnessPrompt.length > 0) match.harness_prompt = rule.matchHarnessPrompt
  return match
}

/**
 * A signal as the document spells it: `values` only for `llm`, where the
 * gateway requires them, and never for `header`, where it refuses them.
 */
function compileSignal(signal: SignalRow): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    name: signal.name,
    method: signal.method,
    description: signal.description,
  }
  if (signal.method === 'llm') {
    entry.values = byPosition(signal.values).map((value) => ({
      name: value.value,
      description: value.description,
    }))
  }
  return entry
}
