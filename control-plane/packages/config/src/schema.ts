/**
 * zod schemas for the editing surface.
 *
 * **These do shape, not semantics.** zod's job here is the field-level answer a
 * form needs while somebody is typing -- this is not a number, that is not one
 * of the four transports, this list is empty -- and it stops there. Whether a
 * list names a model twice, whether two rules overlap without one being
 * narrower, whether a list names something no provider serves: every one of
 * those is the Rust validator's, and implementing any of them here would be the
 * second definition of "valid" that `docs/internal/control-plane.md` is arranged to
 * prevent.
 *
 * The schemas that involve a closed set are **functions of the vocabulary**,
 * which the gateway serves from the same enums the validator judges against.
 * A hardcoded `z.enum(['http', 'bedrock'])` is a list that silently misses the
 * next transport the gateway learns.
 */
import { z } from 'zod'
import type { ProviderTypeEntry, Vocabulary } from './validator'
import { CUSTOM_PROVIDER_TYPE, type Wire } from './rows'

/** A model id, as a list or an alias names it. Namespaced (`provider/model`)
 * in a configuration with typed providers; the validator says so if not. */
const modelName = z.string().trim().min(1, 'a model id is required').max(200)

const identifier = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'use letters, digits, dots, dashes or underscores')

/** The vocabulary's entry for one provider type, or undefined. */
export function providerTypeOf(vocabulary: Vocabulary, id: string): ProviderTypeEntry | undefined {
  return vocabulary.provider_type.find((t) => t.id === id)
}

/**
 * A provider, as a type and what the type leaves to a person.
 *
 * There is no wire, base URL, billing or capability here to get wrong: the
 * type fixes them, and the gateway's compiler expands them at publish. What is
 * left is which account (the instance name, and its credential, set
 * separately), where (the region, for Bedrock) and which of the type's
 * catalog models this account has.
 *
 * Membership of the catalog is checked here for the same reason a rule's
 * labels are: the list is the vocabulary's, served by the thing that will
 * judge it, and the message belongs on the checkbox rather than at publish.
 */
/** `us-east-1`, `us-gov-west-1`, `ap-southeast-2`: letters, hyphenated words, a number. */
const AWS_REGION = /^[a-z]{2,4}(-[a-z]+)+-[0-9]{1,2}$/

/** The wires a custom model may be served on: Rust's closed `Wire` set. */
const WIRES = ['anthropic_messages', 'openai_responses', 'openai_chat_completions'] as const satisfies readonly Wire[]

/** The forms that fill a custom provider in. The control plane's alone. */
export const CUSTOM_PRESETS = ['litellm', 'openrouter', 'other'] as const

/**
 * Default instance prefix for a newly added provider when `Name` is left blank.
 * `-platform` types use `-api` (`anthropic-api`, `openai-api`) to distinguish
 * direct API keys cleanly from `-subscription` pass-through providers.
 */
export function defaultProviderKey(providerType: string, preset?: string | null): string {
  if (providerType === CUSTOM_PROVIDER_TYPE) {
    return preset && preset !== 'other' ? preset : CUSTOM_PROVIDER_TYPE
  }
  if (providerType === 'anthropic-platform') return 'anthropic-api'
  if (providerType === 'openai-platform') return 'openai-api'
  return providerType
}

/** Per-million-token USD rates. `input` and `output` are required; the
 * gateway's compiler fills a cache rate left out. */
const ratesSchema = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cache_read: z.number().nonnegative().optional(),
    cache_write_5m: z.number().nonnegative().optional(),
    cache_write_1h: z.number().nonnegative().optional(),
  })
  .strict()

/**
 * What a custom provider's author writes besides its models' ids and names
 * (docs/internal/custom-providers.md). Shape only: the address rules, the headers a
 * key may not hide in and the body fields a model may not set are the
 * gateway compiler's, judged at publish like everything else.
 */
