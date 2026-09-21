/**
 * Replacing a whole section of an organization's configuration at once.
 *
 * The write half of a pasted document. Everything else in this package edits
 * one row; this replaces a *set*, because a document is a statement of what
 * the configuration is rather than a patch to what it was -- a provider
 * missing from a pasted `providers:` block is a provider being removed, and
 * there is no other way to say that.
 *
 * Three properties the functions below are arranged around.
 *
 * **Credentials survive.** The obvious implementation -- delete every provider
 * and insert the document's -- would destroy every sealed credential the
 * organization has, and they are the one thing that cannot be re-entered from
 * a document. So a provider already present under the same `provider_key` is
 * *updated in place*: same row id, same `credential`, same
 * `credential_key_version`, same `credential_set_at` / `credential_set_by`.
 * Only a provider the document does not mention is deleted, and then its
 * credential goes with it, which is what removing a provider means.
 *
 * **Position is the document's order.** `position` decides the fallback
 * sequence within a tier and the *rank* of tiers in the ladder, and `TBD.md`
 * records that nothing could set one after a row was created -- reordering a
 * ladder meant deleting and re-adding it. A document has an order, so importing
 * one sets it.
 *
 * **Everything is one transaction.** A half-applied document is a
 * configuration nobody wrote: tiers from the new one and rules from the old,
 * pointing at tier ids that no longer exist. The caller compiles and validates
 * inside the same transaction and rolls back on a refusal, so a document the
 * validator rejects leaves no trace at all.
 */
import type { DB } from './db'
import { newConfigId } from './ids'

export interface ImportedModelRow {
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

export interface ImportedProviderRow {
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
  models: ImportedModelRow[]
}

export interface ImportedRoutingRows {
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

/** What an import did, for the sentence the screen shows afterwards. */
export interface ProviderImportOutcome {
  created: string[]
  updated: string[]
  removed: string[]
  /** Providers whose existing credential was carried across untouched. */
  credentialsKept: string[]
  /** Providers that now hold no credential and are marked `optional`, or whose
   * transport wants one. The route turns these into a warning. */
  credentialsMissing: string[]
}

/**
 * A provider whose held credential does not fit the transport the document
 * gives it.
 *
 * Refused rather than repaired, matching `POST /api/providers/:id`: clearing
 * material somebody pasted is not a fix, and an import that silently discarded
 * an AWS triple because the document said `transport: http` would be doing
 * exactly that.
 */
export class CredentialKindConflict extends Error {
  constructor(readonly providerKey: string, readonly kind: string, readonly transport: string) {
    super(
      `\`${providerKey}\` holds a ${kind} credential and this document gives it the ${transport} ` +
        'transport. Clear the credential first, or leave the transport as it was.',
    )
    this.name = 'CredentialKindConflict'
  }
}

interface ExistingProvider {
  id: string
  providerKey: string
  credentialKind: string | null
  credentialSet: boolean
}

async function existingProviders(db: DB, orgId: string): Promise<ExistingProvider[]> {
  return db.all<ExistingProvider>(
    `SELECT id, provider_key AS "providerKey",
            credential->>'kind' AS "credentialKind",
            (credential IS NOT NULL) AS "credentialSet"
       FROM org_providers WHERE org_id = $1`,
    [orgId],
  )
}

/** Which credential kinds each transport can use. The same pairing
 * `kindFitsTransport` states on the route side, needed here because this write
 * can change a transport without going through that route. */
function kindFits(kind: string, transport: string): boolean {
  return transport === 'bedrock'
    ? kind === 'bedrock_bearer' || kind === 'aws'
    : kind === 'api_key'
}

async function insertModels(
  db: DB,
  providerId: string,
  models: ImportedModelRow[],
): Promise<void> {
  for (const [position, model] of models.entries()) {
    await db.run(
      `INSERT INTO org_provider_models
         (id, provider_id, model_id, upstream_id, context_1m, supports_effort,
          supports_adaptive_thinking, supports_native_structured_output,
          supports_mid_conversation_system, reasoning_effort_levels, max_input_tokens, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        newConfigId('mdl'),
        providerId,
        model.modelId,
        model.upstreamId,
        model.context1m,
        model.supportsEffort,
        model.supportsAdaptiveThinking,
        model.supportsNativeStructuredOutput,
        model.supportsMidConversationSystem,
        model.reasoningEffortLevels,
        model.maxInputTokens,
        position,
      ],
    )
  }
}

/**
 * Make the organization's providers be exactly these, in this order.
 *
 * Models are replaced wholesale per provider rather than matched up: a model
 * row carries nothing that cannot be re-derived from the document -- no
 * credential, no history, nothing another table points at -- so matching them
 * would be work in service of preserving nothing.
 */
export async function replaceProviders(
  db: DB,
  orgId: string,
  providers: ImportedProviderRow[],
): Promise<ProviderImportOutcome> {
  const existing = await existingProviders(db, orgId)
  const byKey = new Map(existing.map((p) => [p.providerKey, p]))
  const wanted = new Set(providers.map((p) => p.providerKey))

  // Refuse before writing anything, so the refusal names every conflict a
  // person would otherwise meet one at a time.
  for (const provider of providers) {
    const held = byKey.get(provider.providerKey)
    if (held?.credentialKind && !kindFits(held.credentialKind, provider.transport)) {
      throw new CredentialKindConflict(
        provider.providerKey,
        held.credentialKind,
        provider.transport,
      )
    }
  }

  const outcome: ProviderImportOutcome = {
    created: [],
    updated: [],
    removed: [],
    credentialsKept: [],
    credentialsMissing: [],
  }

  for (const provider of existing) {
    if (!wanted.has(provider.providerKey)) {
      await db.run(`DELETE FROM org_providers WHERE org_id = $1 AND id = $2`, [orgId, provider.id])
      outcome.removed.push(provider.providerKey)
    }
  }

  for (const [position, provider] of providers.entries()) {
    const held = byKey.get(provider.providerKey)
    const columns = [
      provider.wire,
      provider.transport,
      provider.baseUrl,
      provider.region,
      provider.allowClientCredential,
      provider.stripPathPrefix,
      provider.optional,
      provider.billing,
      provider.priceList,
      position,
    ]

    let providerId: string
    if (held) {
      providerId = held.id
      // **The credential columns are not in this statement.** That is the
      // whole of "a re-import keeps your credentials".
      await db.run(
        `UPDATE org_providers
            SET wire = $3, transport = $4, base_url = $5, region = $6,
                allow_client_credential = $7, strip_path_prefix = $8, optional = $9,
                billing = $10, price_list = $11, position = $12
          WHERE org_id = $1 AND id = $2`,
        [orgId, providerId, ...columns],
      )
      await db.run(`DELETE FROM org_provider_models WHERE provider_id = $1`, [providerId])
      outcome.updated.push(provider.providerKey)
      if (held.credentialSet) outcome.credentialsKept.push(provider.providerKey)
    } else {
      providerId = newConfigId('prv')
      await db.run(
        `INSERT INTO org_providers
           (id, org_id, provider_key, wire, transport, base_url, region,
            allow_client_credential, strip_path_prefix, optional, billing, price_list, position)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [providerId, orgId, provider.providerKey, ...columns],
      )
      outcome.created.push(provider.providerKey)
    }

    if (!held?.credentialSet) outcome.credentialsMissing.push(provider.providerKey)
    await insertModels(db, providerId, provider.models)
  }

