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
import { replaceSignals, templateSignals, writeRuleMatches, type SignalInputRow } from './config-signals'
import { readTemplate } from './config-routing'
import type { DB } from './db'
import { newConfigId } from './ids'

export interface ImportedProviderRow {
  providerKey: string
  providerType: string
  /** The type's transport. Not stored; decides which credential kinds fit. */
  transport: string
  /** The type forwards the caller's credential, so holding none is ordinary. */
  forwardsClientCredential: boolean
  region: string | null
  endpoint: string | null
  /** Catalog ids, in the order enabled. */
  models: string[]
  /** Catalog id -> this account's name for it, where the document gave one. */
  upstreamIds: Record<string, string>
}

export interface ImportedAliasRows {
  aliasId: string
  context1m: boolean
  options: Array<{ model: string }>
}

export interface ImportedRoutingRows {
  modelId: string
  defaultTier: string
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  classifierKind: 'llm' | 'decision'
  classifierModel: string | null
  classifierTimeoutMs: number
  classifierSystemPrompt: string | null
  classifierUserTemplate: string | null
  useSubscriptionModelsFirst: boolean | null
  classifierRecheckEvery: number | null
  classifierRecheckMax: number | null
  tiers: Array<{ tierId: string; options: Array<{ model: string }> }>
  rules: Array<{
    tierId: string
    matchHarnessPrompt: string[]
    matches: Array<{ signalName: string; patterns: string[] }>
  }>
  /** Null is the seed, which this writes from the platform template. */
  signals: SignalInputRow[] | null
}

/** What an import did, for the sentence the screen shows afterwards. */
export interface ProviderImportOutcome {
  created: string[]
  updated: string[]
  removed: string[]
  /** Providers whose existing credential was carried across untouched. */
  credentialsKept: string[]
  /** Providers that hold no credential and whose type does not forward the
   * caller's own. The route turns these into a warning. */
  credentialsMissing: string[]
}

/**
 * A provider whose held credential does not fit the type the document gives
 * it.
 *
 * Refused rather than repaired, matching `POST /api/providers/:id`: clearing
 * material somebody pasted is not a fix, and an import that silently discarded
 * an AWS triple because the document said `transport: http` would be doing
 * exactly that.
 */