function customSchema() {
  const wire = z.enum(WIRES)
  return z.object({
    baseUrl: z.string().trim().min(1, "the gateway's address is required").max(512),
    authHeader: z.string().trim().max(128).nullable().default(null),
    headers: z.record(z.string().trim().min(1).max(128), z.string().max(1024)).default({}),
    wires: z.array(wire).min(1, 'at least one wire the gateway serves its models on'),
    preset: z.enum(CUSTOM_PRESETS).nullable().default(null),
    models: z
      .record(
        z.string(),
        z.object({
          wires: z.array(wire).min(1).nullable().default(null),
          context1m: z.boolean().default(false),
          body: z.record(z.string(), z.unknown()).nullable().default(null),
          rates: ratesSchema.nullable().default(null),
        }),
      )
      .default({}),
  })
}

export function providerSchema(vocabulary: Vocabulary) {
  const types = [...vocabulary.provider_type.map((t) => t.id), CUSTOM_PROVIDER_TYPE]
  return z
    .object({
      providerType: z.enum(types as [string, ...string[]]),
      // Defaults to the type's own name, which is the common case of one
      // account per type. It is the `<provider>/` half of every model id this
      // serves, so the identifier rule's refusal of `/` is load-bearing.
      providerKey: identifier.nullable().default(null),
      region: z.string().trim().max(64).nullable().default(null),
      // Shape only: the gateway's compiler holds the host allowlist and says
      // at publish what an address must look like.
      endpoint: z.string().trim().max(256).nullable().default(null),
      models: z.array(z.string().trim().min(1).max(200)).default([]),
      // Catalog id -> this account's name for it. Only on a type that lets the
      // customer name its models; an empty name is no override.
      upstreamIds: z.record(z.string(), z.string().trim().max(200).regex(/^\S*$/, 'a name with no spaces')).default({}),
      addedModels: z
        .array(
          z.object({
            id: z.string().trim().min(1, 'a model id is required').max(200),
            upstreamId: z.string().trim().max(200).regex(/^\S*$/, 'a name with no spaces').nullable().default(null),
            wire: z.enum(WIRES).nullable().default(null),
            context1m: z.boolean().default(false),
            rates: ratesSchema,
          }),
        )
        .default([]),
      renamedModels: z.record(z.string().trim().min(1).max(200), z.string().trim().min(1).max(200)).default({}),
      custom: customSchema().nullable().default(null),
    })
    .superRefine((p, ctx) => {
      if (p.providerType === CUSTOM_PROVIDER_TYPE) {
        if (p.addedModels.length > 0) {
          ctx.addIssue({
            code: 'custom',
            message: 'a custom provider lists all its models under `models`',
            path: ['addedModels'],
          })
        }
        refineCustom(p, ctx)
        return
      }
      if (p.custom) {
        ctx.addIssue({
          code: 'custom',
          message: `a ${p.providerType} provider's address and wires are fixed`,
          path: ['custom'],
        })
      }
      const type = providerTypeOf(vocabulary, p.providerType)!
      if (type.transport === 'bedrock' && !p.region) {
        ctx.addIssue({ code: 'custom', message: 'a Bedrock provider needs a region', path: ['region'] })
      }
      // The gateway holds the same rule (`bedrock::is_region`) and is the
      // authority; this is the early answer. The region becomes the host the
      // credential is sent to, so nothing a URL could carry may pass.
      if (p.region && !AWS_REGION.test(p.region)) {
        ctx.addIssue({ code: 'custom', message: 'an AWS region name, like us-east-1', path: ['region'] })
      }
      if (type.transport !== 'bedrock' && p.region) {
        ctx.addIssue({ code: 'custom', message: 'only a Bedrock provider takes a region', path: ['region'] })
      }
      if (type.endpoint_example && !p.endpoint) {
        ctx.addIssue({
          code: 'custom',
          message: `a ${type.id} provider needs its resource address, like ${type.endpoint_example}`,
          path: ['endpoint'],
        })
      }
      if (!type.endpoint_example && p.endpoint) {
        ctx.addIssue({ code: 'custom', message: `a ${type.id} provider's address is fixed`, path: ['endpoint'] })
      }
      for (const [model, name] of Object.entries(p.upstreamIds)) {
        if (!name) continue
        if (!type.custom_upstream_ids) {
          ctx.addIssue({
            code: 'custom',
            message: `a ${type.id} provider serves each model under the catalog's own name`,
            path: ['upstreamIds', model],
          })
        } else if (!p.models.includes(model)) {
          ctx.addIssue({
            code: 'custom',
            message: `\`${model}\` is named but not enabled`,
            path: ['upstreamIds', model],
          })
        }
      }
      const seen = new Set<string>()
      p.models.forEach((model, index) => {
        if (!type.models.includes(model)) {
          ctx.addIssue({
            code: 'custom',
            message: `a ${type.id} provider does not serve \`${model}\``,
            path: ['models', index],
          })
        }
        if (seen.has(model)) {
          ctx.addIssue({ code: 'custom', message: `\`${model}\` is enabled twice`, path: ['models', index] })
        }
        seen.add(model)
      })
      if (p.addedModels.length > 0 && type.allows_added_models === false) {
        ctx.addIssue({
          code: 'custom',
          message: `a ${type.id} provider answers decision calls only and cannot serve added models`,
          path: ['addedModels'],
        })
      }
      const selectable = type.selectable_wires ?? []
      p.addedModels.forEach((added, index) => {
        if (/\s|\*/.test(added.id)) {
          ctx.addIssue({
            code: 'custom',
            message: 'a model id has no spaces or wildcards',
            path: ['addedModels', index, 'id'],
          })
        }
        if (seen.has(added.id)) {
          ctx.addIssue({
            code: 'custom',
            message: `\`${added.id}\` is listed twice`,
            path: ['addedModels', index, 'id'],
          })
        }
        seen.add(added.id)
        if (added.wire && selectable.length === 0) {
          ctx.addIssue({
            code: 'custom',
            message: `a ${type.id} provider fixes each model's API format`,
            path: ['addedModels', index, 'wire'],
          })
        } else if (added.wire && !selectable.includes(added.wire)) {
          ctx.addIssue({
            code: 'custom',
            message: `API format must be one of ${selectable.join(', ')}`,
            path: ['addedModels', index, 'wire'],
          })
        }
      })
    })
    .transform((p) => ({
      ...p,
      providerKey: p.providerKey ?? defaultProviderKey(p.providerType, p.custom?.preset),
      upstreamIds: Object.fromEntries(Object.entries(p.upstreamIds).filter(([, name]) => name)),
      addedModels: p.addedModels.map((m) => ({ ...m, upstreamId: m.upstreamId || null })),
    }))
}