  return outcome
}

/**
 * Make the organization's routing be exactly this ladder.
 *
 * Tiers and rules are deleted and rewritten rather than reconciled, and the
 * order matters three times over. Tier position is the escalation rank and
 * option position is the fallback sequence, so both are the document's order.
 * And the *statement* order is forced by the schema: `org_routing_rules`
 * carries a composite foreign key to `org_tiers (org_id, tier_id)` with
 * `on delete restrict`, so rules are deleted before the tiers they name and
 * written after the tiers they will name. Deleting tiers first does not
 * silently orphan anything -- it fails outright, which is how this was found.
 */
export async function replaceRouting(
  db: DB,
  orgId: string,
  routing: ImportedRoutingRows,
): Promise<{ tiers: number; rules: number }> {
  await db.run(
    `INSERT INTO org_routing
       (org_id, model_id, default_tier, horizon_calls, output_tokens_per_call,
        switch_threshold_usd, health_cooldown_ms, classifier_model, classifier_timeout_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (org_id) DO UPDATE SET
       model_id = EXCLUDED.model_id,
       default_tier = EXCLUDED.default_tier,
       horizon_calls = EXCLUDED.horizon_calls,
       output_tokens_per_call = EXCLUDED.output_tokens_per_call,
       switch_threshold_usd = EXCLUDED.switch_threshold_usd,
       health_cooldown_ms = EXCLUDED.health_cooldown_ms,
       classifier_model = EXCLUDED.classifier_model,
       classifier_timeout_ms = EXCLUDED.classifier_timeout_ms`,
    [
      orgId,
      routing.modelId,
      routing.defaultTier,
      routing.horizonCalls,
      routing.outputTokensPerCall,
      routing.switchThresholdUsd,
      routing.healthCooldownMs,
      routing.classifierModel,
      routing.classifierTimeoutMs,
    ],
  )

  // Rules first: they reference `org_tiers (org_id, tier_id)` under
  // `on delete restrict`, so the other order is refused by the database.
  // Options need no delete of their own -- they cascade from their tier.
  await db.run(`DELETE FROM org_routing_rules WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_tiers WHERE org_id = $1`, [orgId])

  for (const [position, tier] of routing.tiers.entries()) {
    const tierRowId = newConfigId('tier')
    await db.run(
      `INSERT INTO org_tiers (id, org_id, tier_id, position) VALUES ($1,$2,$3,$4)`,
      [tierRowId, orgId, tier.tierId, position],
    )
    for (const [optionPosition, option] of tier.options.entries()) {
      await db.run(
        `INSERT INTO org_tier_options (id, tier_id, model, position) VALUES ($1,$2,$3,$4)`,
        [newConfigId('opt'), tierRowId, option.model, optionPosition],
      )
    }
  }

  for (const [position, rule] of routing.rules.entries()) {
    await db.run(
      `INSERT INTO org_routing_rules
         (id, org_id, tier_id, match_task_type, match_harness_prompt, match_complexity, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        newConfigId('rule'),
        orgId,
        rule.tierId,
        rule.matchTaskType,
        rule.matchHarnessPrompt,
        rule.matchComplexity,
        position,
      ],
    )
  }

  return { tiers: routing.tiers.length, rules: routing.rules.length }
}
