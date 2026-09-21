/**
 * zod schemas for the editing surface.
 *
 * **These do shape, not semantics.** zod's job here is the field-level answer a
 * form needs while somebody is typing -- this is not a number, that is not one
 * of the four transports, this list is empty -- and it stops there. Whether a
 * model appears in two tiers, whether two rules overlap without one being
 * narrower, whether a tier names something no provider serves: every one of
 * those is the Rust validator's, and implementing any of them here would be the
 * second definition of "valid" that `docs/control-plane.md` is arranged to
 * prevent.
 *
 * The schemas that involve a closed set are **functions of the vocabulary**,
 * which the gateway serves from the same enums the validator judges against.
 * A hardcoded `z.enum(['http', 'bedrock'])` is a list that silently misses the
 * next transport the gateway learns.
 */
import { z } from 'zod'
import type { Vocabulary } from './validator'

/** A model id or a trailing-`*` glob. */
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

/**
 * A capability, as three states rather than two.
 *
 * `null` is "no known restriction" and is the default; `true` and `false` are
 * claims. The UI must render all three, because the recorded failure mode is an
 * *omitted* capability attracting traffic the model cannot serve -- an omission
 * does worse than fail to protect, it advertises.
 */
const capability = z.boolean().nullable().default(null)

export function modelSchema(vocabulary: Vocabulary) {
  return z.object({
    modelId: modelPattern,
    upstreamId: z.string().trim().max(400).nullable().default(null),
    context1m: z.boolean().default(false),
    supportsEffort: capability,
    supportsAdaptiveThinking: capability,
    supportsNativeStructuredOutput: capability,
    supportsMidConversationSystem: capability,
    // Null is "no known restriction". An empty array would say "accepts no
    // rung at all", which is a different claim, so the two are kept apart.
    reasoningEffortLevels: z
      .array(z.enum(vocabulary.reasoning_effort as [string, ...string[]]))
      .nullable()
      .default(null),
    maxInputTokens: z.number().int().positive().nullable().default(null),
  })
}

export function providerSchema(vocabulary: Vocabulary) {
  return z
    .object({
      providerKey: identifier,
      wire: z.enum(vocabulary.wire as [string, ...string[]]),
      transport: z.enum(vocabulary.transport as [string, ...string[]]).default('http'),
      baseUrl: z.string().trim().url('a base URL must be a URL').nullable().default(null),
      region: z.string().trim().max(64).nullable().default(null),
      allowClientCredential: z.boolean().default(false),
      stripPathPrefix: z.string().trim().max(200).nullable().default(null),
      optional: z.boolean().default(false),
      billing: z.enum(vocabulary.billing as [string, ...string[]]).default('metered'),
      priceList: z.string().trim().max(64).nullable().default(null),
    })
    // The one cross-field rule here, and it is shape rather than semantics: an
    // HTTP provider with no base URL has nowhere to send a request. The Rust
    // validator refuses it too (`MissingBaseUrl`); catching it here attaches
    // the message to the field somebody left blank.
    .refine((p) => p.transport !== 'http' || !!p.baseUrl, {
      message: 'an HTTP provider needs a base URL',
      path: ['baseUrl'],
    })
    // Bedrock derives its URL from the region, so one of the two must be there.
    .refine((p) => p.transport !== 'bedrock' || !!p.region || !!p.baseUrl, {
      message: 'a Bedrock provider needs a region (or an explicit base URL)',
      path: ['region'],
    })
}

/**
 * A label a rule matches on: an exact name from the vocabulary, or a
 * trailing-`*` prefix of one.
 *
 * The glob is checked for *shape* only -- that it is not a bare `*`, which
 * would make the rule a second catch-all. Whether `writing:*` covers anything
 * the classifier emits is the validator's question, and it answers it with
 * `UnknownTaskType` naming the rule index.
 */
