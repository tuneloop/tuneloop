/**
 * Settings → Jira: connecting an organization's Jira Cloud site with a service
 * account's email and API token (docs/internal/artifacts.md §7).
 *
 * Jira is a fake behind `fetch`, answering `GET /rest/api/3/myself` for the
 * tokens it knows: one without scopes at the site, and ones with scopes through
 * Atlassian's API, as Jira takes them. What is checked is ours: the token is sealed and never comes
 * back, the site is normalized to a Jira Cloud origin, only owners and admins
 * reach any of it, and one organization's connection is invisible to another.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

const TOKEN = 'ATATT3xFfGF0-good-token'
/** Tokens with scopes, which only Atlassian's API takes: one with both scopes, and one with `read:jira-work` alone. */
const SCOPED = 'ATATT3xFfGF0-scoped-token'
const WORK_ONLY = 'ATATT3xFfGF0-work-only-token'
const API = 'https://api.atlassian.com/ex/jira/cloud-acme'

/** Jira, as the check sees it. */
function fakeJira() {
  const fake = {
    calls: [] as Array<{ url: string; authorization: string }>,
    down: false,
    impl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const authorization = String((init?.headers as Record<string, string>)?.authorization ?? '')
      fake.calls.push({ url, authorization })
      if (fake.down) throw new TypeError('fetch failed')
      if (url === 'https://acme.atlassian.net/_edge/tenant_info') return Response.json({ cloudId: 'cloud-acme' })
      if (!url.endsWith('/rest/api/3/myself')) return new Response('{}', { status: 404 })
      const [email, token] = Buffer.from(authorization.replace(/^Basic /, ''), 'base64')
        .toString()
        .split(':')
      const me = Response.json({ accountId: '712020:bot', displayName: `Bot (${email})`, active: true })
      if (url.startsWith(`${API}/`)) {
        if (token === SCOPED) return me
        if (token === WORK_ONLY) {
          return Response.json({ code: 401, message: 'Unauthorized; scope does not match' }, { status: 401 })
        }
        return new Response('Unauthorized', { status: 401 })
      }
      if (token !== TOKEN) return new Response('Unauthorized', { status: 401 })
      return me
    }) as typeof fetch,
  }
  return fake
}

let h: Harness
let jira: ReturnType<typeof fakeJira>
let owner: Session
let admin: Session
let member: Session
let rival: Session

const get = (who: Session) => as(h.app, who, { method: 'GET', url: '/api/jira' })
const set = (who: Session, payload: Record<string, unknown>) =>
  as(h.app, who, { method: 'POST', url: '/api/jira', payload })
const check = (who: Session) => as(h.app, who, { method: 'POST', url: '/api/jira/check' })
const disconnect = (who: Session) => as(h.app, who, { method: 'POST', url: '/api/jira/disconnect' })
const good = { siteUrl: 'https://acme.atlassian.net', email: 'bot@acme.io', apiToken: TOKEN }

