/**
 * Signup, login, logout, and who-am-I.
 *
 * **Signup creates an organization.** Not "the first signup creates the
 * organization" -- every one does, and the first is notable only for being
 * first. That is the same decision `docs/internal/control-plane.md` states as *self
 * hosted is not a special case*: a self-hosted deployment is one organization
 * that signed up on its own hardware, and giving it a different door would
 * reintroduce the single-tenant mode the whole design deletes. Everybody after
 * the first arrives through an invitation, which is the only way to join an
 * organization that already exists.
 *
 * Signup is open, and on a self-hosted box that means a stranger who can reach
 * the port can create an organization of their own. What they get is an empty
 * one: no providers, no credentials, no keys, and no query in this codebase
 * that can reach across `org_id`. "Empty and isolated" is an argument, though,
 * and not a control.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  createAuthSession,
  createOrgWithOwner,
  currentTeamOf,
  deleteAuthSession,
  EmailTakenError,
  findOrg,
  findUserAuthByEmail,
  hashPassword,
  MAX_PASSWORD,
  MIN_PASSWORD,
  normalizeEmail,
  orgCount,
  readOnboardingSummary,
  SignupClosedError,
  tooLongToHash,
  verifyPassword,
  type PgHandle,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { clearSessionCookie, SESSION_COOKIE, setSessionCookie } from './session-cookie'
import { parseOr400 } from './validate'

export interface AuthDeps {
  db: PgHandle
  cookieSecure: boolean
  /** Keep signup open after the first organization exists (`OPEN_SIGNUP`). */
  openSignup: boolean
}

const email = z.string().trim().toLowerCase().email('a valid email is required')
const password = z
  .string()
  .min(MIN_PASSWORD, `password must be at least ${MIN_PASSWORD} characters`)
  .max(MAX_PASSWORD, `password must be at most ${MAX_PASSWORD} characters`)
const displayName = z
  .string()
  .trim()
  .max(120)
  .optional()
  .transform((v) => (v ? v : null))

const SignupBody = z.object({
  email,
  password,
  name: displayName,
  orgName: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : 'Personal')),
})

const LoginBody = z.object({
  email: z.string().trim().toLowerCase(),
  // Deliberately unconstrained: a login must not disclose the password rules
  // by refusing differently for a short one. The only bound is the
  // denial-of-service one, applied below.
  password: z.string(),
})

/**
 * A real argon2 hash of a value nobody will submit, verified against when the
 * address is unknown -- so a missing account and a wrong password take the
 * same time and response timing cannot enumerate who has signed up. Computed
 * once, lazily, off the request path.
 *
 * The rejection is deliberately not cached: one argon2 hiccup on the first
 * unknown-address login would otherwise poison every subsequent one, each
 * awaiting the same rejected promise, and the route would 500 forever.
 */
