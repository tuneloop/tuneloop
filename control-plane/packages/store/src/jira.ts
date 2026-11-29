/**
 * An organization's Jira: its connection, the poll's claim, the 404 cache, and
 * its tickets' authoritative snapshot (docs/artifacts.md §7).
 *
 * The connection is `org_jira` (control-plane ledger, migration 018): one Jira
 * Cloud site, a service account's email, and its API token sealed under the
 * organization's id as provider credentials and the GitHub App's key are, and
 * **never read back to a caller**. Only the poll and the connection check open
 * it (`jiraConfigOf`).
 *
 * Tickets are `artifacts` rows (gateway ledger, migration 071), written the way
 * enterprise's authoritative tier writes them (`packages/store/src/store.ts`,
 * `applyTicketAuthoritativeTx`, as a REST `snapshot`).
 */
import { SealError, type MasterKey, type Sealed } from '@tuneloop/cp-config'
import type { DB } from './db'
import { JiraApiError, jiraBrowseUrl, type JiraConfig } from './jira-gateway'
import { COMPLETED_STATES, type ParsedIssue } from './jira-issue'
import { ticketId } from './ticket-keys'

/**
 * How long a recorded Jira 404 keeps a key from being asked about or linked:
 * enterprise's `MISSING_KEY_RECHECK_MS`. Long, because the case it exists for is a
 * typo that will never resolve, and not forever, because `PROJ-1116` can be a
 * real ticket next quarter.
 */
export const MISSING_KEY_RECHECK_DAYS = 30

/**
 * `producer` on a row the poll wrote, as enterprise stamps its authoritative
 * tier: no session's, so no session's re-analysis sweeps it.
 */
export const JIRA_PRODUCER = 'jira-connector'

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

/** What Settings shows of a connection. No token is in it. */
export interface JiraConnection {
  siteUrl: string
  email: string
  setAt: string
  /** Who set it: their name, else their email; null once they're gone. */
  setBy: string | null
  /** When the last pass that succeeded started: when tickets were last updated from Jira. */
  polledAt: string | null
  /** What went wrong with the latest pass, in words for Settings. */
  pollError: string | null
}

/**
 * A site URL as someone types it, as `https://<site>.atlassian.net` with no
 * path and no trailing slash; null when it names no Jira Cloud site. A bare
 * site name is taken as `<name>.atlassian.net`, and a pasted board or issue
 * link is cut to its host. Jira Cloud only (§2), which also keeps the check
 * and the poll from being pointed at any other host with the token.
 */
