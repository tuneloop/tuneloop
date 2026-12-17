/**
 * The organization's own settings, and the viewer's own account.
 *
 * Both live here because both are "settings" in the UI and neither is large
 * enough to earn a file. They are gated differently and the difference is the
 * point: renaming the organization is an owner's act, and renaming yourself is
 * nobody else's business.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  canManageOrg,
  commitIdentityOf,
  deleteUserAuthSessions,
  createAuthSession,
  findOrg,
  findUserAuthByEmail,
  hashPassword,
  MAX_PASSWORD,
  MIN_PASSWORD,
  parseCommitIdentity,
  renameOrg,
  setCommitIdentity,
  setName,
  setPassword,
  tooLongToHash,
  verifyPassword,
  type PgHandle,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { setSessionCookie } from './session-cookie'
import { parseOr400 } from './validate'

export interface OrgDeps {
  db: PgHandle
  cookieSecure: boolean
}

const NameBody = z.object({ name: z.string().trim().min(1, 'a name is required').max(120) })
const CommitIdentityBody = z.object({ commitIdentity: z.string().max(400).nullable() })
const PasswordBody = z.object({
  currentPassword: z.string(),
  newPassword: z
    .string()
    .min(MIN_PASSWORD, `password must be at least ${MIN_PASSWORD} characters`)
    .max(MAX_PASSWORD, `password must be at most ${MAX_PASSWORD} characters`),
})

export function registerOrgRoutes(app: FastifyInstance, deps: OrgDeps): void {
  /** The viewer's own organization. There is no route that takes an org id. */
  app.get('/api/org', async (request, reply) => {
    const viewer = viewerOf(request)
    const org = await findOrg(deps.db, viewer.orgId)
    // The session resolved, so the org existed a moment ago; a null here means
    // it was deleted between the two reads, and 404 is the honest answer.
    if (!org) return reply.code(404).send({ error: 'no such organization' })
    return reply.send({
      id: org.id,
      name: org.name,
      slug: org.slug,
      activeConfigVersion: org.activeConfigVersion,
      routingSource: org.routingSource,
      createdAt: org.createdAt,
    })
  })

  app.post('/api/org/name', async (request, reply) => {
    const viewer = viewerOf(request)
    if (!canManageOrg({ userId: viewer.id, orgId: viewer.orgId, role: viewer.role })) {
      return reply.code(403).send({ error: 'only an owner can rename the organization' })
    }
    const body = parseOr400(NameBody, request.body, reply)
    if (!body) return
    // The slug is deliberately untouched: it is in URLs and in invitation
    // links, and a rename must not orphan either.
    await renameOrg(deps.db, viewer.orgId, body.name)
    return reply.send({ ok: true })
  })

  app.post('/api/account/name', async (request, reply) => {
    const viewer = viewerOf(request)
    const body = parseOr400(NameBody, request.body, reply)
    if (!body) return
    await setName(deps.db, viewer.orgId, viewer.id, body.name)
    return reply.send({ ok: true })
  })

  /**
   * The identity you commit under (docs/internal/artifacts.md §6): an email or a GitHub
   * username, matched to the commits of pull requests in place of your sign-in
   * email. Your own only: there is no route that takes another person's id, and
   * owners and admins don't set it for anyone else for now.
   */
  app.get('/api/account/commit-identity', async (request, reply) => {
    const viewer = viewerOf(request)
    return reply.send({ commitIdentity: await commitIdentityOf(deps.db, viewer.orgId, viewer.id) })
  })

  app.post('/api/account/commit-identity', async (request, reply) => {
    const viewer = viewerOf(request)
    const body = parseOr400(CommitIdentityBody, request.body, reply)
    if (!body) return
    const parsed = parseCommitIdentity(body.commitIdentity)
    if ('error' in parsed) {
      return reply.code(400).send({ error: parsed.error, fields: [{ path: 'commitIdentity', message: parsed.error }] })
    }
    await setCommitIdentity(deps.db, viewer.orgId, viewer.id, parsed.value)
    return reply.send({ commitIdentity: parsed.value })
  })

  /**
   * Change your own password.
   *
   * Two things beyond the write. The current password is required, so a stolen
   * *session* cannot be upgraded into a stolen *account*. And every session is
   * dropped afterwards, including this one -- which is what makes a password
   * change an actual eviction rather than a formality -- so a fresh session is
   * minted for the caller immediately, because logging someone out of the page
   * they just used correctly is a bug that reads as one.
   */
  app.post('/api/account/password', async (request, reply) => {
    const viewer = viewerOf(request)
    const body = parseOr400(PasswordBody, request.body, reply)
    if (!body) return

    const auth = await findUserAuthByEmail(deps.db, viewer.email)
    const ok = !tooLongToHash(body.currentPassword) && (await verifyPassword(auth?.passwordHash, body.currentPassword))
    if (!ok) return reply.code(401).send({ error: 'current password is incorrect' })

    await setPassword(deps.db, viewer.id, await hashPassword(body.newPassword))
    await deleteUserAuthSessions(deps.db, viewer.id)
    const sid = await createAuthSession(deps.db, viewer.id)
    setSessionCookie(reply, sid, deps.cookieSecure)
    return reply.send({ ok: true })
  })
}
