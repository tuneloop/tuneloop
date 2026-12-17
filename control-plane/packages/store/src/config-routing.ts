/**
 * Routing: the default list, the rules and their lists, and the platform
 * template (docs/internal/tierless-routing.md -- there is no tier ladder).
 *
 * ## How "tracking the template" works here
 *
 * `docs/internal/control-plane.md` says an organization tracks a platform-managed
 * template until it edits something, at which point it forks its own copy. This
 * implements that as an **eager copy**: enabling routing writes the template's
 * lists and rules into the organization's own rows straight away, and
 * `routing_source` records where they came from rather than where to read them
 * from.
 *
 * The alternative -- leaving the rows empty and having the compiler fall back
 * to the template -- puts a second data path inside `compile`, which is the one
 * function in this system that must have exactly one job. It would also mean
 * the routing screen shows routing that exists nowhere, with a "fork to edit"
 * button in front of every control.
 *
 * What `routing_source` buys instead: an organization still marked `'template'`
 * is one whose rows have not been touched, so the platform can offer it a newer
 * template and it can accept. A `'forked'` organization is not offered one,
 * which is what "stops tracking platform updates" means -- silently re-adopting
 * would re-route a tenant's traffic without anyone asking.
 */
import type { ListModelRow, RoutingRow, RuleRow } from '@tuneloop/cp-config'
import type { DB, PgHandle } from './db'
import { newConfigId } from './ids'
import { readSignals, replaceSignals, templateSignals, writeRuleMatches } from './config-signals'

/** The platform's default routing, as one JSONB document. See migration 014. */
export interface RoutingTemplate {
  version: number
  document: {
    model_id: string
    /** Bare model names, resolved to this organization's providers on enable. */
    default: string[]
    horizon_calls: number
    output_tokens_per_call: number
    switch_threshold_usd: number
    health_cooldown_ms: number
    rules: Array<{ match: Record<string, string[]>; models: string[] }>
    /** The seed, as `Signals::seed()` spells it. See migration 008. */
    signals?: unknown
  }
}

export async function readTemplate(db: DB): Promise<RoutingTemplate | null> {
  const row = await db.get<RoutingTemplate>(`SELECT version, document FROM system_routing_template WHERE id = 1`)
  return row ?? null
}

export interface RoutingInputRow {
  modelId: string
  /** `routing.default`, in fallback order. */
  defaultModels: string[]
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  classifierKind?: 'llm' | 'decision'
  classifierModel?: string | null
  classifierTimeoutMs?: number
  /** Null leaves it to the gateway's compiler. See migration 012. */
  useSubscriptionModelsFirst: boolean | null
  /** Null is the gateway's own number. See migration 013. */
  classifierRecheckEvery?: number | null
  classifierRecheckMax?: number | null
}

/**
 * What each bare model the template names reaches in this organization: the
 * namespaced id of the first provider, by position, with it enabled.
 *
 * The template cannot name a provider -- it is the platform's, and every
 * organization calls its accounts something different -- but a list must name
 * one, because a list is already a fallback chain and may not nest an alias's.
 * So the names are resolved here, once, when the lists are copied into the
 * organization's rows. The rule is the compiler's owner rule for a generated
 * alias (`docs/internal/provider-types-and-catalog.md` §4), so a list lands on the
 * provider the bare name would have reached.
 *
 * A model no provider enables stays bare, and the validator refuses it at
 * publish naming the list -- which is the sentence that tells a person to add
 * the provider or edit the list, rather than a silent substitution.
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
 * Idempotent on the `org_routing` row -- calling it twice does not duplicate
 * routing -- because the UI's "enable routing" button is one click away from a
 * double submit and the failure would be eight rules where four were meant.
 */
