/**
 * Accounts.
 *
 * Every row belongs to exactly one organization and there is no cross-org
 * visibility at any role, so every read here either takes an `orgId` and
 * filters on it or is a deployment-wide lookup by a unique key (email, id)
 * whose result the caller must still check against the viewer's org. The two
 * kinds are named apart -- `listMembers(db, orgId)` versus
 * `findUserById(db, id)` -- because a function that silently spans orgs is the
 * failure this whole design is arranged against.
 *
 * A row can exist before anyone has a password: an invite mints a `pending`
 * row so the member list can show who was invited and so the role an admin
 * chose is stored once, where it will be read. Accepting claims that row in
 * place.
 */
import type { DB, PgHandle } from './db'
import { newUserId } from './ids'
import { revokeUserKeys } from './keys'

/** `team-lead`: a member who also sees their current team's sessions and numbers (docs/internal/metrics.md §2). */
export type OrgRole = 'owner' | 'admin' | 'team-lead' | 'member'
export type UserStatus = 'pending' | 'active'

export interface User {
  id: string
  orgId: string
  email: string
  name: string | null
  role: OrgRole
  status: UserStatus
  createdAt: Date
  activatedAt: Date | null
}

const SELECT_USER = `SELECT id, org_id AS "orgId", email, name, role, status,
                            created_at AS "createdAt", activated_at AS "activatedAt"
                     FROM users`

/** Emails are identity here, so they are compared and stored case-folded. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function looksLikeEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

/**
 * Deployment-wide lookup by email. `users.email` is unique across every
 * organization, so this answers with at most one row and the caller decides
 * whether that row is any of its business.
 */
export async function findUserByEmail(db: DB, email: string): Promise<User | undefined> {
  return db.get<User>(`${SELECT_USER} WHERE email = $1`, [normalizeEmail(email)])
}

/** Deployment-wide lookup by id. Same caveat as `findUserByEmail`. */
export async function findUserById(db: DB, id: string): Promise<User | undefined> {
  return db.get<User>(`${SELECT_USER} WHERE id = $1`, [id])
}

/**
 * Org-scoped lookup. This is the one every route should reach for: it cannot
 * return another organization's row, so forgetting the check afterwards is not
 * a vulnerability. Returns undefined for a user that exists elsewhere, which
 * is also what makes 404-after-403 the right ordering at the route.
 */
export async function findOrgUser(db: DB, orgId: string, id: string): Promise<User | undefined> {
  return db.get<User>(`${SELECT_USER} WHERE org_id = $1 AND id = $2`, [orgId, id])
}

/**
 * What login needs in one round trip: the hash to verify plus the fields to
 * answer with. The hash is on this object, so a caller must pick fields
 * explicitly for a response and never serialize a `UserAuth` whole.
 */
export interface UserAuth {
  id: string
  orgId: string
  email: string
  name: string | null
  role: OrgRole
  status: UserStatus
  passwordHash: string | null
}

export async function findUserAuthByEmail(db: DB, email: string): Promise<UserAuth | undefined> {
  return db.get<UserAuth>(
    `SELECT id, org_id AS "orgId", email, name, role, status, password_hash AS "passwordHash"
     FROM users WHERE email = $1`,
    [normalizeEmail(email)],
  )
}

/** The members of one organization, invited and active alike. */
export async function listMembers(db: DB, orgId: string): Promise<User[]> {
  return db.all<User>(`${SELECT_USER} WHERE org_id = $1 ORDER BY email`, [orgId])
}

/**
 * Create an account that is already claimed -- the signup path, where the
 * password arrives with the request. Invited accounts take the other door:
 * `createPendingUser` then `claimPendingUser`.
 */
export async function createActiveUser(
  db: DB,
  input: { orgId: string; email: string; passwordHash: string; name: string | null; role: OrgRole },
): Promise<string> {
  const id = newUserId()
  await db.run(
    `INSERT INTO users (id, org_id, email, password_hash, name, role, status, activated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', now())`,
    [id, input.orgId, normalizeEmail(input.email), input.passwordHash, input.name, input.role],
  )
  return id
}

/** Create the row an invitation claims. No password, no activation. */
export async function createPendingUser(
  db: DB,
  input: { orgId: string; email: string; role: OrgRole },
): Promise<string> {
  const id = newUserId()
  await db.run(`INSERT INTO users (id, org_id, email, role, status) VALUES ($1, $2, $3, $4, 'pending')`, [
    id,
    input.orgId,
    normalizeEmail(input.email),
    input.role,
  ])
  return id
}

/** Advisory-lock key serializing invite acceptance deployment-wide. */
const CLAIM_LOCK = 'cp-user-claim'

export interface ClaimResult {
  /** False when the row was not `pending` -- already claimed, or gone. */
  ok: boolean
}

/**
 * Claim a pending row: password, name and activation in one guarded UPDATE.
 *
 * The `WHERE status = 'pending'` is what makes a double accept safe -- only
 * the transaction that finds the row still pending writes a password, and the
 * loser matches zero rows and is told the invitation was already used, rather
 * than overwriting the winner's password with its own.
 *
 * The advisory lock is not about that row. It serializes acceptance against
 * `deleteMember` and against a second invite for the same address, both of
 * which read the row and then act on what they read; the row lock alone would
 * let a revoke that has already decided to delete run after an accept that has
 * already decided to activate. Acceptances are rare, so one global lock costs
 * nothing.
 */
