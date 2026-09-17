/**
 * The control plane's migration runner.
 *
 * Numbered `.sql` files, applied in filename order, each in its own
 * transaction, recorded in a ledger table. Two things about it are specific to
 * this repository rather than borrowed:
 *
 * **The ledger is `control_plane_migrations`, not `schema_migrations`.** Two
 * runners share one database here. `router migrate` owns what the data plane
 * queries -- `organizations`, `org_config_versions`, `api_keys`, `requests` --
 * and records itself in `schema_migrations`; this one owns `users`,
 * `auth_sessions`, `invites` and the normalized editing rows. Both ledgers key
 * on a bare file stem, so sharing one table would have this package's `001`
 * and the gateway's `001_init` fight over a primary key and each conclude the
 * other's work was already done.
 *
 * **Numbers are unique or the run fails.** The sister project accumulated
 * 018 three times over from parallel branches; two files that sort adjacently
 * and claim the same number apply in an order nobody chose, and reviewing the
 * second tells you nothing about what the first did. Cheap to check, and the
 * check runs before anything is applied.
 */
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DB, PgHandle } from './db'

/** The ledger. Not `schema_migrations` -- see the module note. */
export const LEDGER = 'control_plane_migrations'

/**
 * Locate this package's migrations. An explicit env var wins (what a container
 * sets); otherwise walk up from this module, which finds the directory both
 * when running from source and from a bundle sitting beside it.
 */
export function migrationsDir(): string {
  const fromEnv = process.env.TUNELOOP_CP_MIGRATIONS_DIR
  if (fromEnv) return resolve(fromEnv)
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 8; i++) {
    for (const candidate of [
      join(dir, 'migrations'),
      join(dir, 'packages', 'store', 'migrations'),
      join(dir, 'control-plane', 'packages', 'store', 'migrations'),
    ]) {
      if (existsSync(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('could not locate the control-plane migrations -- set TUNELOOP_CP_MIGRATIONS_DIR')
}

export interface MigrateResult {
  applied: string[]
  alreadyApplied: number
}

/**
 * Refuse a directory where two files claim one number.
 *
 * Exported so a test can assert on it without a database: the failure it
 * guards against arrives by merge, not by anyone running a migration.
 */
export function checkUniqueNumbering(files: string[]): void {
  const byNumber = new Map<string, string[]>()
  for (const f of files) {
    const n = /^(\d+)/.exec(f)?.[1]
    if (!n) throw new Error(`migration ${f} does not start with a number`)
    byNumber.set(n, [...(byNumber.get(n) ?? []), f])
  }
  const collisions = [...byNumber.entries()].filter(([, fs]) => fs.length > 1)
  if (collisions.length > 0) {
    const detail = collisions.map(([n, fs]) => `${n}: ${fs.join(', ')}`).join('; ')
    throw new Error(`duplicate migration numbers -- ${detail}`)
  }
}

export async function migrate(db: PgHandle, dir = migrationsDir()): Promise<MigrateResult> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  checkUniqueNumbering(files)

  // Not itself a migration: it is the table that records them.
  await db.exec(`CREATE TABLE IF NOT EXISTS ${LEDGER} (
    name       TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`)

  const done = new Set((await db.all<{ name: string }>(`SELECT name FROM ${LEDGER}`)).map((r) => r.name))
  const applied: string[] = []

  for (const file of files) {
    if (done.has(file)) continue
    const sql = await readFile(join(dir, file), 'utf8')
    await db.tx(async (tx: DB) => {
      await tx.exec(sql)
      await tx.run(`INSERT INTO ${LEDGER}(name) VALUES ($1)`, [file])
    })
    applied.push(file)
  }
  return { applied, alreadyApplied: done.size }
}
