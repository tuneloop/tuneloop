/**
 * The session cookie: one module owning its name and flags, so signup, login,
 * logout, invitation acceptance and the guard hook cannot drift apart on them.
 *
 * `httpOnly` so page scripts -- and therefore an XSS -- can never read the
 * token. `sameSite=lax` so it rides same-site navigation but not a cross-site
 * form post. `secure` from configuration, so localhost over plain HTTP still
 * works in development.
 *
 * Unlike the pattern this is borrowed from, SameSite is **not** the whole CSRF
 * story here: see `csrf.ts`, which rejects a mutating request whose `Origin`
 * names somewhere else. Lax alone leaves two gaps -- any host under the same
 * registrable domain counts as same-site, and a mutating GET would not be
 * covered -- and a control plane that mints credentials is the wrong place to
 * accept either.
 */
import type { FastifyReply } from 'fastify'

export const SESSION_COOKIE = 'tl_cp_session'

const MAX_AGE_SEC = 30 * 24 * 60 * 60 // 30 days -- matches the auth_sessions TTL

export function setSessionCookie(reply: FastifyReply, id: string, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, id, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: MAX_AGE_SEC,
  })
}

export function clearSessionCookie(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', secure, path: '/' })
}