export async function claimPendingUser(
  db: PgHandle,
  userId: string,
  passwordHash: string,
  name: string | null,
): Promise<ClaimResult> {
  return db.withAdvisoryLock(CLAIM_LOCK, (locked) =>
    locked.tx(async (tx) => {
      const n = await tx.run(
        `UPDATE users
            SET password_hash = $1, name = $2, status = 'active', activated_at = now()
          WHERE id = $3 AND status = 'pending'`,
        [passwordHash, name, userId],
      )
      return { ok: n > 0 }
    }),
  )
}

/** Set (or replace) a password hash. Hashing itself lives in `auth.ts`. */
export async function setPassword(db: DB, userId: string, passwordHash: string): Promise<void> {
  await db.run(`UPDATE users SET password_hash = $1 WHERE id = $2`, [passwordHash, userId])
}

/** Update a display name. */
export async function setName(db: DB, orgId: string, userId: string, name: string | null): Promise<boolean> {
  return (await db.run(`UPDATE users SET name = $1 WHERE id = $2 AND org_id = $3`, [name, userId, orgId])) > 0
}

/** A GitHub username: letters, digits and single hyphens, not at either end, at most 39. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/

/**
 * The identity a person commits under, as typed, in the shape its readers take
 * (docs/internal/artifacts.md §6): a value with an `@` is an email, kept as typed and
 * trimmed; anything else is a GitHub username, kept without a leading `@`; blank
 * is unset, which means the sign-in email. `value` null: blank. `error`: neither
 * shape.
 */
export function parseCommitIdentity(raw: string | null): { value: string | null } | { error: string } {
  const typed = (raw ?? '').trim()
  if (!typed) return { value: null }
  const login = typed.startsWith('@') ? typed.slice(1) : typed
  if (!login.includes('@')) {
    return GITHUB_LOGIN.test(login)
      ? { value: login }
      : { error: 'A GitHub username has only letters, numbers and single hyphens, up to 39 of them.' }
  }
  return looksLikeEmail(typed) && typed.length <= 320 && !typed.startsWith('@')
    ? { value: typed }
    : { error: 'Enter an email address, or a GitHub username.' }
}

/** The identity a person commits under; null when they commit under their sign-in email. */
export async function commitIdentityOf(db: DB, orgId: string, userId: string): Promise<string | null> {
  const row = await db.get<{ commitIdentity: string | null }>(
    `SELECT commit_identity AS "commitIdentity" FROM users WHERE id = $1 AND org_id = $2`,
    [userId, orgId],
  )
  return row?.commitIdentity ?? null
}

/**
 * Set it, as `parseCommitIdentity` gave it; null clears it. When, too: content
 * match (mining's `pr_attribution_db`) matches the person's PRs again from then,
 * since commits under an email nobody claimed credited no one.
 */
export async function setCommitIdentity(db: DB, orgId: string, userId: string, value: string | null): Promise<boolean> {
  return (
    (await db.run(`UPDATE users SET commit_identity = $1, commit_identity_at = now() WHERE id = $2 AND org_id = $3`, [
      value,
      userId,
      orgId,
    ])) > 0
  )
}

/**
 * Change a member's role, scoped to the org. Returns false for a user this org
 * does not have -- which is the same answer as "no such user", deliberately:
 * the route has already decided the caller may manage this org, so the only
 * thing left to leak is whether an id exists somewhere else.
 */
export async function setRole(db: DB, orgId: string, userId: string, role: OrgRole): Promise<boolean> {
  return (await db.run(`UPDATE users SET role = $1 WHERE id = $2 AND org_id = $3`, [role, userId, orgId])) > 0
}

/**
 * Remove a member. Their sessions and any outstanding invite cascade; their
 * gateway keys are revoked in the same transaction, because nothing cascades
 * across to `api_keys` (026). Delete first: it waits for `createKey`'s user
 * lock, so the following statement sees and revokes every committed mint.
 */
export async function deleteMember(db: DB, orgId: string, userId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const removed = await tx.run(`DELETE FROM users WHERE id = $1 AND org_id = $2`, [userId, orgId])
    if (removed === 0) return false
    await revokeUserKeys(tx, orgId, userId)
    // Off their team from now; their earlier memberships stay, so their sessions keep their teams.
    await tx.run(
      `UPDATE team_memberships SET valid_to = now() WHERE org_id = $1 AND user_id = $2 AND valid_to IS NULL`,
      [orgId, userId],
    )
    return true
  })
}

/**
 * How many owners this organization still has that can actually log in.
 *
 * The guard behind "you cannot demote or remove the last owner". `status =
 * 'active'` matters: an organization whose only remaining owner is an
 * unaccepted invitation has nobody who can change billing or transfer
 * ownership, and counting that row would let the last real owner walk out and
 * leave the org unadministrable.
 */
export async function countActiveOwners(db: DB, orgId: string): Promise<number> {
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM users WHERE org_id = $1 AND role = 'owner' AND status = 'active'`,
    [orgId],
  )
  return row?.n ?? 0
}
