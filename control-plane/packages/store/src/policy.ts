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
  /**
   * The team they are on now (docs/internal/metrics.md §2). Only a team lead's is ever
   * read; absent is no team, so a viewer built without it fails closed to a
   * member's view.
   */
  teamId?: string | null
}

/**
 * Ordered by power, so "at least an admin" is one comparison. A team lead
 * ranks above a member and below an admin: every `atLeast(.., 'admin')` gate
 * keeps them out, and every `atLeast(.., 'member')` one lets them in.
 */
const RANK: Record<OrgRole, number> = { member: 0, 'team-lead': 1, admin: 2, owner: 3 }

export function atLeast(role: OrgRole, floor: OrgRole): boolean {
  return RANK[role] >= RANK[floor]
}

/** Read the organization's configuration. Every member, by design: a member
 * who cannot see the routing lists cannot tell you they are wrong. */
export function canReadConfig(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'member')
}

/**
 * Read the organization's usage and spend.
 *
 * Every role, a departure from `docs/internal/control-plane.md`'s sketch of own usage.
 * Keys now identify their creators, but this screen still shows organization
 * spend, including older requests attributed only by their key prefix.
 *
 * A member cannot see provider credentials or change configuration. Usage is
 * the evidence of what the organization spent, and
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

/**
 * A team lead who leads a team: enterprise's `isTeamLead`, with its rule that a
 * team lead on no team is treated as a member.
 */
export function isTeamLead(viewer: Viewer): boolean {
  return viewer.role === 'team-lead' && Boolean(viewer.teamId)
}

/**
 * Open this session: anyone who reads every session, its owner, and a team
 * lead whose team it belongs to -- its owner's team when it started
 * (`sessionTeamSql`). Enterprise's `canSeeSessionDetail` without its shares
 * and team visibility levels, which aren't ported.
 */
export function canOpenSession(viewer: Viewer, session: { ownerId: string | null; teamId: string | null }): boolean {
  if (canReadAllSessions(viewer)) return true
  if (session.ownerId !== null && session.ownerId === viewer.userId) return true
  return isTeamLead(viewer) && session.teamId === viewer.teamId
}

/** Create, rename and delete teams, and put people on them. */
export function canManageTeams(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'admin')
}

/**
 * Whose numbers a metric or the Artifacts tab is computed over
 * (docs/internal/metrics.md §3): enterprise's `MetricScope`, without its repo axis.
 *
 * - `team`: a team id, `NO_TEAM` (`'none'`, the sessions whose owner was on
 *   no team), or null for no narrowing;
 * - `userId`: one person's sessions, or null.
 *
 * Both narrow by the session that spent: its owner, and its owner's team when
 * it started. `{ team: null, userId: null }` is the whole organization.
 */
export interface MetricScope {
  team: string | null
  userId: string | null
}

/**
 * What a viewer gets from what they asked for (enterprise's
 * `resolveMetricScope`). Requests outside one's reach are narrowed, never
 * refused, so a refusal can't tell anyone what exists:
 *
 * - owners and admins: any team (or No team) and any person, or the
 *   organization;
 * - a team lead: their own team; a person only when they are on it, which is
 *   a fact the caller looks up (`requestedUserOnTeam`);
 * - a member, and a team lead on no team: themselves.
 */
export function resolveMetricScope(
  viewer: Viewer,
  requested: { team?: string | null; user?: string | null } = {},
  opts: { requestedUserOnTeam?: boolean } = {},
): MetricScope {
  if (canReadAllSessions(viewer)) return { team: requested.team || null, userId: requested.user || null }
  if (isTeamLead(viewer)) {
    return { team: viewer.teamId!, userId: requested.user && opts.requestedUserOnTeam ? requested.user : null }
  }
  return { team: null, userId: viewer.userId }
}

/**
 * Read studies. Every member may view the organization's studies and aggregate
 * leaderboards; per-session prompts, patches, and replay transcripts are gated
 * individually by `canOpenSession`.
 */
export function canReadStudies(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'member')
}

/** Cancel or add configs/sessions to an existing study: its creator, or an admin. */
export function canManageStudy(viewer: Viewer, study: { createdBy: string }): boolean {
  return canEditConfig(viewer) || study.createdBy === viewer.userId
}

/** Whose sessions a viewer below admin may open; null for one who opens every session. */
export function sessionVisibilityOf(viewer: Viewer): { userId: string; teamId: string | null } | null {
  if (canReadAllSessions(viewer)) return null
  return { userId: viewer.userId, teamId: isTeamLead(viewer) ? viewer.teamId! : null }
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

/** Revoke anyone's gateway keys in the organization. Minting is always scoped
 * to the authenticated creator, at every role. */
export function canManageKeys(viewer: Viewer): boolean {
  return atLeast(viewer.role, 'admin')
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
