/**
 * The normalized configuration rows: reads for the compiler, CRUD for the UI.
 *
 * **`readConfigRows` selects the sealed credential**, because `compile` needs
 * it to produce a publishable document. It is therefore the one read in this
 * file whose result must not be answered with directly: every route that serves
 * a provider passes it through `publicProvider` first. See `packages/config`'s
 * `public.ts`, and `credentials.ts` beside this file for the writes.
 *
 * Every function takes an `orgId` and filters on it, including the ones that
 * reach a child table -- `deleteProviderModel` joins back through
 * `org_providers` rather than trusting the model id alone. A child row's id is
 * as unguessable as its parent's, so this is not the difference between safe
 * and unsafe; it is the difference between a rule that holds by construction
 * and one that holds because every call site remembered.
 */
import type { ConfigRows, ModelRow, ProviderRow, RoutingRow, RuleRow, TierRow } from '@tuneloop/cp-config'
import type { DB, PgHandle } from './db'
import { newConfigId } from './ids'

// ---- reads -------------------------------------------------------------

const PROVIDER_COLUMNS = `id, provider_key AS "providerKey", wire, transport,
                          base_url AS "baseUrl", region, credential,
                          credential_key_version AS "credentialKeyVersion",
                          credential_set_at AS "credentialSetAt",
                          credential_set_by AS "credentialSetBy",
                          allow_client_credential AS "allowClientCredential",
                          strip_path_prefix AS "stripPathPrefix", optional, billing,
                          price_list AS "priceList", position`

const MODEL_COLUMNS = `id, provider_id AS "providerId", model_id AS "modelId",
                       upstream_id AS "upstreamId", context_1m AS "context1m",
                       supports_effort AS "supportsEffort",
                       supports_adaptive_thinking AS "supportsAdaptiveThinking",
                       supports_native_structured_output AS "supportsNativeStructuredOutput",
                       supports_mid_conversation_system AS "supportsMidConversationSystem",
                       reasoning_effort_levels AS "reasoningEffortLevels",
                       max_input_tokens AS "maxInputTokens", position`

/**
 * Everything one organization's snapshot is compiled from, in four queries.
 *
 * Not one join: a provider with eight models and a tier with two options would
 * multiply into a grid that has to be de-duplicated in TypeScript, and the
 * de-duplication is where an ordering gets lost. Four ordered reads and a
 * group-by on the client is less code and cannot reorder anything.
 */
export async function readConfigRows(db: DB, orgId: string): Promise<ConfigRows> {
  const providers = await db.all<ProviderRow>(
    `SELECT ${PROVIDER_COLUMNS} FROM org_providers WHERE org_id = $1 ORDER BY position, provider_key`,
    [orgId],
  )
  const models = await db.all<ModelRow & { providerId: string }>(
    `SELECT ${MODEL_COLUMNS} FROM org_provider_models
      WHERE provider_id IN (SELECT id FROM org_providers WHERE org_id = $1)
      ORDER BY position, model_id`,
    [orgId],
  )
  const byProvider = new Map<string, ModelRow[]>()
  for (const model of models) {
    const list = byProvider.get(model.providerId) ?? []
    list.push(model)
    byProvider.set(model.providerId, list)
  }

  const routing = await readRouting(db, orgId)
  const tiers = await readTiers(db, orgId)
  const rules = await db.all<RuleRow>(
    `SELECT id, tier_id AS "tierId", match_task_type AS "matchTaskType",
            match_harness_prompt AS "matchHarnessPrompt", match_complexity AS "matchComplexity",
            position
       FROM org_routing_rules WHERE org_id = $1 ORDER BY position, id`,
    [orgId],
  )

  return {
    providers: providers.map((p) => ({ ...p, models: byProvider.get(p.id) ?? [] })),
    routing,
    tiers,
    rules,
  }
}

export async function readRouting(db: DB, orgId: string): Promise<RoutingRow | null> {
  const row = await db.get<RoutingRow>(
    `SELECT model_id AS "modelId", default_tier AS "defaultTier",
            horizon_calls AS "horizonCalls", output_tokens_per_call AS "outputTokensPerCall",
            switch_threshold_usd AS "switchThresholdUsd", health_cooldown_ms AS "healthCooldownMs",
            classifier_model AS "classifierModel", classifier_timeout_ms AS "classifierTimeoutMs"
       FROM org_routing WHERE org_id = $1`,
    [orgId],
  )
  return row ?? null
}

export async function readTiers(db: DB, orgId: string): Promise<TierRow[]> {
  const tiers = await db.all<TierRow>(
    `SELECT id, tier_id AS "tierId", position FROM org_tiers WHERE org_id = $1 ORDER BY position, tier_id`,
    [orgId],
  )
  if (tiers.length === 0) return []
  const options = await db.all<{ tierId: string; model: string; position: number }>(
    `SELECT tier_id AS "tierId", model, position FROM org_tier_options
      WHERE tier_id = ANY($1::text[]) ORDER BY position, model`,
    [tiers.map((t) => t.id)],
  )
  const byTier = new Map<string, Array<{ model: string; position: number }>>()
  for (const option of options) {
    const list = byTier.get(option.tierId) ?? []
    list.push({ model: option.model, position: option.position })
    byTier.set(option.tierId, list)
  }
  return tiers.map((t) => ({ ...t, options: byTier.get(t.id) ?? [] }))
}

