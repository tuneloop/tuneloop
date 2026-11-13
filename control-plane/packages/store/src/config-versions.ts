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
import type { ConfigRows } from '@tuneloop/cp-config'
import { restoreConfigRows } from './config-restore'
import type { DB, PgHandle } from './db'
import type { RoutingSource } from './orgs'

export interface Version {
  version: number
  publishedBy: string | null
  publishedAt: Date
  label: string | null
  /** Whether this is the one the gateway is being told to run. */
  active: boolean
  /** Whether its rows were kept, so rolling back to it can restore them. */
  restorable: boolean
}

export async function listVersions(db: DB, orgId: string, limit = 50): Promise<Version[]> {
  return db.all<Version>(
    `SELECT v.version, v.published_by AS "publishedBy", v.published_at AS "publishedAt", v.label,
            (o.active_config_version = v.version) AS active,
            (s.version IS NOT NULL) AS restorable
       FROM org_config_versions v
       JOIN organizations o ON o.id = v.org_id
       LEFT JOIN config_version_sources s ON s.org_id = v.org_id AND s.version = v.version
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

/** What a version was compiled from, kept beside it. */
export interface VersionSource {
  rows: ConfigRows
  routingSource: RoutingSource
}

export interface PublishInput {
  orgId: string
  compiled: unknown
  publishedBy: string | null
  label: string | null
  /** The rows `compiled` was made from. Absent, the version cannot be restored
   * -- only for a snapshot that came from somewhere other than the rows. */
  source?: VersionSource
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
      if (input.source) {
        await tx.run(
          `INSERT INTO config_version_sources (org_id, version, rows, routing_source) VALUES ($1, $2, $3, $4)`,
          [input.orgId, version, JSON.stringify(input.source.rows), input.source.routingSource],
        )
      }
      await tx.run(`UPDATE organizations SET active_config_version = $2 WHERE id = $1`, [input.orgId, version])
      return version
    }),
  )
}

/** The rows a version was compiled from, or null for one published without them. */
export async function readVersionSource(db: DB, orgId: string, version: number): Promise<VersionSource | null> {
  const row = await db.get<VersionSource>(
    `SELECT rows, routing_source AS "routingSource" FROM config_version_sources WHERE org_id = $1 AND version = $2`,
    [orgId, version],
  )
  return row ?? null
}

/**
 * Return to a version already published: its rows become the draft again, and
 * the organization is pointed at it.
 *
 * Restoring the rows is what keeps a rollback from being undone by accident.
 * Moving only the pointer would leave the draft holding everything rolled away
 * from, one Publish from going live again. So whatever the draft held that was
 * not published is discarded -- which makes rolling back to the version
 * already running exactly "discard my changes".
 *
 * `missing` is a version this organization never published, and `untracked`
 * one whose rows were not kept (published before they were, or not from the
 * rows at all); neither changes anything.
 */
export async function rollbackTo(
  db: DB,
  orgId: string,
  version: number,
): Promise<'restored' | 'missing' | 'untracked'> {
  return db.tx(async (tx) => {
    const exists = await tx.get(`SELECT 1 FROM org_config_versions WHERE org_id = $1 AND version = $2`, [
      orgId,
      version,
    ])
    if (!exists) return 'missing'
    const source = await readVersionSource(tx, orgId, version)
    if (!source) return 'untracked'
    await restoreConfigRows(tx, orgId, source.rows)
    await tx.run(`UPDATE organizations SET active_config_version = $2, routing_source = $3 WHERE id = $1`, [
      orgId,
      version,
      source.routingSource,
    ])
    return 'restored'
  })
}
