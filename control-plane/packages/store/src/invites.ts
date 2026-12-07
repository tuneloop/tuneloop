/**
 * Invitations.
 *
 * An invite is a `pending` row in `users` plus a row here holding the hash of
 * a token. The token itself exists once, in the accept URL handed back to
 * whoever issued it; nothing stores it. So an admin who can read this table --
 * or a backup of it -- still cannot accept an invitation on someone else's
 * behalf, which is the property that lets an invite carry the `owner` role.
 *
 * Lookup is by the hash and therefore by index. A `WHERE token_hash = $1` is
 * not a constant-time comparison, and deliberately so: what it compares is a
 * sha256 digest, which is already derived from the secret and is not itself a
 * credential. Timing can leak something about the digest and nothing about the
 * token -- the same reasoning `crates/gateway/src/auth.rs` writes down for
 * looking a gateway key up in a map.
 */
import { createHash } from 'node:crypto'
import type { DB, PgHandle } from './db'
import { newInviteId, newSecret } from './ids'
import { revokeUserKeys } from './keys'
import { claimPendingUser, createPendingUser, normalizeEmail, type ClaimResult, type OrgRole } from './users'

/** How long an invitation stays claimable. */
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export interface Invite {
  id: string
  orgId: string
  userId: string
  email: string
  role: OrgRole
  invitedBy: string | null
  createdAt: Date
  expiresAt: Date
  acceptedAt: Date | null
}

const SELECT_INVITE = `SELECT id, org_id AS "orgId", user_id AS "userId", email, role,
                              invited_by AS "invitedBy", created_at AS "createdAt",
                              expires_at AS "expiresAt", accepted_at AS "acceptedAt"
                       FROM invites`

export interface CreatedInvite {
  inviteId: string
  userId: string
  /** The only time this value exists. Hand it to the caller and forget it. */
  token: string
  expiresAt: Date
}

/**
 * Invite an address into an organization.
 *
 * Creates both rows in one transaction: a pending account and the token that
 * claims it. Either both or neither, because a pending account with no invite
 * is a row in the member list that nobody can ever become, and an invite with
 * no account is a token that resolves to nothing.
 *
 * A duplicate address raises the unique violation from `users.email` rather
 * than being caught here. That is the right layer for it: the constraint is
 * deployment-wide and the route's answer differs by whether the existing
 * account is in this organization (already a member) or another one (an
 * address that cannot be invited here at all), which is a question about the
 * viewer, not about the write.
 */
export async function createInvite(
  db: DB,
  input: { orgId: string; email: string; role: OrgRole; invitedBy: string | null },
): Promise<CreatedInvite> {
  const token = newSecret()
  return db.tx(async (tx) => {
    const userId = await createPendingUser(tx, {
      orgId: input.orgId,
      email: input.email,
      role: input.role,
    })
    const inviteId = newInviteId()
    const row = await tx.get<{ expiresAt: Date }>(
      `INSERT INTO invites (id, org_id, user_id, email, token_hash, role, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + $8::double precision * interval '1 millisecond')
       RETURNING expires_at AS "expiresAt"`,
      [
        inviteId,
        input.orgId,
        userId,
        normalizeEmail(input.email),
        hashToken(token),
        input.role,
        input.invitedBy,
        String(INVITE_TTL_MS),
      ],
    )
    return { inviteId, userId, token, expiresAt: row!.expiresAt }
  })
}

/** What the unauthenticated accept page needs: who invited you, and where to. */
export interface InvitePreview {
  email: string
  role: OrgRole
  orgName: string
  expiresAt: Date
}

/**
 * Resolve a token, for the accept form. Returns undefined for an unknown,
 * expired or already-accepted token alike -- all three are "this link does not
 * work", and distinguishing them would tell a stranger holding a guessed token
 * that it was once real.
 */
export async function previewInvite(db: DB, token: string): Promise<InvitePreview | undefined> {
  return db.get<InvitePreview>(
    `SELECT i.email, i.role, o.name AS "orgName", i.expires_at AS "expiresAt"
       FROM invites i JOIN organizations o ON o.id = i.org_id
      WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.expires_at > now()`,
    [hashToken(token)],
  )
}

