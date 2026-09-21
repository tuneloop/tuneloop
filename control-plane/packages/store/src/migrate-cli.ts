#!/usr/bin/env node
/**
 * `pnpm migrate` -- apply the control plane's migrations.
 *
 * It refuses a database the gateway has not migrated, rather than letting the
 * first foreign key fail with `relation "organizations" does not exist`. The
 * fix for that is `router migrate`, which is an init container on the gateway
 * Deployment and is therefore something an operator sequences by deploying,
 * not by running -- so the message says which thing has not happened instead
 * of which table is missing.
 */
import { openDb } from './db'
import { gatewaySchemaPresent } from './gateway-schema'
import { migrate } from './migrate'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is required')
  process.exit(1)
}

const db = openDb(url, { max: 2 })
try {
  if (!(await gatewaySchemaPresent(db))) {
    console.error(
      'the gateway schema is not present: `organizations` does not exist.\n' +
        'The gateway owns that table and migrates it -- run `router migrate` (the init container on the\n' +
        'gateway Deployment) against this database first.',
    )
    process.exit(1)
  }
  const { applied, alreadyApplied } = await migrate(db)
  if (applied.length === 0) console.log(`control plane: up to date (${alreadyApplied} applied)`)
  else console.log(`control plane: applied ${applied.length} -- ${applied.join(', ')}`)
} finally {
  await db.close()
}
