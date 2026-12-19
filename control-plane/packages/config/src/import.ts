/**
 * A pasted configuration document -> the normalized rows.
 *
 * The inverse of `compile.ts`, and it exists for the same reason that one
 * does: the rows are the editing surface and the document is what the gateway
 * reads, so anything that arrives as a document has to become rows or it is a
 * second source of truth. Writing a pasted document straight to
 * `org_config_versions` would be far less code and would leave the forms
 * showing something that is not what is running -- and the next person to
 * touch a form would publish over the paste without being told.
 *
 * **This decides nothing about whether a configuration is acceptable.** Every
 * invariant -- a list naming each model once, comparable rules, a list naming
 * a servable model -- is the Rust validator's, and the import route calls it
 * before committing. What this file decides is narrower and is a property of
 * *this database*: whether each field in the document has somewhere to go.
 *
 * ## Typed, after the gateway has converted it
 *
 * What arrives here has already been through the gateway's converter
 * (`crates/core/src/convert.rs`): a provider written before types existed has
 * been recognised as its type, its hand-renamed model ids mapped onto catalog
 * ids, and the routing section renamed to the namespaced ids those used to
 * reach. So every provider here names a `type:`, and the catalog -- not the
 * document -- says what each of its models is.
 *
 * ## Strict, and that is the whole point
 *
 * Every object here is `.strict()`. A key with no column is refused, by name,
 * with the path to it. That is not a validation rule wearing a disguise: it is
 * the difference between a field that will be stored and one that will be
 * silently discarded, which is a question only this side can answer.
 *
 * ## Credentials are not in a pasted document
 *
 * R5 settled that a source document may name environment variables and a
 * published one may not. Neither spelling belongs here. A browser has no
 * environment to read, and a textarea is the one place sealed material must
 * never be -- it would sit in React state, in a POST body, and in whatever the
 * browser remembers of both. The five `*_env` fields a pre-R5 file still
 * carries are therefore **stripped and reported**, as "this provider wants a
 * credential, go set one", and a `credential:` block is refused outright.
 *
 * What makes that workable rather than annoying is that credentials live on
 * the provider *row*, keyed by `provider_key`, and the compiler splices them in
 * at publish. So a re-import of an edited document keeps every credential the
 * organization has already set, and never has to mention one.
 */
import { z } from 'zod'
import type { BareAliasFallback } from './rows'
import { RESERVED_SIGNAL_VALUE } from './schema'
import type { Vocabulary } from './validator'

/**
 * The five fields a pre-R5 `router.config.yaml` used to name a credential
 * with. Deleted from `Provider` by R5; recognised here only so that pasting
 * an old file produces a sentence about credentials rather than
 * `unknown key api_key_env`.
 */
export const CREDENTIAL_ENV_FIELDS = [
  'api_key_env',
  'access_key_env',
  'secret_key_env',
  'session_token_env',
  'bearer_token_env',
] as const

const modelName = z.string().trim().min(1, 'a model id is required').max(200)

const identifier = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'use letters, digits, dots, dashes or underscores')

/**
 * A typed provider, as `compile.rs` takes one. Whether its type serves each
 * model is the validator's to say, and the import reports it rather than
 * refusing: a draft may be invalid.
 */
function providerEntry(vocabulary: Vocabulary) {
  return z
    .object({
      id: identifier.optional(),
      type: z.enum(vocabulary.provider_type.map((t) => t.id) as [string, ...string[]]),
      region: z.string().trim().max(64).optional(),
      endpoint: z.string().trim().max(256).optional(),
      // A catalog id, or `{id, upstream_id}` on a type whose models the
      // customer names -- the same two spellings `compile.rs` takes.
      models: z
        .array(z.union([modelName, z.object({ id: modelName, upstream_id: modelName.optional() }).strict()]))
        .optional(),
    })
    .strict()
}

const aliasEntry = z
  .object({
    id: modelName,
    context_1m: z.boolean().optional(),
    options: z.array(z.object({ model: modelName }).strict()),
  })
  .strict()

/** An ordered list of models. A model listed twice is the validator's to
 * refuse, with the list named. */
const modelList = (empty: string) => z.array(modelName).min(1, empty)

