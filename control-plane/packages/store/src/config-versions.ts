/**
 * Published snapshots, and the pointer the gateway follows.
 *
 * `org_config_versions` and `organizations.active_config_version` live in the
 * **gateway's** migration ledger, because the gateway reads them. This module
 * writes them, which is a different question: the control plane is the only
 * thing that publishes, and the gateway is the only thing that reads on the
 * request path.
 *
 * Rows are never updated. A change is a new version, which is what makes
 * rollback one `UPDATE` and what lets a replay say which configuration a
 * request was actually served under.
 */
import type { DB, PgHandle } from './db'

export interface Version {
  version: number
  publishedBy: string | null
  publishedAt: Date
  label: string | null
  /** Whether this is the one the gateway is being told to run. */
  active: boolean
}

export async function listVersions(db: DB, orgId: string, limit = 50): Promise<Version[]> {
  return db.all<Version>(
    `SELECT v.version, v.published_by AS "publishedBy", v.published_at AS "publishedAt", v.label,
            (o.active_config_version = v.version) AS active
       FROM org_config_versions v
       JOIN organizations o ON o.id = v.org_id
      WHERE v.org_id = $1
      ORDER BY v.version DESC
      LIMIT $2`,
    [orgId, limit],
  )
}

export async function readVersion(db: DB, orgId: string, version: number): Promise<unknown | null> {
  const row = await db.get<{ compiled: unknown }>(
    `SELECT compiled FROM org_config_versions WHERE org_id = $1 AND version = $2`,
    [orgId, version],
  )
  return row?.compiled ?? null
}

/** Serializes publishing per organization -- see `publishSnapshot`. */
function publishLock(orgId: string): string {
  return `cp-publish:${orgId}`
}

export interface PublishInput {
  orgId: string
  compiled: unknown
  publishedBy: string | null
  label: string | null
}

/**
 * Write a new version and point the organization at it.
 *
 * Under an advisory lock keyed on the organization, and the lock is doing real
 * work rather than being defensive: the version number is `max + 1` read from
 * the same table it is about to be written to, so two publishes racing would
 * both read `7` and the second would fail on the primary key -- turning a
 * double-click into a 500. Serializing per organization makes the second one
 * wait and become version 8. Publishing is rare and per-tenant, so a lock costs
 * nothing.
 *
 * The insert and the pointer move are one transaction. Separated, a failure
 * between them leaves a version nobody runs (harmless) or a pointer naming a
 * version that does not exist (refused by the composite foreign key, and a 500
 * where a rollback was meant).
 */
export async function publishSnapshot(db: PgHandle, input: PublishInput): Promise<number> {
  return db.withAdvisoryLock(publishLock(input.orgId), (locked) =>
    locked.tx(async (tx) => {
      const next = await tx.get<{ version: number }>(
        `SELECT COALESCE(MAX(version) + 1, 1)::bigint AS version
           FROM org_config_versions WHERE org_id = $1`,
        [input.orgId],
      )
      const version = Number(next?.version ?? 1)
      await tx.run(
        `INSERT INTO org_config_versions (org_id, version, compiled, published_by, label)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.orgId, version, JSON.stringify(input.compiled), input.publishedBy, input.label],
      )
      await tx.run(`UPDATE organizations SET active_config_version = $2 WHERE id = $1`, [
        input.orgId,
        version,
      ])
      return version
    }),
  )
}

/**
 * Point the organization at a version it already published.
 *
 * One `UPDATE`, which is the property the immutable-versions design was chosen
 * for. Returns false for a version this organization never published -- the
 * composite foreign key would refuse it anyway, and a checked `false` is a 404
 * where the constraint violation is a 500.
 */
export async function rollbackTo(db: DB, orgId: string, version: number): Promise<boolean> {
  const exists = await db.get(`SELECT 1 FROM org_config_versions WHERE org_id = $1 AND version = $2`, [
    orgId,
    version,
  ])
  if (!exists) return false
  return (await db.run(`UPDATE organizations SET active_config_version = $2 WHERE id = $1`, [
    orgId,
    version,
  ])) > 0
}