export async function enableRouting(db: PgHandle, orgId: string): Promise<boolean> {
  const template = await readTemplate(db)
  if (!template) throw new Error('no routing template is seeded')
  return db.tx(async (tx) => {
    const existing = await tx.get(`SELECT 1 FROM org_routing WHERE org_id = $1`, [orgId])
    if (existing) return false
    const owners = await templateModelOwners(tx, orgId)

    const d = template.document
    const owned = (models: string[]) => models.map((model) => owners.get(model) ?? model)
    await tx.run(
      `INSERT INTO org_routing
         (org_id, model_id, horizon_calls, output_tokens_per_call,
          switch_threshold_usd, health_cooldown_ms)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [orgId, d.model_id, d.horizon_calls, d.output_tokens_per_call, d.switch_threshold_usd, d.health_cooldown_ms],
    )
    await writeDefaultModels(tx, orgId, owned(d.default))
    // Preserve signals the organization already configured before enabling
    // auto-routing; only seed from the platform template when none exist yet.
    const existingSignals = await readSignals(tx, orgId)
    const hadCustomSignals = existingSignals.length > 0
    if (!hadCustomSignals) {
      await replaceSignals(tx, orgId, templateSignals(d))
    }
    const activeSignals = hadCustomSignals ? existingSignals : await readSignals(tx, orgId)
    const bySignal = new Map(activeSignals.map((s) => [s.name, s]))

    let position = 0
    for (const rule of d.rules) {
      const { harness_prompt, ...signals } = rule.match
      const compatible = Object.entries(signals).every(([signalName, patterns]) => {
        const sig = bySignal.get(signalName)
        if (!sig) return false
        if (sig.method !== 'llm') return true
        const allowed = new Set([...sig.values.map((v) => v.value), 'not-enough-data'])
        return patterns.every((p) =>
          p.endsWith('*') ? sig.values.some((v) => v.value.startsWith(p.slice(0, -1))) : allowed.has(p),
        )
      })
      if (!compatible) continue
      const ruleRowId = newConfigId('rule')
      await tx.run(
        `INSERT INTO org_routing_rules (id, org_id, match_harness_prompt, position)
         VALUES ($1,$2,$3,$4)`,
        [ruleRowId, orgId, harness_prompt ?? [], position++],
      )
      await writeRuleModels(tx, ruleRowId, owned(rule.models))
      await writeRuleMatches(
        tx,
        orgId,
        ruleRowId,
        Object.entries(signals).map(([signalName, patterns]) => ({ signalName, patterns })),
      )
    }
    await tx.run(`UPDATE organizations SET routing_source = $2 WHERE id = $1`, [
      orgId,
      hadCustomSignals ? 'forked' : 'template',
    ])
    return true
  })
}

/**
 * Turn auto-routing off: no `routing:` section is published and every request
 * is served the model it names. Signals and the classifier stay intact, since
 * they are configured and benchmarked independently of live auto-routing.
 */
export async function disableRouting(db: PgHandle, orgId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    await tx.run(`DELETE FROM org_routing_rules WHERE org_id = $1`, [orgId])
    const n = await tx.run(`DELETE FROM org_routing WHERE org_id = $1`, [orgId])
    await tx.run(`UPDATE organizations SET routing_source = 'template' WHERE id = $1`, [orgId])
    return n > 0
  })
}

/**
 * Record that this organization's routing is now its own.
 *
 * Called by every routing write. One-way on purpose: an organization that has
 * changed its routing has said it wants that routing, and flipping back
 * because the rows happen to match the template again would re-enrol it in
 * updates it opted out of.
 */
export async function markForked(db: DB, orgId: string): Promise<void> {
  await db.run(`UPDATE organizations SET routing_source = 'forked' WHERE id = $1`, [orgId])
}

export async function updateRouting(db: PgHandle, orgId: string, input: RoutingInputRow): Promise<boolean> {
  return db.tx(async (tx) => {
    const n = await tx.run(
      `UPDATE org_routing
          SET model_id = $2, horizon_calls = $3, output_tokens_per_call = $4,
              switch_threshold_usd = $5, health_cooldown_ms = $6,
              use_subscription_models_first = $7, updated_at = now()
        WHERE org_id = $1`,
      [
        orgId,
        input.modelId,
        input.horizonCalls,
        input.outputTokensPerCall,
        input.switchThresholdUsd,
        input.healthCooldownMs,
        input.useSubscriptionModelsFirst,
      ],
    )
    if (n === 0) return false
    const touchesClassifier =
      input.classifierKind !== undefined ||
      input.classifierModel !== undefined ||
      input.classifierTimeoutMs !== undefined ||
      input.classifierRecheckEvery !== undefined ||
      input.classifierRecheckMax !== undefined
    if (touchesClassifier) {
      const current = await tx.get<{
        kind: string
        model: string | null
        timeoutMs: number
        recheckEvery: number | null
        recheckMax: number | null
      }>(
        `SELECT kind, model, timeout_ms AS "timeoutMs",
                recheck_every AS "recheckEvery", recheck_max AS "recheckMax"
           FROM org_classifier WHERE org_id = $1`,
        [orgId],
      )
      await tx.run(
        `INSERT INTO org_classifier (org_id, kind, model, timeout_ms, recheck_every, recheck_max, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (org_id) DO UPDATE SET
           kind = EXCLUDED.kind,
           model = EXCLUDED.model,
           timeout_ms = EXCLUDED.timeout_ms,
           recheck_every = EXCLUDED.recheck_every,
           recheck_max = EXCLUDED.recheck_max,
           updated_at = now()`,
        [
          orgId,
          input.classifierKind ?? current?.kind ?? 'llm',
          input.classifierModel !== undefined ? input.classifierModel : (current?.model ?? null),
          input.classifierTimeoutMs ?? current?.timeoutMs ?? 1200,
          input.classifierRecheckEvery !== undefined ? input.classifierRecheckEvery : (current?.recheckEvery ?? null),
          input.classifierRecheckMax !== undefined ? input.classifierRecheckMax : (current?.recheckMax ?? null),
        ],
      )
    }
    await writeDefaultModels(tx, orgId, input.defaultModels)
    await markForked(tx, orgId)
    return true
  })
}

// ---- lists -------------------------------------------------------------

/**
 * Make a rule's models exactly these, in this order.
 *
 * Deleted and rewritten rather than reconciled: a list's order is its fallback
 * order, and the primary key is the position, so a reorder is a rewrite.
 */
export async function writeRuleModels(db: DB, ruleRowId: string, models: string[]): Promise<void> {
  await db.run(`DELETE FROM org_rule_models WHERE rule_id = $1`, [ruleRowId])
  for (const [position, model] of models.entries()) {
    await db.run(`INSERT INTO org_rule_models (rule_id, model, position) VALUES ($1,$2,$3)`, [
      ruleRowId,
      model,
      position,
    ])
  }
}

/** Make the organization's `routing.default` exactly these, in this order. */
export async function writeDefaultModels(db: DB, orgId: string, models: string[]): Promise<void> {
  await db.run(`DELETE FROM org_default_models WHERE org_id = $1`, [orgId])
  for (const [position, model] of models.entries()) {
    await db.run(`INSERT INTO org_default_models (org_id, model, position) VALUES ($1,$2,$3)`, [orgId, model, position])
  }
}

// ---- rules -------------------------------------------------------------

export interface RuleInputRow {
  /** In fallback order. */
  models: string[]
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
      `INSERT INTO org_routing_rules (id, org_id, match_harness_prompt, position)
       VALUES ($1,$2,$3,$4)`,
      [id, orgId, input.matchHarnessPrompt, next?.next ?? 0],
    )
    await writeRuleModels(tx, id, input.models)
    await writeRuleMatches(tx, orgId, id, input.matches)
    await markForked(tx, orgId)
    return id
  })
}

export async function updateRule(db: PgHandle, orgId: string, ruleId: string, input: RuleInputRow): Promise<boolean> {
  return db.tx(async (tx) => {
    const n = await tx.run(
      `UPDATE org_routing_rules SET match_harness_prompt = $3
        WHERE org_id = $1 AND id = $2`,
      [orgId, ruleId, input.matchHarnessPrompt],
    )
    if (n === 0) return false
    await writeRuleModels(tx, ruleId, input.models)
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

/**
 * Reorder an organization's routing rules (`org_routing_rules.position`).
 * Returns false if `ids` does not match the organization's exact rule set.
 */
export async function reorderRules(db: PgHandle, orgId: string, ids: string[]): Promise<boolean> {
  return db.tx(async (tx) => {
    const existing = await tx.all<{ id: string }>(`SELECT id FROM org_routing_rules WHERE org_id = $1`, [orgId])
    if (existing.length !== ids.length) return false
    const held = new Set(existing.map((r) => r.id))
    if (ids.some((id) => !held.has(id))) return false
    for (const [position, id] of ids.entries()) {
      await tx.run(`UPDATE org_routing_rules SET position = $3 WHERE org_id = $1 AND id = $2`, [orgId, id, position])
    }
    await markForked(tx, orgId)
    return true
  })
}

export type { ListModelRow, RoutingRow, RuleRow }
