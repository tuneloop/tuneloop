/**
 * Connecting an organization's GitHub App, through GitHub's manifest flow.
 *
 * GitHub is a fake: it hands back a registered App for a code, and answers an
 * installation lookup only for a JWT the App's own key signed, and only for
 * the installation it made. What is checked is ours: the `state` binds a flow
 * to the person who began it and expires, the secrets are sealed and never
 * returned, a spoofed installation id is refused, and nobody outside owners
 * and admins of the organization can reach any of it.
 */
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { GithubClient, RegisteredApp } from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const REAL_INSTALLATION = 9001

/** GitHub, as far as the flow sees it. */
function fakeGithub(): GithubClient & { codes: string[]; lookedUp: number[] } {
  const fake = {
    codes: [] as string[],
    lookedUp: [] as number[],
    async convertManifest(code: string): Promise<RegisteredApp> {
      fake.codes.push(code)
      if (code !== 'good-code') throw new Error('GitHub refused the registration code (404)')
      return {
        id: 123,
        slug: 'tuneloop-acme',
        client_id: 'Iv23liFake',
        client_secret: 'secret-client',
        webhook_secret: 'secret-webhook',
        pem: privateKey,
        owner: { login: 'acme', type: 'Organization' },
      }
    },
    async installation(jwt: string, installationId: number) {
      fake.lookedUp.push(installationId)
      const [header, claims, signature] = jwt.split('.')
      const ok = createVerify('RSA-SHA256')
        .update(`${header}.${claims}`)
        .verify(publicKey, Buffer.from(signature!, 'base64url'))
      if (!ok) throw new Error('GitHub refused the JWT (401)')
      const iss = JSON.parse(Buffer.from(claims!, 'base64url').toString()).iss
      if (iss !== 'Iv23liFake') throw new Error('GitHub refused the JWT (401)')
      return installationId === REAL_INSTALLATION ? { id: installationId, account: { login: 'acme' } } : null
    },
  }
  return fake
}

let h: Harness
let github: ReturnType<typeof fakeGithub>
let owner: Session
let admin: Session
let member: Session
let rival: Session

async function start(who: Session, githubOrg: string | null = 'acme') {
  return as(h.app, who, { method: 'POST', url: '/api/github/setup', payload: { githubOrg } })
}

const created = (who: Session, code: string, state: string) =>
  as(h.app, who, { method: 'GET', url: `/api/github/created?code=${code}&state=${encodeURIComponent(state)}` })

const installed = (who: Session, id: number | string) =>
  as(h.app, who, { method: 'GET', url: `/api/github/installed?installation_id=${id}&setup_action=install` })

const connection = async (who: Session) => (await as(h.app, who, { method: 'GET', url: '/api/github' })).json()

