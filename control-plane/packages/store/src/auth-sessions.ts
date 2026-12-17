/**
 * Server-side login sessions.
 *
 * The browser carries a random id in an httpOnly cookie; this table is what it
 * means. `findValidAuthSession` runs on every API request, so it is one
 * indexed lookup joined to `users`, and it returns the whole viewer -- id, org
 * and role -- because every route needs all three and a second query for the
 * role would be a second chance to read it from somewhere else.
 */
import type { DB } from './db'
import { newSecret } from './ids'
import type { OrgRole, User } from './users'

/** How long a login lasts before the cookie must be re-earned. */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

/**
 * Only refresh `last_seen_at` when it is already this stale. The guard hook
 * resolves a session on every request, so an unconditional write turns every
 * read into a write -- a page firing a dozen calls becomes a dozen row
 * updates. All the field answers is "active recently", so collapsing a burst
 * to at most one write loses nothing.
 */
const LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000

/** The viewer, as every route sees it. */
export interface SessionUser {
  id: string
  orgId: string
  email: string
  name: string | null
  role: OrgRole
  /** The team they are on now, or null (docs/internal/metrics.md §2). */
  teamId: string | null
}

/** Mint a session for a freshly-authenticated user; returns the cookie value. */
export async function createAuthSession(db: DB, userId: string): Promise<string> {
  const id = newSecret()
  await db.run(
    `INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1, $2, now() + $3::double precision * interval '1 millisecond')`,
    [id, userId, String(SESSION_TTL_MS)],
  )
  return id
}

/**
 * Resolve a cookie to its viewer, or undefined when the session is missing,
 * forged, expired, or the account is no longer active.
 *
 * `u.status = 'active'` is the instant-suspension property: moving a row off
 * active cuts every cookie that user holds on the next request, with no need
 * to find and delete session rows. Expiry is compared in the database against
 * `now()` rather than in the process against a parsed string -- the column is
 * `timestamptz`, so there is no timezone in the comparison to get wrong.
 */
export async function findValidAuthSession(db: DB, id: string | null | undefined): Promise<SessionUser | undefined> {
  if (!id) return undefined
  const user = await db.get<SessionUser>(
    `SELECT u.id, u.org_id AS "orgId", u.email, u.name, u.role, m.team_id AS "teamId"
       FROM auth_sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN team_memberships m ON m.org_id = u.org_id AND m.user_id = u.id AND m.valid_to IS NULL
      WHERE s.id = $1 AND s.expires_at > now() AND u.status = 'active'`,
    [id],
  )
  // Throttled, and the guard is evaluated in the database -- so concurrent
  // requests race safely and at most one of them writes.
  if (user) {
    await db.run(
      `UPDATE auth_sessions SET last_seen_at = now()
        WHERE id = $1 AND last_seen_at < now() - $2::double precision * interval '1 millisecond'`,
      [id, String(LAST_SEEN_THROTTLE_MS)],
    )
  }
  return user
}

/** End a session (logout). Idempotent -- deleting an unknown id is a no-op. */
export async function deleteAuthSession(db: DB, id: string): Promise<void> {
  await db.run(`DELETE FROM auth_sessions WHERE id = $1`, [id])
}

/**
 * End every session a user holds. What a password change calls, so a stolen
 * cookie stops working at the moment the theft is noticed rather than when it
 * expires.
 */
export async function deleteUserAuthSessions(db: DB, userId: string): Promise<void> {
  await db.run(`DELETE FROM auth_sessions WHERE user_id = $1`, [userId])
}

/** Drop expired rows. Nothing depends on this for correctness -- the query
 * already filters on `expires_at` -- so it is housekeeping, run on a timer. */
export async function sweepExpiredSessions(db: DB): Promise<number> {
  return db.run(`DELETE FROM auth_sessions WHERE expires_at < now()`)
}

export type { User }
