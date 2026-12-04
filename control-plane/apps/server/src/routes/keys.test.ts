/**
 * The gateway-key routes.
 *
 * Through `app.inject()` rather than the store, for the reason the package
 * README gives: what is being tested is not that the queries filter, it is
 * that no route at any role mints for, lists or revokes another
 * organization's keys.
 *
 * One assertion here reaches past the API on purpose. `the gateway would find
 * the minted key` hashes the raw value the 201 handed back and looks that hash
 * up in `api_keys` — because everything else in this file would pass just as
 * well if the row stored a hash of something else entirely, and the gateway,
 * which is the only thing that ever verifies one, is not in this process.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashKey } from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@keys.test', orgName: 'Keys Inc' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@keys.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@keys.test', role: 'member' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

function mint(session: Session, payload: Record<string, unknown>) {
  return as(h.app, session, { method: 'POST', url: '/api/keys', payload })
}

function list(session: Session) {
  return as(h.app, session, { method: 'GET', url: '/api/keys' })
}

describe('minting', () => {
  it('hands back the key once, and never again', async () => {
    const res = await mint(owner, { name: 'laptop' })
    expect(res.statusCode).toBe(201)
    const body = res.json() as { id: string; key: string; prefix: string; state: string }
    expect(body.key).toMatch(/^tl_sk_[0-9a-f]{48}$/)
    expect(body.prefix).toBe(body.key.slice(0, 12))
    expect(body.state).toBe('active')

    const listed = (await list(owner)).json() as { keys: Array<Record<string, unknown>> }
    const row = listed.keys.find((k) => k.id === body.id)!
    expect(row).toBeDefined()
    // Not "the field is absent": no value anywhere in the row may be the key.
    expect(JSON.stringify(row)).not.toContain(body.key)
  })

  /**
   * The property the whole feature rests on: a key minted here authenticates
   * against the gateway, which finds it by `sha256(raw)` and by nothing else.
   * `crates/core/data/key-vectors.json` pins that the two languages compute
   * that digest the same way; this pins that the row actually holds it.
   */
  it('stores a hash the gateway would find, and no material', async () => {
    const body = (await mint(owner, { name: 'ci' })).json() as { id: string; key: string }
    const row = await h.db.get<{ id: string; hash: string }>(`SELECT id, hash FROM api_keys WHERE hash = $1`, [
      hashKey(body.key),
    ])
    expect(row?.id).toBe(body.id)
    const stored = await h.db.get<Record<string, unknown>>(`SELECT * FROM api_keys WHERE id = $1`, [body.id])
    expect(JSON.stringify(stored)).not.toContain(body.key.slice(12))
  })

  it('mints without an expiry by default', async () => {
    const body = (await mint(owner, { name: 'no-expiry' })).json() as { expiresAt: string | null }
    expect(body.expiresAt).toBeNull()
  })

  it('sets an expiry the gateway can act on', async () => {
    const body = (await mint(owner, { name: 'ninety', expiresInDays: 90 })).json() as {
      createdAt: string
      expiresAt: string
    }
    const days = (Date.parse(body.expiresAt) - Date.parse(body.createdAt)) / 86_400_000
    expect(days).toBeGreaterThan(89.9)
    expect(days).toBeLessThan(90.1)
  })

  it('refuses a nameless key and an unreasonable expiry', async () => {
    expect((await mint(owner, { name: '   ' })).statusCode).toBe(400)
    expect((await mint(owner, { name: 'x', expiresInDays: 0 })).statusCode).toBe(400)
    expect((await mint(owner, { name: 'x', expiresInDays: 10_000 })).statusCode).toBe(400)
    expect((await mint(owner, { name: 'x', expiresInDays: 1.5 })).statusCode).toBe(400)
  })

  it('nudges the gateway to reconcile on mint and revoke, and degrades cleanly when the nudge fails', async () => {
    const before = h.validator.reconciles
    const minted = await mint(owner, { name: 'nudge-check' })
    expect(minted.statusCode).toBe(201)
    expect(h.validator.reconciles).toBe(before + 1)

    const { id } = minted.json() as { id: string }
    h.validator.failReconcile = true
    try {
      const revoked = await as(h.app, owner, { method: 'POST', url: `/api/keys/${id}/revoke` })
      expect(revoked.statusCode).toBe(200)
    } finally {
      h.validator.failReconcile = false
    }
  })
})

