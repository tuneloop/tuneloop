/**
 * Who may do what, within one organization.
 *
 * Simpler than the sister project's equivalent, and for a structural reason:
 * **org isolation is absolute.** There is no cross-org visibility at any role,
 * no sharing, no access requests. Every scoped query carries
 * `where org_id = $1`, so the question "may this viewer see another
 * organization's rows" is not decided here -- it is not asked, because no
 * query can return them. What is left is the much smaller question of what a
 * role may do inside its own org.
 *
 * Pure. No database handle, no `async`, nothing to mock. The two facts that
 * are not pure -- how many owners remain, and whether a target is in this org
 * -- are counted by the store and passed in, so the decision stays testable
 * and the count stays correct.
 */
import type { OrgRole } from './users'

export interface Viewer {
  userId: string
  orgId: string
  role: OrgRole
}

/** Ordered by power, so "at least an admin" is one comparison. */
const RANK: Record<OrgRole, number> = { member: 0, admin: 1, owner: 2 }

export function atLeast(role: OrgRole, floor: OrgRole): boolean {
  return RANK[role] >= RANK[floor]
}

/** Read the organization's configuration. Every member, by design: a member
 * who cannot see the tier ladder cannot tell you it is wrong. */
export function canReadConfig(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'member')
}

/**
 * Read the organization's usage and spend.
 *
 * Every role, and that is a departure from `docs/control-plane.md`'s sketch,
 * which says a member reads *own* usage. It could not be implemented as
 * written: a captured request carries no person. It carries a `key_prefix`,
 * and a gateway key belongs to the organization rather than to whoever minted
 * it -- it is pasted into a shared config, used by CI, and rotated by whoever
 * is on call. Scoping a member to keys they created would show nothing at all
 * in the ordinary case where an admin minted every key, which is a feature
 * that reads as broken rather than as restricted.
 *
 * What a member still cannot do is see a credential, mint a key or change a
 * configuration. Usage is the evidence of what the organization spent, and
 * somebody who cannot see it cannot tell you it is wrong.
 */
export function canReadUsage(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'member')
}

/**
 * Open any session in the organization, rather than only one's own.
 *
 * A session is a transcript: what a person asked, what they pasted, what the
 * agent read on their machine. That is not usage, which reports what was
 * spent, so this is narrower than `canReadUsage`. Owners and admins see every
 * session; a member sees the sessions run on their own keys
 * (`api_keys.user_id`). Enterprise decides per session, with teams, shares and
 * access requests; until those exist, this is its default with none of them.
 */
export function canReadAllSessions(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'admin')
}

/** Edit providers, models, routing, and publish. */
export function canEditConfig(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'admin')
}

/**
 * See which gateway keys exist -- their names, prefixes and expiry.
 *
 * Every role, and for the same reason as `canReadUsage`: the usage screen
 * already reports spend per key, labelled with `api_keys.name`, to every
 * member. Refusing the list here would hide nothing that is not already on
 * another screen, and a boundary that does not hold is worse than no boundary
 * -- it invites someone to put a secret behind it later.
 *
 * What the list carries is deliberately not a secret: a name, the first twelve
 * characters of the key, and two timestamps. The material was never stored.
 */
export function canReadKeys(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'member')
}

/** Mint and revoke gateway keys for anyone in the organization. A member
 * cannot; a member holds their own keys and nobody else's (`canMintKeyFor`). */
export function canManageKeys(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'admin')
}

/**
 * Mint a gateway key belonging to `userId`.
 *
 * Every role may mint their own. A key is how a person's work through the
 * gateway is attributed to them (docs/session-analytics.md, E0), so a person
 * who cannot hold a key of their own cannot be told apart from whoever minted
 * one for them. Whether `userId` is in the organization is the route's
 * question; this is pure.
 */
export function canMintKeyFor(viewer: Viewer, userId: string): boolean {
  return userId === viewer.userId || canManageKeys(viewer)
}

/** Revoke a key: its holder may, and so may anyone who manages keys. */
export function canRevokeKey(viewer: Viewer, key: { userId: string }): boolean {
  return key.userId === viewer.userId || canManageKeys(viewer)
}

/** Invite people, change their roles, remove them. */
export function canManageMembers(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'admin')
}

/** Billing, deleting the organization, transferring ownership. */
export function canManageOrg(viewer: Viewer): boolean {
  return viewer.role === 'owner'
}

/**
 * May this viewer grant `role`?
 *
 * An admin may not create an owner, and may not promote themselves to one.
 * Without this, admin and owner are the same role with two names: any admin
 * could mint an owner account, log into it, and do the three things the owner
 * role exists to reserve. Ownership is granted by an owner or it is not
 * granted.
 */
export function canGrantRole(viewer: Viewer, role: OrgRole): boolean {
  if (!canManageMembers(viewer)) return false
  return role === 'owner' ? viewer.role === 'owner' : true
}

/**
 * May this viewer act on this member -- change their role, or remove them?
 *
 * Two rules, and they are different in kind. An admin may not act on an owner:
 * otherwise the same escalation as above runs backwards, with an admin
 * demoting every owner and inheriting the org. And nobody acts on themselves
 * through the member routes, because "remove me" and "demote me" have their
 * own answers -- leaving an organization is a separate action, and demoting
 * yourself out of the last owner seat is what `lastOwner` below refuses.
 */
export function canActOnMember(viewer: Viewer, target: { id: string; role: OrgRole }): boolean {
  if (!canManageMembers(viewer)) return false
  if (target.id === viewer.userId) return false
  if (target.role === 'owner' && viewer.role !== 'owner') return false
  return true
}

/**
 * Would this change leave the organization with no active owner?
 *
 * `activeOwners` is counted by the store inside the same request. An
 * organization with no owner cannot be billed, deleted, or handed to anyone --
 * every one of those is owner-only -- so it is unrecoverable through the UI
 * and needs somebody with a database prompt. The check is here rather than at
 * the route so both callers, demotion and removal, cannot disagree about it.
 */
export function wouldStrandOrg(
  target: { role: OrgRole },
  change: { to: OrgRole } | { remove: true },
  activeOwners: number,
): boolean {
  if (target.role !== 'owner') return false
  const losesTheSeat = 'remove' in change || change.to !== 'owner'
  return losesTheSeat && activeOwners <= 1
}
