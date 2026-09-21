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
 * invariant -- a model in at most one tier, comparable rules, a tier naming a
 * servable model -- is the Rust validator's, and the import route calls it
 * before committing. What this file decides is narrower and is a property of
 * *this database*: whether each field in the document has somewhere to go.
 *
 * ## Strict, and that is the whole point
 *
 * `ModelSpec` is `#[serde(untagged)]` with `#[serde(flatten)] capabilities`,
 * so serde **absorbs** a misspelled capability rather than refusing it, and
 * `docs/control-plane.md` chose typed nullable columns specifically to kill
 * that: *"a typo'd capability field silently degrades the whole entry to a bare
 * model name"*. A paste path that shrugged at unknown keys would hand that
 * hazard straight back, and the gateway's validator cannot catch it -- the
 * document is still valid, the model has simply stopped saying what its author
 * wrote.
 *
 * So every object here is `.strict()`. A key with no column is refused, by
 * name, with the path to it. That is not a validation rule wearing a disguise:
 * it is the difference between a field that will be stored and one that will
 * be silently discarded, which is a question only this side can answer.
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

/** A model id or a trailing-`*` glob, matching `schema.ts`'s `modelPattern`. */
const modelPattern = z
  .string()
  .trim()
  .min(1, 'a model id is required')
  .max(200)
  .refine((v) => v !== '*', 'a bare `*` matches everything; name the models instead')

const identifier = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'use letters, digits, dots, dashes or underscores')

/** Absent is "no known restriction" and stays absent. Only `true` / `false`. */
const capability = z.boolean().optional()

const mappedModel = z
  .object({
    id: modelPattern,
    upstream_id: z.string().trim().max(400).optional(),
    context_1m: z.boolean().optional(),
    supports_effort: capability,
    supports_adaptive_thinking: capability,
    supports_native_structured_output: capability,
    supports_mid_conversation_system: capability,
    reasoning_effort_levels: z.array(z.string().trim().min(1)).optional(),
    max_input_tokens: z.number().int().positive().optional(),
  })
  .strict()

/** A bare name or glob, or a mapping. The untagged `ModelSpec`, as zod. */
const modelEntry = z.union([modelPattern, mappedModel])

function providerEntry(vocabulary: Vocabulary) {
  return z
    .object({
      id: identifier,
      wire: z.enum(vocabulary.wire as [string, ...string[]]),
      transport: z.enum(vocabulary.transport as [string, ...string[]]).optional(),
      base_url: z.string().trim().url('a base URL must be a URL').optional(),
      region: z.string().trim().max(64).optional(),
      allow_client_credential: z.boolean().optional(),
      strip_path_prefix: z.string().trim().max(200).optional(),
      optional: z.boolean().optional(),
      billing: z.enum(vocabulary.billing as [string, ...string[]]).optional(),
      price_list: z.string().trim().max(64).optional(),
      models: z.array(modelEntry).optional(),
    })
    .strict()
}

const tierEntry = z
  .object({
    id: identifier,
    options: z
      .array(z.object({ model: modelPattern }).strict())
      .min(1, 'a tier with no model cannot serve anything'),
  })
  .strict()

function ruleEntry(vocabulary: Vocabulary) {
  const label = (names: string[]) => {
    const known = new Set(names)
    return z
      .string()
      .trim()
      .min(1)
      .refine((v) => v !== '*', 'a bare `*` matches everything; `default_tier` is where that belongs')
      .refine(
        (v) => (v.endsWith('*') ? names.some((n) => n.startsWith(v.slice(0, -1))) : known.has(v)),
        'not a label this gateway knows',
      )
  }
  return z
    .object({
      match: z
        .object({
          task_type: z.array(label(vocabulary.task_type)).optional(),
          harness_prompt: z.array(label(vocabulary.harness_prompt)).optional(),
          complexity: z.array(label(vocabulary.complexity)).optional(),
        })
        .strict(),
      tier: identifier,
    })
    .strict()
}

function routingEntry(vocabulary: Vocabulary) {
  return z
    .object({
      model_id: identifier,
      default_tier: identifier,
      horizon_calls: z.number().int().positive().max(1_000).optional(),
      output_tokens_per_call: z.number().int().positive().max(1_000_000).optional(),
      switch_threshold_usd: z.number().min(0).optional(),
      health_cooldown_ms: z
        .number()
        .int()
        .min(1_000)
        .max(24 * 60 * 60 * 1000)
        .optional(),
      tiers: z.array(tierEntry).default([]),
      rules: z.array(ruleEntry(vocabulary)).default([]),
    })
    .strict()
}

const classifierEntry = z
  .object({
    model: z.string().trim().min(1).max(200),
    timeout_ms: z.number().int().min(100).max(60_000).optional(),
  })
  .strict()

export function documentSchema(vocabulary: Vocabulary) {
  return z
    .object({
      providers: z.array(providerEntry(vocabulary)).optional(),
      routing: routingEntry(vocabulary).optional(),
      classifier: classifierEntry.optional(),
    })
    .strict()
}

// ---- the rows a document becomes ----------------------------------------

export interface ImportedModel {
  modelId: string
  upstreamId: string | null
  context1m: boolean
  supportsEffort: boolean | null
  supportsAdaptiveThinking: boolean | null
  supportsNativeStructuredOutput: boolean | null
  supportsMidConversationSystem: boolean | null
  reasoningEffortLevels: string[] | null
  maxInputTokens: number | null
}

