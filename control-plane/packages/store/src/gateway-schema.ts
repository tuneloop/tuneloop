/**
 * The gateway's half of the schema, applied from TypeScript.
 *
 * `organizations` is not this package's table. `router migrate` owns it,
 * because the gateway reads it -- the split is by reader, and it is what keeps
 * a reference from this ledger into one the gateway has never run from
 * failing. But the control plane *depends* on that table: `users.org_id`
 * points at it, and every scoped query joins through it.
 *
 * So a database this package's migrations can run against is one where the
 * gateway's have run first. In production that is an init container. In a test
 * -- a fresh schema per file -- there is no init container, and shelling out
 * to a release binary that may not be built would make a TypeScript suite fail
 * for a Rust reason.
 *
 * This applies the same files, from the same directory, under the same ledger
 * name and the same keys the Rust runner uses (`crates/core/src/store.rs`:
 * `schema_migrations`, keyed on the file stem). That is deliberate rather than
 * convenient: it means a test database is the real two-ledger arrangement and
 * not a simplified one, so a collision between the two numbering schemes shows
 * up here rather than on a cluster. `router migrate` run afterwards finds its
 * work already recorded and does nothing.
 *
 * It reads the directory rather than a list, where the Rust side holds an
 * `include_str!` list it maintains by hand. A file on disk that the Rust list
 * has forgotten is applied here and not there; that is a bug in the list, and
 * this is not the place that would catch it.
 */
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PgHandle } from './db'

/** The gateway's ledger table. Named here so the mismatch is visible. */
export const GATEWAY_LEDGER = 'schema_migrations'

/** Locate `migrations/` at the repository root, above `control-plane/`. */
export function gatewayMigrationsDir(): string {
  const fromEnv = process.env.TUNELOOP_MIGRATIONS_DIR
  if (fromEnv) return resolve(fromEnv)
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 10; i++) {
    const candidate = join(dir, 'migrations')
    // Distinguish the repo-root `migrations/` from this package's own, which
    // sits at the same relative depth from a different starting point.
    if (existsSync(join(candidate, '001_init.sql'))) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error("could not locate the gateway's migrations -- set TUNELOOP_MIGRATIONS_DIR")
}

/**
 * Apply the gateway's migrations, skipping any already recorded. Returns the
 * stems applied.
 */
export async function applyGatewaySchema(db: PgHandle, dir = gatewayMigrationsDir()): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS ${GATEWAY_LEDGER} (
    version    TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`)
  const done = new Set(
    (await db.all<{ version: string }>(`SELECT version FROM ${GATEWAY_LEDGER}`)).map((r) => r.version),
  )
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  const applied: string[] = []
  for (const file of files) {
    const version = file.replace(/\.sql$/, '')
    if (done.has(version)) continue
    const sql = await readFile(join(dir, file), 'utf8')
    await db.tx(async (tx) => {
      await tx.exec(sql)
      await tx.run(`INSERT INTO ${GATEWAY_LEDGER}(version) VALUES ($1) ON CONFLICT DO NOTHING`, [version])
    })
    applied.push(version)
  }
  return applied
}

/**
 * Whether the gateway's schema is present. The control plane's own runner
 * calls this so a database that has never seen `router migrate` fails with
 * that sentence rather than with `relation "organizations" does not exist`
 * from inside a foreign key three files later.
 */
export async function gatewaySchemaPresent(db: PgHandle): Promise<boolean> {
  const row = await db.get<{ present: boolean }>(`SELECT to_regclass('organizations') IS NOT NULL AS present`)
  return row?.present === true
}