describe('what each role may do', () => {
  it('an admin mints and revokes', async () => {
    const minted = await mint(admin, { name: 'admin-key' })
    expect(minted.statusCode).toBe(201)
    const { id } = minted.json() as { id: string }
    const revoked = await as(h.app, admin, { method: 'POST', url: `/api/keys/${id}/revoke` })
    expect(revoked.statusCode).toBe(200)
  })

  /**
   * The list is readable at every role deliberately — the usage screen already
   * names these keys to a member, and a boundary that does not hold is worse
   * than none.
   */
  it('a member reads the list', async () => {
    const readable = await list(member)
    expect(readable.statusCode).toBe(200)
    expect((readable.json() as { keys: unknown[] }).keys.length).toBeGreaterThan(0)
  })

  /** A key is how a person's work is attributed, so a person may hold one. */
  it('a member mints a key for themselves and revokes it', async () => {
    const minted = await mint(member, { name: 'my-laptop' })
    expect(minted.statusCode).toBe(201)
    const { id } = minted.json() as { id: string }
    const revoked = await as(h.app, member, { method: 'POST', url: `/api/keys/${id}/revoke` })
    expect(revoked.statusCode).toBe(200)
  })

  it('a member is refused a key for anyone else', async () => {
    const refused = await mint(member, { name: 'sneaky', userId: admin.userId })
    expect(refused.statusCode).toBe(400)
    const after = (await list(owner)).json() as { keys: Array<{ name: string }> }
    expect(after.keys.some((k) => k.name === 'sneaky')).toBe(false)
  })

  it("a member cannot revoke somebody else's key", async () => {
    const { id } = (await mint(owner, { name: 'target' })).json() as { id: string }
    const refused = await as(h.app, member, { method: 'POST', url: `/api/keys/${id}/revoke` })
    expect(refused.statusCode).toBe(403)
    const after = (await list(owner)).json() as { keys: Array<{ id: string; state: string }> }
    expect(after.keys.find((k) => k.id === id)?.state).toBe('active')
  })

  it('refuses everyone without a session', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/api/keys' })).statusCode).toBe(401)
    expect((await h.app.inject({ method: 'POST', url: '/api/keys', payload: { name: 'x' } })).statusCode).toBe(401)
  })
})

describe('every key belongs to a user', () => {
  type Listed = { keys: Array<{ id: string; user: { id: string; email: string } | null }> }

  async function userOf(id: string) {
    return ((await list(owner)).json() as Listed).keys.find((k) => k.id === id)?.user
  }

  it('belongs to its authenticated creator at every role', async () => {
    for (const creator of [owner, admin, member]) {
      const minted = await mint(creator, { name: `${creator.userId}-own` })
      expect(minted.statusCode).toBe(201)
      const { id } = minted.json() as { id: string }
      expect(await userOf(id)).toMatchObject({ id: creator.userId, email: creator.email })
      const row = await h.db.get<{ userId: string }>(`SELECT user_id AS "userId" FROM api_keys WHERE id = $1`, [id])
      expect(row?.userId).toBe(creator.userId)
    }
  })

  it('refuses an explicit holder at every role, including admins and owners', async () => {
    for (const creator of [owner, admin, member]) {
      const refused = await mint(creator, { name: 'for-somebody-else', userId: member.userId })
      expect(refused.statusCode).toBe(400)
    }
    const after = (await list(owner)).json() as { keys: Array<{ name: string }> }
    expect(after.keys.some((key) => key.name === 'for-somebody-else')).toBe(false)
  })

  it('refuses a user this organization does not have', async () => {
    const refused = await mint(owner, { name: 'for-nobody', userId: 'u_nobody' })
    expect(refused.statusCode).toBe(400)
    const after = (await list(owner)).json() as { keys: Array<{ name: string }> }
    expect(after.keys.some((k) => k.name === 'for-nobody')).toBe(false)
  })

  /**
   * There is no foreign key from `api_keys.user_id` to `users` (it crosses the
   * two ledgers), so nothing in the database stops a removed member's key
   * working. The removal has to.
   */
  it("removing a member revokes the member's keys", async () => {
    const leaver = await inviteAndAccept(h.app, owner, { email: 'leaver@keys.test', role: 'member' })
    const { id } = (await mint(leaver, { name: 'leaver-laptop' })).json() as { id: string }
    const removed = await as(h.app, owner, {
      method: 'POST',
      url: '/api/members/remove',
      payload: { userId: leaver.userId },
    })
    expect(removed.statusCode).toBe(200)
    const after = (await list(owner)).json() as { keys: Array<{ id: string; state: string }> }
    expect(after.keys.find((k) => k.id === id)?.state).toBe('revoked')
  })

  it('refuses minting for a pending invitee', async () => {
    const invited = await as(h.app, owner, {
      method: 'POST',
      url: '/api/members/invite',
      payload: { email: 'withdrawn@keys.test', role: 'member' },
    })
    expect(invited.statusCode).toBe(201)
    const { userId } = invited.json() as { userId: string }
    const minted = await mint(admin, { name: 'pending-member', userId })
    expect(minted.statusCode).toBe(400)
    const after = (await list(owner)).json() as { keys: Array<{ name: string }> }
    expect(after.keys.some((key) => key.name === 'pending-member')).toBe(false)
  })
})

