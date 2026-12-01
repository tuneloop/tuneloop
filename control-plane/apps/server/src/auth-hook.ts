/**
 * The guard.
 *
 * One `onRequest` hook per concern, in registration order: CSRF first (a
 * forged request should be refused before it costs a database lookup), then
 * the session. Together they answer "is anyone logged in, and may they be here
 * at all?" -- what a viewer may do *within* their organization is
 * `policy.ts`'s question, and every scoped query carries `where org_id = $1`
 * regardless.
 *
 * **The public surface is an explicit list, not a set of prefixes.** The
 * pattern this is borrowed from exempts `/api/auth/` and `/api/ingest/`
 * wholesale and its own comment flags the consequence: any future route added
 * under one of those prefixes is public from the moment it is registered, with
 * nothing to catch it. A list of exact paths makes going public a line in this
 * file, which is a line in a diff.
 */
import type { FastifyInstance } from 'fastify'
import { findValidAuthSession, type PgHandle, type SessionUser, type Viewer } from '@tuneloop/cp-store'
import { checkCsrf } from './csrf'
import { SESSION_COOKIE } from './routes/session-cookie'

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * The authenticated viewer, or null. Resolved once per request by the hook
     * so any protected handler reads it without another lookup.
     */
    viewer: SessionUser | null
  }
}

/**
 * The API paths that do not require a session, exactly.
 *
 * - health: liveness, for a probe that has no cookie.
 * - bootstrap: whether any organization exists, which the login page needs in
 *   order to say "create your organization" rather than "sign in" -- a count,
 *   never a name.
 * - signup / login / logout: self-managing by definition.
 * - me: answers 401 itself, so the SPA can ask "am I logged in" without the
 *   guard's generic refusal.
 * - invite preview / accept: the recipient has a token and no account yet.
 *   The token *is* the authentication, checked in the handler.
 */
const PUBLIC_API = new Set([
  '/api/health',
  '/api/auth/bootstrap',
  '/api/auth/signup',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/invites/preview',
  '/api/invites/accept',
  // A GitHub owner sent a setup link may have no account in this control
  // plane. The link is the credential for the first three; the redirect after
  // an install records nothing without a session (`routes/github.ts`).
  '/api/github/links/preview',
  '/api/github/links/setup',
  '/api/github/created',
  '/api/github/installed',
  // A developer's machine uploading its sessions. The import token is the
  // credential, checked in the handler (`routes/ingest.ts`).
  '/api/ingest/transcript',
  // The repos those sessions ran in, on the same token (`routes/import-repos.ts`).
  '/api/import/repos',
  '/api/import/repos/bundle',
  // The import client that makes those uploads, fetched by `npx` from a terminal (`routes/import-client.ts`).
  '/api/import/client/:file',
])

/** Whether a route must carry a valid session to proceed. */
export function requiresAuth(routePattern: string): boolean {
  return routePattern.startsWith('/api/') && !PUBLIC_API.has(routePattern)
}

export interface GuardDeps {
  db: PgHandle
  expectedOrigin: string | null
}

export function registerGuards(app: FastifyInstance, deps: GuardDeps): void {
  app.decorateRequest('viewer', null)

  app.addHook('onRequest', async (request, reply) => {
    const verdict = checkCsrf({
      method: request.method,
      origin: request.headers.origin,
      secFetchSite: request.headers['sec-fetch-site'] as string | undefined,
      host: request.headers.host,
      forwardedProto: request.headers['x-forwarded-proto'] as string | undefined,
      expectedOrigin: deps.expectedOrigin,
    })
    if (!verdict.ok) {
      // The reason is logged and not returned: it describes our own
      // configuration, and the caller being refused is not the person who
      // needs to read it.
      request.log.warn({ reason: verdict.reason, url: request.url }, 'refused a cross-origin write')
      return reply.code(403).send({ error: 'cross-origin request refused' })
    }
  })

  app.addHook('onRequest', async (request, reply) => {
    // Authorize on the MATCHED ROUTE PATTERN, never `request.url`. The raw URL
    // is undecoded while the router matches on the decoded path, so
    // `/%61pi/members` has a raw URL that does not start with `/api/` and yet
    // runs an `/api/` handler. The matched pattern is post-decode and is what
    // actually ran, so the two cannot disagree. Undefined means no route
    // matched -- a 404, with nothing to guard.
    const route = request.routeOptions?.url
    if (!route || !route.startsWith('/api/')) return

    const sid = request.cookies[SESSION_COOKIE]
    request.viewer = sid ? ((await findValidAuthSession(deps.db, sid)) ?? null) : null

    if (!request.viewer && requiresAuth(route)) {
      return reply.code(401).send({ error: 'authentication required' })
    }
  })
}

/**
 * The viewer, for a handler behind the guard. Throws rather than returning
 * null: reaching a protected handler without one is a registration mistake --
 * a path that should have been in `PUBLIC_API` or should not have been -- and
 * a 500 that says so beats a handler quietly treating "nobody" as a viewer.
 */
export function viewerOf(request: { viewer: SessionUser | null }): SessionUser {
  if (!request.viewer) throw new Error('viewerOf on an unauthenticated request')
  return request.viewer
}

/** The viewer as the policy module wants it, with the team they are on now. */
export function policyViewerOf(request: { viewer: SessionUser | null }): Viewer {
  const v = viewerOf(request)
  return { userId: v.id, orgId: v.orgId, role: v.role, teamId: v.teamId }
}
