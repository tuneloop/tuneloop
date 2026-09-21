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

export const publishSchema = z.object({
  label: z.string().trim().max(120).nullable().default(null),
})

export type ModelInput = z.infer<ReturnType<typeof modelSchema>>
export type ProviderInput = z.infer<ReturnType<typeof providerSchema>>
export type RuleInput = z.infer<ReturnType<typeof ruleSchema>>
export type TierInput = z.infer<typeof tierSchema>
export type RoutingInput = z.infer<typeof routingSchema>
