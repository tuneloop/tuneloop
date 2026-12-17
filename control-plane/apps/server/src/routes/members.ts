/**
 * Members and invitations, inside one organization.
 *
 * Every read and write here is scoped by the viewer's own `orgId`, taken from
 * the session and never from the request body. There is no `orgId` parameter
 * on any of these routes, which is the strongest form the isolation rule takes:
 * a route that cannot be *told* which organization to act on cannot be told
 * the wrong one.
 *
 * Two orderings are deliberate:
 *
 * - **403 before 404.** The permission check runs before the existence check,
 *   so a member probing ids learns only that they may not manage members --
 *   never which ids exist. The ids are opaque and unguessable anyway; the
 *   ordering costs nothing and removes the question.
 * - **The last-owner check runs against a count taken in the same request.**
 *   An organization with no active owner cannot be billed, deleted, or handed
 *   to anyone, so it is unrecoverable through this UI.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  canActOnMember,
  canGrantRole,
  canManageMembers,
  countActiveOwners,
  createInvite,
  currentTeams,
  deleteMember,
  findOrgUser,
  findUserByEmail,
  listMembers,
  listOutstandingInvites,
  normalizeEmail,
  reissueInvite,
  revokeInvite,
  setMemberTeam,
  setRole,
  wouldStrandOrg,
  type OrgRole,
  type PgHandle,
  type Viewer,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'

export interface MemberDeps {
  db: PgHandle
  /** Configured public origin, or null to build invitation links from the
   * request's own host. */
  publicOrigin: string | null
}

const Role = z.enum(['owner', 'admin', 'team-lead', 'member'])
const InviteBody = z.object({
  email: z.string().trim().toLowerCase().email('a valid email is required'),
  role: Role,
})
const UserIdBody = z.object({ userId: z.string().min(1) })
const RoleBody = z.object({ userId: z.string().min(1), role: Role })
/** `teamId` null takes them off their team. */
const TeamBody = z.object({ userId: z.string().min(1), teamId: z.string().min(1).nullable() })

/** The viewer as the policy module wants it. */
function policyViewer(request: FastifyRequest): Viewer {
  const v = viewerOf(request)
  return { userId: v.id, orgId: v.orgId, role: v.role }
}