export function normalizeJiraSite(raw: string): string | null {
  const typed = raw.trim()
  if (!typed) return null
  const withHost = /^[a-z0-9-]+$/i.test(typed) ? `${typed}.atlassian.net` : typed
  let url: URL
  try {
    url = new URL(/^[a-z]+:\/\//i.test(withHost) ? withHost : `https://${withHost}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase()
  if (!/^[a-z0-9][a-z0-9-]*\.atlassian\.net$/.test(host)) return null
  return `https://${host}`
}

/**
 * Keep the organization's Jira connection, its token sealed under the
 * organization, replacing any it had. Sealed and opened again before it is
 * written, as `sealChecked` does for provider credentials, so a seal that does
 * not round-trip fails here rather than at the first poll.
 *
 * A changed site starts the re-read window afresh; any save makes the poll due
 * at once and clears the last error, so a fixed token shows as fixed soon.
 */
export async function saveJira(
  db: DB,
  key: MasterKey,
  orgId: string,
  input: { siteUrl: string; email: string; apiToken: string },
  setBy: string | null,
): Promise<void> {
  const sealed = key.seal(input.apiToken, orgId)
  if (key.open(sealed, orgId) !== input.apiToken) {
    throw new SealError('aead', 'the API token did not survive a seal-and-open round trip')
  }
  await db.run(
    `INSERT INTO org_jira (org_id, site_url, email, api_token, set_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO UPDATE SET
       site_url = excluded.site_url, email = excluded.email, api_token = excluded.api_token,
       set_by = excluded.set_by, set_at = now(), claimed_at = NULL, poll_error = NULL,
       polled_at = CASE WHEN org_jira.site_url = excluded.site_url THEN org_jira.polled_at END`,
    [orgId, input.siteUrl, input.email, JSON.stringify(sealed), setBy],
  )
}

/** What Settings shows. Null when the organization has connected no Jira. */
export async function jiraConnection(db: DB, orgId: string): Promise<JiraConnection | null> {
  const row = await db.get<{
    siteUrl: string
    email: string
    setAt: Date
    setBy: string | null
    polledAt: Date | null
    pollError: string | null
  }>(
    `SELECT j.site_url AS "siteUrl", j.email, j.set_at AS "setAt", coalesce(u.name, u.email) AS "setBy",
            j.polled_at AS "polledAt", j.poll_error AS "pollError"
       FROM org_jira j
       LEFT JOIN users u ON u.id = j.set_by AND u.org_id = j.org_id
      WHERE j.org_id = $1`,
    [orgId],
  )
  if (!row) return null
  return {
    siteUrl: row.siteUrl,
    email: row.email,
    setAt: new Date(row.setAt).toISOString(),
    setBy: row.setBy,
    polledAt: row.polledAt ? new Date(row.polledAt).toISOString() : null,
    pollError: row.pollError,
  }
}

/** The connection with its token opened, for the poll and the check only. Null when there is none. */
export async function jiraConfigOf(db: DB, key: MasterKey, orgId: string): Promise<JiraConfig | null> {
  const row = await db.get<{ site_url: string; email: string; api_token: Sealed }>(
    `SELECT site_url, email, api_token FROM org_jira WHERE org_id = $1`,
    [orgId],
  )
  if (!row) return null
  return { siteUrl: row.site_url, apiEmail: row.email, apiToken: key.open(row.api_token, orgId) }
}

/** Forget the connection. Tickets already read stay, as they were last read. */
export async function disconnectJira(db: DB, orgId: string): Promise<boolean> {
  return (await db.run(`DELETE FROM org_jira WHERE org_id = $1`, [orgId])) > 0
}

/**
 * A Jira failure in words for Settings, or null for one that isn't Jira's
 * (a database error, a bug), which the caller logs and says generally.
 */
export function jiraProblem(error: unknown): string | null {
  if (error instanceof JiraApiError) {
    if (error.status === 401) return 'Jira refused the email and API token (401). Check them, or make a new token.'
    if (error.status === 403)
      return 'Jira refused this account (403). Check that it can browse the projects your tickets are in.'
    if (error.status === 404) return 'No Jira site answered at this address (404). Check the site URL.'
    if (error.status === 429) return 'Jira asked for fewer requests (429). It will be tried again shortly.'
    if (error.status >= 500) return `Jira had a problem of its own (${error.status}). It will be tried again shortly.`
    return `Jira answered with an error (${error.status}).`
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    return 'Jira took too long to answer. It will be tried again shortly.'
  // fetch's own failure (no such host, refused, TLS): a TypeError with this
  // message. Any other TypeError is a bug, and is not Jira's to explain.
  if (error instanceof TypeError && error.message === 'fetch failed')
    return 'Jira could not be reached. Check the site URL.'
  return null
}

// ---------------------------------------------------------------------------
// The poll's claim
// ---------------------------------------------------------------------------

export interface JiraClaim {
  orgId: string
  /** When this pass started: its claim. */
  startedAt: Date
  /** When the last pass that succeeded started; null before the first. */
  lastPolledAt: Date | null
}

/**
 * Claim every connected organization whose latest pass started at least
 * `intervalSeconds` ago, or never: the claim is the start of its pass, so two
 * control planes don't both poll one site.
 */
export async function claimJiraPolls(db: DB, intervalSeconds: number): Promise<JiraClaim[]> {
  return db.all<JiraClaim>(
    `UPDATE org_jira SET claimed_at = now()
      WHERE claimed_at IS NULL OR claimed_at <= now() - make_interval(secs => $1)
     RETURNING org_id AS "orgId", claimed_at AS "startedAt", polled_at AS "lastPolledAt"`,
    [intervalSeconds],
  )
}

/** Record a pass: on success when it started (the next pass re-reads from there), else only what went wrong. */
export async function finishJiraPoll(
  db: DB,
  orgId: string,
  outcome: { startedAt: Date } | { error: string },
): Promise<void> {
  if ('error' in outcome) {
    await db.run(`UPDATE org_jira SET poll_error = $2 WHERE org_id = $1`, [orgId, outcome.error])
  } else {
    await db.run(`UPDATE org_jira SET polled_at = $2, poll_error = NULL WHERE org_id = $1`, [orgId, outcome.startedAt])
  }
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

/**
 * The organization's ticket keys: those never read from Jira, and those read
 * before. "Read" is a snapshot's `source_updated_at` in `details`, which a row
 * written from a key alone (a PR's ticket, a session's commit) does not carry.
 */
export async function ticketKeys(db: DB, orgId: string): Promise<{ unread: string[]; read: string[] }> {
  const rows = await db.all<{ key: string; read: boolean }>(
    `SELECT substring(id FROM '^jira:(.+)$') AS key, coalesce(details ? 'source_updated_at', false) AS read
       FROM artifacts WHERE org_id = $1 AND kind = 'ticket' AND id LIKE 'jira:%'
      ORDER BY id`,
    [orgId],
  )
  return { unread: rows.filter((r) => !r.read).map((r) => r.key), read: rows.filter((r) => r.read).map((r) => r.key) }
}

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

/** Record a definitive 404; the re-check window restarts. Enterprise's `recordMissingKey`. */
export async function recordMissingKey(db: DB, orgId: string, key: string): Promise<void> {
  await db.run(
    `INSERT INTO jira_missing_keys (org_id, key, checked_at) VALUES ($1, $2, now())
     ON CONFLICT (org_id, key) DO UPDATE SET checked_at = excluded.checked_at`,
    [orgId, key],
  )
}

/**
 * Drop a ticket Jira doesn't know, as enterprise drops a sighted key that 404s:
 * its row, its session links and its PR links. Nothing else names it: its block
 * rows are derived from `pr_ticket` (`block_artifacts_resolved`).
 */
export async function dropTicket(db: DB, orgId: string, key: string): Promise<void> {
  const id = ticketId(key)
  await db.tx(async (tx) => {
    await tx.run(`DELETE FROM artifacts WHERE org_id = $1 AND id = $2 AND kind = 'ticket'`, [orgId, id])
    await tx.run(`DELETE FROM session_artifacts WHERE org_id = $1 AND artifact_id = $2`, [orgId, id])
    await tx.run(`DELETE FROM pr_ticket WHERE org_id = $1 AND ticket_id = $2`, [orgId, id])
  })
}

/** What a snapshot did: moved the row, was older than it, or found no row. */
export type TicketApplyResult = 'applied' | 'stale' | 'unknown_key'

/**
 * Monotonic status ranks: enterprise's `STATUS_RANK` (`core/src/store/types.ts`),
 * read only on a tie with no freshness to order it.
 */
const STATUS_RANK: Record<string, number> = {
  open: 1,
  pushed: 1,
  in_progress: 2,
  closed: 2,
  merged: 3,
  done: 3,
  wont_do: 3,
}

/**
 * Write one issue as Jira reports it now: enterprise's
 * `applyTicketAuthoritativeTx` with `observation = 'snapshot'`.
 *
 * - **Bidirectional.** Done → reopened is normal Jira workflow, so status may
 *   move backwards here.
 * - **`completed_at` follows the status:** Jira's `resolutiondate` while it is
 *   done (`COMPLETED_STATES`), cleared on a reopen or a move to won't do.
 * - **Ordered by Jira's own `updated`,** kept as `details.source_updated_at`:
 *   an older snapshot changes nothing. An equal one is the same state read
 *   again, and has full authority.
 * - **Details merged,** stored first, so a field this tier doesn't own survives.
 * - **Never discovers,** unless `insert`: a row is made only for an ancestor
 *   the climb found, as the plan says (§7).
 *
 * The row is taken `FOR UPDATE`: the merge and the gate both read it.
 */
export async function applyTicketSnapshot(
  db: DB,
  orgId: string,
  siteUrl: string,
  issue: ParsedIssue,
  opts: { insert?: boolean } = {},
): Promise<TicketApplyResult> {
  return db.tx(async (tx) => {
    const id = ticketId(issue.key)
    const key = issue.key.toUpperCase()
    if (opts.insert) {
      await tx.run(
        `INSERT INTO artifacts (org_id, id, kind, ident, source, producer)
         VALUES ($1, $2, 'ticket', $3, 'jira', $4) ON CONFLICT (org_id, id) DO NOTHING`,
        [orgId, id, key, JIRA_PRODUCER],
      )
    }
    const row = await tx.get<{
      status: string | null
      completed_at: Date | null
      details: Record<string, unknown> | null
    }>(`SELECT status, completed_at, details FROM artifacts WHERE org_id = $1 AND id = $2 FOR UPDATE`, [orgId, id])
    if (!row) return 'unknown_key'

    const stored = row.details ?? {}
    const storedUpdatedAt = typeof stored.source_updated_at === 'string' ? stored.source_updated_at : null
    // Plain string compare: both are Z-suffixed ISO-8601 (`isoTs`), so
    // lexicographic order is chronological order.
    if (storedUpdatedAt && issue.updatedAt && issue.updatedAt < storedUpdatedAt) return 'stale'
    const newer = storedUpdatedAt !== null && issue.updatedAt !== undefined && issue.updatedAt > storedUpdatedAt
    const firstAuthoritative = storedUpdatedAt === null && issue.updatedAt !== undefined
    // A snapshot is a fresh read of the whole issue: an equal timestamp means
    // Jira has not changed since we last looked, not that two writes raced.
    const sameStamp = storedUpdatedAt !== null && issue.updatedAt !== undefined && issue.updatedAt === storedUpdatedAt
    const fullAuthority = newer || firstAuthoritative || sameStamp

    // Status. With authority the incoming state simply wins; without it (no
    // `updated` to order by) it must clear the monotonic bar.
    let status = row.status
    if (issue.state) {
      const rank = (s: string | null) => (s ? (STATUS_RANK[s] ?? 0) : 0)
      if (fullAuthority || rank(issue.state) >= rank(row.status)) status = issue.state
    }

    // completed_at follows from the status just decided: set iff it is done.
    let completedAt: Date | string | null = row.completed_at
    if (status && (COMPLETED_STATES as ReadonlySet<string>).has(status)) {
      completedAt = fullAuthority
        ? (issue.resolvedAt ?? row.completed_at)
        : (row.completed_at ?? issue.resolvedAt ?? null)
    } else if (status && fullAuthority) {
      // The reopen. Only with real authority: without it, clearing would be an
      // unordered regression.
      completedAt = null
    }

    const details: Record<string, unknown> = { ...stored, ...issue.details }
    if (issue.updatedAt) details.source_updated_at = issue.updatedAt

    const parentKey = typeof issue.details.parent_key === 'string' ? issue.details.parent_key : null
    // The issue's own read is the authority on its parent (every read asks for
    // the `parent` field): with none, it has left its epic, and the parent the
    // merge above would carry over from the last read goes, so its spend stops
    // rolling up there. Enterprise's merge kept the old one.
    if (!parentKey) {
      delete details.parent_key
      delete details.parent_issuetype
      delete details.parent_summary
    }
    const parentId = parentKey && parentKey !== key ? ticketId(parentKey) : null
    const points = typeof issue.details.story_points === 'number' ? issue.details.story_points : null

    await tx.run(
      `UPDATE artifacts
          SET kind = 'ticket',
              status = $3,
              completed_at = $4,
              title = COALESCE($5::text, title),
              owner = COALESCE($6::text, owner),
              complexity = COALESCE($7::double precision, complexity),
              complexity_basis = COALESCE($8::text, complexity_basis),
              created_at = COALESCE($9::timestamptz, created_at),
              ident = COALESCE($10::text, ident),
              parent_artifact_id = $11::text,
              external_id = COALESCE($12::text, external_id),
              source = 'jira',
              details = $13,
              producer = $14,
              updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [
        orgId,
        id,
        status,
        completedAt,
        issue.title ?? null,
        typeof issue.details.assignee_display_name === 'string' ? issue.details.assignee_display_name : null,
        points,
        points !== null ? 'story_points' : null,
        // Not gated on authority: `created` is immutable in Jira.
        issue.createdAt ?? null,
        key,
        parentId,
        jiraBrowseUrl(siteUrl, key),
        JSON.stringify(details),
        JIRA_PRODUCER,
      ],
    )

    // A stub parent, so `parent_artifact_id` resolves to a row. DO NOTHING: a
    // real parent is always richer than this. The climb reads it whole; until
    // then it carries the type the child's payload named, and, having no
    // `source_updated_at`, the next pass reads it as never read.
    if (parentId) {
      const parentType = typeof issue.details.parent_issuetype === 'string' ? issue.details.parent_issuetype : null
      await tx.run(
        `INSERT INTO artifacts (org_id, id, kind, ident, source, title, details, producer)
         VALUES ($1, $2, 'ticket', $3, 'jira', $4, $5, $6)
         ON CONFLICT (org_id, id) DO NOTHING`,
        [
          orgId,
          parentId,
          parentKey,
          typeof issue.details.parent_summary === 'string' ? issue.details.parent_summary : null,
          JSON.stringify({ issue_key: parentKey, ...(parentType ? { issuetype: parentType } : {}) }),
          JIRA_PRODUCER,
        ],
      )
    }
    return 'applied'
  })
}