/** A custom provider's checks: what is left once nothing is the catalog's. */
function refineCustom(
  p: {
    region: string | null
    endpoint: string | null
    models: string[]
    upstreamIds: Record<string, string>
    custom: { models: Record<string, unknown> } | null
  },
  ctx: z.RefinementCtx,
) {
  if (!p.custom) {
    ctx.addIssue({
      code: 'custom',
      message: "a custom provider needs its gateway's address and wires",
      path: ['custom'],
    })
    return
  }
  if (p.region) ctx.addIssue({ code: 'custom', message: 'only a Bedrock provider takes a region', path: ['region'] })
  if (p.endpoint) {
    ctx.addIssue({ code: 'custom', message: "a custom provider's address is its base URL", path: ['endpoint'] })
  }
  const seen = new Set<string>()
  p.models.forEach((model, index) => {
    if (/\s/.test(model)) {
      ctx.addIssue({ code: 'custom', message: 'a model id has no spaces', path: ['models', index] })
    }
    if (seen.has(model)) {
      ctx.addIssue({ code: 'custom', message: `\`${model}\` is listed twice`, path: ['models', index] })
    }
    seen.add(model)
  })
  for (const model of [...Object.keys(p.upstreamIds), ...Object.keys(p.custom.models)]) {
    if (!seen.has(model)) {
      ctx.addIssue({ code: 'custom', message: `\`${model}\` is described but not listed`, path: ['models'] })
    }
  }
}

/**
 * A custom gateway's model list, asked for from the provider form: its
 * address and headers as the form holds them, and a key typed in now or, for
 * a provider already saved, `providerId` to read the one it holds.
 */
