/**
 * An organization's Jira: its connection, the 404 cache, and its tickets'
 * authoritative snapshot (docs/artifacts.md §7).
 */
import type { DB } from './db'

/**
 * How long a recorded Jira 404 keeps a key from being asked about or linked:
 * enterprise's `MISSING_KEY_RECHECK_MS`. Long, because the case it exists for is a
 * typo that will never resolve, and not forever, because `PROJ-1116` can be a
 * real ticket next quarter.
 */
export const MISSING_KEY_RECHECK_DAYS = 30

/**
 * Which of `keys` Jira told this organization, within the re-check window, that
 * it does not know. Enterprise's `Store.missingKeys`, per organization.
 */
export async function missingKeys(db: DB, orgId: string, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set()
  const rows = await db.all<{ key: string }>(
    `SELECT key FROM jira_missing_keys
      WHERE org_id = $1 AND key = ANY($2::text[]) AND checked_at >= now() - make_interval(days => $3)`,
    [orgId, keys, MISSING_KEY_RECHECK_DAYS],
  )
  return new Set(rows.map((r) => r.key))
}
