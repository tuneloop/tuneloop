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
import { readRuleMatches, readSignals } from './config-signals'
import {
  DEFAULT_CLASSIFIER,
  type AddedModelInput,
  type AliasRow,
  type BareAliasFallback,
  type ClassifierRow,
  type ConfigRows,
  type ListModelRow,
  type ModelRow,
  type ProviderRow,
  type Rates,
  type Wire,
  type RoutingRow,
  type RuleRow,
} from '@tuneloop/cp-config'
import type { DB, PgHandle } from './db'
import { newConfigId } from './ids'

// ---- reads -------------------------------------------------------------

const PROVIDER_COLUMNS = `id, provider_key AS "providerKey", provider_type AS "providerType",
                          region, endpoint, credential,
                          credential_key_version AS "credentialKeyVersion",
                          credential_set_at AS "credentialSetAt",
                          credential_set_by AS "credentialSetBy", position,
                          base_url AS "baseUrl", auth_header AS "authHeader", headers, wires, preset`

const MODEL_COLUMNS = `id, provider_id AS "providerId", model_id AS "modelId",
                       upstream_id AS "upstreamId", position, wires, context_1m AS "context1m", body, rates`

/**
 * Everything one organization's snapshot is compiled from, in a handful of
 * ordered queries.
 *
 * Not one join: a provider with eight models and a rule with two models would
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

  const classifier = await readClassifier(db, orgId)
  const routing = await readRouting(db, orgId, classifier)
  const rules = await readRules(db, orgId)

  return {
    providers: providers.map((p) => ({
      ...p,
      models: (byProvider.get(p.id) ?? []).map(
        ({ id, modelId, upstreamId, position, wires, context1m, body, rates }) => ({
          id,
          modelId,
          upstreamId,
          position,
          wires,
          context1m,
          body,
          rates,
        }),
      ),
    })),
    aliases: await readAliases(db, orgId),
    bareAliasFallback: await readBareAliasFallback(db, orgId),
    classifier,
    routing,
    defaultModels: await readDefaultModels(db, orgId),
    rules,
    signals: await readSignals(db, orgId),
  }
}

export async function readClassifier(db: DB, orgId: string): Promise<ClassifierRow | null> {
  const row = await db.get<ClassifierRow>(
    `SELECT kind,
            model,
            timeout_ms AS "timeoutMs",
            system_prompt AS "systemPrompt",
            user_template AS "userTemplate",
            recheck_every AS "recheckEvery",
            recheck_max AS "recheckMax"
       FROM org_classifier WHERE org_id = $1`,
    [orgId],
  )
  return row ?? null
}

export async function readRouting(
  db: DB,
  orgId: string,
  classifier?: ClassifierRow | null,
): Promise<RoutingRow | null> {
  const row = await db.get<
    Pick<
      RoutingRow,
      | 'modelId'
      | 'horizonCalls'
      | 'outputTokensPerCall'
      | 'switchThresholdUsd'
      | 'healthCooldownMs'
      | 'useSubscriptionModelsFirst'
    >
  >(
    `SELECT model_id AS "modelId",
            horizon_calls AS "horizonCalls", output_tokens_per_call AS "outputTokensPerCall",
            switch_threshold_usd AS "switchThresholdUsd", health_cooldown_ms AS "healthCooldownMs",
            use_subscription_models_first AS "useSubscriptionModelsFirst"
       FROM org_routing WHERE org_id = $1`,
    [orgId],
  )
  if (!row) return null
  const cls = (classifier === undefined ? await readClassifier(db, orgId) : classifier) ?? DEFAULT_CLASSIFIER
  return {
    ...row,
    classifierKind: cls.kind,
    classifierModel: cls.model,
    classifierTimeoutMs: cls.timeoutMs,
    classifierSystemPrompt: cls.systemPrompt,
    classifierUserTemplate: cls.userTemplate,
    classifierRecheckEvery: cls.recheckEvery,
    classifierRecheckMax: cls.recheckMax,
  }
}

/** `routing.default`, in fallback order. Empty when routing is off. */
export async function readDefaultModels(db: DB, orgId: string): Promise<ListModelRow[]> {
  return db.all<ListModelRow>(`SELECT model, position FROM org_default_models WHERE org_id = $1 ORDER BY position`, [
    orgId,
  ])
}