let dummyHashPromise: Promise<string> | null = null
function dummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword('timing-equalizer-not-a-real-password').catch((err) => {
      dummyHashPromise = null
      throw err
    })
  }
  return dummyHashPromise
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthDeps): void {
  /**
   * Whether this deployment has any organizations yet -- a count, never a
   * name. The login page reads it to decide whether to lead with "create your
   * organization" or "sign in"; it changes wording and nothing else, and no
   * route behaves differently because of it.
   */
  app.get('/api/auth/bootstrap', async () => {
    const anyOrgs = (await orgCount(deps.db)) > 0
    return { anyOrgs, signupOpen: deps.openSignup || !anyOrgs }
  })

  app.post('/api/auth/signup', async (request, reply) => {
    const body = parseOr400(SignupBody, request.body, reply)
    if (!body) return

    // Fast-path before argon2 so closed deployments don't burn CPU on rejected
    // signups; `onlyIfEmpty` enforces the same invariant transactionally.
    if (!deps.openSignup && (await orgCount(deps.db)) > 0) {
      return reply.code(403).send({ error: new SignupClosedError().message })
    }

    // Hash BEFORE writing anything. argon2 is the step most likely to fail
    // mid-request -- memory pressure, an oversized input -- and hashing first
    // means a failure here leaves no organization and no user behind.
    const passwordHash = await hashPassword(body.password)

    try {
      const created = await createOrgWithOwner(deps.db, {
        orgName: body.orgName,
        email: body.email,
        passwordHash,
        name: body.name,
        onlyIfEmpty: !deps.openSignup,
      })
      const sid = await createAuthSession(deps.db, created.userId)
      setSessionCookie(reply, sid, deps.cookieSecure)
      return reply.code(201).send({
        user: { id: created.userId, email: body.email, name: body.name, role: 'owner', team: null },
        org: {
          id: created.orgId,
          name: body.orgName,
          slug: created.slug,
          activeConfigVersion: null,
          routingSource: 'template',
          onboardingStatus: 'in_progress',
          hasStudies: false,
        },
      })
    } catch (err) {
      if (err instanceof SignupClosedError) {
        return reply.code(403).send({ error: err.message })
      }
      if (err instanceof EmailTakenError) {
        return reply.code(409).send({ error: err.message })
      }
      throw err
    }
  })

  app.post('/api/auth/login', async (request, reply) => {
    const body = parseOr400(LoginBody, request.body, reply)
    if (!body) return

    // Bound the length before hashing: login runs argon2 on every attempt, so
    // an unbounded password is a lever against a memory-hard function.
    // Answered as an ordinary bad credential -- never disclose that it was the
    // length, nor whether the address exists.
    if (tooLongToHash(body.password)) {
      return reply.code(401).send({ error: 'invalid email or password' })
    }

    const auth = await findUserAuthByEmail(deps.db, normalizeEmail(body.email))
    // Always verify -- against the dummy when there is no account -- so the
    // response time does not reveal whether the address is registered.
    const ok = await verifyPassword(auth?.passwordHash ?? (await dummyHash()), body.password)

    // One generic answer for unknown address, unaccepted invitation, and wrong
    // password alike. Never disclose which of the three it was.
    if (!auth || auth.status !== 'active' || !ok) {
      return reply.code(401).send({ error: 'invalid email or password' })
    }

    const sid = await createAuthSession(deps.db, auth.id)
    setSessionCookie(reply, sid, deps.cookieSecure)
    return reply.send({
      user: {
        id: auth.id,
        email: auth.email,
        name: auth.name,
        role: auth.role,
        team: await currentTeamOf(deps.db, auth.orgId, auth.id),
      },
    })
  })

  app.post('/api/auth/logout', async (request, reply) => {
    const sid = request.cookies[SESSION_COOKIE]
    if (sid) await deleteAuthSession(deps.db, sid)
    clearSessionCookie(reply, deps.cookieSecure)
    return reply.send({ ok: true })
  })

  /**
   * The viewer and their organization, in one call -- the SPA's first request,
   * and what every page reads its role from. Answers its own 401 rather than
   * relying on the guard's, so "am I logged in" is a question the client can
   * ask without treating a refusal as an error.
   */
  app.get('/api/auth/me', async (request, reply) => {
    if (!request.viewer) return reply.code(401).send({ error: 'not authenticated' })
    const viewer = viewerOf(request)
    const [org, team, onboarding] = await Promise.all([
      findOrg(deps.db, viewer.orgId),
      // The team they are on now, for the pages a team lead sees it on (docs/internal/metrics.md §2).
      currentTeamOf(deps.db, viewer.orgId, viewer.id),
      readOnboardingSummary(deps.db, viewer.orgId),
    ])
    return reply.send({
      user: { id: viewer.id, email: viewer.email, name: viewer.name, role: viewer.role, team },
      org: org
        ? {
            id: org.id,
            name: org.name,
            slug: org.slug,
            activeConfigVersion: org.activeConfigVersion,
            routingSource: org.routingSource,
            onboardingStatus: onboarding.onboardingStatus,
            hasStudies: onboarding.hasStudies,
          }
        : null,
    })
  })
}