export interface ImportedProvider {
  providerKey: string
  wire: string
  transport: string
  baseUrl: string | null
  region: string | null
  allowClientCredential: boolean
  stripPathPrefix: string | null
  optional: boolean
  billing: string
  priceList: string | null
  models: ImportedModel[]
}

export interface ImportedRouting {
  modelId: string
  defaultTier: string
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  classifierModel: string | null
  classifierTimeoutMs: number
  tiers: Array<{ tierId: string; options: Array<{ model: string }> }>
  rules: Array<{
    tierId: string
    matchTaskType: string[]
    matchHarnessPrompt: string[]
    matchComplexity: string[]
  }>
}

/**
 * What a document asks for.
 *
 * **A section that is absent is left alone, not emptied.** Pasting only
 * `routing:` replaces the ladder and keeps the providers; pasting only
 * `providers:` does the reverse. Within a section the list *is* the state, so
 * a provider missing from a `providers:` block is a provider being removed --
 * that is what makes a document a document rather than a patch.
 */
export interface ImportPlan {
  providers: ImportedProvider[] | null
  routing: ImportedRouting | null
  /** Things done silently that the person has to know about. */
  warnings: string[]
}

/** A refusal with the path to the thing that caused it. */
export class ImportRefused extends Error {
  constructor(message: string, readonly path: string) {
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

function readablePath(path: Array<string | number>): string {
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

function toModel(entry: z.infer<typeof modelEntry>): ImportedModel {
  if (typeof entry === 'string') {
    return {
      modelId: entry,
      upstreamId: null,
      context1m: false,
      supportsEffort: null,
      supportsAdaptiveThinking: null,
      supportsNativeStructuredOutput: null,
      supportsMidConversationSystem: null,
      reasoningEffortLevels: null,
      maxInputTokens: null,
    }
  }
  // `?? null` rather than `?? false` for the four capabilities: absent is "no
  // known restriction", which is a third state and not a `false` claim.
  return {
    modelId: entry.id,
    upstreamId: entry.upstream_id ?? null,
    context1m: entry.context_1m ?? false,
    supportsEffort: entry.supports_effort ?? null,
    supportsAdaptiveThinking: entry.supports_adaptive_thinking ?? null,
    supportsNativeStructuredOutput: entry.supports_native_structured_output ?? null,
    supportsMidConversationSystem: entry.supports_mid_conversation_system ?? null,
    reasoningEffortLevels: entry.reasoning_effort_levels ?? null,
    maxInputTokens: entry.max_input_tokens ?? null,
  }
}

/**
 * A parsed document to the rows it asks for, or a refusal naming the field.
 *
 * Pure: no database handle, no network. The caller decides what to do with the
 * plan, and the Rust validator decides whether the result is acceptable.
 */
export function planImport(rawDocument: unknown, vocabulary: Vocabulary): ImportPlan {
  refuseCredentialBlocks(rawDocument)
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

  if (doc.classifier && !doc.routing) {
    throw new ImportRefused(
      'a `classifier:` block needs a `routing:` block in the same document: the classifier is ' +
        'stored on the routing row, because an organization has at most one and it is what routing ' +
        'calls to decide a tier.',
      'classifier',
    )
  }

  const warnings: string[] = []
  if (named.length > 0) {
    const one = named.length === 1
    warnings.push(
      `${one ? 'One provider named an environment variable for its' : `${named.length} providers named environment variables for their`} ` +
        `credential (${named.join(', ')}). Those fields were removed -- a published configuration ` +
        `cannot name one. Set ${one ? 'its' : 'each'} credential on the provider card.`,
    )
  }

  const providers = doc.providers?.map((p): ImportedProvider => ({
    providerKey: p.id,
    wire: p.wire,
    transport: p.transport ?? 'http',
    baseUrl: p.base_url ?? null,
    region: p.region ?? null,
    allowClientCredential: p.allow_client_credential ?? false,
    stripPathPrefix: p.strip_path_prefix ?? null,
    optional: p.optional ?? false,
    billing: p.billing ?? 'metered',
    priceList: p.price_list ?? null,
    models: (p.models ?? []).map(toModel),
  }))

  const routing: ImportedRouting | null = doc.routing
    ? {
        modelId: doc.routing.model_id,
        defaultTier: doc.routing.default_tier,
        horizonCalls: doc.routing.horizon_calls ?? ROUTING_DEFAULTS.horizonCalls,
        outputTokensPerCall:
          doc.routing.output_tokens_per_call ?? ROUTING_DEFAULTS.outputTokensPerCall,
        switchThresholdUsd:
          doc.routing.switch_threshold_usd ?? ROUTING_DEFAULTS.switchThresholdUsd,
        healthCooldownMs: doc.routing.health_cooldown_ms ?? ROUTING_DEFAULTS.healthCooldownMs,
        classifierModel: doc.classifier?.model ?? null,
        classifierTimeoutMs: doc.classifier?.timeout_ms ?? ROUTING_DEFAULTS.classifierTimeoutMs,
        tiers: doc.routing.tiers.map((tier) => ({
          tierId: tier.id,
          options: tier.options.map((option) => ({ model: option.model })),
        })),
        rules: doc.routing.rules.map((rule) => ({
          tierId: rule.tier,
          matchTaskType: rule.match.task_type ?? [],
          matchHarnessPrompt: rule.match.harness_prompt ?? [],
          matchComplexity: rule.match.complexity ?? [],
        })),
      }
    : null

  return { providers: providers ?? null, routing, warnings }
}
