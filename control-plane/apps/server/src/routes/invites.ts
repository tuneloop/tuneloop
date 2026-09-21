/**
 * Accepting an invitation -- the unauthenticated half.
 *
 * The recipient has no account and no session; the token in the URL is the
 * authentication, and it is checked in the handler rather than by the guard.
 * Both routes are on the guard's explicit public list.
 *
 * Every refusal is the same refusal. An unknown token, an expired one, one
 * that was already accepted, and one whose pending row was revoked all answer
 * "this invitation link is no longer valid" -- distinguishing them would tell
 * a stranger holding a guessed token that it was once real, and there is
 * nothing the genuine recipient can do differently with the finer answer
 * anyway.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  acceptInvite,
  createAuthSession,
  findUserById,
  hashPassword,
  MAX_PASSWORD,
  MIN_PASSWORD,
  previewInvite,
  type PgHandle,
} from '@tuneloop/cp-store'
import { setSessionCookie } from './session-cookie'
import { parseOr400 } from './validate'

export interface InviteDeps {
  db: PgHandle
  cookieSecure: boolean
}

const AcceptBody = z.object({
  token: z.string().min(1, 'a token is required'),
  password: z
    .string()
    .min(MIN_PASSWORD, `password must be at least ${MIN_PASSWORD} characters`)
    .max(MAX_PASSWORD, `password must be at most ${MAX_PASSWORD} characters`),
  name: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((v) => (v ? v : null)),
})

const INVALID = 'this invitation link is no longer valid'

export function registerInviteRoutes(app: FastifyInstance, deps: InviteDeps): void {
  /**
   * What the accept form shows before anyone types a password: the address it
   * was sent to, the role offered, and the organization's name. The name is
   * the point -- somebody about to set a password deserves to know whose
   * control plane they are joining.
   */
  app.get('/api/invites/preview', async (request, reply) => {
    const token = (request.query as { token?: unknown })?.token
    if (typeof token !== 'string' || !token) return reply.code(404).send({ error: INVALID })
    const preview = await previewInvite(deps.db, token)
    if (!preview) return reply.code(404).send({ error: INVALID })
    return reply.send(preview)
  })

  app.post('/api/invites/accept', async (request, reply) => {
    const body = parseOr400(AcceptBody, request.body, reply)
    if (!body) return

    // Hash before the claim, for the same reason signup does: a failure in the
    // memory-hard step leaves the invitation untouched and re-usable.
    const passwordHash = await hashPassword(body.password)
    const result = await acceptInvite(deps.db, body.token, passwordHash, body.name)
    if (!result.ok || !result.userId) return reply.code(404).send({ error: INVALID })

    // Accepting logs you in. The alternative is redirecting to a login form to
    // retype the password just set, which teaches people that this deployment
    // asks for passwords twice for no reason.
    const user = await findUserById(deps.db, result.userId)
    const sid = await createAuthSession(deps.db, result.userId)
    setSessionCookie(reply, sid, deps.cookieSecure)
    return reply.code(201).send({
      user: user
        ? { id: user.id, email: user.email, name: user.name, role: user.role }
        : { id: result.userId },
    })
  })
}