describe('revoking', () => {
  it('marks the key revoked and says when the gateway will notice', async () => {
    const { id } = (await mint(owner, { name: 'rotate-me' })).json() as { id: string }
    const res = await as(h.app, owner, { method: 'POST', url: `/api/keys/${id}/revoke` })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { alreadyRevoked: boolean; reconcileSeconds: number }
    expect(body.alreadyRevoked).toBe(false)
    expect(body.reconcileSeconds).toBeGreaterThan(0)

    const after = (await list(owner)).json() as { keys: Array<{ id: string; state: string; revokedAt: string | null }> }
    const row = after.keys.find((k) => k.id === id)!
    expect(row.state).toBe('revoked')
    expect(row.revokedAt).not.toBeNull()
  })

  /** A second click on a stale tab asked for a state the row is already in. */
  it('is idempotent, and says which of the two happened', async () => {
    const { id } = (await mint(owner, { name: 'twice' })).json() as { id: string }
    await as(h.app, owner, { method: 'POST', url: `/api/keys/${id}/revoke` })
    const again = await as(h.app, owner, { method: 'POST', url: `/api/keys/${id}/revoke` })
    expect(again.statusCode).toBe(200)
    expect((again.json() as { alreadyRevoked: boolean }).alreadyRevoked).toBe(true)
  })

  it('answers 404 for an id nobody here holds', async () => {
    const res = await as(h.app, owner, { method: 'POST', url: '/api/keys/k_nosuchkey/revoke' })
    expect(res.statusCode).toBe(404)
  })

  /** Revoked, not deleted: `requests.key_prefix` has no foreign key here, so a
   * deleted row would orphan whatever that key spent. */
  it('keeps the row so the usage screen can still name it', async () => {
    const { id, name } = (await mint(owner, { name: 'spent-money' })).json() as {
      id: string
      name: string
    }
    await as(h.app, owner, { method: 'POST', url: `/api/keys/${id}/revoke` })
    const after = (await list(owner)).json() as { keys: Array<{ id: string; name: string }> }
    expect(after.keys.find((k) => k.id === id)?.name).toBe(name)
  })
})

describe('expiry is a state, not a deletion', () => {
  it('reads as expired once the moment has passed', async () => {
    const { id } = (await mint(owner, { name: 'short-lived', expiresInDays: 1 })).json() as {
      id: string
    }
    // Moved into the past directly: the route derives the state from the
    // column, and waiting a day is not a test.
    await h.db.run(`UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = $1`, [id])
    const after = (await list(owner)).json() as { keys: Array<{ id: string; state: string }> }
    expect(after.keys.find((k) => k.id === id)?.state).toBe('expired')
  })

  /** Both at once reads as revoked: that is the one somebody did on purpose,
   * and it decides whether un-revoking or re-minting is the fix. */
  it('reads as revoked when it is both', async () => {
    const { id } = (await mint(owner, { name: 'both', expiresInDays: 1 })).json() as { id: string }
    await h.db.run(`UPDATE api_keys SET expires_at = now() - interval '1 second', revoked_at = now() WHERE id = $1`, [
      id,
    ])
    const after = (await list(owner)).json() as { keys: Array<{ id: string; state: string }> }
    expect(after.keys.find((k) => k.id === id)?.state).toBe('revoked')
  })
})
