/**
 * Two migration runners, one database.
 *
 * `TBD.md` opened this as a known hazard when R2 put `organizations` in the
 * gateway's ledger while `docs/control-plane.md` also listed it under C0.
 * The rule taken was ownership by reader, and the two constraints it implies
 * are asserted here rather than left to a deployment to discover: **the
 * control plane must not create `organizations`**, and **its ledger must not
 * be `schema_migrations`**.
 *
 * The second one is worth stating precisely, because `TBD.md` guessed at the
 * mechanism and guessed wrong. The two runners would not collide on a key --
 * the gateway records a bare stem (`001_init`) and this one records a filename
 * (`001_users.sql`), so they would coexist in one table by accident. What
 * actually breaks is the *shape*: the gateway's ledger is
 * `schema_migrations(version text primary key, ...)` and this one is
 * `(name text primary key, ...)`. A `CREATE TABLE IF NOT EXISTS` under a
 * shared name silently keeps whichever ran first, and the other runner's
 * insert then fails on a column that does not exist. The last test here
 * demonstrates that, so the reason the names differ is written down as an
 * executable fact rather than as a belief about primary keys.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openDb, type PgHandle } from './db'
import { applyGatewaySchema, gatewaySchemaPresent, GATEWAY_LEDGER } from './gateway-schema'
import { checkUniqueNumbering, LEDGER, migrate } from './migrate'
import { createTestDb, type TestDb } from './test-db'

describe('unique numbering', () => {
  it('accepts a clean directory', () => {
    expect(() => checkUniqueNumbering(['001_a.sql', '002_b.sql', '010_c.sql'])).not.toThrow()
  })

  it('refuses two files claiming one number', () => {
    // The sister project has 018 three times over from parallel branches. Two
    // files that sort adjacently and claim the same number apply in an order
    // nobody chose.
    expect(() => checkUniqueNumbering(['001_a.sql', '002_b.sql', '002_c.sql'])).toThrow(/duplicate migration numbers/)
  })

  it('refuses a file with no number at all', () => {
    expect(() => checkUniqueNumbering(['fixup.sql'])).toThrow(/does not start with a number/)
  })

  it('holds for the directory that actually ships', async () => {
    const { readdir } = await import('node:fs/promises')
    const { migrationsDir } = await import('./migrate')
    const files = (await readdir(migrationsDir())).filter((f) => f.endsWith('.sql'))
    expect(files.length).toBeGreaterThan(0)
    expect(() => checkUniqueNumbering(files)).not.toThrow()
  })
})

describe('the two ledgers', () => {
  let test: TestDb

  beforeAll(async () => {
    test = await createTestDb()
  }, 120_000)

  afterAll(async () => {
    await test?.close()
  })

  it('records itself in its own table, not the gateway one', async () => {
    const mine = await test.db.all<{ name: string }>(`SELECT name FROM ${LEDGER} ORDER BY name`)
    const theirs = await test.db.all<{ version: string }>(`SELECT version FROM ${GATEWAY_LEDGER} ORDER BY version`)
    expect(mine.map((r) => r.name)).toContain('001_users.sql')
    expect(theirs.map((r) => r.version)).toContain('001_init')
    // Neither empty -- both runners actually ran -- and disjoint, so neither
    // has recorded work it did not do.
    expect(mine.length).toBeGreaterThan(0)
    expect(theirs.length).toBeGreaterThan(0)
    expect(LEDGER).not.toBe(GATEWAY_LEDGER)
    const overlap = mine.map((r) => r.name).filter((n) => theirs.some((t) => t.version === n))
    expect(overlap).toEqual([])
  })

  it('does not create the table the gateway owns', async () => {
    // `organizations` came from the gateway's set. If this package ever
    // creates it too, the two definitions drift and the gateway reads a shape
    // it did not write.
    const { readFile, readdir } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const { migrationsDir } = await import('./migrate')
    const dir = migrationsDir()
    for (const file of await readdir(dir)) {
      if (!file.endsWith('.sql')) continue
      const sql = await readFile(join(dir, file), 'utf8')
      expect(/create\s+table\s+(if\s+not\s+exists\s+)?organizations/i.test(sql), file).toBe(false)
    }
  })

  it('is idempotent -- a second run applies nothing', async () => {
    const again = await migrate(test.db)
    expect(again.applied).toEqual([])
    expect(again.alreadyApplied).toBeGreaterThan(0)
  })

  it('the foreign key into the gateway table actually bites', async () => {
    await expect(
      test.db.run(`INSERT INTO users (id, org_id, email) VALUES ($1, $2, $3)`, [
        'usr_orphan',
        'org_does_not_exist',
        'orphan@example.test',
      ]),
    ).rejects.toThrow()
  })

  it('deleting an organization takes its people with it', async () => {
    await test.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)`, [
      'org_cascade',
      'Cascade Co',
      'cascade-co',
    ])
    await test.db.run(`INSERT INTO users (id, org_id, email, status) VALUES ($1, $2, $3, 'active')`, [
      'usr_cascade',
      'org_cascade',
      'cascade@example.test',
    ])
    await test.db.run(`DELETE FROM organizations WHERE id = $1`, ['org_cascade'])
    const left = await test.db.get(`SELECT id FROM users WHERE id = $1`, ['usr_cascade'])
    expect(left).toBeUndefined()
  })
})

describe('running against a database the gateway has not touched', () => {
  let db: PgHandle
  let schema: string
  const url = process.env.TUNELOOP_TEST_DATABASE_URL ?? process.env.DATABASE_URL!

  beforeAll(async () => {
    schema = `cp_bare_${randomBytes(6).toString('hex')}`
    const admin = openDb(url, { max: 1 })
    await admin.exec(`CREATE SCHEMA ${schema}`)
    await admin.close()
    db = openDb(url, { max: 2, schema })
  }, 60_000)

  afterAll(async () => {
    const cleaner = openDb(url, { max: 1 })
    await cleaner.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await cleaner.close()
    await db?.close()
  })

  it('is detectable before anything fails', async () => {
    // What `migrate-cli` checks, so an operator is told `router migrate` has
    // not run rather than that a relation is missing.
    expect(await gatewaySchemaPresent(db)).toBe(false)
  })

  it('fails rather than inventing the table', async () => {
    await expect(migrate(db)).rejects.toThrow(/organizations/)
  })

  it('and succeeds once the gateway has run', async () => {
    await applyGatewaySchema(db)
    expect(await gatewaySchemaPresent(db)).toBe(true)
    const result = await migrate(db)
    expect(result.applied).toContain('001_users.sql')
  })

  it('shows what sharing the gateway ledger name would do', async () => {
    // The gateway's schema is applied by now, so `schema_migrations` exists
    // with a `version` column. This is what this runner's bootstrap would do
    // if `LEDGER` were that name: `IF NOT EXISTS` keeps the existing table, so
    // the create succeeds and says nothing, and the first insert is where it
    // comes apart -- at which point half a migration set has been applied.
    await db.exec(
      `CREATE TABLE IF NOT EXISTS ${GATEWAY_LEDGER} (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    )
    const columns = await db.all<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1`,
      [GATEWAY_LEDGER],
    )
    expect(columns.map((c) => c.column_name)).toContain('version')
    expect(columns.map((c) => c.column_name)).not.toContain('name')
    await expect(db.run(`INSERT INTO ${GATEWAY_LEDGER}(name) VALUES ($1)`, ['001_users.sql'])).rejects.toThrow()
  })
})
