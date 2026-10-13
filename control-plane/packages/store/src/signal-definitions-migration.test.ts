/**
 * Migration 011's own test: definitions that left the classifier prompt reach
 * every organization's copy of the seed, and nothing an organization wrote is
 * overwritten.
 *
 * Two organizations are seeded by 008, as every routing organization was. One
 * is left alone; the other edits a value's description and the complexity
 * description, and adds a value. Then 011 runs.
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

const UNTOUCHED = 'org_seed_untouched'
const EDITED = 'org_seed_edited'

type Signal = { name: string; description: string; values: Array<{ name: string; description: string }> }

async function signalsOf(db: PgHandle, org: string): Promise<Signal[]> {
  return (compile(await readConfigRows(db, org)) as any).signals
}

describe('migration 011', () => {
  const url = process.env.TUNELOOP_TEST_DATABASE_URL ?? process.env.DATABASE_URL!
  let db: PgHandle
  let schema: string
  let before: string

  beforeAll(async () => {
    schema = `cp_def_${randomBytes(6).toString('hex')}`
    const admin = openDb(url, { max: 1 })
    await admin.exec(`CREATE SCHEMA ${schema}`)
    await admin.close()
    db = openDb(url, { max: 2, schema })
    await applyGatewaySchema(db)

    // Up to 008, so it seeds both organizations the way it seeded every one.
    const upTo = async (stop: string) => {
      before = await mkdtemp(join(tmpdir(), 'cp-before-definitions-'))
      for (const file of await readdir(migrationsDir())) {
        if (file.endsWith('.sql') && file < stop) {
          await copyFile(join(migrationsDir(), file), join(before, file))
        }
      }
      await migrate(db, before)
      await rm(before, { recursive: true, force: true })
    }
    await upTo('008')
    for (const org of [UNTOUCHED, EDITED]) {
      await db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [org])
      await db.run(
        `INSERT INTO org_routing (org_id, default_tier, classifier_model) VALUES ($1, 't3', 'h')`,
        [org],
      )
    }
    await upTo('011')

    const taskType = await db.get<{ id: string }>(
      `SELECT id FROM org_signals WHERE org_id = $1 AND name = 'task_type'`,
      [EDITED],
    )
    await db.run(
      `UPDATE org_signal_values SET description = 'our own words' WHERE signal_id = $1 AND value = 'coding:plan'`,
      [taskType!.id],
    )
    await db.run(
      `INSERT INTO org_signal_values (id, signal_id, value, description, position) VALUES ('sgv_strategy', $1, 'strategy', '', 10)`,
      [taskType!.id],
    )
    await db.run(
      `UPDATE org_signals SET description = 'how big, in our terms' WHERE org_id = $1 AND name = 'complexity'`,
      [EDITED],
    )

    const applied = await migrate(db)
    expect(applied.applied[0]).toEqual('011_signal_definitions.sql')
  }, 60_000)

  afterAll(async () => {
    const cleaner = openDb(url, { max: 1 })
    await cleaner.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await cleaner.close()
    await db?.close()
  })

  it('gives an untouched copy of the seed exactly the new seed', async () => {
    const template = await readTemplate(db)
    expect(await signalsOf(db, UNTOUCHED)).toEqual(template?.document.signals)
    const taskType = (template?.document.signals as Signal[]).find((s) => s.name === 'task_type')!
    expect(taskType.values.every((v) => v.description !== '')).toBe(true)
  })

  it('fills in what the organization left as seeded and keeps what it wrote', async () => {
    const template = (await readTemplate(db))?.document.signals as Signal[]
    const seeded = (name: string) => template.find((s) => s.name === name)!
    const signals = await signalsOf(db, EDITED)
    const taskType = signals.find((s) => s.name === 'task_type')!
    const complexity = signals.find((s) => s.name === 'complexity')!

    expect(taskType.description).toEqual(seeded('task_type').description)
    const value = (name: string) => taskType.values.find((v) => v.name === name)!
    expect(value('coding:plan').description).toEqual('our own words')
    expect(value('strategy').description).toEqual('')
    expect(value('coding:explore').description).toEqual(
      seeded('task_type').values.find((v) => v.name === 'coding:explore')!.description,
    )

    expect(complexity.description).toEqual('how big, in our terms')
    expect(complexity.values).toEqual(seeded('complexity').values)
  })
})