/** Every rule, with its models in fallback order and what it matches on. */
export async function readRules(db: DB, orgId: string): Promise<RuleRow[]> {
  const rules = await db.all<Omit<RuleRow, 'matches' | 'models'>>(
    `SELECT id, match_harness_prompt AS "matchHarnessPrompt", position
       FROM org_routing_rules WHERE org_id = $1 ORDER BY position, id`,
    [orgId],
  )
  if (rules.length === 0) return []
  const models = await db.all<{ ruleId: string; model: string; position: number }>(
    `SELECT rule_id AS "ruleId", model, position FROM org_rule_models
      WHERE rule_id = ANY($1::text[]) ORDER BY position`,
    [rules.map((r) => r.id)],
  )
  const byRule = new Map<string, ListModelRow[]>()
  for (const { ruleId, model, position } of models) {
    const list = byRule.get(ruleId) ?? []
    list.push({ model, position })
    byRule.set(ruleId, list)
  }
  const matches = await readRuleMatches(db, orgId)
  return rules.map((rule) => ({ ...rule, models: byRule.get(rule.id) ?? [], matches: matches.get(rule.id) ?? [] }))
}

export async function readAliases(db: DB, orgId: string): Promise<AliasRow[]> {
  const aliases = await db.all<Omit<AliasRow, 'options'>>(
    `SELECT id, alias_id AS "aliasId", context_1m AS "context1m", position
       FROM org_aliases WHERE org_id = $1 ORDER BY position, alias_id`,
    [orgId],
  )
  if (aliases.length === 0) return []
  const options = await db.all<{ aliasRowId: string; model: string; position: number }>(
    `SELECT alias_id AS "aliasRowId", model, position FROM org_alias_options
      WHERE alias_id = ANY($1::text[]) ORDER BY position, model`,
    [aliases.map((a) => a.id)],
  )
  return aliases.map((alias) => ({
    ...alias,
    options: options.filter((o) => o.aliasRowId === alias.id).map(({ model, position }) => ({ model, position })),
  }))
}

/** `none` for an organization that never chose, which is the compiler's default. */
export async function readBareAliasFallback(db: DB, orgId: string): Promise<BareAliasFallback> {
  const row = await db.get<{ fallback: BareAliasFallback }>(
    `SELECT bare_alias_fallback AS fallback FROM org_alias_settings WHERE org_id = $1`,
    [orgId],
  )
  return row?.fallback ?? 'none'
}

export async function setBareAliasFallback(db: DB, orgId: string, fallback: BareAliasFallback): Promise<void> {
  await db.run(
    `INSERT INTO org_alias_settings (org_id, bare_alias_fallback) VALUES ($1, $2)
     ON CONFLICT (org_id) DO UPDATE SET bare_alias_fallback = EXCLUDED.bare_alias_fallback`,
    [orgId, fallback],
  )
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
  providerType: string
  region: string | null
  endpoint: string | null
  /** Catalog ids, in the order enabled; a custom provider's own ids. */
  models: string[]
  /** Model id -> this account's name for it, where the type allows one. */
  upstreamIds: Record<string, string>
  /** User-added models with pricing on a built-in catalog provider. */
  addedModels?: AddedModelInput[]
  /** Old added model id -> built-in catalog id to rewrite draft references when switching to built-in. */
  renamedModels?: Record<string, string>
  /** A custom provider's alone (docs/internal/custom-providers.md). */
  custom: CustomProviderInput | null
}

/** What a custom provider's author writes, besides its models' ids and names. */
export interface CustomProviderInput {
  baseUrl: string
  authHeader: string | null
  headers: Record<string, string>
  wires: Wire[]
  preset: string | null
  /** Model id -> what is written on it. A model absent here writes nothing. */
  models: Record<string, CustomModelInput>
}

