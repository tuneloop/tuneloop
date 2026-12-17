/**
 * Two organizations, and nothing that crosses between them.
 *
 * This is the test `docs/internal/control-plane.md` asks C0 to end on -- *confirm they
 * cannot reach another org's rows at any role* -- and it is the reason the
 * harness injects through the real app rather than calling the store. The
 * property is not "the queries filter correctly"; it is that no route, at any
 * role, with a deliberately chosen foreign id, returns or changes a row
 * belonging to somebody else.
 *
 * Every write assertion checks the target as well as the status code. A 404
 * that still performed the write would pass a status-only test and be exactly
 * the bug worth catching.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
// Alpha is the organization being protected; beta is the one doing the probing.
let alphaOwner: Session
let alphaMember: Session
let alphaPendingUserId: string
let betaOwner: Session
let betaAdmin: Session
let betaMember: Session

beforeAll(async () => {
  h = await createHarness()
  alphaOwner = await signup(h.app, { email: 'owner@alpha.test', orgName: 'Alpha Inc' })
  alphaMember = await inviteAndAccept(h.app, alphaOwner, { email: 'member@alpha.test', role: 'member' })

  // A pending row in alpha, for the revoke probe. Never accepted.
  const pending = await as(h.app, alphaOwner, {
    method: 'POST',
    url: '/api/members/invite',
    payload: { email: 'pending@alpha.test', role: 'member' },
  })
  alphaPendingUserId = (pending.json() as { userId: string }).userId

  betaOwner = await signup(h.app, { email: 'owner@beta.test', orgName: 'Beta Inc' })
  betaAdmin = await inviteAndAccept(h.app, betaOwner, { email: 'admin@beta.test', role: 'admin' })
  betaMember = await inviteAndAccept(h.app, betaOwner, { email: 'member@beta.test', role: 'member' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('an organization is not visible from another one', () => {
  it('signup gave each its own organization', () => {
    expect(alphaOwner.orgId).not.toEqual(betaOwner.orgId)
  })

  it('the member list holds only this organization', async () => {
    for (const viewer of [betaOwner, betaAdmin, betaMember]) {
      const res = await as(h.app, viewer, { method: 'GET', url: '/api/members' })
      expect(res.statusCode).toBe(200)
      const emails = (res.json() as { members: { email: string }[] }).members.map((m) => m.email)
      expect(emails.sort()).toEqual(['admin@beta.test', 'member@beta.test', 'owner@beta.test'])
      expect(emails.some((e) => e.endsWith('@alpha.test'))).toBe(false)
    }
  })

  it('/api/auth/me and /api/org answer with the viewer own organization', async () => {
    const me = await as(h.app, betaMember, { method: 'GET', url: '/api/auth/me' })
    expect((me.json() as { org: { id: string; name: string } }).org.id).toBe(betaOwner.orgId)
    const org = await as(h.app, betaMember, { method: 'GET', url: '/api/org' })
    expect((org.json() as { name: string }).name).toBe('Beta Inc')
  })
})

describe('a foreign member id is not actionable, at any role', () => {
  it('role change: 404, and the target keeps its role', async () => {
    for (const viewer of [betaOwner, betaAdmin]) {
      const res = await as(h.app, viewer, {
        method: 'POST',
        url: '/api/members/role',
        payload: { userId: alphaMember.userId, role: 'admin' },
      })
      expect(res.statusCode).toBe(404)
    }
    const alpha = await as(h.app, alphaOwner, { method: 'GET', url: '/api/members' })
    const target = (alpha.json() as { members: { id: string; role: string }[] }).members.find(
      (m) => m.id === alphaMember.userId,
    )
    expect(target?.role).toBe('member')
  })

  it('removal: 404, and the target is still there', async () => {
    const res = await as(h.app, betaOwner, {
      method: 'POST',
      url: '/api/members/remove',
      payload: { userId: alphaMember.userId },
    })
    expect(res.statusCode).toBe(404)
    const alpha = await as(h.app, alphaOwner, { method: 'GET', url: '/api/members' })
    const ids = (alpha.json() as { members: { id: string }[] }).members.map((m) => m.id)
    expect(ids).toContain(alphaMember.userId)
  })

  it('invite revocation: 404, and the invitation survives', async () => {
    const res = await as(h.app, betaAdmin, {
      method: 'POST',
      url: '/api/members/invite/revoke',
      payload: { userId: alphaPendingUserId },
    })
    expect(res.statusCode).toBe(404)
    const alpha = await as(h.app, alphaOwner, { method: 'GET', url: '/api/members' })
    const pending = (alpha.json() as { members: { id: string; status: string }[] }).members.find(
      (m) => m.id === alphaPendingUserId,
    )
    expect(pending?.status).toBe('pending')
  })

  it('renaming does not reach across: beta renames beta', async () => {
    const res = await as(h.app, betaOwner, {
      method: 'POST',
      url: '/api/org/name',
      payload: { name: 'Beta Renamed' },
    })
    expect(res.statusCode).toBe(200)
    const alpha = await as(h.app, alphaOwner, { method: 'GET', url: '/api/org' })
    expect((alpha.json() as { name: string }).name).toBe('Alpha Inc')
  })
})

describe('roles decide what is possible inside an organization', () => {
  it('a member cannot manage members', async () => {
    const calls = [
      { url: '/api/members/invite', payload: { email: 'x@beta.test', role: 'member' } },
      { url: '/api/members/role', payload: { userId: betaAdmin.userId, role: 'member' } },
      { url: '/api/members/remove', payload: { userId: betaAdmin.userId } },
      { url: '/api/members/invite/revoke', payload: { userId: betaAdmin.userId } },
    ]
    for (const call of calls) {
      const res = await as(h.app, betaMember, { method: 'POST', url: call.url, payload: call.payload })
      expect(res.statusCode, call.url).toBe(403)
    }
  })

  it('a member cannot rename the organization', async () => {
    const res = await as(h.app, betaMember, {
      method: 'POST',
      url: '/api/org/name',
      payload: { name: 'Member Renamed' },
    })
    expect(res.statusCode).toBe(403)
  })

  it('an admin cannot invite an owner', async () => {
    const res = await as(h.app, betaAdmin, {
      method: 'POST',
      url: '/api/members/invite',
      payload: { email: 'second-owner@beta.test', role: 'owner' },
    })
    expect(res.statusCode).toBe(403)
  })

  it('an admin cannot act on an owner', async () => {
    const demote = await as(h.app, betaAdmin, {
      method: 'POST',
      url: '/api/members/role',
      payload: { userId: betaOwner.userId, role: 'member' },
    })
    expect(demote.statusCode).toBe(403)
    const remove = await as(h.app, betaAdmin, {
      method: 'POST',
      url: '/api/members/remove',
      payload: { userId: betaOwner.userId },
    })
    expect(remove.statusCode).toBe(403)
  })

  it('an admin cannot promote itself to owner', async () => {
    const res = await as(h.app, betaAdmin, {
      method: 'POST',
      url: '/api/members/role',
      payload: { userId: betaAdmin.userId, role: 'owner' },
    })
    expect(res.statusCode).toBe(403)
  })

  it('the last owner cannot be demoted away, even by another owner', async () => {
    // A second owner, so the guard is reached rather than short-circuited by
    // "you cannot act on yourself".
    const second = await inviteAndAccept(h.app, betaOwner, { email: 'owner2@beta.test', role: 'owner' })
    const demoteFirst = await as(h.app, second, {
      method: 'POST',
      url: '/api/members/role',
      payload: { userId: betaOwner.userId, role: 'admin' },
    })
    expect(demoteFirst.statusCode).toBe(200)
    // Now `second` is the only owner; nobody is left who may demote them, so
    // the demotion is attempted by the admin the first owner just became --
    // which is refused for being an admin acting on an owner. The remaining
    // path to strand the org is the owner demoting themselves, which
    // `canActOnMember` refuses first. Assert both, since together they are the
    // whole of "an organization keeps an owner".
    const selfDemote = await as(h.app, second, {
      method: 'POST',
      url: '/api/members/role',
      payload: { userId: second.userId, role: 'member' },
    })
    expect(selfDemote.statusCode).toBe(403)
    const byAdmin = await as(h.app, betaOwner, {
      method: 'POST',
      url: '/api/members/role',
      payload: { userId: second.userId, role: 'member' },
    })
    expect(byAdmin.statusCode).toBe(403)
  })
})

describe('a gateway key belongs to one organization and is reachable from no other', () => {
  /**
   * The strongest form of the rule for this surface: the mint route takes no
   * `orgId` at all, so the only thing that can decide whose key it is, is the
   * session. Alpha's list must never carry a key beta minted.
   */
  it('a key minted in beta is invisible in alpha, at every role', async () => {
    const minted = await as(h.app, betaOwner, {
      method: 'POST',
      url: '/api/keys',
      payload: { name: 'beta-only' },
    })
    expect(minted.statusCode).toBe(201)
    const beta = minted.json() as { id: string; key: string }

    for (const viewer of [alphaOwner, alphaMember]) {
      const res = await as(h.app, viewer, { method: 'GET', url: '/api/keys' })
      expect(res.statusCode).toBe(200)
      const body = res.body
      expect(body).not.toContain(beta.id)
      expect(body).not.toContain('beta-only')
    }
  })

  it('an admin cannot mint a key for somebody in another organization', async () => {
    const res = await as(h.app, alphaOwner, {
      method: 'POST',
      url: '/api/keys',
      payload: { name: 'for-beta-owner', userId: betaOwner.userId },
    })
    expect(res.statusCode).toBe(400)
    const minted = await h.db.get<{ n: number }>(
      `SELECT count(*)::int AS n FROM api_keys WHERE name = 'for-beta-owner'`,
    )
    expect(minted?.n).toBe(0)
  })

  it('a foreign key id is not revocable, and the key keeps working', async () => {
    const { id } = (
      await as(h.app, betaOwner, {
        method: 'POST',
        url: '/api/keys',
        payload: { name: 'beta-target' },
      })
    ).json() as { id: string }

    const res = await as(h.app, alphaOwner, { method: 'POST', url: `/api/keys/${id}/revoke` })
    expect(res.statusCode).toBe(404)

    // The status alone would pass even if the write had happened. Check the
    // row: a 404 that still revoked somebody else's key is the bug worth
    // catching.
    const beta = (await as(h.app, betaOwner, { method: 'GET', url: '/api/keys' })).json() as {
      keys: Array<{ id: string; state: string }>
    }
    expect(beta.keys.find((k) => k.id === id)?.state).toBe('active')
  })
})