function label(names: string[]) {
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

export function ruleSchema(vocabulary: Vocabulary) {
  return z
    .object({
      tierId: identifier,
      matchTaskType: z.array(label(vocabulary.task_type)).default([]),
      matchHarnessPrompt: z.array(label(vocabulary.harness_prompt)).default([]),
      matchComplexity: z.array(label(vocabulary.complexity)).default([]),
    })
    .refine(
      (r) =>
        r.matchTaskType.length + r.matchHarnessPrompt.length + r.matchComplexity.length > 0,
      { message: 'a rule that matches on nothing would shadow every rule after it', path: ['matchTaskType'] },
    )
}

export const tierSchema = z.object({
  tierId: identifier,
  options: z
    .array(z.object({ model: modelPattern }))
    .min(1, 'a tier with no model cannot serve anything'),
})

export const routingSchema = z.object({
  modelId: identifier,
  defaultTier: identifier,
  horizonCalls: z.number().int().positive().max(1_000).default(3),
  outputTokensPerCall: z.number().int().positive().max(1_000_000).default(350),
  switchThresholdUsd: z.number().min(0).default(0),
  healthCooldownMs: z.number().int().min(1_000).max(24 * 60 * 60 * 1000).default(60_000),
  classifierModel: z.string().trim().max(200).nullable().default(null),
  classifierTimeoutMs: z.number().int().min(100).max(60_000).default(1_200),
})

/**
 * The paste box's body.
 *
 * `source` is text rather than a parsed document because the parser is the
 * gateway's -- see `import.ts` on why there is no YAML in this package. The
 * length bound matches `MAX_SOURCE_BYTES` in `crates/core/src/validate.rs`, so
 * an oversized paste is refused here with a sentence rather than at the far
 * end of a round trip.
 */
export const importSchema = z.object({
  source: z.string().min(1, 'paste a configuration document').max(1024 * 1024),
  /** Parse, plan, write, validate and roll back -- answering with what it
   * would have produced. The preview the screen shows before applying. */
  dryRun: z.boolean().default(false),
})

export const publishSchema = z.object({
  label: z.string().trim().max(120).nullable().default(null),
})

export type ModelInput = z.infer<ReturnType<typeof modelSchema>>
export type ProviderInput = z.infer<ReturnType<typeof providerSchema>>
export type RuleInput = z.infer<ReturnType<typeof ruleSchema>>
export type TierInput = z.infer<typeof tierSchema>
export type RoutingInput = z.infer<typeof routingSchema>

/**
 * Credential material, on its way to being sealed.
 *
 * **The material is trimmed, and that is a decision rather than a habit.** A
 * key arrives by paste, and a paste carries a trailing newline often enough
 * that it is the ordinary case; a newline inside an `Authorization` header is
 * either refused by the HTTP client as an invalid header value or sent and
 * rejected upstream, and neither failure names whitespace. Rust trims
 * `$TUNELOOP_CONFIG_KEY` for the same reason. Nothing else about the material
 * is touched -- it is not upper-cased, prefixed, or checked against a pattern,
 * because a provider that changes its key format would then be unconfigurable.
 *
 * An empty string is refused rather than accepted as "switched off". The
 * gateway does read blank material as absent, but the surface has a clear
 * action for that -- clearing the credential -- and two spellings of the same
 * intent is how one of them ends up meaning something else.
 *
 * `transport` is passed in because it is a property of the provider row rather
 * than of the body, and it decides which kinds are acceptable. That check is
 * here for the same reason `providerSchema` checks that an HTTP provider has a
 * base URL: it attaches the message to the field somebody filled in. The
 * authority is still the validator, which refuses the same combination as
 * `WrongCredentialKind` at publish -- see `docs/control-plane.md`.
 */
const material = z.string().trim().min(1, 'a credential cannot be empty; clear it instead').max(8_192)

/**
 * Which kinds each transport can use, and the phrase Rust's
 * `WrongCredentialKind` uses for the same statement.
 *
 * One table, read by the schema below and by the route that refuses a transport
 * change while the wrong kind is stored. The `expected` strings are copied from
 * `resolve_credential` in `crates/core/src/config.rs` on purpose: a person who
 * sees this refused at the form and again at publish should read the same
 * sentence, not two descriptions of one rule.
 */
const KINDS_BY_TRANSPORT: Record<string, { kinds: string[]; expected: string }> = {
  http: { kinds: ['api_key'], expected: 'an API key' },
  bedrock: {
    kinds: ['bedrock_bearer', 'aws'],
    expected: 'a Bedrock bearer token, or an AWS access key',
  },
}

/** Whether a stored credential kind is one this transport can use. */
export function kindFitsTransport(kind: string, transport: string): boolean {
  const allowed = KINDS_BY_TRANSPORT[transport]
  return allowed ? allowed.kinds.includes(kind) : false
}

/** What this transport expects instead, for the refusal's own words. */
export function expectedKindFor(transport: string): string {
  return KINDS_BY_TRANSPORT[transport]?.expected ?? 'no credential'
}

export function credentialSchema(vocabulary: Vocabulary, transport: string) {
  const known = new Set(vocabulary.credential_kind)
  const allowed = KINDS_BY_TRANSPORT[transport]
  return z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('api_key'), key: material }),
      z.object({ kind: z.literal('bedrock_bearer'), token: material }),
      z.object({
        kind: z.literal('aws'),
        accessKey: material,
        secretKey: material,
        // Absent and empty are the same thing here, and both mean "sign
        // without one". Only a temporary credential has a session token.
        sessionToken: z.string().trim().max(8_192).nullable().default(null),
      }),
    ])
    // The vocabulary is the gateway's list of kinds; the union above is this
    // file's. They agree today, and a kind the gateway has dropped must not
    // stay reachable here just because a `z.literal` still names it.
    .refine((c) => known.has(c.kind), {
      message: 'not a credential kind this gateway knows',
      path: ['kind'],
    })
    .refine((c) => !allowed || allowed.kinds.includes(c.kind), {
      message: allowed
        ? `a ${transport} provider expects ${allowed.expected}`
        : 'this transport takes no credential',
      path: ['kind'],
    })
    .transform((c) =>
      c.kind === 'aws' ? { ...c, sessionToken: c.sessionToken || null } : c,
    )
}

export type CredentialBody = z.infer<ReturnType<typeof credentialSchema>>