export function registerMemberRoutes(app: FastifyInstance, deps: MemberDeps): void {
  /** Gate: may this viewer manage members at all? Sends the reply and returns
   * false, the `requireX -> boolean` convention. */
  function requireManage(request: FastifyRequest, reply: FastifyReply): boolean {
    if (!canManageMembers(policyViewer(request))) {
      reply.code(403).send({ error: 'only an admin or owner can manage members' })
      return false
    }
    return true
  }

  /**
   * The member list: everyone in the organization, with an expiry attached to
   * the ones who have not accepted yet.
   *
   * Readable by every role. A member who cannot see who else is in the
   * organization cannot notice an account that should not be -- and the list
   * carries no secrets, only names, addresses and roles that each of these
   * people already knows about the others.
   */
  app.get('/api/members', async (request) => {
    const viewer = viewerOf(request)
    const [members, invites, teams] = await Promise.all([
      listMembers(deps.db, viewer.orgId),
      listOutstandingInvites(deps.db, viewer.orgId),
      currentTeams(deps.db, viewer.orgId),
    ])
    const expiryByUser = new Map(invites.map((i) => [i.userId, i.expiresAt]))
    return {
      members: members.map((m) => ({
        id: m.id,
        email: m.email,
        name: m.name,
        role: m.role,
        status: m.status,
        createdAt: m.createdAt,
        activatedAt: m.activatedAt,
        // Present only for a pending row, and only while its invitation is
        // live: a pending member with no expiry here is one whose invitation
        // has run out and who needs a fresh one.
        inviteExpiresAt: expiryByUser.get(m.id) ?? null,
        // The team they are on now (docs/internal/metrics.md §2).
        team: teams.get(m.id) ?? null,
      })),
    }
  })

  /**
   * Invite an address. The token exists exactly once, in the URL returned
   * here: this deployment sends no mail, so whoever invited is the one who
   * passes the link on.
   */
  app.post('/api/members/invite', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = InviteBody.safeParse(request.body ?? {})
    if (!body.success) {
      return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'invalid request' })
    }
    const viewer = policyViewer(request)
    if (!canGrantRole(viewer, body.data.role)) {
      return reply.code(403).send({ error: 'only an owner can invite another owner' })
    }

    // Addresses are unique deployment-wide, so a duplicate has two very
    // different meanings and the caller needs to be told which. Checked before
    // the insert so the answer is a sentence rather than a constraint name;
    // the constraint is still what makes it true under a race, and the
    // violation propagates as a 500 in that window rather than being papered
    // over with a wrong message.
    const existing = await findUserByEmail(deps.db, normalizeEmail(body.data.email))
    if (existing) {
      if (existing.orgId !== viewer.orgId) {
        // Deliberately does not name the other organization.
        return reply.code(409).send({ error: 'that address already has an account on this deployment' })
      }
      return reply.code(409).send({
        error: existing.status === 'pending' ? 'that address has already been invited' : 'already a member',
      })
    }

    const invite = await createInvite(deps.db, {
      orgId: viewer.orgId,
      email: body.data.email,
      role: body.data.role,
      invitedBy: viewer.userId,
    })
    return reply.code(201).send({
      userId: invite.userId,
      email: body.data.email,
      role: body.data.role,
      expiresAt: invite.expiresAt,
      acceptUrl: acceptUrl(request, deps.publicOrigin, invite.token),
    })
  })

  /** Withdraw an invitation, by removing the pending account it claims. */
  app.post('/api/members/invite/revoke', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = UserIdBody.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'userId is required' })
    const viewer = viewerOf(request)
    if (!(await revokeInvite(deps.db, viewer.orgId, body.data.userId))) {
      return reply.code(404).send({ error: 'no outstanding invitation for that member' })
    }
    return reply.send({ ok: true })
  })

  /** Rotate a pending or expired invitation's token in place, preserving the member's id, role and team. */
  app.post('/api/members/invite/reissue', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = UserIdBody.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'userId is required' })
    const viewer = policyViewer(request)
    const target = await findOrgUser(deps.db, viewer.orgId, body.data.userId)
    if (!target || target.status !== 'pending') {
      return reply.code(404).send({ error: 'no outstanding invitation for that member' })
    }
    if (!canGrantRole(viewer, target.role)) {
      return reply.code(403).send({ error: 'only an owner can invite another owner' })
    }
    const reissued = await reissueInvite(deps.db, {
      orgId: viewer.orgId,
      userId: target.id,
      invitedBy: viewer.userId,
    })
    if (!reissued) {
      return reply.code(404).send({ error: 'no outstanding invitation for that member' })
    }
    return reply.send({
      userId: reissued.userId,
      email: reissued.email,
      role: reissued.role,
      expiresAt: reissued.expiresAt,
      acceptUrl: acceptUrl(request, deps.publicOrigin, reissued.token),
    })
  })

  app.post('/api/members/role', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = RoleBody.safeParse(request.body ?? {})
    if (!body.success) {
      return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'invalid request' })
    }
    const viewer = policyViewer(request)
    if (!canGrantRole(viewer, body.data.role)) {
      return reply.code(403).send({ error: 'only an owner can grant ownership' })
    }
    // Org-scoped, so a target in another organization reads as absent.
    const target = await findOrgUser(deps.db, viewer.orgId, body.data.userId)
    if (!target) return reply.code(404).send({ error: 'no such member' })
    if (!canActOnMember(viewer, target)) {
      return reply.code(403).send({
        error: target.id === viewer.userId ? 'you cannot change your own role' : 'only an owner can act on an owner',
      })
    }
    if (wouldStrandOrg(target, { to: body.data.role }, await countActiveOwners(deps.db, viewer.orgId))) {
      return reply.code(409).send({ error: 'an organization must keep at least one active owner' })
    }
    await setRole(deps.db, viewer.orgId, target.id, body.data.role as OrgRole)
    return reply.send({ ok: true })
  })

  /**
   * Put someone on a team, or take them off theirs, from now: their first
   * team covers all their history, a later move only what follows
   * (docs/internal/metrics.md §2). Owners and admins only, and on anyone, themselves
   * and owners included: a team is not a permission, though it is what a team
   * lead sees through.
   */
  app.post('/api/members/team', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = TeamBody.safeParse(request.body ?? {})
    if (!body.success) {
      return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'invalid request' })
    }
    const viewer = viewerOf(request)
    const done = await setMemberTeam(deps.db, viewer.orgId, body.data.userId, body.data.teamId)
    if (done === 'no-user') return reply.code(404).send({ error: 'no such member' })
    if (done === 'no-team') return reply.code(404).send({ error: 'no such team' })
    return reply.send({ ok: true })
  })

  app.post('/api/members/remove', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = UserIdBody.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'userId is required' })
    const viewer = policyViewer(request)
    const target = await findOrgUser(deps.db, viewer.orgId, body.data.userId)
    if (!target) return reply.code(404).send({ error: 'no such member' })
    if (!canActOnMember(viewer, target)) {
      return reply.code(403).send({
        error: target.id === viewer.userId ? 'you cannot remove yourself' : 'only an owner can act on an owner',
      })
    }
    if (wouldStrandOrg(target, { remove: true }, await countActiveOwners(deps.db, viewer.orgId))) {
      return reply.code(409).send({ error: 'an organization must keep at least one active owner' })
    }
    await deleteMember(deps.db, viewer.orgId, target.id)
    return reply.send({ ok: true })
  })
}

/**
 * Where the recipient goes to accept.
 *
 * The configured origin wins; otherwise the request's own scheme and host,
 * which is right whenever the browser reaches this process directly. A
 * deployment behind a proxy that rewrites `Host` sets `CONTROL_PLANE_ORIGIN`
 * -- there is no way to derive the external name from the inside.
 */
function acceptUrl(request: FastifyRequest, publicOrigin: string | null, token: string): string {
  if (publicOrigin) return `${publicOrigin}/invite?token=${encodeURIComponent(token)}`
  const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? request.protocol
  const host = request.headers.host ?? 'localhost'
  return `${proto}://${host}/invite?token=${encodeURIComponent(token)}`
}
