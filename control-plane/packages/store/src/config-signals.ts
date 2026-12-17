/**
 * Signals: the dimensions an organization's rules match on, as its own rows.
 *
 * `docs/internal/signals.md` §11. `task_type` and `complexity` are the first two rows
 * of this list rather than two columns on every rule, seeded from the platform
 * template when routing is enabled and editable from then on -- values, names
 * and all.
 *
 * Two refusals live here rather than in the validator, because they are about
 * what an edit would do to *other* rows and the database is the place that
 * knows: deleting a signal that rules read (a foreign key, `on delete
 * restrict`), and dropping a value a rule names by its exact spelling. A glob
 * that covers less after a value goes is what a glob is for, and is not
 * refused; the pair of rules whose relationship silently changed is the
 * validator's catch at the next publish (§6).
 */
import type { ClassifierKind, RuleMatchRow, SignalMethod, SignalRow, SignalValueRow } from '@tuneloop/cp-config'
import type { DB, PgHandle } from './db'
import { newConfigId } from './ids'
import { markForked, readTemplate } from './config-routing'

/** A signal as it is written: everything but the row ids. */
export interface SignalInputRow {
  name: string
  method: SignalMethod
  description: string
  values: Array<{ value: string; description: string }>
}

/** The template's `signals` block, as rows to write. Empty for a template that
 * predates signals, which leaves the organization on the gateway's seed. */
export function templateSignals(document: { signals?: unknown }): SignalInputRow[] {
  const signals = Array.isArray(document.signals) ? document.signals : []
  return signals.map((raw) => {
    const s = raw as {
      name: string
      method: SignalMethod
      description?: string
      values?: Array<{ name: string; description?: string }>
    }
    return {
      name: s.name,
      method: s.method,
      description: s.description ?? '',
      values: (s.values ?? []).map((v) => ({ value: v.name, description: v.description ?? '' })),
    }
  })
}

export async function readSignals(db: DB, orgId: string): Promise<SignalRow[]> {
  const signals = await db.all<Omit<SignalRow, 'values'>>(
    `SELECT id, name, method, description, position
       FROM org_signals WHERE org_id = $1 ORDER BY position, name`,
    [orgId],
  )
  if (signals.length === 0) return []
  const values = await db.all<SignalValueRow & { signalId: string }>(
    `SELECT signal_id AS "signalId", value, description, position FROM org_signal_values
      WHERE signal_id = ANY($1::text[]) ORDER BY position, value`,
    [signals.map((s) => s.id)],
  )
  return signals.map((signal) => ({
    ...signal,
    values: values
      .filter((v) => v.signalId === signal.id)
      .map(({ value, description, position }) => ({ value, description, position })),
  }))
}

/** Every rule's matches, keyed by rule row id. */
export async function readRuleMatches(db: DB, orgId: string): Promise<Map<string, RuleMatchRow[]>> {
  const rows = await db.all<RuleMatchRow & { ruleId: string }>(
    `SELECT rule_id AS "ruleId", signal_name AS "signalName", patterns, position
       FROM org_rule_matches WHERE org_id = $1 ORDER BY position, signal_name`,
    [orgId],
  )
  const byRule = new Map<string, RuleMatchRow[]>()
  for (const { ruleId, ...match } of rows) {
    byRule.set(ruleId, [...(byRule.get(ruleId) ?? []), match])
  }
  return byRule
}

