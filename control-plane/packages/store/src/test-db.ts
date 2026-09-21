/**
 * The test harness: a real Postgres, one schema per test file.
 *
 * **A missing test database is a hard failure, not a skip.** The sister
 * project guards its store suite with `describe.skipIf(!hasTestDb)` and has no
 * CI, which is a combination that reports green while verifying none of the
 * authorization surface -- the one part of this package where a silent pass is
 * worse than no test at all. So this throws, with the export line to run.
 *
 * A schema rather than a database because creating a schema is milliseconds
 * and creating a database is not, and because the two-ledger arrangement this
 * repository actually deploys -- the gateway's migrations and the control
 * plane's in one database -- is reproduced exactly rather than approximated.
 */
import { randomBytes } from 'node:crypto'
import { openDb, type PgHandle } from './db'
import { applyGatewaySchema } from './gateway-schema'
import { migrate } from './migrate'

export const TEST_DATABASE_URL = process.env.TUNELOOP_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? null

function requireUrl(): string {
  if (TEST_DATABASE_URL) return TEST_DATABASE_URL
  throw new Error(
    'no test database: set TUNELOOP_TEST_DATABASE_URL (or DATABASE_URL) to a Postgres you do not mind being written to, e.g.\n' +
      '  export TUNELOOP_TEST_DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_check"\n' +
      'These tests are the only coverage of the authorization surface; skipping them would report green while verifying nothing.',
  )
}

export interface TestDb {
  db: PgHandle
  schema: string
  /** Drop the schema and close the pools. */
  close(): Promise<void>
}

export async function createTestDb(): Promise<TestDb> {
  const url = requireUrl()
  // Random rather than sequential: two files start within the same
  // millisecond often enough that a timestamp collides, and a collision here
  // is one suite silently running against another's tables.
  const schema = `cp_test_${randomBytes(8).toString('hex')}`

  const admin = openDb(url, { max: 1 })
  await admin.exec(`CREATE SCHEMA ${schema}`)
  await admin.close()

  const db = openDb(url, { max: 4, schema })
  // Order is the deployment's order: `router migrate` first, because
  // `users.org_id` references a table it owns.
  await applyGatewaySchema(db)
  await migrate(db)
  return {
    db,
    schema,
    async close() {
      const cleaner = openDb(url, { max: 1 })
      await cleaner.exec(`DROP SCHEMA ${schema} CASCADE`)
      await cleaner.close()
      await db.close()
    },
  }
}