beforeAll(async () => {
  github = fakeGithub()
  h = await createHarness({ github })
  owner = await signup(h.app, { email: 'owner@github.test', orgName: 'Acme' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@github.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@github.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-github.test', orgName: 'Rival' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(async () => {
  await h.db.run(`DELETE FROM org_github`)
  await h.db.run(`DELETE FROM github_setups`)
})

describe('connecting', () => {
  it('begins with a manifest for a private, read-only App, posted to the GitHub org named', async () => {
    const res = await start(owner)
    expect(res.statusCode).toBe(200)
    const { action, manifest } = res.json()
    const state = new URL(action).searchParams.get('state')!
    expect(action).toBe(`https://github.com/organizations/acme/settings/apps/new?state=${encodeURIComponent(state)}`)
    expect(state.length).toBeGreaterThan(20)
    expect(manifest).toMatchObject({
      public: false,
      url: 'https://cp.example',
      redirect_url: 'https://cp.example/api/github/created',
      setup_url: 'https://cp.example/api/github/installed',
      default_permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
      default_events: [],
    })
    // No webhook: GitHub refuses one it cannot reach, such as localhost, even
    // switched off. E4 adds it on the App's settings page.
    expect(manifest).not.toHaveProperty('hook_attributes')
    const personal = (await start(admin, null)).json().action
    expect(personal).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?state=/)
  })

  it('keeps the App GitHub registered, its secrets sealed, and sends the admin on to install it', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    const res = await created(owner, 'good-code', state)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('https://github.com/apps/tuneloop-acme/installations/new')

    const row = await h.db.get<Record<string, any>>(`SELECT * FROM org_github WHERE org_id = $1`, [owner.orgId])
    expect(row).toMatchObject({ app_slug: 'tuneloop-acme', client_id: 'Iv23liFake', owner_login: 'acme' })
    expect(Number(row!.app_id)).toBe(123)
    expect(row!.installation_id).toBeNull()
    for (const [column, plain] of [
      ['private_key', privateKey],
      ['client_secret', 'secret-client'],
      ['webhook_secret', 'secret-webhook'],
    ] as const) {
      expect(JSON.stringify(row![column])).not.toContain(plain)
      expect(h.configKey.open(row![column], owner.orgId)).toBe(plain)
    }
    const shown = JSON.stringify(await connection(owner))
    for (const secret of ['secret-client', 'secret-webhook', 'PRIVATE KEY', 'ciphertext']) expect(shown).not.toContain(secret)
  })

  it('records the installation once GitHub confirms it is this App’s', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    const res = await installed(owner, REAL_INSTALLATION)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/settings?github=connected')
    expect(await connection(owner)).toMatchObject({
      github: { appSlug: 'tuneloop-acme', ownerLogin: 'acme', installed: true },
    })
  })

  it('refuses an installation id the App does not have: one sent to it by hand', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    const res = await installed(owner, 31337)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/settings?github=not-installed')
    expect((await connection(owner)).github.installed).toBe(false)
    expect(github.lookedUp).toContain(31337)
  })
})

describe('the state binds a flow to whoever began it', () => {
  it('a state from another person, another organization, or reused, is refused', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    expect((await created(admin, 'good-code', state)).headers.location).toBe('/settings?github=expired')
    expect((await created(rival, 'good-code', state)).headers.location).toBe('/settings?github=expired')

    const mine = new URL((await start(owner)).json().action).searchParams.get('state')!
    expect((await created(owner, 'good-code', mine)).statusCode).toBe(302)
    expect((await created(owner, 'good-code', mine)).headers.location).toBe('/settings?github=expired')
  })

  it('a state older than GitHub’s hour is refused', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await h.db.run(`UPDATE github_setups SET created_at = now() - interval '61 minutes' WHERE state = $1`, [state])
    expect((await created(owner, 'good-code', state)).headers.location).toBe('/settings?github=expired')
    expect(await h.db.get(`SELECT 1 FROM org_github WHERE org_id = $1`, [owner.orgId])).toBeUndefined()
  })

  it('a code GitHub will not exchange leaves nothing behind', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    expect((await created(owner, 'bad-code', state)).headers.location).toBe('/settings?github=failed')
    expect(await h.db.get(`SELECT 1 FROM org_github WHERE org_id = $1`, [owner.orgId])).toBeUndefined()
  })
})

describe('who may', () => {
  it('a member can neither connect, see, nor disconnect the App', async () => {
    expect((await start(member)).statusCode).toBe(403)
    expect((await as(h.app, member, { method: 'GET', url: '/api/github' })).statusCode).toBe(403)
    expect((await installed(member, REAL_INSTALLATION)).headers.location).toBe('/settings?github=forbidden')
    expect((await as(h.app, member, { method: 'POST', url: '/api/github/disconnect' })).statusCode).toBe(403)
  })

  it('another organization sees none, and cannot install or disconnect ours', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    expect(await connection(rival)).toEqual({ github: null })
    expect((await installed(rival, REAL_INSTALLATION)).headers.location).toBe('/settings?github=not-connected')
    await as(h.app, rival, { method: 'POST', url: '/api/github/disconnect' })
    expect((await connection(owner)).github).not.toBeNull()
  })

  it('an owner disconnects, and the row is gone', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    const res = await as(h.app, admin, { method: 'POST', url: '/api/github/disconnect' })
    expect(res.statusCode).toBe(200)
    expect(await connection(owner)).toEqual({ github: null })
  })
})
