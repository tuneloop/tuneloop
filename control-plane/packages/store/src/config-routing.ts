/**
 * Routing: the ladder, the rules, and the platform template.
 *
 * ## How "tracking the template" works here
 *
 * `docs/control-plane.md` says an organization tracks a platform-managed
 * template until it edits something, at which point it forks its own copy. This
 * implements that as an **eager copy**: enabling routing writes the template's
 * tiers and rules into the organization's own rows straight away, and
 * `routing_source` records where they came from rather than where to read them
 * from.
 *
 * The alternative -- leaving the rows empty and having the compiler fall back
 * to the template -- puts a second data path inside `compile`, which is the one
 * function in this system that must have exactly one job. It would also mean
 * the routing screen shows a ladder that exists nowhere, with a "fork to edit"
 * button in front of every control.
 *
 * What `routing_source` buys instead: an organization still marked `'template'`
 * is one whose rows have not been touched, so the platform can offer it a newer
 * template and it can accept. A `'forked'` organization is not offered one,
 * which is what "stops tracking platform updates" means -- silently re-adopting
 * would re-route a tenant's traffic without anyone asking.
 */
import type { RoutingRow, RuleRow, TierRow } from '@tuneloop/cp-config'
import type { DB, PgHandle } from './db'
import { newConfigId } from './ids'
import { replaceSignals, templateSignals, writeRuleMatches } from './config-signals'

/** The platform's default ladder, as one JSONB document. */
export interface RoutingTemplate {
  version: number
  document: {
    model_id: string
    default_tier: string
    horizon_calls: number
    output_tokens_per_call: number
    switch_threshold_usd: number
    health_cooldown_ms: number
    tiers: Array<{ id: string; options: Array<{ model: string; effort?: string }> }>
    rules: Array<{ match: Record<string, string[]>; tier: string }>
    /** The seed, as `Signals::seed()` spells it. See migration 008. */
    signals?: unknown
  }
}

export async function readTemplate(db: DB): Promise<RoutingTemplate | null> {
  const row = await db.get<RoutingTemplate>(
    `SELECT version, document FROM system_routing_template WHERE id = 1`,
  )
  return row ?? null
}

export interface RoutingInputRow {
  modelId: string
  defaultTier: string
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  classifierKind: 'llm' | 'decision'
  classifierModel: string | null
  classifierTimeoutMs: number
}

/**
 * What each bare model the template names reaches in this organization: the
 * namespaced id of the first provider, by position, with it enabled.
 *
 * The template cannot name a provider -- it is the platform's, and every
 * organization calls its accounts something different -- but a tier must name
 * one, because a tier's options are already a fallback chain and may not nest
 * an alias's. So the names are resolved here, once, when the ladder is copied
 * into the organization's rows. The rule is the compiler's owner rule for a
 * generated alias (`docs/provider-types-and-catalog.md` §4), so a tier lands
 * on the provider the bare name would have reached.
 *
 * A model no provider enables stays bare, and the validator refuses it at
 * publish naming the tier -- which is the sentence that tells a person to add
 * the provider or edit the ladder, rather than a silent substitution.
 */
async function templateModelOwners(db: DB, orgId: string): Promise<Map<string, string>> {
  const rows = await db.all<{ providerKey: string; modelId: string }>(
    `SELECT p.provider_key AS "providerKey", m.model_id AS "modelId"
       FROM org_provider_models m
       JOIN org_providers p ON p.id = m.provider_id
      WHERE p.org_id = $1
      ORDER BY p.position, p.provider_key, m.position`,
    [orgId],
  )
  const owners = new Map<string, string>()
  for (const { providerKey, modelId } of rows) {
    if (!owners.has(modelId)) owners.set(modelId, `${providerKey}/${modelId}`)
  }
  return owners
}