export class CredentialKindConflict extends Error {
  constructor(
    readonly providerKey: string,
    readonly kind: string,
    readonly transport: string,
  ) {
    super(
      `\`${providerKey}\` holds a ${kind} credential and this document gives it a type on the ` +
        `${transport} transport. Clear the credential first, or leave the type as it was.`,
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
  return transport === 'bedrock' ? kind === 'bedrock_bearer' || kind === 'aws' : kind === 'api_key'
}

async function insertModels(
  db: DB,
  providerId: string,
  models: string[],
  upstreamIds: Record<string, string>,
): Promise<void> {
  for (const [position, modelId] of models.entries()) {
    await db.run(
      `INSERT INTO org_provider_models (id, provider_id, model_id, upstream_id, position)
       VALUES ($1,$2,$3,$4,$5)`,
      [newConfigId('mdl'), providerId, modelId, upstreamIds[modelId] ?? null, position],
    )
  }
}

/**
 * Make the organization's providers be exactly these, in this order.
 *
 * Models are replaced wholesale per provider rather than matched up: a model
 * row is a catalog id and a position, and nothing another table points at, so
 * matching them would be work in service of preserving nothing.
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
      throw new CredentialKindConflict(provider.providerKey, held.credentialKind, provider.transport)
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
    const columns = [provider.providerType, provider.region, provider.endpoint, position]

    let providerId: string
    if (held) {
      providerId = held.id
      // **The credential columns are not in this statement.** That is the
      // whole of "a re-import keeps your credentials".
      await db.run(
        `UPDATE org_providers
            SET provider_type = $3, region = $4, endpoint = $5, position = $6
          WHERE org_id = $1 AND id = $2`,
        [orgId, providerId, ...columns],
      )
      await db.run(`DELETE FROM org_provider_models WHERE provider_id = $1`, [providerId])
      outcome.updated.push(provider.providerKey)
      if (held.credentialSet) outcome.credentialsKept.push(provider.providerKey)
    } else {
      providerId = newConfigId('prv')
      await db.run(
        `INSERT INTO org_providers (id, org_id, provider_key, provider_type, region, endpoint, position)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [providerId, orgId, provider.providerKey, ...columns],
      )
      outcome.created.push(provider.providerKey)
    }

    if (!held?.credentialSet && !provider.forwardsClientCredential) {
      outcome.credentialsMissing.push(provider.providerKey)
    }
    await insertModels(db, providerId, provider.models, provider.upstreamIds)
  }

  return outcome
}

/**
 * Make the organization's hand-written aliases be exactly these, in this order.
 *
 * Deleted and rewritten: nothing points at an alias row, and a document's
 * `aliases:` section is the whole of what a person wrote.
 */
export async function replaceAliases(db: DB, orgId: string, aliases: ImportedAliasRows[]): Promise<number> {
  await db.run(`DELETE FROM org_aliases WHERE org_id = $1`, [orgId])
  for (const [position, alias] of aliases.entries()) {
    const rowId = newConfigId('als')
    await db.run(`INSERT INTO org_aliases (id, org_id, alias_id, context_1m, position) VALUES ($1,$2,$3,$4,$5)`, [
      rowId,
      orgId,
      alias.aliasId,
      alias.context1m,
      position,
    ])
    for (const [optionPosition, option] of alias.options.entries()) {
      await db.run(`INSERT INTO org_alias_options (id, alias_id, model, position) VALUES ($1,$2,$3,$4)`, [
        newConfigId('alo'),
        rowId,
        option.model,
        optionPosition,
      ])
    }
  }
  return aliases.length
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
        switch_threshold_usd, health_cooldown_ms, classifier_model, classifier_timeout_ms,
        classifier_system_prompt, classifier_user_template, classifier_kind,
        use_subscription_models_first, classifier_recheck_every, classifier_recheck_max)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (org_id) DO UPDATE SET
       model_id = EXCLUDED.model_id,
       default_tier = EXCLUDED.default_tier,
       horizon_calls = EXCLUDED.horizon_calls,
       output_tokens_per_call = EXCLUDED.output_tokens_per_call,
       switch_threshold_usd = EXCLUDED.switch_threshold_usd,
       health_cooldown_ms = EXCLUDED.health_cooldown_ms,
       classifier_model = EXCLUDED.classifier_model,
       classifier_timeout_ms = EXCLUDED.classifier_timeout_ms,
       classifier_system_prompt = EXCLUDED.classifier_system_prompt,
       classifier_user_template = EXCLUDED.classifier_user_template,
       classifier_kind = EXCLUDED.classifier_kind,
       use_subscription_models_first = EXCLUDED.use_subscription_models_first,
       classifier_recheck_every = EXCLUDED.classifier_recheck_every,
       classifier_recheck_max = EXCLUDED.classifier_recheck_max`,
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
      routing.classifierSystemPrompt,
      routing.classifierUserTemplate,
      routing.classifierKind,
      routing.useSubscriptionModelsFirst,
      routing.classifierRecheckEvery,
      routing.classifierRecheckMax,
    ],
  )

  // Rules first: they reference `org_tiers (org_id, tier_id)` under
  // `on delete restrict`, so the other order is refused by the database.
  // Options need no delete of their own -- they cascade from their tier.
  await db.run(`DELETE FROM org_routing_rules WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_tiers WHERE org_id = $1`, [orgId])
  // Signals after the rules that read them (`on delete restrict`), and before
  // the rules that will. A document with no `signals:` means the seed, which
  // the template carries -- so an import never leaves an organization with a
  // stale list from before.
  const template = await readTemplate(db)
  await replaceSignals(db, orgId, routing.signals ?? templateSignals(template?.document ?? {}))

  for (const [position, tier] of routing.tiers.entries()) {
    const tierRowId = newConfigId('tier')
    await db.run(`INSERT INTO org_tiers (id, org_id, tier_id, position) VALUES ($1,$2,$3,$4)`, [
      tierRowId,
      orgId,
      tier.tierId,
      position,
    ])
    for (const [optionPosition, option] of tier.options.entries()) {
      await db.run(`INSERT INTO org_tier_options (id, tier_id, model, position) VALUES ($1,$2,$3,$4)`, [
        newConfigId('opt'),
        tierRowId,
        option.model,
        optionPosition,
      ])
    }
  }

  for (const [position, rule] of routing.rules.entries()) {
    const ruleRowId = newConfigId('rule')
    await db.run(
      `INSERT INTO org_routing_rules (id, org_id, tier_id, match_harness_prompt, position)
       VALUES ($1,$2,$3,$4,$5)`,
      [ruleRowId, orgId, rule.tierId, rule.matchHarnessPrompt, position],
    )
    await writeRuleMatches(db, orgId, ruleRowId, rule.matches)
  }

  return { tiers: routing.tiers.length, rules: routing.rules.length }
}
