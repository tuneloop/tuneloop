/**
 * Invitations, end to end: invite, preview, accept, log in as the new member.
 *
 * The acceptance path is the only unauthenticated write in the control plane,
 * so the tests that matter most are the refusals -- a token used twice, a
 * token that expired, a token whose invitation was withdrawn. All three answer
 * the same way on purpose, and these assert that sameness rather than just the
 * status code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, cookieOf, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@invites.test', orgName: 'Invites Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

async function invite(email: string, role: 'owner' | 'admin' | 'member' = 'member') {
  const res = await as(h.app, owner, {
    method: 'POST',
    url: '/api/members/invite',
    payload: { email, role },
  })
  return res
}

function tokenOf(acceptUrl: string): string {
  return new URL(acceptUrl).searchParams.get('token')!
}

describe('inviting', () => {
  it('returns an accept URL on the configured origin, and the token is not the id', async () => {
    const res = await invite('new@invites.test')
    expect(res.statusCode).toBe(201)
    const body = res.json() as { acceptUrl: string; userId: string }
    expect(body.acceptUrl.startsWith('https://cp.example/invite?token=')).toBe(true)
    expect(tokenOf(body.acceptUrl)).not.toBe(body.userId)
  })

  it('stores only a hash of the token', async () => {
    const res = await invite('hashed@invites.test')
    const token = tokenOf((res.json() as { acceptUrl: string }).acceptUrl)
    const row = await h.db.get<{ token_hash: string }>(`SELECT token_hash FROM invites WHERE email = $1`, [
      'hashed@invites.test',
    ])
    expect(row?.token_hash).toBeDefined()
    expect(row!.token_hash).not.toBe(token)
    expect(row!.token_hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('shows up in the member list as pending, with an expiry', async () => {
    await invite('pending@invites.test')
    const list = await as(h.app, owner, { method: 'GET', url: '/api/members' })
    const row = (
      list.json() as { members: { email: string; status: string; inviteExpiresAt: string | null }[] }
    ).members.find((m) => m.email === 'pending@invites.test')
    expect(row?.status).toBe('pending')
    expect(row?.inviteExpiresAt).toBeTruthy()
  })

  it('refuses an address that is already a member, and one that belongs elsewhere', async () => {
    const again = await invite('owner@invites.test')
    expect(again.statusCode).toBe(409)
    expect((again.json() as { error: string }).error).toBe('already a member')

    const elsewhere = await signup(h.app, { email: 'stranger@other.test', orgName: 'Other Co' })
    expect(elsewhere.orgId).not.toBe(owner.orgId)
    const foreign = await invite('stranger@other.test')
    expect(foreign.statusCode).toBe(409)
    // Does not name the other organization.
    expect((foreign.json() as { error: string }).error).not.toContain('Other Co')
  })
})

describe('accepting', () => {
  it('previews the organization and role, then logs the new member in', async () => {
    const res = await invite('accepts@invites.test', 'admin')
    const token = tokenOf((res.json() as { acceptUrl: string }).acceptUrl)

    const preview = await h.app.inject({
      method: 'GET',
      url: `/api/invites/preview?token=${encodeURIComponent(token)}`,
    })
    expect(preview.statusCode).toBe(200)
    expect(preview.json()).toMatchObject({
      email: 'accepts@invites.test',
      role: 'admin',
      orgName: 'Invites Co',
    })

    const accepted = await h.app.inject({
      method: 'POST',
      url: '/api/invites/accept',
      payload: { token, password: 'correct-horse-battery', name: 'Accepts' },
    })
    expect(accepted.statusCode).toBe(201)
    expect((accepted.json() as { user: { role: string } }).user.role).toBe('admin')

    // Logged in, in the inviting organization, with the role that was offered.
    const me = await h.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieOf(accepted.headers as Record<string, unknown>) },
    })
    expect((me.json() as { org: { id: string } }).org.id).toBe(owner.orgId)

    // And the password set here is the one that logs in afterwards.
    const login = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'accepts@invites.test', password: 'correct-horse-battery' },
    })
    expect(login.statusCode).toBe(200)
  })

  it('a member who has not accepted cannot log in', async () => {
    await invite('notyet@invites.test')
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'notyet@invites.test', password: 'correct-horse-battery' },
    })
    expect(res.statusCode).toBe(401)
  })

  it('a token works once', async () => {
    const res = await invite('once@invites.test')
    const token = tokenOf((res.json() as { acceptUrl: string }).acceptUrl)
    const first = await h.app.inject({
      method: 'POST',
      url: '/api/invites/accept',
      payload: { token, password: 'correct-horse-battery' },
    })
    expect(first.statusCode).toBe(201)
    const second = await h.app.inject({
      method: 'POST',
      url: '/api/invites/accept',
      payload: { token, password: 'a-different-passphrase' },
    })
    expect(second.statusCode).toBe(404)
    // The second attempt must not have replaced the first password.
    const login = await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'once@invites.test', password: 'correct-horse-battery' },
    })
    expect(login.statusCode).toBe(200)
  })

  it('an expired token is refused, and says the same thing an unknown one does', async () => {
    const res = await invite('expired@invites.test')
    const token = tokenOf((res.json() as { acceptUrl: string }).acceptUrl)
    await h.db.run(`UPDATE invites SET expires_at = now() - interval '1 day' WHERE email = $1`, [
      'expired@invites.test',
    ])

    const accepted = await h.app.inject({
      method: 'POST',
      url: '/api/invites/accept',
      payload: { token, password: 'correct-horse-battery' },
    })
    const unknown = await h.app.inject({
      method: 'POST',
      url: '/api/invites/accept',
      payload: { token: 'not-a-real-token', password: 'correct-horse-battery' },
    })
    expect(accepted.statusCode).toBe(404)
    expect(accepted.json()).toEqual(unknown.json())

    const preview = await h.app.inject({
      method: 'GET',
      url: `/api/invites/preview?token=${encodeURIComponent(token)}`,
    })
    expect(preview.statusCode).toBe(404)
  })

  it('a withdrawn invitation stops working, and the pending member disappears', async () => {
    const res = await invite('revoked@invites.test')
    const body = res.json() as { acceptUrl: string; userId: string }
    const token = tokenOf(body.acceptUrl)

    const revoked = await as(h.app, owner, {
      method: 'POST',
      url: '/api/members/invite/revoke',
      payload: { userId: body.userId },
    })
    expect(revoked.statusCode).toBe(200)

    const accepted = await h.app.inject({
      method: 'POST',
      url: '/api/invites/accept',
      payload: { token, password: 'correct-horse-battery' },
    })
    expect(accepted.statusCode).toBe(404)

    const list = await as(h.app, owner, { method: 'GET', url: '/api/members' })
    const emails = (list.json() as { members: { email: string }[] }).members.map((m) => m.email)
    expect(emails).not.toContain('revoked@invites.test')
  })

  it('withdrawing does not reach somebody who has already accepted', async () => {
    const res = await invite('settled@invites.test')
    const body = res.json() as { acceptUrl: string; userId: string }
    await h.app.inject({
      method: 'POST',
      url: '/api/invites/accept',
      payload: { token: tokenOf(body.acceptUrl), password: 'correct-horse-battery' },
    })
    const revoke = await as(h.app, owner, {
      method: 'POST',
      url: '/api/members/invite/revoke',
      payload: { userId: body.userId },
    })
    expect(revoke.statusCode).toBe(404)
    const list = await as(h.app, owner, { method: 'GET', url: '/api/members' })
    const emails = (list.json() as { members: { email: string }[] }).members.map((m) => m.email)
    expect(emails).toContain('settled@invites.test')
  })

  it('clears inviteExpiresAt in GET /api/members once an invitation has expired', async () => {
    await invite('lapsed-list@invites.test')
    await h.db.run(`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE email = $1`, [
      'lapsed-list@invites.test',
    ])
    const list = await as(h.app, owner, { method: 'GET', url: '/api/members' })
    const row = (
      list.json() as { members: { email: string; status: string; inviteExpiresAt: string | null }[] }
    ).members.find((m) => m.email === 'lapsed-list@invites.test')
    expect(row?.status).toBe('pending')
    expect(row?.inviteExpiresAt).toBeNull()
  })

  it('reissues a fresh link for a pending or expired member, invalidating the old token and keeping their team', async () => {
    const first = await invite('reissue@invites.test')
    const firstBody = first.json() as { acceptUrl: string; userId: string }
    const oldToken = tokenOf(firstBody.acceptUrl)

    // Assign a team and expire the first invite before reissuing.
    const teamRes = await as(h.app, owner, {
      method: 'POST',
      url: '/api/teams',
      payload: { name: 'Platform' },
    })
    const teamId = (teamRes.json() as { id: string }).id
    await as(h.app, owner, {
      method: 'POST',
      url: '/api/members/team',
      payload: { userId: firstBody.userId, teamId },
    })
    await h.db.run(`UPDATE invites SET expires_at = now() - interval '1 day' WHERE email = $1`, [
      'reissue@invites.test',
    ])

    const reissued = await as(h.app, owner, {
      method: 'POST',
      url: '/api/members/invite/reissue',
      payload: { userId: firstBody.userId },
    })
    expect(reissued.statusCode).toBe(200)
    const secondBody = reissued.json() as { acceptUrl: string; userId: string; expiresAt: string }
    expect(secondBody.userId).toBe(firstBody.userId)
    const newToken = tokenOf(secondBody.acceptUrl)
    expect(newToken).not.toBe(oldToken)

    // Old token remains dead; new token previews and keeps the member's team in GET /api/members.
    const oldPreview = await h.app.inject({
      method: 'GET',
      url: `/api/invites/preview?token=${encodeURIComponent(oldToken)}`,
    })
    expect(oldPreview.statusCode).toBe(404)

    const newPreview = await h.app.inject({
      method: 'GET',
      url: `/api/invites/preview?token=${encodeURIComponent(newToken)}`,
    })
    expect(newPreview.statusCode).toBe(200)

    const list = await as(h.app, owner, { method: 'GET', url: '/api/members' })
    const row = (
      list.json() as {
        members: { id: string; inviteExpiresAt: string | null; team: { id: string; name: string } | null }[]
      }
    ).members.find((m) => m.id === firstBody.userId)
    expect(row?.inviteExpiresAt).toBeTruthy()
    expect(row?.team).toEqual({ id: teamId, name: 'Platform' })
  })

  it('forbids an admin from reissuing an owner invitation, and refuses active members', async () => {
    const adminSession = await inviteAndAccept(h.app, owner, {
      email: 'reissue-admin@invites.test',
      role: 'admin',
    })

    const ownerInvite = await invite('pending-coowner@invites.test', 'owner')
    const ownerInviteUserId = (ownerInvite.json() as { userId: string }).userId

    const escalated = await as(h.app, adminSession, {
      method: 'POST',
      url: '/api/members/invite/reissue',
      payload: { userId: ownerInviteUserId },
    })
    expect(escalated.statusCode).toBe(403)

    // Reissuing for an already-active member returns 404.
    const activeReissue = await as(h.app, owner, {
      method: 'POST',
      url: '/api/members/invite/reissue',
      payload: { userId: adminSession.userId },
    })
    expect(activeReissue.statusCode).toBe(404)
  })
})