export const customListSchema = z.object({
  preset: z.enum(CUSTOM_PRESETS),
  baseUrl: z.string().trim().min(1, "the gateway's address is required").max(512),
  authHeader: z.string().trim().max(128).nullable().default(null),
  headers: z.record(z.string().trim().min(1).max(128), z.string().max(1024)).default({}),
  apiKey: z.string().trim().max(4096).nullable().default(null),
  providerId: z.string().trim().max(64).nullable().default(null),
})

/** `routing.bare_alias_fallback`, on its own because it is not routing's. */
export const aliasingSchema = z.object({
  bareAliasFallback: z.enum(['none', 'same_billing', 'any']),
})

/**
 * A harness prompt a rule matches on: an exact name from the vocabulary, or a
 * trailing-`*` prefix of one. The one dimension the gateway still owns the
 * names of, because turn detection derives it from the request's shape.
 */
function label(names: string[]) {
  const known = new Set(names)
  return z
    .string()
    .trim()
    .min(1)
    .refine((v) => v !== '*', 'a bare `*` matches everything; `default` is where that belongs')
    .refine(
      (v) => (v.endsWith('*') ? names.some((n) => n.startsWith(v.slice(0, -1))) : known.has(v)),
      'not a label this gateway knows',
    )
}

/**
 * A signal's name: the key in `match:`, on the row, and -- `_` as `-` -- in
 * the `x-tuneloop-<name>` header a header signal reads. The gateway checks the
 * same shape and the reserved names at publish; this attaches the message to
 * the field.
 */
const signalName = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]*$/, 'lowercase letters, digits and `_`, starting with a letter')
  .max(64)

/**
 * A pattern on a signal: an exact value or a trailing-`*` prefix.
 *
 * Shape only. Whether it covers a value the signal declares is the validator's
 * question, answered at publish against the document's own `signals:` -- the
 * organization, not the gateway, is the authority on what a signal's values
 * are (`docs/internal/signals.md` §11).
 */
const pattern = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => v !== '*', 'a bare `*` matches everything; `default` is where that belongs')

export function ruleSchema(vocabulary: Vocabulary) {
  return z
    .object({
      models: modelList('a rule with no model cannot serve anything'),
      matchHarnessPrompt: z.array(label(vocabulary.harness_prompt)).default([]),
      matches: z.array(z.object({ signalName, patterns: z.array(pattern).min(1) })).default([]),
    })
    .refine((r) => r.matchHarnessPrompt.length + r.matches.length > 0, {
      message: 'a rule that matches on nothing would shadow every rule after it',
      path: ['matches'],
    })
    .refine((r) => new Set(r.matches.map((m) => m.signalName)).size === r.matches.length, {
      message: 'a rule states each signal once',
      path: ['matches'],
    })
}

/**
 * The answer every `llm` signal has besides the organization's own values:
 * the classifier was not shown what decides it (docs/internal/classifier-not-enough-data.md).
 * The platform's, so an organization may name it in a rule and never list it
 * as a value. The gateway refuses one at publish too; this says so at the form.
 * The editor reads the same name from the vocabulary (`reserved_signal_value`).
 */
export const RESERVED_SIGNAL_VALUE = 'not-enough-data'

export const signalSchema = z
  .object({
    name: signalName,
    method: z.enum(['llm', 'header']),
    description: z.string().max(2_000).default(''),
    values: z
      .array(
        z.object({
          value: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .refine((v) => !v.includes('*'), '`*` is the glob character in a rule')
            .refine(
              (v) => v !== RESERVED_SIGNAL_VALUE,
              `\`${RESERVED_SIGNAL_VALUE}\` is reserved: every llm signal already answers it, when what decides the answer is not in the conversation yet`,
            ),
          description: z.string().max(500).default(''),
        }),
      )
      .max(32)
      .default([]),
  })
  .refine((s) => s.method !== 'llm' || s.values.length > 0, {
    message: "an llm signal needs its values: they are the classifier schema's enum",
    path: ['values'],
  })
  .refine((s) => s.method !== 'header' || s.values.length === 0, {
    message: "a header signal's values are whatever the client sends; it declares none",
    path: ['values'],
  })
  .refine((s) => new Set(s.values.map((v) => v.value)).size === s.values.length, {
    message: 'a value is listed twice',
    path: ['values'],
  })