function ruleEntry(vocabulary: Vocabulary) {
  const known = new Set(vocabulary.harness_prompt)
  const harnessPrompt = z
    .string()
    .trim()
    .min(1)
    .refine((v) => v !== '*', 'a bare `*` matches everything; `default` is where that belongs')
    .refine(
      (v) => (v.endsWith('*') ? vocabulary.harness_prompt.some((n) => n.startsWith(v.slice(0, -1))) : known.has(v)),
      'not a harness prompt this gateway knows',
    )
  // Any other key is a signal name. Whether the document defines it, and
  // whether each pattern covers a value it declares, is the validator's
  // question at publish -- the organization owns its signals, so there is no
  // list here to check against (`docs/internal/signals.md` §11).
  const signalPattern = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => v !== '*', 'a bare `*` matches everything; `default` is where that belongs')
  return z
    .object({
      match: z.object({ harness_prompt: z.array(harnessPrompt).optional() }).catchall(z.array(signalPattern)),
      models: modelList('a rule with no model cannot serve anything'),
    })
    .strict()
}

const signalEntry = z
  .object({
    name: z
      .string()
      .trim()
      .regex(/^[a-z][a-z0-9_]*$/)
      .max(64),
    method: z.enum(['llm', 'header']),
    description: z.string().max(2_000).optional(),
    values: z
      .array(
        z
          .object({
            name: z
              .string()
              .trim()
              .min(1)
              .max(64)
              .refine((v) => v !== RESERVED_SIGNAL_VALUE, `\`${RESERVED_SIGNAL_VALUE}\` is reserved`),
            description: z.string().max(500).optional(),
          })
          .strict(),
      )
      .max(32)
      .optional(),
  })
  .strict()

const fallbackEntry = z.enum(['none', 'same_billing', 'any'])

/**
 * `routing:`, which carries two things stored apart: the lists, and the
 * bare-alias fallback policy. A block holding only the policy leaves the lists
 * alone -- that is how a typed document that does not route says it -- so
 * `model_id` and `default` are optional here and required together below.
 *
 * `rank_prices` is accepted and set aside: a published snapshot carries one,
 * and publishing writes it afresh from the price table, so there is nothing
 * for a row to hold.
 */
function routingEntry(vocabulary: Vocabulary) {
  return z
    .object({
      model_id: identifier.optional(),
      default: modelList('the default needs a model: it is where everything nothing else decides goes').optional(),
      rank_prices: z.record(z.string(), z.number()).optional(),
      bare_alias_fallback: fallbackEntry.optional(),
      horizon_calls: z.number().int().positive().max(1_000).optional(),
      output_tokens_per_call: z.number().int().positive().max(1_000_000).optional(),
      switch_threshold_usd: z.number().min(0).optional(),
      health_cooldown_ms: z
        .number()
        .int()
        .min(1_000)
        .max(24 * 60 * 60 * 1000)
        .optional(),
      use_subscription_models_first: z.boolean().optional(),
      rules: z.array(ruleEntry(vocabulary)).default([]),
    })
    .strict()
}

