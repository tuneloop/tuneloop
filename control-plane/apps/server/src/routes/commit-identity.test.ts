/**
 * The identity a person commits under (docs/internal/artifacts.md §6): an email or a
 * GitHub username, which content match reads in place of their sign-in email.
 * Each person sets their own, at any role, and nobody else's: the route takes
 * no user id.
 *
 * Its readers take a value with an `@` for an email and anything else for a
 * GitHub username, so a username typed as `@octocat` is kept without the `@`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session
let rival: Session

const get = (who: Session) => as(h.app, who, { method: 'GET', url: '/api/account/commit-identity' })
const set = (who: Session, payload: Record<string, unknown>) =>
  as(h.app, who, { method: 'POST', url: '/api/account/commit-identity', payload })
const stored = async (who: Session) =>
  (await h.db.get<{ commit_identity: string | null }>(`SELECT commit_identity FROM users WHERE id = $1`, [who.userId]))!
    .commit_identity

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@identity.test', orgName: 'Acme' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@identity.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-identity.test', orgName: 'Rival' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(async () => {
  await h.db.run(`UPDATE users SET commit_identity = NULL, commit_identity_at = NULL`)
})

describe('setting it', () => {
  it('starts unset, which means the sign-in email', async () => {
    const res = await get(member)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ commitIdentity: null })
  })

  it('takes a GitHub username, without a leading @', async () => {
    for (const [typed, kept] of [
      ['octocat', 'octocat'],
      ['  @Octo-Cat ', 'Octo-Cat'],
    ] as const) {
      const res = await set(member, { commitIdentity: typed })
      expect(res.statusCode, typed).toBe(200)
      expect(res.json()).toEqual({ commitIdentity: kept })
      expect(await stored(member)).toBe(kept)
    }
  })

  it('takes an email as typed, trimmed', async () => {
    const res = await set(member, { commitIdentity: '  Dana.Dev+work@Personal.example  ' })
    expect(res.json()).toEqual({ commitIdentity: 'Dana.Dev+work@Personal.example' })
    expect((await get(member)).json()).toEqual({ commitIdentity: 'Dana.Dev+work@Personal.example' })
  })

  // Content match matches the person's PRs again from this time, whether it was set or cleared.
  it('records when it was set or cleared', async () => {
    const at = async () =>
      (await h.db.get<{ at: Date | null }>(`SELECT commit_identity_at AS at FROM users WHERE id = $1`, [
        member.userId,
      ]))!.at
    expect(await at()).toBeNull()
    await set(member, { commitIdentity: 'octocat' })
    const first = await at()
    expect(first).not.toBeNull()
    await set(member, { commitIdentity: '' })
    expect((await at())!.getTime()).toBeGreaterThanOrEqual(first!.getTime())
  })

  it('is cleared by an empty value', async () => {
    await set(member, { commitIdentity: 'octocat' })
    for (const empty of ['', '   ', null]) {
      await set(member, { commitIdentity: 'octocat' })
      const res = await set(member, { commitIdentity: empty })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ commitIdentity: null })
      expect(await stored(member)).toBeNull()
    }
  })

  it('refuses what is neither an email nor a GitHub username, and keeps what was there', async () => {
    await set(member, { commitIdentity: 'octocat' })
    for (const bad of [
      'two words',
      '-octocat',
      'octocat-',
      'octo--cat',
      'a'.repeat(40),
      'dana@localhost',
      'dana@@example.com',
      '@',
      '@@octocat',
    ]) {
      const res = await set(member, { commitIdentity: bad })
      expect(res.statusCode, bad).toBe(400)
    }
    expect(await stored(member)).toBe('octocat')
  })
})

describe('whose it is', () => {
  it('each person sets only their own, whatever their role, and whatever the body names', async () => {
    await set(member, { commitIdentity: 'member-login' })
    await set(owner, { commitIdentity: 'owner-login', userId: member.userId })
    expect(await stored(member)).toBe('member-login')
    expect(await stored(owner)).toBe('owner-login')
    expect((await get(owner)).json()).toEqual({ commitIdentity: 'owner-login' })
    expect((await get(rival)).json()).toEqual({ commitIdentity: null })
  })
})