export interface CustomModelInput {
  wires: Wire[] | null
  context1m: boolean
  body: Record<string, unknown> | null
  rates: Rates | null
}

/**
 * Replace a provider's enabled models with this list, in this order.
 *
 * Wholesale rather than matched up: a model row is a catalog id, an optional
 * name for it and a position, and nothing points at one, so there is nothing
 * to preserve.
 */
export async function writeModels(
  db: DB,
  providerId: string,
  models: string[],
  upstreamIds: Record<string, string> = {},
  custom: Record<string, CustomModelInput> = {},
): Promise<void> {
  await db.run(`DELETE FROM org_provider_models WHERE provider_id = $1`, [providerId])
  for (const [position, modelId] of models.entries()) {
    const own = custom[modelId]
    await db.run(
      `INSERT INTO org_provider_models
         (id, provider_id, model_id, upstream_id, position, wires, context_1m, body, rates)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        newConfigId('mdl'),
        providerId,
        modelId,
        upstreamIds[modelId] ?? null,
        position,
        own?.wires ?? null,
        own?.context1m ?? false,
        own?.body ? JSON.stringify(own.body) : null,
        own?.rates ? JSON.stringify(own.rates) : null,
      ],
    )
  }
}

/** The custom columns as one row writes them: null on a catalog provider. */
function customColumns(input: ProviderInputRow): unknown[] {
  const c = input.custom
  return [
    c?.baseUrl ?? null,
    c?.authHeader ?? null,
    c && Object.keys(c.headers).length > 0 ? JSON.stringify(c.headers) : null,
    c?.wires ?? null,
    c?.preset ?? null,
  ]
}

function mergeModelsForWrite(input: ProviderInputRow): {
  models: string[]
  upstreamIds: Record<string, string>
  customModels: Record<string, CustomModelInput>
} {
  if (input.custom) {
    return {
      models: input.models,
      upstreamIds: input.upstreamIds,
      customModels: input.custom.models,
    }
  }
  const models = [...input.models]
  const upstreamIds = { ...input.upstreamIds }
  const customModels: Record<string, CustomModelInput> = {}
  for (const added of input.addedModels ?? []) {
    models.push(added.id)
    if (added.upstreamId) upstreamIds[added.id] = added.upstreamId
    customModels[added.id] = {
      wires: added.wire ? [added.wire] : null,
      context1m: added.context1m,
      body: null,
      rates: added.rates,
    }
  }
  return { models, upstreamIds, customModels }
}

async function rewriteModelReferences(
  tx: DB,
  orgId: string,
  oldProviderKey: string,
  newProviderKey: string,
  renamedModels: Record<string, string>,
): Promise<void> {
  for (const [oldId, newId] of Object.entries(renamedModels)) {
    const fromRef = `${oldProviderKey}/${oldId}`
    const toRef = `${newProviderKey}/${newId}`
    if (fromRef === toRef) continue
    await tx.run(
      `DELETE FROM org_default_models
        WHERE org_id = $1 AND model = $2
          AND EXISTS (SELECT 1 FROM org_default_models WHERE org_id = $1 AND model = $3)`,
      [orgId, fromRef, toRef],
    )
    await tx.run(`UPDATE org_default_models SET model = $3 WHERE org_id = $1 AND model = $2`, [orgId, fromRef, toRef])

    await tx.run(
      `DELETE FROM org_rule_models m
        USING org_routing_rules r
        WHERE m.rule_id = r.id AND r.org_id = $1 AND m.model = $2
          AND EXISTS (SELECT 1 FROM org_rule_models x WHERE x.rule_id = m.rule_id AND x.model = $3)`,
      [orgId, fromRef, toRef],
    )
    await tx.run(
      `UPDATE org_rule_models m
          SET model = $3
         FROM org_routing_rules r
        WHERE m.rule_id = r.id AND r.org_id = $1 AND m.model = $2`,
      [orgId, fromRef, toRef],
    )

    await tx.run(
      `DELETE FROM org_alias_options o
        USING org_aliases a
        WHERE o.alias_id = a.id AND a.org_id = $1 AND o.model = $2
          AND EXISTS (SELECT 1 FROM org_alias_options x WHERE x.alias_id = o.alias_id AND x.model = $3)`,
      [orgId, fromRef, toRef],
    )
    await tx.run(
      `UPDATE org_alias_options o
          SET model = $3
         FROM org_aliases a
        WHERE o.alias_id = a.id AND a.org_id = $1 AND o.model = $2`,
      [orgId, fromRef, toRef],
    )

    await tx.run(`UPDATE org_classifier SET model = $3 WHERE org_id = $1 AND model = $2`, [orgId, fromRef, toRef])
  }
}

export async function createProvider(db: DB, orgId: string, input: ProviderInputRow): Promise<string> {
  const id = newConfigId('prv')
  const merged = mergeModelsForWrite(input)
  await db.tx(async (tx) => {
    const position = await nextPosition(tx, 'org_providers', 'org_id', orgId)
    await tx.run(
      `INSERT INTO org_providers
         (id, org_id, provider_key, provider_type, region, endpoint, position,
          base_url, auth_header, headers, wires, preset)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        id,
        orgId,
        input.providerKey,
        input.providerType,
        input.region,
        input.endpoint,
        position,
        ...customColumns(input),
      ],
    )
    await writeModels(tx, id, merged.models, merged.upstreamIds, merged.customModels)
  })
  return id
}