const classifierEntry = z
  .object({
    kind: z.enum(['llm', 'decision']).optional(),
    model: z.string().trim().min(1).max(200),
    timeout_ms: z.number().int().min(100).max(60_000).optional(),
    system_prompt: z.string().max(50_000).optional(),
    user_template: z.string().max(10_000).optional(),
    // What it leaves out stays the gateway's own number (`crates/core/src/recheck.rs`).
    recheck: z
      .object({
        every: z.number().int().min(1).max(50).optional(),
        max: z.number().int().min(1).max(10).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export function documentSchema(vocabulary: Vocabulary) {
  return z
    .object({
      providers: z.array(providerEntry(vocabulary)).optional(),
      aliases: z.array(aliasEntry).optional(),
      routing: routingEntry(vocabulary).optional(),
      classifier: classifierEntry.optional(),
      signals: z.array(signalEntry).optional(),
    })
    .strict()
}

// ---- the rows a document becomes ----------------------------------------

export interface ImportedProvider {
  providerKey: string
  providerType: string
  /**
   * The type's transport, from the vocabulary. Not stored -- the type fixes it
   * -- but the store needs it to refuse a re-import that would leave a held
   * credential of the wrong kind on a provider.
   */
  transport: string
  /** Whether the type forwards the caller's credential, so having none of its
   * own is not something to warn about. */
  forwardsClientCredential: boolean
  region: string | null
  endpoint: string | null
  models: string[]
  /** Catalog id -> this account's name for it, where the document gave one. */
  upstreamIds: Record<string, string>
}

export interface ImportedAlias {
  aliasId: string
  context1m: boolean
  options: Array<{ model: string }>
}

export interface ImportedRouting {
  modelId: string
  /** `routing.default`, in fallback order. */
  defaultModels: string[]
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  classifierKind: 'llm' | 'decision'
  classifierModel: string | null
  classifierTimeoutMs: number
  classifierSystemPrompt: string | null
  classifierUserTemplate: string | null
  /** Null when the document does not say. See migration 012. */
  useSubscriptionModelsFirst: boolean | null
  /** Null is the gateway's own number. See migration 013. */
  classifierRecheckEvery: number | null
  classifierRecheckMax: number | null
  rules: Array<{
    /** In fallback order. */
    models: string[]
    matchHarnessPrompt: string[]
    matches: Array<{ signalName: string; patterns: string[] }>
  }>
  /**
   * The document's `signals:`, or null where it has none -- which means the
   * seed, exactly as it does to the gateway. The store writes the template's
   * signals for null, so this package never holds a copy of the seed.
   */
  signals: ImportedSignal[] | null
}

export interface ImportedSignal {
  name: string
  method: 'llm' | 'header'
  description: string
  values: Array<{ value: string; description: string }>
}

export interface ImportedClassifier {
  kind: 'llm' | 'decision'
  model: string | null
  timeoutMs: number
  systemPrompt: string | null
  userTemplate: string | null
  recheckEvery: number | null
  recheckMax: number | null
}

/**
 * What a document asks for.
 *
 * **A section that is absent is left alone, not emptied.** Pasting only
 * `routing:` replaces routing and keeps the providers; pasting only
 * `providers:` does the reverse. Within a section the list *is* the state, so
 * a provider missing from a `providers:` block is a provider being removed --
 * that is what makes a document a document rather than a patch.
 */
export interface ImportPlan {
  providers: ImportedProvider[] | null
  aliases: ImportedAlias[] | null
  /** Set whenever the document has a `routing:` block: the block arrives
   * whole, so one that does not name a policy is saying `none`. */
  bareAliasFallback: BareAliasFallback | null
  routing: ImportedRouting | null
  classifier: ImportedClassifier | null
  signals: ImportedSignal[] | null
  /** Things done silently that the person has to know about. */
  warnings: string[]
}

/** A refusal with the path to the thing that caused it. */
export class ImportRefused extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(message)
    this.name = 'ImportRefused'
  }
}

/** Where the defaults come from when a document does not say. These match
 * `routingSchema` in `schema.ts`, which is where a form gets the same answer. */
const ROUTING_DEFAULTS = {
  horizonCalls: 3,
  outputTokensPerCall: 350,
  switchThresholdUsd: 0,
  healthCooldownMs: 60_000,
  classifierTimeoutMs: 1_200,
}

function readablePath(path: ReadonlyArray<PropertyKey>): string {
  return path.length === 0 ? 'the document' : path.map((p) => String(p)).join('.')
}

/**
 * Pull the `*_env` fields off a raw document before anything types it, and say
 * which providers had them.
 *
 * Mutating a copy rather than letting the schema refuse them: the message
 * somebody needs is "set a credential on `anthropic`", and a schema that has
 * already refused the document cannot produce it. `publish.rs` does the same
 * thing for the same reason on the CLI path.
 */
function stripCredentialPointers(document: unknown): { document: unknown; named: string[] } {
  if (typeof document !== 'object' || document === null) return { document, named: [] }
  const root = { ...(document as Record<string, unknown>) }
  if (!Array.isArray(root.providers)) return { document: root, named: [] }

  const named: string[] = []
  root.providers = root.providers.map((raw) => {
    if (typeof raw !== 'object' || raw === null) return raw
    const provider = { ...(raw as Record<string, unknown>) }
    let found = false
    for (const field of CREDENTIAL_ENV_FIELDS) {
      if (field in provider) {
        delete provider[field]
        found = true
      }
    }
    if (found) named.push(typeof provider.id === 'string' ? provider.id : '(unnamed provider)')
    return provider
  })
  return { document: root, named }
}

/**
 * Refuse a `credential:` block before the schema calls it an unknown key.
 *
 * Both possible spellings are wrong and for different reasons, so neither gets
 * the generic message. Sealed material is meaningless outside the organization
 * it was sealed for -- the AAD is the org id -- and plaintext material must
 * not travel through a textarea at all.
 */
function refuseCredentialBlocks(document: unknown): void {
  if (typeof document !== 'object' || document === null) return
  const providers = (document as Record<string, unknown>).providers
  if (!Array.isArray(providers)) return
  providers.forEach((raw, index) => {
    if (typeof raw === 'object' && raw !== null && 'credential' in raw) {
      throw new ImportRefused(
        'a pasted document cannot carry a credential: sealed material only opens for the ' +
          'organization it was sealed for, and plaintext material must not travel in a document. ' +
          'Set the credential on the provider after importing.',
        `providers.${index}.credential`,
      )
    }
  })
}

/**
 * Refuse a `routing:` block in the tiered shape before the schema calls its
 * keys unknown, and say what replaced them (docs/internal/tierless-routing.md).
 *
 * Not converted: a ladder's order was its rank and lists are ranked by price,
 * so the same document read as lists can route differently, and whoever
 * pastes it should see that rather than have it decided for them.
 */
function refuseTieredRouting(document: unknown): void {
  if (typeof document !== 'object' || document === null) return
  const routing = (document as Record<string, unknown>).routing
  if (typeof routing !== 'object' || routing === null) return
  const block = routing as Record<string, unknown>
  const rules = Array.isArray(block.rules) ? block.rules : []
  const ruleWithTier = rules.findIndex((rule) => typeof rule === 'object' && rule !== null && 'tier' in rule)
  const field = 'tiers' in block ? 'tiers' : 'default_tier' in block ? 'default_tier' : null
  if (field === null && ruleWithTier === -1) return
  throw new ImportRefused(
    'routing: this document is in the tiered shape, which the gateway no longer reads. Rules name ' +
      "their models now: replace each rule's `tier:` with `models:` (that tier's options, in order), " +
      "replace `default_tier:` with `default:` (the default tier's options, in order), and remove " +
      '`tiers:`. A model is ranked by its output price, written at publish, so check where each ' +
      'escalation and downgrade lands.',
    field !== null ? `routing.${field}` : `routing.rules.${ruleWithTier}.tier`,
  )
}

/**
 * A parsed document to the rows it asks for, or a refusal naming the field.
 *
 * Pure: no database handle, no network. The caller decides what to do with the
 * plan, and the Rust validator decides whether the result is acceptable.
 */
export function planImport(rawDocument: unknown, vocabulary: Vocabulary): ImportPlan {
  refuseCredentialBlocks(rawDocument)
  refuseTieredRouting(rawDocument)
  const { document, named } = stripCredentialPointers(rawDocument)

  const parsed = documentSchema(vocabulary).safeParse(document)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    const path = readablePath(issue.path)
    // zod's own words for an unrecognized key are about zod. These are about
    // the database: a key with no column is a key whose value would vanish.
    const message =
      issue.code === 'unrecognized_keys'
        ? `${path}: no such field \`${(issue as unknown as { keys: string[] }).keys.join('`, `')}\`. ` +
          'A field this control plane has no column for would be stored nowhere, so it is refused ' +
          'rather than dropped.'
        : `${path}: ${issue.message}`
    throw new ImportRefused(message, path)
  }
  const doc = parsed.data

  const warnings: string[] = []
  if (named.length > 0) {
    const one = named.length === 1
    warnings.push(
      `${one ? 'One provider named an environment variable for its' : `${named.length} providers named environment variables for their`} ` +
        `credential (${named.join(', ')}). Those fields were removed -- a published configuration ` +
        `cannot name one. Set ${one ? 'its' : 'each'} credential on the provider card.`,
    )
  }

  const providers = doc.providers?.map((p): ImportedProvider => {
    const type = vocabulary.provider_type.find((t) => t.id === p.type)!
    return {
      providerKey: p.id ?? p.type,
      providerType: p.type,
      transport: type.transport,
      forwardsClientCredential: type.allow_client_credential,
      region: p.region ?? null,
      endpoint: p.endpoint ?? null,
      models: (p.models ?? []).map((m) => (typeof m === 'string' ? m : m.id)),
      upstreamIds: Object.fromEntries(
        (p.models ?? []).flatMap((m) =>
          typeof m === 'string' || !m.upstream_id ? [] : [[m.id, m.upstream_id] as const],
        ),
      ),
    }
  })

  const aliases = doc.aliases?.map((a): ImportedAlias => ({
    aliasId: a.id,
    context1m: a.context_1m ?? false,
    options: a.options.map((o) => ({ model: o.model })),
  }))

  const ladder = doc.routing
  const statesLadder =
    ladder !== undefined &&
    (ladder.model_id !== undefined ||
      ladder.default !== undefined ||
      ladder.rules.length > 0 ||
      ladder.horizon_calls !== undefined ||
      ladder.output_tokens_per_call !== undefined ||
      ladder.switch_threshold_usd !== undefined ||
      ladder.health_cooldown_ms !== undefined ||
      ladder.use_subscription_models_first !== undefined)
  if (statesLadder && (ladder!.model_id === undefined || ladder!.default === undefined)) {
    throw new ImportRefused(
      'routing: routing needs both `model_id` and `default`. A `routing:` block holding only ' +
        '`bare_alias_fallback` sets that and leaves routing alone.',
      'routing',
    )
  }

  const importedSignals: ImportedSignal[] | null =
    doc.signals?.map((signal) => ({
      name: signal.name,
      method: signal.method,
      description: signal.description ?? '',
      values: (signal.values ?? []).map((value) => ({
        value: value.name,
        description: value.description ?? '',
      })),
    })) ?? null

  const importedClassifier: ImportedClassifier | null = doc.classifier
    ? {
        kind: doc.classifier.kind ?? 'llm',
        model: doc.classifier.model,
        timeoutMs: doc.classifier.timeout_ms ?? ROUTING_DEFAULTS.classifierTimeoutMs,
        systemPrompt: doc.classifier.system_prompt ?? null,
        userTemplate: doc.classifier.user_template ?? null,
        recheckEvery: doc.classifier.recheck?.every ?? null,
        recheckMax: doc.classifier.recheck?.max ?? null,
      }
    : statesLadder
      ? {
          kind: 'llm',
          model: null,
          timeoutMs: ROUTING_DEFAULTS.classifierTimeoutMs,
          systemPrompt: null,
          userTemplate: null,
          recheckEvery: null,
          recheckMax: null,
        }
      : null

  const routing: ImportedRouting | null = statesLadder
    ? {
        modelId: ladder!.model_id!,
        defaultModels: ladder!.default!,
        horizonCalls: ladder!.horizon_calls ?? ROUTING_DEFAULTS.horizonCalls,
        outputTokensPerCall: ladder!.output_tokens_per_call ?? ROUTING_DEFAULTS.outputTokensPerCall,
        switchThresholdUsd: ladder!.switch_threshold_usd ?? ROUTING_DEFAULTS.switchThresholdUsd,
        healthCooldownMs: ladder!.health_cooldown_ms ?? ROUTING_DEFAULTS.healthCooldownMs,
        classifierKind: importedClassifier?.kind ?? 'llm',
        classifierModel: importedClassifier?.model ?? null,
        classifierTimeoutMs: importedClassifier?.timeoutMs ?? ROUTING_DEFAULTS.classifierTimeoutMs,
        classifierSystemPrompt: importedClassifier?.systemPrompt ?? null,
        classifierUserTemplate: importedClassifier?.userTemplate ?? null,
        useSubscriptionModelsFirst: ladder!.use_subscription_models_first ?? null,
        classifierRecheckEvery: importedClassifier?.recheckEvery ?? null,
        classifierRecheckMax: importedClassifier?.recheckMax ?? null,
        rules: ladder!.rules.map((rule) => {
          const { harness_prompt, ...signals } = rule.match
          return {
            models: rule.models,
            matchHarnessPrompt: harness_prompt ?? [],
            matches: Object.entries(signals)
              .filter(([, patterns]) => patterns.length > 0)
              .map(([signalName, patterns]) => ({ signalName, patterns })),
          }
        }),
        signals: importedSignals,
      }
    : null

  return {
    providers: providers ?? null,
    aliases: aliases ?? null,
    bareAliasFallback: doc.routing ? (doc.routing.bare_alias_fallback ?? 'none') : null,
    routing,
    classifier: importedClassifier,
    signals: importedSignals,
    warnings,
  }
}
