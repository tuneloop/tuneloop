/**
 * Route-test harness.
 *
 * One schema per test file, a real Fastify app over it, and `app.inject()` for
 * the requests -- so the guards, the error handler and the cookie plugin are
 * all in the path exactly as they are in production. A test that called the
 * store directly would verify the queries and none of the authorization, which
 * is the half that matters here.
 */
import type { FastifyInstance, InjectOptions } from 'fastify'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import { buildApp } from '../app'

export interface Harness {
  app: FastifyInstance
  db: TestDb['db']
  close(): Promise<void>
}

export async function createHarness(): Promise<Harness> {
  const test = await createTestDb()
  const app = await buildApp({
    db: test.db,
    // A test injects over plain HTTP, and a `Secure` cookie would be set but
    // never echoed back -- every authenticated assertion would fail for a
    // reason that has nothing to do with what it is testing.
    cookieSecure: false,
    publicOrigin: 'https://cp.example',
    logLevel: 'silent',
  })
  return {
    app,
    db: test.db,
    async close() {
      await app.close()
      await test.close()
    },
  }
}

/** A logged-in caller: the cookie, and the ids behind it. */
export interface Session {
  cookie: string
  userId: string
  orgId: string
  email: string
}

/** Pull the session cookie out of a reply's `set-cookie`. */
export function cookieOf(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie']
  const all = Array.isArray(raw) ? raw : [raw]
  const set = all.map(String).find((c) => c.startsWith('tl_cp_session='))
  if (!set) throw new Error('no session cookie was set')
  return set.split(';')[0]!
}

/** Sign up, which creates an organization and its owner. */
export async function signup(
  app: FastifyInstance,
  input: { email: string; orgName: string; password?: string; name?: string },
): Promise<Session> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    payload: {
      email: input.email,
      password: input.password ?? 'correct-horse-battery',
      orgName: input.orgName,
      ...(input.name ? { name: input.name } : {}),
    },
  })
  if (res.statusCode !== 201) throw new Error(`signup failed: ${res.statusCode} ${res.body}`)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return {
    cookie: cookieOf(res.headers as Record<string, unknown>),
    userId: body.user.id,
    orgId: body.org.id,
    email: input.email,
  }
}

/** Invite someone and accept, returning the new member's session. */
export async function inviteAndAccept(
  app: FastifyInstance,
  inviter: Session,
  input: { email: string; role: 'owner' | 'admin' | 'member'; password?: string },
): Promise<Session> {
  const invited = await as(app, inviter, {
    method: 'POST',
    url: '/api/members/invite',
    payload: { email: input.email, role: input.role },
  })
  if (invited.statusCode !== 201) throw new Error(`invite failed: ${invited.statusCode} ${invited.body}`)
  const { acceptUrl, userId } = invited.json() as { acceptUrl: string; userId: string }
  const token = new URL(acceptUrl).searchParams.get('token')!

  const accepted = await app.inject({
    method: 'POST',
    url: '/api/invites/accept',
    payload: { token, password: input.password ?? 'correct-horse-battery' },
  })
  if (accepted.statusCode !== 201) throw new Error(`accept failed: ${accepted.statusCode} ${accepted.body}`)
  return {
    cookie: cookieOf(accepted.headers as Record<string, unknown>),
    userId,
    orgId: inviter.orgId,
    email: input.email,
  }
}

/** Inject a request carrying a session's cookie. */
export function as(app: FastifyInstance, session: Session, opts: InjectOptions) {
  return app.inject({
    ...opts,
    headers: { ...(opts.headers ?? {}), cookie: session.cookie },
  })
}