/**
 * Change a provider: its name, type, region, endpoint or enabled models.
 *
 * The credential columns are not in this statement. The route refuses a type
 * change that would leave a held credential of the wrong kind, before this.
 */
export async function updateProvider(
  db: DB,
  orgId: string,
  providerId: string,
  input: ProviderInputRow,
): Promise<boolean> {
  const merged = mergeModelsForWrite(input)
  return db.tx(async (tx) => {
    const prior = await tx.get<{ providerKey: string }>(
      `SELECT provider_key AS "providerKey" FROM org_providers WHERE org_id = $1 AND id = $2`,
      [orgId, providerId],
    )
    if (!prior) return false
    await tx.run(
      `UPDATE org_providers SET provider_key = $3, provider_type = $4, region = $5, endpoint = $6,
              base_url = $7, auth_header = $8, headers = $9, wires = $10, preset = $11
        WHERE org_id = $1 AND id = $2`,
      [orgId, providerId, input.providerKey, input.providerType, input.region, input.endpoint, ...customColumns(input)],
    )
    await writeModels(tx, providerId, merged.models, merged.upstreamIds, merged.customModels)
    if (input.renamedModels && Object.keys(input.renamedModels).length > 0) {
      await rewriteModelReferences(tx, orgId, prior.providerKey, input.providerKey, input.renamedModels)
    }
    return true
  })
}

export async function deleteProvider(db: DB, orgId: string, providerId: string): Promise<boolean> {
  return (await db.run(`DELETE FROM org_providers WHERE org_id = $1 AND id = $2`, [orgId, providerId])) > 0
}

/**
 * Reorder an organization's providers (`org_providers.position`).
 * Returns false if `ids` does not match the organization's exact provider set.
 */
export async function reorderProviders(db: PgHandle, orgId: string, ids: string[]): Promise<boolean> {
  return db.tx(async (tx) => {
    const existing = await tx.all<{ id: string }>(`SELECT id FROM org_providers WHERE org_id = $1`, [orgId])
    if (existing.length !== ids.length) return false
    const held = new Set(existing.map((r) => r.id))
    if (ids.some((id) => !held.has(id))) return false
    for (const [position, id] of ids.entries()) {
      await tx.run(`UPDATE org_providers SET position = $3 WHERE org_id = $1 AND id = $2`, [orgId, id, position])
    }
    return true
  })
}