export interface AcceptResult extends ClaimResult {
  userId?: string
  orgId?: string
}

/**
 * Accept an invitation: set a password on the pending row and mark the invite
 * used.
 *
 * The order matters. `claimPendingUser` is the guarded write -- its
 * `WHERE status = 'pending'` is what two concurrent accepts race on -- and the
 * invite is only stamped once that has won. Stamping first would let a loser
 * mark the invite used and leave the winner's own stamp silently missing.
 */
export async function acceptInvite(
  db: PgHandle,
  token: string,
  passwordHash: string,
  name: string | null,
): Promise<AcceptResult> {
  const hash = hashToken(token)
  const invite = await db.get<{ id: string; userId: string; orgId: string }>(
    `SELECT id, user_id AS "userId", org_id AS "orgId" FROM invites
      WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now()`,
    [hash],
  )
  if (!invite) return { ok: false }

  const claim = await claimPendingUser(db, invite.userId, passwordHash, name)
  if (!claim.ok) return { ok: false }

  await db.run(`UPDATE invites SET accepted_at = now() WHERE id = $1 AND accepted_at IS NULL`, [invite.id])
  return { ok: true, userId: invite.userId, orgId: invite.orgId }
}

/** Live outstanding invitations for an organization, keyed by the pending user
 * id so the member list can attach an expiry to the row it already has. */
export async function listOutstandingInvites(db: DB, orgId: string): Promise<Invite[]> {
  return db.all<Invite>(
    `${SELECT_INVITE} WHERE org_id = $1 AND accepted_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
    [orgId],
  )
}

export interface ReissuedInvite extends CreatedInvite {
  email: string
  role: OrgRole
}

/**
 * Reissue a fresh invitation token for an existing `pending` user row in
 * place, replacing any previous unaccepted token and preserving the pending
 * account's id, role, and team membership. Returns `null` if the user is not
 * pending in `orgId`.
 */
export async function reissueInvite(
  db: DB,
  input: { orgId: string; userId: string; invitedBy: string | null },
): Promise<ReissuedInvite | null> {
  const token = newSecret()
  return db.tx(async (tx) => {
    const pending = await tx.get<{ id: string; email: string; role: OrgRole }>(
      `SELECT id, email, role FROM users WHERE id = $1 AND org_id = $2 AND status = 'pending' FOR UPDATE`,
      [input.userId, input.orgId],
    )
    if (!pending) return null

    await tx.run(`DELETE FROM invites WHERE org_id = $1 AND user_id = $2 AND accepted_at IS NULL`, [
      input.orgId,
      pending.id,
    ])
    const inviteId = newInviteId()
    const row = await tx.get<{ expiresAt: Date }>(
      `INSERT INTO invites (id, org_id, user_id, email, token_hash, role, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + $8::double precision * interval '1 millisecond')
       RETURNING expires_at AS "expiresAt"`,
      [
        inviteId,
        input.orgId,
        pending.id,
        pending.email,
        hashToken(token),
        pending.role,
        input.invitedBy,
        String(INVITE_TTL_MS),
      ],
    )
    return {
      inviteId,
      userId: pending.id,
      email: pending.email,
      role: pending.role,
      token,
      expiresAt: row!.expiresAt,
    }
  })
}

/**
 * Withdraw an invitation, by deleting the pending account it claims -- the
 * invite row cascades. Scoped to the org and guarded on `pending`, so this can
 * never remove somebody who has already accepted; removing a member is
 * `deleteMember`, a different action with a different confirmation. Like
 * member removal, delete before revoking keys to serialize against minting.
 */
export async function revokeInvite(db: DB, orgId: string, userId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const removed = await tx.run(`DELETE FROM users WHERE id = $1 AND org_id = $2 AND status = 'pending'`, [
      userId,
      orgId,
    ])
    if (removed === 0) return false
    await revokeUserKeys(tx, orgId, userId)
    return true
  })
}
