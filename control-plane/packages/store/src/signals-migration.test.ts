/**
 * Migration 008's own test: a configuration compiles to the same document
 * before and after it (`docs/internal/signals.md` §11).
 *
 * The rows are written the way they were before signals -- `match_task_type`
 * and `match_complexity` arrays on the rule -- into a database migrated only
 * that far. Then 008 runs, and the rules must compile to exactly the `match:`
 * objects the old columns described, and the organization must hold the seed.
 * The seed itself then compiles away in the gateway (`drop_defaults` in
 * `crates/core/src/compile.rs`), which is what keeps the published snapshot
 * byte-identical; that half is the Rust test's.
 */
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compile } from '@tuneloop/cp-config'
import { openDb, type PgHandle } from './db'
import { applyGatewaySchema } from './gateway-schema'
import { migrate, migrationsDir } from './migrate'
import { readConfigRows } from './config-rows'
import { readTemplate } from './config-routing'

const ORG = 'org_before_signals'

/** What each tier held, which 014 turns into each rule's list. */
const MODEL_OF: Record<string, string> = { t1: 'anthropic/claude-haiku-4-5', t3: 'anthropic/claude-opus-5' }

/** The rules as they were stored, and the `match:` each compiled to. */
const RULES: Array<{
  tier: string
  taskType: string[]
  harnessPrompt: string[]
  complexity: string[]
  compiled: Record<string, string[]>
}> = [
  {
    tier: 't1',
    taskType: [],
    harnessPrompt: ['security_monitor', 'conversation_title'],
    complexity: [],
    compiled: { harness_prompt: ['security_monitor', 'conversation_title'] },
  },
  {
    tier: 't1',
    taskType: ['coding:explore', 'writing:*'],
    harnessPrompt: [],
    complexity: [],
    compiled: { task_type: ['coding:explore', 'writing:*'] },
  },
  {
    tier: 't3',
    taskType: ['coding:plan'],
    harnessPrompt: [],
    complexity: ['open-ended', 'substantial'],
    compiled: { task_type: ['coding:plan'], complexity: ['open-ended', 'substantial'] },
  },
  {
    tier: 't1',
    taskType: [],
    harnessPrompt: [],
    complexity: ['trivial'],
    compiled: { complexity: ['trivial'] },
  },
]

describe('migration 008', () => {
  const url = process.env.TUNELOOP_TEST_DATABASE_URL ?? process.env.DATABASE_URL!
  let db: PgHandle
  let schema: string
  let before: string

  beforeAll(async () => {
    schema = `cp_sig_${randomBytes(6).toString('hex')}`
    const admin = openDb(url, { max: 1 })
    await admin.exec(`CREATE SCHEMA ${schema}`)
    await admin.close()
    db = openDb(url, { max: 2, schema })
    await applyGatewaySchema(db)

    // Every migration before this one, from a directory that holds only them.
    before = await mkdtemp(join(tmpdir(), 'cp-before-signals-'))
    for (const file of await readdir(migrationsDir())) {
      if (file.endsWith('.sql') && file < '008') {
        await copyFile(join(migrationsDir(), file), join(before, file))
      }
    }
    await migrate(db, before)

    await db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [ORG])
    await db.run(`INSERT INTO org_routing (org_id, default_tier, classifier_model) VALUES ($1, 't3', 'h')`, [ORG])
    for (const [position, tier] of ['t1', 't3'].entries()) {
      await db.run(`INSERT INTO org_tiers (id, org_id, tier_id, position) VALUES ($1,$2,$3,$4)`, [
        `tier_${tier}`,
        ORG,
        tier,
        position,
      ])
      // A model each, so 014 -- which the full migration below also runs --
      // has something to carry onto each rule.
      await db.run(`INSERT INTO org_tier_options (id, tier_id, model, position) VALUES ($1,$2,$3,0)`, [
        `opt_${tier}`,
        `tier_${tier}`,
        MODEL_OF[tier],
      ])
    }
    for (const [position, rule] of RULES.entries()) {
      await db.run(
        `INSERT INTO org_routing_rules
           (id, org_id, tier_id, match_task_type, match_harness_prompt, match_complexity, position)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [`rule_${position}`, ORG, rule.tier, rule.taskType, rule.harnessPrompt, rule.complexity, position],
      )
    }

    const applied = await migrate(db)
    // 008 first; whatever later migrations exist follow it.
    expect(applied.applied[0]).toEqual('008_signals.sql')
  }, 60_000)

  afterAll(async () => {
    await rm(before, { recursive: true, force: true })
    const cleaner = openDb(url, { max: 1 })
    await cleaner.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await cleaner.close()
    await db?.close()
  })

  // And, through 014, to the models its tier held (docs/internal/tierless-routing.md).
  it('compiles every rule to the match the old columns described', async () => {
    const compiled = compile(await readConfigRows(db, ORG)) as any
    expect(compiled.routing.rules).toEqual(
      RULES.map((rule) => ({ match: rule.compiled, models: [MODEL_OF[rule.tier]] })),
    )
    expect(compiled.routing.default).toEqual([MODEL_OF.t3])
  })

  it('seeds the organization with exactly the template signals', async () => {
    const template = await readTemplate(db)
    const compiled = compile(await readConfigRows(db, ORG)) as any
    expect(template?.document.signals).toBeDefined()
    expect(compiled.signals).toEqual(template?.document.signals)
    expect((compiled.signals as any[]).map((s) => s.name)).toEqual(['task_type', 'complexity'])
  })

  it('leaves the prompts on the gateway default', async () => {
    const compiled = compile(await readConfigRows(db, ORG)) as any
    expect(compiled.classifier).toEqual({ model: 'h', timeout_ms: 1200 })
  })

  it('makes a signal that rules read undeletable', async () => {
    await expect(db.run(`DELETE FROM org_signals WHERE org_id = $1 AND name = 'complexity'`, [ORG])).rejects.toThrow(
      /org_rule_matches/,
    )
  })
})