/** Replace one rule's matches. */
export async function writeRuleMatches(
  db: DB,
  orgId: string,
  ruleId: string,
  matches: Array<{ signalName: string; patterns: string[] }>,
): Promise<void> {
  await db.run(`DELETE FROM org_rule_matches WHERE rule_id = $1`, [ruleId])
  for (const [position, match] of matches.entries()) {
    await db.run(
      `INSERT INTO org_rule_matches (id, rule_id, org_id, signal_name, patterns, position)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [newConfigId('rmt'), ruleId, orgId, match.signalName, match.patterns, position],
    )
  }
}

async function writeValues(db: DB, signalRowId: string, input: SignalInputRow): Promise<void> {
  await db.run(`DELETE FROM org_signal_values WHERE signal_id = $1`, [signalRowId])
  for (const [position, value] of input.values.entries()) {
    await db.run(
      `INSERT INTO org_signal_values (id, signal_id, value, description, position)
       VALUES ($1,$2,$3,$4,$5)`,
      [newConfigId('sgv'), signalRowId, value.value, value.description, position],
    )
  }
}

/**
 * Make this organization's signals exactly this list. For seeding and for an
 * import, both of which rewrite the rules that read them afterwards -- the
 * caller deletes those rules first, or the foreign key refuses.
 */
export async function replaceSignals(db: DB, orgId: string, signals: SignalInputRow[]): Promise<void> {
  await db.run(`DELETE FROM org_signals WHERE org_id = $1`, [orgId])
  for (const [position, signal] of signals.entries()) {
    const id = newConfigId('sig')
    await db.run(
      `INSERT INTO org_signals (id, org_id, name, method, description, position)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, orgId, signal.name, signal.method, signal.description, position],
    )
    await writeValues(db, id, signal)
  }
}

/** A refusal about other rows, as a sentence the UI can render. */
export class SignalInUse extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SignalInUse'
  }
}

/** Rules that read this signal, by position (1-based, as the page shows them). */
async function rulesReading(db: DB, orgId: string, name: string, exactValues?: string[]) {
  const rows = await db.all<{ position: number; patterns: string[] }>(
    `SELECT r.position, m.patterns FROM org_rule_matches m
       JOIN org_routing_rules r ON r.id = m.rule_id
      WHERE m.org_id = $1 AND m.signal_name = $2 ORDER BY r.position`,
    [orgId, name],
  )
  return rows.filter((r) => !exactValues || r.patterns.some((p) => exactValues.includes(p))).map((r) => r.position + 1)
}

function ruleList(positions: number[]): string {
  return `rule${positions.length === 1 ? '' : 's'} ${positions.join(', ')}`
}

export async function createSignal(db: PgHandle, orgId: string, input: SignalInputRow): Promise<string> {
  return db.tx(async (tx) => {
    const next = await tx.get<{ next: number }>(
      `SELECT COALESCE(MAX(position) + 1, 0)::int AS next FROM org_signals WHERE org_id = $1`,
      [orgId],
    )
    const id = newConfigId('sig')
    await tx.run(
      `INSERT INTO org_signals (id, org_id, name, method, description, position)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, orgId, input.name, input.method, input.description, next?.next ?? 0],
    )
    await writeValues(tx, id, input)
    await markForked(tx, orgId)
    return id
  })
}

/**
 * Rename, re-describe, or re-list a signal's values.
 *
 * A rename carries the rules with it (`on update cascade`). Dropping a value a
 * rule names *exactly* is refused naming the rules: the rule would otherwise
 * read as configured while matching nothing. Changing the method under rules
 * is refused too -- an `llm` rule's patterns were checked against values a
 * header signal does not have.
 */
export async function updateSignal(
  db: PgHandle,
  orgId: string,
  signalRowId: string,
  input: SignalInputRow,
): Promise<boolean> {
  return db.tx(async (tx) => {
    const current = await tx.get<{ name: string; method: SignalMethod }>(
      `SELECT name, method FROM org_signals WHERE id = $1 AND org_id = $2`,
      [signalRowId, orgId],
    )
    if (!current) return false
    const kept = new Set(input.values.map((v) => v.value))
    const dropped = (
      await tx.all<{ value: string }>(`SELECT value FROM org_signal_values WHERE signal_id = $1`, [signalRowId])
    )
      .map((v) => v.value)
      .filter((v) => !kept.has(v))
    if (current.method !== input.method) {
      const readers = await rulesReading(tx, orgId, current.name)
      if (readers.length > 0) {
        throw new SignalInUse(
          `${ruleList(readers)} match on \`${current.name}\`; change or remove them before changing its method`,
        )
      }
    }
    if (dropped.length > 0) {
      const readers = await rulesReading(tx, orgId, current.name, dropped)
      if (readers.length > 0) {
        throw new SignalInUse(
          `${ruleList(readers)} name ${dropped.map((v) => `\`${v}\``).join(', ')} exactly; ` +
            'change them before removing the value (a glob that covers it is fine)',
        )
      }
    }
    await tx.run(`UPDATE org_signals SET name = $1, method = $2, description = $3 WHERE id = $4`, [
      input.name,
      input.method,
      input.description,
      signalRowId,
    ])
    await writeValues(tx, signalRowId, input)
    await markForked(tx, orgId)
    return true
  })
}

/** Delete a signal no rule reads. One that is read is refused, naming the rules. */
export async function deleteSignal(db: PgHandle, orgId: string, signalRowId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const current = await tx.get<{ name: string }>(`SELECT name FROM org_signals WHERE id = $1 AND org_id = $2`, [
      signalRowId,
      orgId,
    ])
    if (!current) return false
    const readers = await rulesReading(tx, orgId, current.name)
    if (readers.length > 0) {
      throw new SignalInUse(`${ruleList(readers)} match on \`${current.name}\`; change or remove them first`)
    }
    await tx.run(`DELETE FROM org_signals WHERE id = $1`, [signalRowId])
    await markForked(tx, orgId)
    return true
  })
}