/**
 * Turn routing on for an organization, seeded from the platform template.
 *
 * Idempotent on the `org_routing` row -- calling it twice does not duplicate a
 * ladder -- because the UI's "enable routing" button is one click away from a
 * double submit and the failure would be six tiers where three were meant.
 */
export async function enableRouting(db: PgHandle, orgId: string): Promise<boolean> {
  const template = await readTemplate(db)
  if (!template) throw new Error('no routing template is seeded')
  return db.tx(async (tx) => {
    const existing = await tx.get(`SELECT 1 FROM org_routing WHERE org_id = $1`, [orgId])
    if (existing) return false
    const owners = await templateModelOwners(tx, orgId)

    const d = template.document
    await tx.run(
      `INSERT INTO org_routing
         (org_id, model_id, default_tier, horizon_calls, output_tokens_per_call,
          switch_threshold_usd, health_cooldown_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        orgId,
        d.model_id,
        d.default_tier,
        d.horizon_calls,
        d.output_tokens_per_call,
        d.switch_threshold_usd,
        d.health_cooldown_ms,
      ],
    )
    for (const [index, tier] of d.tiers.entries()) {
      const tierRowId = newConfigId('tier')
      await tx.run(`INSERT INTO org_tiers (id, org_id, tier_id, position) VALUES ($1,$2,$3,$4)`, [
        tierRowId,
        orgId,
        tier.id,
        index,
      ])
      for (const [optionIndex, option] of tier.options.entries()) {
        await tx.run(
          `INSERT INTO org_tier_options (id, tier_id, model, effort, position) VALUES ($1,$2,$3,$4,$5)`,
          [
            newConfigId('opt'),
            tierRowId,
            owners.get(option.model) ?? option.model,
            option.effort ?? null,
            optionIndex,
          ],
        )
      }
    }
    // Signals before rules, and rules after tiers: both are foreign keys, so a
    // rule cannot name a tier or a signal that does not exist yet.
    await replaceSignals(tx, orgId, templateSignals(d))
    for (const [index, rule] of d.rules.entries()) {
      const { harness_prompt, ...signals } = rule.match
      const ruleRowId = newConfigId('rule')
      await tx.run(
        `INSERT INTO org_routing_rules (id, org_id, tier_id, match_harness_prompt, position)
         VALUES ($1,$2,$3,$4,$5)`,
        [ruleRowId, orgId, rule.tier, harness_prompt ?? [], index],
      )
      await writeRuleMatches(
        tx,
        orgId,
        ruleRowId,
        Object.entries(signals).map(([signalName, patterns]) => ({ signalName, patterns })),
      )
    }
    // Still tracking: nothing has been edited yet.
    await tx.run(`UPDATE organizations SET routing_source = 'template' WHERE id = $1`, [orgId])
    return true
  })
}

/** Turn routing off: no `routing:` section is published and every request is
 * served the model it names. */
export async function disableRouting(db: PgHandle, orgId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    // Rules first: the composite keys restrict deleting a tier or a signal
    // they name. Signals go with the ladder -- they are what its rules and its
    // classifier read -- and enabling again re-seeds them.
    await tx.run(`DELETE FROM org_routing_rules WHERE org_id = $1`, [orgId])
    await tx.run(`DELETE FROM org_tiers WHERE org_id = $1`, [orgId])
    await tx.run(`DELETE FROM org_signals WHERE org_id = $1`, [orgId])
    const n = await tx.run(`DELETE FROM org_routing WHERE org_id = $1`, [orgId])
    await tx.run(`UPDATE organizations SET routing_source = 'template' WHERE id = $1`, [orgId])
    return n > 0
  })
}

/**
 * Record that this organization's ladder is now its own.
 *
 * Called by every routing write. One-way on purpose: an organization that has
 * changed a tier ladder has said it wants that ladder, and flipping back
 * because the rows happen to match the template again would re-enrol it in
 * updates it opted out of.
 */
export async function markForked(db: DB, orgId: string): Promise<void> {
  await db.run(`UPDATE organizations SET routing_source = 'forked' WHERE id = $1`, [orgId])
}

export async function updateRouting(db: DB, orgId: string, input: RoutingInputRow): Promise<boolean> {
  const n = await db.run(
    `UPDATE org_routing
        SET model_id = $2, default_tier = $3, horizon_calls = $4, output_tokens_per_call = $5,
            switch_threshold_usd = $6, health_cooldown_ms = $7, classifier_model = $8,
            classifier_timeout_ms = $9, classifier_kind = $10, updated_at = now()
      WHERE org_id = $1`,
    [
      orgId,
      input.modelId,
      input.defaultTier,
      input.horizonCalls,
      input.outputTokensPerCall,
      input.switchThresholdUsd,
      input.healthCooldownMs,
      input.classifierModel,
      input.classifierTimeoutMs,
      input.classifierKind,
    ],
  )
  if (n > 0) await markForked(db, orgId)
  return n > 0
}

// ---- tiers -------------------------------------------------------------

/** One option as a form sends it. `effort` absent or null is no floor. */
export interface TierOptionInput {
  model: string
  effort?: string | null
}

export interface TierInputRow {
  tierId: string
  options: TierOptionInput[]
}

/** Create a tier at the end of the ladder, with its options in order. */
export async function createTier(db: PgHandle, orgId: string, input: TierInputRow): Promise<string> {
  return db.tx(async (tx) => {
    const next = await tx.get<{ next: number }>(
      `SELECT COALESCE(MAX(position) + 1, 0)::int AS next FROM org_tiers WHERE org_id = $1`,
      [orgId],
    )
    const id = newConfigId('tier')
    await tx.run(`INSERT INTO org_tiers (id, org_id, tier_id, position) VALUES ($1,$2,$3,$4)`, [
      id,
      orgId,
      input.tierId,
      next?.next ?? 0,
    ])
    await writeOptions(tx, id, input.options)
    await markForked(tx, orgId)
    return id
  })
}

/**
 * Put the ladder in this order. The order is the rank -- escalation compares
 * positions -- so it moves as a whole: `tierRowIds` must name each of the
 * organization's tiers exactly once, and anything else changes nothing and
 * returns false. A partial order would leave the tiers it skipped at positions
 * that no longer say where they stand.
 */
export async function reorderTiers(db: PgHandle, orgId: string, tierRowIds: string[]): Promise<boolean> {
  return db.tx(async (tx) => {
    const tiers = await tx.all<{ id: string }>(`SELECT id FROM org_tiers WHERE org_id = $1`, [orgId])
    const mine = new Set(tiers.map((t) => t.id))
    const once = new Set(tierRowIds)
    if (once.size !== tierRowIds.length || once.size !== mine.size || !tierRowIds.every((id) => mine.has(id))) {
      return false
    }
    for (const [position, id] of tierRowIds.entries()) {
      await tx.run(`UPDATE org_tiers SET position = $1 WHERE id = $2 AND org_id = $3`, [position, id, orgId])
    }
    await markForked(tx, orgId)
    return true
  })
}

async function writeOptions(db: DB, tierRowId: string, options: TierOptionInput[]): Promise<void> {
  await db.run(`DELETE FROM org_tier_options WHERE tier_id = $1`, [tierRowId])
  for (const [index, option] of options.entries()) {
    await db.run(
      `INSERT INTO org_tier_options (id, tier_id, model, effort, position) VALUES ($1,$2,$3,$4,$5)`,
      [newConfigId('opt'), tierRowId, option.model, option.effort ?? null, index],
    )
  }
}

/**
 * Rename a tier and replace its option list.
 *
 * The rules follow the rename by themselves: their foreign key is
 * `on update cascade`, which is what a rename means -- a display change, not a
 * routing change. Without it Postgres refuses the update outright, which is how
 * this was discovered.
 *
 * `default_tier` is **not** a foreign key and so does not follow, and it is
 * moved here. It names a tier by id in a table with no reference to `org_tiers`
 * -- deliberately, because an organization may disable routing without losing
 * the tier it had defaulted to -- so a rename that left it behind would point
 * the safe tier at nothing and fail the next publish.
 */
export async function updateTier(
  db: PgHandle,
  orgId: string,
  tierRowId: string,
  input: TierInputRow,
): Promise<boolean> {
  return db.tx(async (tx) => {
    const current = await tx.get<{ tierId: string }>(
      `SELECT tier_id AS "tierId" FROM org_tiers WHERE id = $1 AND org_id = $2`,
      [tierRowId, orgId],
    )
    if (!current) return false
    if (current.tierId !== input.tierId) {
      await tx.run(`UPDATE org_tiers SET tier_id = $1 WHERE id = $2`, [input.tierId, tierRowId])
      await tx.run(
        `UPDATE org_routing SET default_tier = $1 WHERE org_id = $2 AND default_tier = $3`,
        [input.tierId, orgId, current.tierId],
      )
    }
    await writeOptions(tx, tierRowId, input.options)
    await markForked(tx, orgId)
    return true
  })
}

/** How many rules route to this tier -- what the UI says instead of deleting
 * routing policy as a side effect of tidying a ladder. */
export async function rulesNamingTier(db: DB, orgId: string, tierRowId: string): Promise<number> {
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM org_routing_rules r
       JOIN org_tiers t ON t.org_id = r.org_id AND t.tier_id = r.tier_id
      WHERE r.org_id = $1 AND t.id = $2`,
    [orgId, tierRowId],
  )
  return row?.n ?? 0
}

export async function deleteTier(db: PgHandle, orgId: string, tierRowId: string): Promise<boolean> {
  const n = await db.run(`DELETE FROM org_tiers WHERE id = $1 AND org_id = $2`, [tierRowId, orgId])
  if (n > 0) await markForked(db, orgId)
  return n > 0
}

// ---- rules -------------------------------------------------------------

export interface RuleInputRow {
  tierId: string
  matchHarnessPrompt: string[]
  matches: Array<{ signalName: string; patterns: string[] }>
}

export async function createRule(db: PgHandle, orgId: string, input: RuleInputRow): Promise<string> {
  return db.tx(async (tx) => {
    const next = await tx.get<{ next: number }>(
      `SELECT COALESCE(MAX(position) + 1, 0)::int AS next FROM org_routing_rules WHERE org_id = $1`,
      [orgId],
    )
    const id = newConfigId('rule')
    await tx.run(
      `INSERT INTO org_routing_rules (id, org_id, tier_id, match_harness_prompt, position)
       VALUES ($1,$2,$3,$4,$5)`,
      [id, orgId, input.tierId, input.matchHarnessPrompt, next?.next ?? 0],
    )
    await writeRuleMatches(tx, orgId, id, input.matches)
    await markForked(tx, orgId)
    return id
  })
}

export async function updateRule(
  db: PgHandle,
  orgId: string,
  ruleId: string,
  input: RuleInputRow,
): Promise<boolean> {
  return db.tx(async (tx) => {
    const n = await tx.run(
      `UPDATE org_routing_rules SET tier_id = $3, match_harness_prompt = $4
        WHERE org_id = $1 AND id = $2`,
      [orgId, ruleId, input.tierId, input.matchHarnessPrompt],
    )
    if (n === 0) return false
    await writeRuleMatches(tx, orgId, ruleId, input.matches)
    await markForked(tx, orgId)
    return true
  })
}

export async function deleteRule(db: DB, orgId: string, ruleId: string): Promise<boolean> {
  const n = await db.run(`DELETE FROM org_routing_rules WHERE org_id = $1 AND id = $2`, [orgId, ruleId])
  if (n > 0) await markForked(db, orgId)
  return n > 0
}

export type { RoutingRow, RuleRow, TierRow }