/**
 * The classifier's two prompt templates. Null is the gateway's default; the
 * placeholder rules (`{{signals}}`, exactly one `{{conversation}}`) are the
 * validator's, refused at publish with the field named.
 */
export const classifierPromptSchema = z.object({
  systemPrompt: z.string().max(50_000).nullable(),
  userTemplate: z.string().max(10_000).nullable(),
})

/**
 * An ordered list of models -- a rule's, or the default -- tried in order. The
 * order is only the fallback order: rank is each model's output price, which
 * the gateway writes at publish. A model listed twice is refused by the
 * validator too; caught here so a typo fails where it was typed.
 */
function modelList(empty: string) {
  return z
    .array(modelName)
    .min(1, empty)
    .refine((models) => new Set(models).size === models.length, 'a list names each model once')
}

export const classifierSchema = z.object({
  kind: z.enum(['llm', 'decision']).default('llm'),
  model: z.string().trim().max(200).nullable().default(null),
  timeoutMs: z.number().int().min(100).max(60_000).default(1_200),
  recheckEvery: z.number().int().min(1).max(50).nullable().default(null),
  recheckMax: z.number().int().min(1).max(10).nullable().default(null),
})

export const reorderSchema = z
  .object({
    ids: z.array(z.string().trim().min(1).max(64)).min(1, 'at least one id is required').max(200),
  })
  .refine((r) => new Set(r.ids).size === r.ids.length, {
    message: 'each id must appear at most once',
    path: ['ids'],
  })

export const routingSchema = z.object({
  modelId: identifier,
  /** `routing.default`: where everything goes that nothing else decides. */
  defaultModels: modelList('the default needs a model: it is where everything nothing else decides goes'),
  horizonCalls: z.number().int().positive().max(1_000).default(3),
  outputTokensPerCall: z.number().int().positive().max(1_000_000).default(350),
  switchThresholdUsd: z.number().min(0).default(0),
  healthCooldownMs: z
    .number()
    .int()
    .min(1_000)
    .max(24 * 60 * 60 * 1000)
    .default(60_000),
  /** Optional legacy fields; omitted when editing routing settings independently of the classifier. */
  classifierKind: z.enum(['llm', 'decision']).optional(),
  classifierModel: z.string().trim().max(200).nullable().optional(),
  classifierTimeoutMs: z.number().int().min(100).max(60_000).optional(),
  /** Null leaves it to the gateway's compiler. See migration 012. */
  useSubscriptionModelsFirst: z.boolean().nullable().default(null),
  /** Null is the gateway's own number (2, and 3). See migration 013. */
  classifierRecheckEvery: z.number().int().min(1).max(50).nullable().optional(),
  classifierRecheckMax: z.number().int().min(1).max(10).nullable().optional(),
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
  source: z
    .string()
    .min(1, 'paste a configuration document')
    .max(1024 * 1024),
  /** Parse, plan, write, validate and roll back -- answering with what it
   * would have produced. The preview the screen shows before applying. */
  dryRun: z.boolean().default(false),
})

export const publishSchema = z.object({
  label: z.string().trim().max(120).nullable().default(null),
})

export type ProviderInput = z.infer<ReturnType<typeof providerSchema>>
export type RuleInput = z.infer<ReturnType<typeof ruleSchema>>
export type SignalInput = z.infer<typeof signalSchema>
export type ClassifierInput = z.infer<typeof classifierSchema>
export type ClassifierPromptInput = z.infer<typeof classifierPromptSchema>
export type ReorderInput = z.infer<typeof reorderSchema>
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
 * `WrongCredentialKind` at publish -- see `docs/internal/control-plane.md`.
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
  return (
    z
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
        message: allowed ? `a ${transport} provider expects ${allowed.expected}` : 'this transport takes no credential',
        path: ['kind'],
      })
      .transform((c) => (c.kind === 'aws' ? { ...c, sessionToken: c.sessionToken || null } : c))
  )
}

export type CredentialBody = z.infer<ReturnType<typeof credentialSchema>>
