/**
 * Signup, login, logout, and the guard.
 *
 * Signup is the interesting one: **it creates an organization**, every time,
 * and the first signup is notable only for being first. These tests assert
 * that shape directly, because the alternative reading -- a bootstrap mode
 * where the first signup is special -- is exactly the single-tenant special
 * case `docs/internal/control-plane.md` deletes, and it would pass any test that only
 * ever signed one person up.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, cookieOf, createHarness, signup, type Harness } from './harness'

let h: Harness

beforeAll(async () => {
  h = await createHarness()
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('signup', () => {
  it('creates an organization and its owner, and logs them in', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: 'first@example.test', password: 'correct-horse-battery', orgName: 'First Co', name: 'First' },
    })
    expect(res.statusCode).toBe(201)
    const body = res.json() as { user: { role: string; email: string }; org: { id: string; slug: string } }
    expect(body.user.role).toBe('owner')
    expect(body.org.slug).toBe('first-co')

    const me = await h.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieOf(res.headers as Record<string, unknown>) },
    })
    expect(me.statusCode).toBe(200)
    expect((me.json() as { org: { id: string } }).org.id).toBe(body.org.id)
  })

  it('every signup gets its own organization -- there is no single-tenant mode', async () => {
    const a = await signup(h.app, { email: 'a@second.test', orgName: 'Second Co' })
    const b = await signup(h.app, { email: 'b@third.test', orgName: 'Third Co' })
    expect(a.orgId).not.toBe(b.orgId)
  })

  it('a colliding organization name still gets a unique slug', async () => {
    const first = await h.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: 'dup1@example.test', password: 'correct-horse-battery', orgName: 'Acme' },
    })
    const second = await h.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: 'dup2@example.test', password: 'correct-horse-battery', orgName: 'Acme' },
    })
    expect(second.statusCode).toBe(201)
    const s1 = (first.json() as { org: { slug: string } }).org.slug
    const s2 = (second.json() as { org: { slug: string } }).org.slug
    expect(s1).toBe('acme')
    expect(s2).not.toBe(s1)
    expect(s2.startsWith('acme-')).toBe(true)
  })

  it('refuses an address that already has an account, without creating the organization', async () => {
    await signup(h.app, { email: 'taken@example.test', orgName: 'Taken One' })
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: 'taken@example.test', password: 'correct-horse-battery', orgName: 'Taken Two' },
    })
    expect(res.statusCode).toBe(409)
    // The transaction is the point: a rejected signup must leave no org behind
    // holding the slug it asked for.
    const orphan = await h.db.get(`SELECT id FROM organizations WHERE name = $1`, ['Taken Two'])
    expect(orphan).toBeUndefined()
  })

  it('names the field when the password is too short', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: 'short@example.test', password: 'short', orgName: 'Short Co' },
    })
    expect(res.statusCode).toBe(400)
    const body = res.json() as { fields: { path: string }[] }
    expect(body.fields.map((f) => f.path)).toContain('password')
  })

  it('defaults orgName to Personal when omitted on minimal first-run signup, and reports onboarding in_progress', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: 'minimal@example.test', password: 'correct-horse-battery' },
    })
    expect(res.statusCode).toBe(201)
    const body = res.json() as {
      org: { id: string; name: string; slug: string; onboardingStatus: string; hasStudies: boolean }
    }
    expect(body.org.name).toBe('Personal')
    expect(body.org.slug.startsWith('personal')).toBe(true)
    expect(body.org.onboardingStatus).toBe('in_progress')
    expect(body.org.hasStudies).toBe(false)

    const me = await h.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieOf(res.headers as Record<string, unknown>) },
    })
    expect(me.statusCode).toBe(200)
    expect((me.json() as { org: { onboardingStatus: string; hasStudies: boolean } }).org).toMatchObject({
      onboardingStatus: 'in_progress',
      hasStudies: false,
    })
  })
})

describe('login', () => {
  it('accepts the right password and refuses the wrong one identically to an unknown address', async () => {
    await signup(h.app, { email: 'login@example.test', orgName: 'Login Co', password: 'correct-horse-battery' })

    const ok = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'login@example.test', password: 'correct-horse-battery' },
    })
    expect(ok.statusCode).toBe(200)

    const wrong = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'login@example.test', password: 'wrong-horse-battery' },
    })
    const unknown = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'nobody@example.test', password: 'correct-horse-battery' },
    })
    expect(wrong.statusCode).toBe(401)
    expect(unknown.statusCode).toBe(401)
    // The same sentence for both: which of the two failed is not disclosed.
    expect(wrong.json()).toEqual(unknown.json())
  })

  it('refuses an oversized password without hashing it', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'login@example.test', password: 'x'.repeat(100_000) },
    })
    expect(res.statusCode).toBe(401)
    expect((res.json() as { error: string }).error).toBe('invalid email or password')
  })
})

describe('the guard', () => {
  it('refuses a protected route with no session', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/members' })
    expect(res.statusCode).toBe(401)
  })

  it('cannot be stepped around with a percent-encoded path', async () => {
    // The raw URL does not start with `/api/`, but the router decodes before
    // matching, so the handler behind it is the same one. The guard reads the
    // matched pattern for exactly this reason.
    const res = await h.app.inject({ method: 'GET', url: '/%61pi/members' })
    expect(res.statusCode).toBe(401)
  })

  it('logout ends the session', async () => {
    const session = await signup(h.app, { email: 'bye@example.test', orgName: 'Bye Co' })
    const before = await as(h.app, session, { method: 'GET', url: '/api/members' })
    expect(before.statusCode).toBe(200)

    await as(h.app, session, { method: 'POST', url: '/api/auth/logout' })

    const after = await as(h.app, session, { method: 'GET', url: '/api/members' })
    expect(after.statusCode).toBe(401)
  })

  it('a password change evicts every other session and keeps the caller signed in', async () => {
    const session = await signup(h.app, { email: 'rotate@example.test', orgName: 'Rotate Co' })
    const other = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'rotate@example.test', password: 'correct-horse-battery' },
    })
    const otherCookie = cookieOf(other.headers as Record<string, unknown>)

    const changed = await as(h.app, session, {
      method: 'POST',
      url: '/api/account/password',
      payload: { currentPassword: 'correct-horse-battery', newPassword: 'a-brand-new-passphrase' },
    })
    expect(changed.statusCode).toBe(200)

    const evicted = await h.app.inject({ method: 'GET', url: '/api/members', headers: { cookie: otherCookie } })
    expect(evicted.statusCode).toBe(401)

    // The caller gets a fresh cookie in the same reply, so the page they are
    // on keeps working.
    const kept = await h.app.inject({
      method: 'GET',
      url: '/api/members',
      headers: { cookie: cookieOf(changed.headers as Record<string, unknown>) },
    })
    expect(kept.statusCode).toBe(200)
  })

  it('refuses a password change that cannot produce the current password', async () => {
    const session = await signup(h.app, { email: 'guard@example.test', orgName: 'Guard Co' })
    const res = await as(h.app, session, {
      method: 'POST',
      url: '/api/account/password',
      payload: { currentPassword: 'not-the-password', newPassword: 'a-brand-new-passphrase' },
    })
    expect(res.statusCode).toBe(401)
  })
})

describe('bootstrap', () => {
  it('reports whether any organization exists, and nothing about them', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/auth/bootstrap' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ anyOrgs: true, signupOpen: true })
  })
})

describe('closed signup by default', () => {
  it('allows the first organization, closes signup afterward, and lets only one concurrent first signup win', async () => {
    const closed = await createHarness({ openSignup: false })
    try {
      const before = await closed.app.inject({ method: 'GET', url: '/api/auth/bootstrap' })
      expect(before.statusCode).toBe(200)
      expect(before.json()).toEqual({ anyOrgs: false, signupOpen: true })

      const [r1, r2] = await Promise.all([
        closed.app.inject({
          method: 'POST',
          url: '/api/auth/signup',
          payload: { email: 'one@closed.test', password: 'correct-horse-battery', orgName: 'One Co' },
        }),
        closed.app.inject({
          method: 'POST',
          url: '/api/auth/signup',
          payload: { email: 'two@closed.test', password: 'correct-horse-battery', orgName: 'Two Co' },
        }),
      ])
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 403])

      const after = await closed.app.inject({ method: 'GET', url: '/api/auth/bootstrap' })
      expect(after.statusCode).toBe(200)
      expect(after.json()).toEqual({ anyOrgs: true, signupOpen: false })

      const third = await closed.app.inject({
        method: 'POST',
        url: '/api/auth/signup',
        payload: { email: 'three@closed.test', password: 'correct-horse-battery', orgName: 'Three Co' },
      })
      expect(third.statusCode).toBe(403)
      const orgs = await closed.db.all<{ id: string }>(`SELECT id FROM organizations`)
      expect(orgs).toHaveLength(1)
    } finally {
      await closed.close()
    }
  })
})
