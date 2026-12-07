/**
 * Put an organization's editing rows back to a set read earlier.
 *
 * The other half of `config_version_sources`: `publishSnapshot` stores what
 * `readConfigRows` returned, and this writes it back, so a rollback leaves the
 * draft equal to the version now running.
 *
 * **Everything is replaced, credentials included.** The snapshot being rolled
 * back to carries the credentials sealed when it was published, and that is
 * what the gateway will use; a draft that kept today's would be a change
 * waiting to be published over the rollback.
 *
 * Rows keep the ids they had, so a provider or a rule restored is the same row
 * it was rather than a lookalike. Nothing outside these tables points at them,
 * and their children -- a model's row, a signal's value -- are rewritten with
 * fresh ids because nothing points at those either.
 */
import { effectiveClassifier, type ConfigRows } from '@tuneloop/cp-config'
import type { DB } from './db'
import { newConfigId } from './ids'

export async function restoreConfigRows(db: DB, orgId: string, rows: ConfigRows): Promise<void> {
  // Rules before signals: a rule's matches name a signal under `on delete
  // restrict`. Models, values, options and default lists cascade from their
  // parents.
  await db.run(`DELETE FROM org_routing_rules WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_signals WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_classifier WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_routing WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_aliases WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_alias_settings WHERE org_id = $1`, [orgId])
  await db.run(`DELETE FROM org_providers WHERE org_id = $1`, [orgId])

  for (const provider of rows.providers) {
    await db.run(
      `INSERT INTO org_providers
         (id, org_id, provider_key, provider_type, region, endpoint, credential,
          credential_key_version, credential_set_at, credential_set_by, position,
          base_url, auth_header, headers, wires, preset)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
               -- Whoever set it may have left since; the column is set null
               -- when a user goes, and so is this.
               (SELECT id FROM users WHERE id = $10),
               $11, $12, $13, $14, $15, $16)`,
      [
        provider.id,
        orgId,
        provider.providerKey,
        provider.providerType,
        provider.region,
        provider.endpoint,
        provider.credential === null ? null : JSON.stringify(provider.credential),
        provider.credentialKeyVersion,
        provider.credentialSetAt,
        provider.credentialSetBy,
        provider.position,
        // Absent on rows kept before custom providers existed.
        provider.baseUrl ?? null,
        provider.authHeader ?? null,
        provider.headers ? JSON.stringify(provider.headers) : null,
        provider.wires ?? null,
        provider.preset ?? null,
      ],
    )
    for (const model of provider.models) {
      await db.run(
        `INSERT INTO org_provider_models
           (id, provider_id, model_id, upstream_id, position, wires, context_1m, body, rates)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          model.id,
          provider.id,
          model.modelId,
          model.upstreamId,
          model.position,
          model.wires ?? null,
          model.context1m ?? false,
          model.body ? JSON.stringify(model.body) : null,
          model.rates ? JSON.stringify(model.rates) : null,
        ],
      )
    }
  }

  for (const alias of rows.aliases) {
    await db.run(`INSERT INTO org_aliases (id, org_id, alias_id, context_1m, position) VALUES ($1,$2,$3,$4,$5)`, [
      alias.id,
      orgId,
      alias.aliasId,
      alias.context1m,
      alias.position,
    ])
    for (const option of alias.options) {
      await db.run(`INSERT INTO org_alias_options (id, alias_id, model, position) VALUES ($1,$2,$3,$4)`, [
        newConfigId('alo'),
        alias.id,
        option.model,
        option.position,
      ])
    }
  }
  // Written only when it is not the default, as `setBareAliasFallback` would
  // leave an organization that never chose: with no row.
  if (rows.bareAliasFallback !== 'none') {
    await db.run(`INSERT INTO org_alias_settings (org_id, bare_alias_fallback) VALUES ($1, $2)`, [
      orgId,
      rows.bareAliasFallback,
    ])
  }

  const cls = effectiveClassifier(rows)
  if (cls) {
    await db.run(
      `INSERT INTO org_classifier
         (org_id, kind, model, timeout_ms, system_prompt, user_template, recheck_every, recheck_max)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [orgId, cls.kind, cls.model, cls.timeoutMs, cls.systemPrompt, cls.userTemplate, cls.recheckEvery, cls.recheckMax],
    )
  }

  // Signals are independent of `org_routing`, and must exist before any rules
  // that reference them.
  for (const signal of rows.signals) {
    await db.run(
      `INSERT INTO org_signals (id, org_id, name, method, description, position) VALUES ($1,$2,$3,$4,$5,$6)`,
      [signal.id, orgId, signal.name, signal.method, signal.description, signal.position],
    )
    for (const value of signal.values) {
      await db.run(
        `INSERT INTO org_signal_values (id, signal_id, value, description, position) VALUES ($1,$2,$3,$4,$5)`,
        [newConfigId('sgv'), signal.id, value.value, value.description, value.position],
      )
    }
  }

  const routing = rows.routing
  if (!routing) return
  await db.run(
    `INSERT INTO org_routing
       (org_id, model_id, horizon_calls, output_tokens_per_call,
        switch_threshold_usd, health_cooldown_ms, use_subscription_models_first)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      orgId,
      routing.modelId,
      routing.horizonCalls,
      routing.outputTokensPerCall,
      routing.switchThresholdUsd,
      routing.healthCooldownMs,
      routing.useSubscriptionModelsFirst,
    ],
  )
  for (const entry of rows.defaultModels) {
    await db.run(`INSERT INTO org_default_models (org_id, model, position) VALUES ($1,$2,$3)`, [
      orgId,
      entry.model,
      entry.position,
    ])
  }

  for (const rule of rows.rules) {
    await db.run(`INSERT INTO org_routing_rules (id, org_id, match_harness_prompt, position) VALUES ($1,$2,$3,$4)`, [
      rule.id,
      orgId,
      rule.matchHarnessPrompt,
      rule.position,
    ])
    for (const entry of rule.models) {
      await db.run(`INSERT INTO org_rule_models (rule_id, model, position) VALUES ($1,$2,$3)`, [
        rule.id,
        entry.model,
        entry.position,
      ])
    }
    for (const match of rule.matches) {
      await db.run(
        `INSERT INTO org_rule_matches (id, rule_id, org_id, signal_name, patterns, position)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [newConfigId('rmt'), rule.id, orgId, match.signalName, match.patterns, match.position],
      )
    }
  }
}