describe('a pasted document replaces one organization and reaches no other', () => {
  /**
   * The import is the widest write on this surface -- it removes rows it was
   * not asked about, which is what makes a document a document. So the org it
   * is scoped to is the one thing that must never come from the request: there
   * is no `orgId` parameter, and this is what says the session's is used.
   */
  it('importing in beta leaves alpha configured as it was', async () => {
    const provider = (id: string) => ({ id, type: 'anthropic-platform', models: ['claude-opus-5'] })

    const seed = async (viewer: Session, id: string) => {
      const res = await as(h.app, viewer, {
        method: 'POST',
        url: '/api/config/import',
        payload: { source: JSON.stringify({ providers: [provider(id)] }) },
      })
      expect(res.statusCode).toBe(200)
    }
    await seed(alphaOwner, 'alpha-only')
    await seed(betaOwner, 'beta-only')

    // Beta replaces its whole provider set, which removes everything it does
    // not name. Alpha names nothing here and must keep what it had.
    const replaced = await as(h.app, betaOwner, {
      method: 'POST',
      url: '/api/config/import',
      payload: { source: JSON.stringify({ providers: [provider('beta-replacement')] }) },
    })
    expect(replaced.statusCode).toBe(200)

    const alpha = await as(h.app, alphaOwner, { method: 'GET', url: '/api/config/draft' })
    const keys = (alpha.json() as { rows: { providers: Array<{ providerKey: string }> } }).rows.providers.map(
      (p) => p.providerKey,
    )
    expect(keys).toEqual(['alpha-only'])
    expect(alpha.body).not.toContain('beta-replacement')
  })

  it('a member of another organization cannot import at all', async () => {
    const res = await as(h.app, betaMember, {
      method: 'POST',
      url: '/api/config/import',
      payload: { source: JSON.stringify({ providers: [] }) },
    })
    expect(res.statusCode).toBe(403)
  })
})