export async function listProviders(db: DB, orgId: string): Promise<ProviderRow[]> {
  const rows = await readConfigRows(db, orgId)
  return rows.providers
}

// ---- providers ---------------------------------------------------------

/** Where a new row goes: after everything already there. */
async function nextPosition(db: DB, table: string, column: string, value: string): Promise<number> {
  const row = await db.get<{ next: number }>(
    `SELECT COALESCE(MAX(position) + 1, 0)::int AS next FROM ${table} WHERE ${column} = $1`,
    [value],
  )
  return row?.next ?? 0
}

export interface ProviderInputRow {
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
}

export async function createProvider(db: DB, orgId: string, input: ProviderInputRow): Promise<string> {
  const id = newConfigId('prv')
  const position = await nextPosition(db, 'org_providers', 'org_id', orgId)
  await db.run(
    `INSERT INTO org_providers
       (id, org_id, provider_key, wire, transport, base_url, region, allow_client_credential,
        strip_path_prefix, optional, billing, price_list, position)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      orgId,
      input.providerKey,
      input.wire,
      input.transport,
      input.baseUrl,
      input.region,
      input.allowClientCredential,
      input.stripPathPrefix,
      input.optional,
      input.billing,
      input.priceList,
      position,
    ],
  )
  return id
}

export async function updateProvider(
  db: DB,
  orgId: string,
  providerId: string,
  input: ProviderInputRow,
): Promise<boolean> {
  const n = await db.run(
    `UPDATE org_providers
        SET provider_key = $3, wire = $4, transport = $5, base_url = $6, region = $7,
            allow_client_credential = $8, strip_path_prefix = $9, optional = $10,
            billing = $11, price_list = $12
      WHERE org_id = $1 AND id = $2`,
    [
      orgId,
      providerId,
      input.providerKey,
      input.wire,
      input.transport,
      input.baseUrl,
      input.region,
      input.allowClientCredential,
      input.stripPathPrefix,
      input.optional,
      input.billing,
      input.priceList,
    ],
  )
  return n > 0
}

export async function deleteProvider(db: DB, orgId: string, providerId: string): Promise<boolean> {
  return (await db.run(`DELETE FROM org_providers WHERE org_id = $1 AND id = $2`, [orgId, providerId])) > 0
}

// ---- models ------------------------------------------------------------

export interface ModelInputRow {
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

/** Whether this provider belongs to this org. Every model write goes through
 * it, so a model id alone never reaches a table. */
async function ownsProvider(db: DB, orgId: string, providerId: string): Promise<boolean> {
  const row = await db.get(`SELECT 1 FROM org_providers WHERE org_id = $1 AND id = $2`, [orgId, providerId])
  return row !== undefined
}

export async function createModel(
  db: DB,
  orgId: string,
  providerId: string,
  input: ModelInputRow,
): Promise<string | null> {
  if (!(await ownsProvider(db, orgId, providerId))) return null
  const id = newConfigId('mdl')
  const position = await nextPosition(db, 'org_provider_models', 'provider_id', providerId)
  await db.run(
    `INSERT INTO org_provider_models
       (id, provider_id, model_id, upstream_id, context_1m, supports_effort,
        supports_adaptive_thinking, supports_native_structured_output,
        supports_mid_conversation_system, reasoning_effort_levels, max_input_tokens, position)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      id,
      providerId,
      input.modelId,
      input.upstreamId,
      input.context1m,
      input.supportsEffort,
      input.supportsAdaptiveThinking,
      input.supportsNativeStructuredOutput,
      input.supportsMidConversationSystem,
      input.reasoningEffortLevels,
      input.maxInputTokens,
      position,
    ],
  )
  return id
}

export async function updateModel(
  db: DB,
  orgId: string,
  modelId: string,
  input: ModelInputRow,
): Promise<boolean> {
  const n = await db.run(
    `UPDATE org_provider_models
        SET model_id = $3, upstream_id = $4, context_1m = $5, supports_effort = $6,
            supports_adaptive_thinking = $7, supports_native_structured_output = $8,
            supports_mid_conversation_system = $9, reasoning_effort_levels = $10,
            max_input_tokens = $11
      WHERE id = $2
        AND provider_id IN (SELECT id FROM org_providers WHERE org_id = $1)`,
    [
      orgId,
      modelId,
      input.modelId,
      input.upstreamId,
      input.context1m,
      input.supportsEffort,
      input.supportsAdaptiveThinking,
      input.supportsNativeStructuredOutput,
      input.supportsMidConversationSystem,
      input.reasoningEffortLevels,
      input.maxInputTokens,
    ],
  )
  return n > 0
}

export async function deleteModel(db: DB, orgId: string, modelId: string): Promise<boolean> {
  const n = await db.run(
    `DELETE FROM org_provider_models
      WHERE id = $2 AND provider_id IN (SELECT id FROM org_providers WHERE org_id = $1)`,
    [orgId, modelId],
  )
  return n > 0
}