beforeAll(async () => {
  jira = fakeJira()
  h = await createHarness({ jiraFetch: jira.impl })
  owner = await signup(h.app, { email: 'owner@jira.test', orgName: 'Acme', name: 'Olive Owner' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@jira.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@jira.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-jira.test', orgName: 'Rival' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(async () => {
  await h.db.run(`DELETE FROM org_jira`)
  jira.calls.length = 0
  jira.down = false
})

describe('connecting', () => {
  it('keeps the site, the email and a sealed token, and never shows the token again', async () => {
    const res = await set(owner, good)
    expect(res.statusCode).toBe(200)
    expect(res.json().jira).toMatchObject({
      siteUrl: 'https://acme.atlassian.net',
      email: 'bot@acme.io',
      setBy: 'Olive Owner',
      polledAt: null,
      pollError: null,
    })
    const row = await h.db.get<{ api_token: { nonce: string; ciphertext: string; key_version: number } }>(
      `SELECT api_token FROM org_jira WHERE org_id = $1`,
      [owner.orgId],
    )
    expect(JSON.stringify(row!.api_token)).not.toContain(TOKEN)
    expect(Object.keys(row!.api_token).sort()).toEqual(['ciphertext', 'key_version', 'nonce'])
    expect(h.configKey.open(row!.api_token, owner.orgId)).toBe(TOKEN)
    // Sealed under this organization: it does not open under another's id.
    expect(() => h.configKey.open(row!.api_token, rival.orgId)).toThrow()

    for (const shown of [res.body, (await get(owner)).body, (await get(admin)).body]) {
      expect(shown).not.toContain(TOKEN)
      expect(shown).not.toContain('ciphertext')
    }
  })

  it('takes the site however it is typed, as a Jira Cloud origin', async () => {
    for (const siteUrl of [
      'acme',
      'acme.atlassian.net',
      'ACME.atlassian.net/',
      'https://acme.atlassian.net/jira/software/projects/AL/boards/1',
      'http://acme.atlassian.net',
    ]) {
      const res = await set(owner, { ...good, siteUrl })
      expect(res.statusCode, siteUrl).toBe(200)
      expect(res.json().jira.siteUrl, siteUrl).toBe('https://acme.atlassian.net')
    }
  })

  it('refuses a site that is not Jira Cloud, a bad email, or no token, and keeps nothing', async () => {
    for (const payload of [
      { ...good, siteUrl: 'https://jira.internal.example.com' },
      { ...good, siteUrl: 'https://acme.atlassian.net.evil.example' },
      { ...good, siteUrl: 'https://user:pass@acme.atlassian.net' },
      { ...good, siteUrl: '' },
      { ...good, email: 'not an email' },
      { ...good, apiToken: '   ' },
      { siteUrl: good.siteUrl, email: good.email },
    ]) {
      const res = await set(owner, payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
    }
    expect((await get(owner)).json()).toEqual({ jira: null })
  })

  it('replaces the connection on a second save', async () => {
    await set(owner, good)
    await set(admin, { ...good, email: 'other@acme.io' })
    expect((await get(owner)).json().jira).toMatchObject({ email: 'other@acme.io', setBy: 'admin@jira.test' })
  })

  it('cannot keep a token without the deployment’s key', async () => {
    const keyless = await createHarness({ configKey: null })
    try {
      const who = await signup(keyless.app, { email: 'owner@keyless-jira.test', orgName: 'Keyless' })
      expect((await as(keyless.app, who, { method: 'POST', url: '/api/jira', payload: good })).statusCode).toBe(503)
      expect((await as(keyless.app, who, { method: 'POST', url: '/api/jira/check' })).statusCode).toBe(503)
    } finally {
      await keyless.close()
    }
  })
})

describe('checking', () => {
  it('signs in to Jira with the kept email and token, and says who as', async () => {
    await set(owner, good)
    const res = await check(admin)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, account: 'Bot (bot@acme.io)' })
    expect(jira.calls).toEqual([
      {
        url: 'https://acme.atlassian.net/rest/api/3/myself',
        authorization: `Basic ${Buffer.from(`bot@acme.io:${TOKEN}`).toString('base64')}`,
      },
    ])
    expect(res.body).not.toContain(TOKEN)
  })

  it('says in words what Jira refused, or that it could not be reached', async () => {
    await set(owner, { ...good, apiToken: 'wrong-token' })
    const refused = await check(owner)
    expect(refused.statusCode).toBe(502)
    expect(refused.json().error).toBe('Jira refused the email and API token (401). Check them, or make a new token.')

    jira.down = true
    const unreachable = await check(owner)
    expect(unreachable.statusCode).toBe(502)
    expect(unreachable.json().error).toBe('Jira could not be reached. Check the site URL.')
  })

  it('signs in through Atlassian’s API with a token with scopes, which the site won’t take', async () => {
    await set(owner, { ...good, apiToken: SCOPED })
    const res = await check(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, account: 'Bot (bot@acme.io)' })
    // The site's cloud id is asked for without the token.
    expect(jira.calls.map((c) => [c.url, c.authorization !== ''])).toEqual([
      ['https://acme.atlassian.net/rest/api/3/myself', true],
      ['https://acme.atlassian.net/_edge/tenant_info', false],
      [`${API}/rest/api/3/myself`, true],
    ])
  })

  it('says which scopes a token needs when it lacks one', async () => {
    await set(owner, { ...good, apiToken: WORK_ONLY })
    const res = await check(owner)
    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('The API token is missing a scope. It needs read:jira-work and read:jira-user.')
  })

  it('has nothing to check before Jira is connected', async () => {
    expect((await check(owner)).statusCode).toBe(409)
    expect(jira.calls).toEqual([])
  })
})

describe('who may', () => {
  it('a member can neither connect, see, check nor disconnect Jira', async () => {
    await set(owner, good)
    expect((await get(member)).statusCode).toBe(403)
    expect((await set(member, { ...good, email: 'member@acme.io' })).statusCode).toBe(403)
    expect((await check(member)).statusCode).toBe(403)
    expect((await disconnect(member)).statusCode).toBe(403)
    expect((await get(owner)).json().jira).toMatchObject({ email: 'bot@acme.io' })
  })

  it('another organization sees none of ours, and cannot check or disconnect it', async () => {
    await set(owner, good)
    expect((await get(rival)).json()).toEqual({ jira: null })
    expect((await check(rival)).statusCode).toBe(409)
    expect((await disconnect(rival)).json()).toEqual({ disconnected: false })
    expect((await get(owner)).json().jira).toMatchObject({ siteUrl: 'https://acme.atlassian.net' })

    // Theirs is theirs: setting it leaves ours alone.
    await set(rival, { ...good, siteUrl: 'rival' })
    expect((await get(owner)).json().jira.siteUrl).toBe('https://acme.atlassian.net')
    expect((await get(rival)).json().jira.siteUrl).toBe('https://rival.atlassian.net')
  })

  it('an admin disconnects, and the row is gone', async () => {
    await set(owner, good)
    expect((await disconnect(admin)).json()).toEqual({ disconnected: true })
    expect((await get(owner)).json()).toEqual({ jira: null })
    expect(await h.db.get(`SELECT 1 FROM org_jira WHERE org_id = $1`, [owner.orgId])).toBeUndefined()
  })
})