/**
 * Seed the platform's default signals (`task_type`, `complexity`) into
 * `org_signals` without requiring auto-routing to be turned on. Skips any
 * signal name the organization already has.
 */
export async function seedDefaultSignals(db: PgHandle, orgId: string): Promise<{ added: number }> {
  const template = await readTemplate(db)
  const defaults = templateSignals(template?.document ?? {})
  if (defaults.length === 0) return { added: 0 }
  return db.tx(async (tx) => {
    const existing = await tx.all<{ name: string; position: number }>(
      `SELECT name, position FROM org_signals WHERE org_id = $1`,
      [orgId],
    )
    const held = new Set(existing.map((s) => s.name))
    let nextPos = existing.reduce((max, s) => Math.max(max, s.position + 1), 0)
    let added = 0
    for (const signal of defaults) {
      if (held.has(signal.name)) continue
      const id = newConfigId('sig')
      await tx.run(
        `INSERT INTO org_signals (id, org_id, name, method, description, position)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, orgId, signal.name, signal.method, signal.description, nextPos++],
      )
      await writeValues(tx, id, signal)
      added++
    }
    return { added }
  })
}

export interface ClassifierInputRow {
  kind: ClassifierKind
  model: string | null
  timeoutMs: number
  recheckEvery: number | null
  recheckMax: number | null
}

/** Update the organization's classifier settings (`org_classifier`), independent of `org_routing`. */
export async function updateClassifier(db: PgHandle, orgId: string, input: ClassifierInputRow): Promise<void> {
  await db.tx(async (tx) => {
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
      [orgId, input.kind, input.model, input.timeoutMs, input.recheckEvery, input.recheckMax],
    )
    const hasRouting = await tx.get(`SELECT 1 FROM org_routing WHERE org_id = $1`, [orgId])
    if (hasRouting) await markForked(tx, orgId)
  })
}

/** Set the classifier's templates (`org_classifier`). Null is the gateway's default. */
export async function updateClassifierPrompt(
  db: DB,
  orgId: string,
  input: { systemPrompt: string | null; userTemplate: string | null },
): Promise<boolean> {
  await db.run(
    `INSERT INTO org_classifier (org_id, system_prompt, user_template, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id) DO UPDATE SET
       system_prompt = EXCLUDED.system_prompt,
       user_template = EXCLUDED.user_template,
       updated_at = now()`,
    [orgId, input.systemPrompt, input.userTemplate],
  )
  const hasRouting = await db.get(`SELECT 1 FROM org_routing WHERE org_id = $1`, [orgId])
  if (hasRouting) await markForked(db, orgId)
  return true
}
