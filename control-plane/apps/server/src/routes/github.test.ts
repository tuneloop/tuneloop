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

/** The App's JWT, as GitHub checks it: signed by its key, issued by its client id. */
function verifyJwt(jwt: string): void {
  const [header, claims, signature] = jwt.split('.')
  const ok = createVerify('RSA-SHA256')
    .update(`${header}.${claims}`)
    .verify(publicKey, Buffer.from(signature!, 'base64url'))
  if (!ok) throw new Error('GitHub refused the JWT (401)')
  const iss = JSON.parse(Buffer.from(claims!, 'base64url').toString()).iss
  if (iss !== 'Iv23liFake') throw new Error('GitHub refused the JWT (401)')
}

const INSTALLATION_TOKEN = 'ghs_fake_installation'

/** GitHub, as far as the flow sees it. */
function fakeGithub(): GithubClient & {
  codes: string[]
  lookedUp: number[]
  /** The App's installations, as GitHub would list them; set per test. */
  installedOn: Array<{ id: number; account: { login: string } }>
  /** Make every call fail, as GitHub being down would. */
  down: boolean
  /** The id the next registered App gets, so a test can tell two Apps apart. */
  nextAppId: number
  /** Hold the next installation lookup until released: GitHub being slow. */
  gate: { entered: () => void; released: Promise<void> } | null
} {
  const held = async () => {
    const gate = fake.gate
    if (!gate) return
    fake.gate = null
    gate.entered()
    await gate.released
  }
  const fake = {
    codes: [] as string[],
    lookedUp: [] as number[],
    installedOn: [] as Array<{ id: number; account: { login: string } }>,
    down: false,
    nextAppId: 123,
    gate: null as { entered: () => void; released: Promise<void> } | null,
    async installations(jwt: string) {
      if (fake.down) throw new Error('GitHub could not be reached')
      verifyJwt(jwt)
      await held()
      return fake.installedOn
    },
    async installationToken(jwt: string, installationId: number) {
      if (fake.down) throw new Error('GitHub could not be reached')
      verifyJwt(jwt)
      if (!fake.installedOn.some((i) => i.id === installationId))
        throw new Error('GitHub has no such installation (404)')
      return INSTALLATION_TOKEN
    },
    async repositories(token: string) {
      if (token !== INSTALLATION_TOKEN) throw new Error('GitHub refused the token (401)')
      const repos = Array.from({ length: 3 }, (_, i) => ({
        fullName: `acme/repo-${i}`,
        private: i !== 0,
        archived: i === 2,
        defaultBranch: 'main',
      }))
      return { repos, total: 3 }
    },
    async convertManifest(code: string): Promise<RegisteredApp> {
      fake.codes.push(code)
      if (code !== 'good-code') throw new Error('GitHub refused the registration code (404)')
      return {
        id: fake.nextAppId,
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
      await held()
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
  await h.db.run(`DELETE FROM github_links`)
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
    for (const secret of ['secret-client', 'secret-webhook', 'PRIVATE KEY', 'ciphertext'])
      expect(shown).not.toContain(secret)
  })

  it('records the installation once GitHub confirms it is this App’s', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    const res = await installed(owner, REAL_INSTALLATION)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/settings/integrations?github=connected')
    expect(await connection(owner)).toMatchObject({
      github: { appSlug: 'tuneloop-acme', ownerLogin: 'acme', installed: true },
    })
  })

  it('refuses an installation id the App does not have: one sent to it by hand', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    const res = await installed(owner, 31337)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/settings/integrations?github=not-installed')
    expect((await connection(owner)).github.installed).toBe(false)
    expect(github.lookedUp).toContain(31337)
  })
})

describe('the state binds a flow to whoever began it', () => {
  it('a state from another person, another organization, or reused, is refused', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    expect((await created(admin, 'good-code', state)).headers.location).toBe('/settings/integrations?github=expired')
    expect((await created(rival, 'good-code', state)).headers.location).toBe('/settings/integrations?github=expired')

    const mine = new URL((await start(owner)).json().action).searchParams.get('state')!
    expect((await created(owner, 'good-code', mine)).statusCode).toBe(302)
    expect((await created(owner, 'good-code', mine)).headers.location).toBe('/settings/integrations?github=expired')
  })

  it('a state older than GitHub’s hour is refused', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await h.db.run(`UPDATE github_setups SET created_at = now() - interval '61 minutes' WHERE state = $1`, [state])
    expect((await created(owner, 'good-code', state)).headers.location).toBe('/settings/integrations?github=expired')
    expect(await h.db.get(`SELECT 1 FROM org_github WHERE org_id = $1`, [owner.orgId])).toBeUndefined()
  })

  it('a code GitHub will not exchange leaves nothing behind', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    expect((await created(owner, 'bad-code', state)).headers.location).toBe('/settings/integrations?github=failed')
    expect(await h.db.get(`SELECT 1 FROM org_github WHERE org_id = $1`, [owner.orgId])).toBeUndefined()
  })
})

/** Register an App for the owner's organization, as the flow does; not installed yet. */
async function register() {
  const state = new URL((await start(owner)).json().action).searchParams.get('state')!
  expect((await created(owner, 'good-code', state)).statusCode).toBe(302)
}

const check = (who: Session) => as(h.app, who, { method: 'POST', url: '/api/github/check' })
const repos = (who: Session) => as(h.app, who, { method: 'GET', url: '/api/github/repos' })

describe('finding the installation without its redirect', () => {
  beforeEach(() => {
    github.installedOn = []
    github.down = false
    github.nextAppId = 123
    github.gate = null
  })

  // The case it exists for: an owner approved an install someone requested,
  // and GitHub's redirect went to the owner's browser, not ours.
  it('finds the App’s installation on its owner by asking GitHub as the App', async () => {
    await register()
    github.installedOn = [{ id: REAL_INSTALLATION, account: { login: 'Acme' } }]
    const res = await check(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json().github).toMatchObject({ installed: true })
    const row = await h.db.get<{ installation_id: string }>(
      `SELECT installation_id FROM org_github WHERE org_id = $1`,
      [owner.orgId],
    )
    expect(Number(row!.installation_id)).toBe(REAL_INSTALLATION)
  })

  it('while nothing is installed yet, it stays not installed', async () => {
    await register()
    expect((await check(admin)).json().github).toMatchObject({ installed: false })
  })

  it('an App uninstalled on GitHub is no longer installed here', async () => {
    await register()
    github.installedOn = [{ id: REAL_INSTALLATION, account: { login: 'acme' } }]
    await check(owner)
    github.installedOn = []
    expect((await check(owner)).json().github).toMatchObject({ installed: false })
  })

  it('an installation on another account is not its owner’s, and is not taken', async () => {
    await register()
    github.installedOn = [{ id: 4242, account: { login: 'someone-else' } }]
    expect((await check(owner)).json().github).toMatchObject({ installed: false })
  })

  it('GitHub being down changes nothing and says so', async () => {
    await register()
    github.installedOn = [{ id: REAL_INSTALLATION, account: { login: 'acme' } }]
    await check(owner)
    github.down = true
    const res = await check(owner)
    expect(res.statusCode).toBe(502)
    expect((await connection(owner)).github).toMatchObject({ installed: true })
  })

  it('there is nothing to check before an App is registered', async () => {
    const res = await check(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ github: null, link: null, pulls: { polledAt: null, error: null } })
  })
})

/** Hold GitHub's next installation lookup; `inside` resolves once it is waiting. */
function hold() {
  let entered!: () => void
  let release!: () => void
  const inside = new Promise<void>((r) => (entered = r))
  const released = new Promise<void>((r) => (release = r))
  github.gate = { entered, released }
  return { inside, release }
}

/** The organization's App, by id, and the installation recorded on it. */
const recorded = async () =>
  h.db.get<{ app_id: string; installation_id: string | null }>(
    `SELECT app_id, installation_id FROM org_github WHERE org_id = $1`,
    [owner.orgId],
  )

describe('an installation found for one App is not written onto another', () => {
  beforeEach(() => {
    github.installedOn = []
    github.down = false
    github.nextAppId = 123
    github.gate = null
  })

  // Reconnecting while GitHub is slow to answer about the App before.
  it('a check that outlives its App leaves the App that replaced it alone', async () => {
    await register()
    github.installedOn = [{ id: REAL_INSTALLATION, account: { login: 'acme' } }]
    const { inside, release } = hold()
    const checking = check(owner)
    await inside
    await as(h.app, admin, { method: 'POST', url: '/api/github/disconnect' })
    github.nextAppId = 456
    await register()
    release()
    await checking
    const row = await recorded()
    expect(Number(row!.app_id)).toBe(456)
    expect(row!.installation_id).toBeNull()
  })

  it('so does the redirect after an install', async () => {
    await register()
    const { inside, release } = hold()
    const redirect = installed(owner, REAL_INSTALLATION)
    await inside
    await as(h.app, admin, { method: 'POST', url: '/api/github/disconnect' })
    github.nextAppId = 456
    await register()
    release()
    await redirect
    const row = await recorded()
    expect(Number(row!.app_id)).toBe(456)
    expect(row!.installation_id).toBeNull()
  })
})

describe('the repos the App reaches', () => {
  beforeEach(() => {
    github.installedOn = []
    github.down = false
    github.nextAppId = 123
    github.gate = null
  })

  it('are listed through an installation token, with which are private or archived', async () => {
    await register()
    github.installedOn = [{ id: REAL_INSTALLATION, account: { login: 'acme' } }]
    await check(owner)
    const res = await repos(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      total: 3,
      repos: [
        { fullName: 'acme/repo-0', private: false, archived: false, defaultBranch: 'main' },
        { fullName: 'acme/repo-1', private: true, archived: false, defaultBranch: 'main' },
        { fullName: 'acme/repo-2', private: true, archived: true, defaultBranch: 'main' },
      ],
    })
    expect(res.body).not.toContain(INSTALLATION_TOKEN)
  })

  it('there are none to list before the App is installed', async () => {
    await register()
    expect((await repos(owner)).statusCode).toBe(409)
  })
})

describe('an install by someone with no session here', () => {
  // The GitHub owner a link was sent to: GitHub sends their browser to the
  // setup URL, and they have no account in this control plane.
  it('lands on a page saying it worked, and records nothing', async () => {
    await register()
    const res = await h.app.inject({ method: 'GET', url: `/api/github/installed?installation_id=${REAL_INSTALLATION}` })
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/github/installed')
    expect((await connection(owner)).github).toMatchObject({ installed: false })
  })
})

/** A setup link, as an admin makes one in Settings: its token is in the URL. */
async function makeLink(who: Session) {
  const res = await as(h.app, who, { method: 'POST', url: '/api/github/links' })
  return { res, token: res.statusCode === 201 ? new URL(res.json().url).searchParams.get('link')! : '' }
}

// No session: whoever a link was sent to.
const preview = (token: string) =>
  h.app.inject({ method: 'GET', url: `/api/github/links/preview?link=${encodeURIComponent(token)}` })
const linkSetup = (token: string, githubOrg: string | null = 'acme') =>
  h.app.inject({ method: 'POST', url: '/api/github/links/setup', payload: { link: token, githubOrg } })
const createdNoSession = (code: string, state: string) =>
  h.app.inject({ method: 'GET', url: `/api/github/created?code=${code}&state=${encodeURIComponent(state)}` })
const stateOf = (action: string) => new URL(action).searchParams.get('state')!

describe('a setup link, for a GitHub owner with no account here', () => {
  it('an admin makes one; it says which organization asked, and who, and lapses in a week', async () => {
    const before = Date.now()
    const { res, token } = await makeLink(admin)
    expect(res.statusCode).toBe(201)
    expect(res.json().url).toBe(`https://cp.example/github/setup?link=${encodeURIComponent(token)}`)
    expect(token.length).toBeGreaterThan(30)
    const expires = new Date(res.json().expiresAt).getTime()
    expect(Math.abs(expires - (before + 7 * 86_400_000))).toBeLessThan(60_000)

    const seen = await preview(token)
    expect(seen.statusCode).toBe(200)
    expect(seen.json()).toMatchObject({ org: 'Acme', by: 'admin@github.test' })

    // Settings says one is out, and never shows its token again.
    const shown = await connection(owner)
    expect(shown.link).toMatchObject({ expiresAt: res.json().expiresAt })
    expect(JSON.stringify(shown)).not.toContain(token)
    const row = await h.db.get<{ token_hash: string }>(`SELECT token_hash FROM github_links WHERE org_id = $1`, [
      owner.orgId,
    ])
    expect(row!.token_hash).not.toBe(token)
  })

  it('with it, someone with no session registers the App for the organization, and the link is spent', async () => {
    const { token } = await makeLink(admin)
    const setup = await linkSetup(token)
    expect(setup.statusCode).toBe(200)
    expect(setup.json().manifest).toMatchObject({ public: false, setup_url: 'https://cp.example/api/github/installed' })

    const res = await createdNoSession('good-code', stateOf(setup.json().action))
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('https://github.com/apps/tuneloop-acme/installations/new')
    const row = await h.db.get<{ created_by: string; private_key: any }>(
      `SELECT created_by, private_key FROM org_github WHERE org_id = $1`,
      [owner.orgId],
    )
    expect(row!.created_by).toBe(admin.userId)
    expect(h.configKey.open(row!.private_key, owner.orgId)).toBe(privateKey)

    expect((await preview(token)).statusCode).toBe(410)
    expect((await linkSetup(token)).statusCode).toBe(410)
    expect((await connection(owner)).link).toBeNull()
  })

  it('an expired, unknown or revoked link does nothing', async () => {
    const { token } = await makeLink(owner)
    await h.db.run(`UPDATE github_links SET expires_at = now() - interval '1 minute' WHERE org_id = $1`, [owner.orgId])
    expect((await preview(token)).statusCode).toBe(410)
    expect((await linkSetup(token)).statusCode).toBe(410)
    expect((await preview('not-a-link')).statusCode).toBe(404)

    const fresh = await makeLink(owner)
    expect((await as(h.app, admin, { method: 'POST', url: '/api/github/links/revoke' })).statusCode).toBe(200)
    expect((await preview(fresh.token)).statusCode).toBe(404)
  })

  it('a new link replaces the one before it', async () => {
    const first = await makeLink(owner)
    const second = await makeLink(admin)
    expect((await preview(first.token)).statusCode).toBe(404)
    expect((await preview(second.token)).statusCode).toBe(200)
  })

  it('links made at the same moment leave one, and only one, usable', async () => {
    const made = await Promise.all(Array.from({ length: 8 }, (_, i) => makeLink(i % 2 ? owner : admin)))
    expect(made.every((m) => m.res.statusCode === 201)).toBe(true)
    const rows = await h.db.get<{ n: string }>(`SELECT count(*) AS n FROM github_links WHERE org_id = $1`, [
      owner.orgId,
    ])
    expect(Number(rows!.n)).toBe(1)
    const usable = await Promise.all(made.map((m) => preview(m.token)))
    expect(usable.filter((r) => r.statusCode === 200)).toHaveLength(1)

    // By construction, not by luck of timing: a second link for an
    // organization is refused outright.
    await expect(
      h.db.run(
        `INSERT INTO github_links (token_hash, org_id, created_by, expires_at) VALUES ('another', $1, $2, now() + interval '1 day')`,
        [owner.orgId, owner.userId],
      ),
    ).rejects.toThrow(/github_links_org/)
  })

  it('a link is refused once an App is connected, and cannot replace it', async () => {
    const { token } = await makeLink(admin)
    const linkState = stateOf((await linkSetup(token)).json().action)
    // Meanwhile the owner connects the ordinary way.
    await register()
    expect((await makeLink(admin)).res.statusCode).toBe(409)

    const res = await createdNoSession('good-code', linkState)
    expect(res.headers.location).toBe('/github/done?outcome=connected')
    const row = await h.db.get<{ created_by: string }>(`SELECT created_by FROM org_github WHERE org_id = $1`, [
      owner.orgId,
    ])
    expect(row!.created_by).toBe(owner.userId)
  })

  it('a state from the ordinary flow is no good without its session', async () => {
    const res = await createdNoSession('good-code', stateOf((await start(owner)).json().action))
    expect(res.headers.location).toBe('/github/done?outcome=expired')
    expect(await h.db.get(`SELECT 1 FROM org_github WHERE org_id = $1`, [owner.orgId])).toBeUndefined()
  })

  it('a code GitHub will not exchange leaves the link usable', async () => {
    const { token } = await makeLink(admin)
    const res = await createdNoSession('bad-code', stateOf((await linkSetup(token)).json().action))
    expect(res.headers.location).toBe('/github/done?outcome=failed')
    expect((await preview(token)).statusCode).toBe(200)
  })
})

describe('who may', () => {
  it('a member can neither connect, see, nor disconnect the App', async () => {
    expect((await start(member)).statusCode).toBe(403)
    expect((await as(h.app, member, { method: 'GET', url: '/api/github' })).statusCode).toBe(403)
    expect((await installed(member, REAL_INSTALLATION)).headers.location).toBe(
      '/settings/integrations?github=forbidden',
    )
    expect((await as(h.app, member, { method: 'POST', url: '/api/github/disconnect' })).statusCode).toBe(403)
    expect((await check(member)).statusCode).toBe(403)
    expect((await repos(member)).statusCode).toBe(403)
    expect((await makeLink(member)).res.statusCode).toBe(403)
    expect((await as(h.app, member, { method: 'POST', url: '/api/github/links/revoke' })).statusCode).toBe(403)
  })

  it('another organization sees none, and cannot install or disconnect ours', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    expect(await connection(rival)).toEqual({ github: null, link: null, pulls: { polledAt: null, error: null } })
    expect((await installed(rival, REAL_INSTALLATION)).headers.location).toBe(
      '/settings/integrations?github=not-connected',
    )
    await as(h.app, rival, { method: 'POST', url: '/api/github/disconnect' })
    expect((await connection(owner)).github).not.toBeNull()
    expect((await check(rival)).json()).toEqual({ github: null, link: null, pulls: { polledAt: null, error: null } })
    expect((await repos(rival)).statusCode).toBe(409)
  })

  it('another organization’s admin cannot see or revoke our link', async () => {
    const { token } = await makeLink(owner)
    expect((await connection(rival)).link).toBeNull()
    await as(h.app, rival, { method: 'POST', url: '/api/github/links/revoke' })
    expect((await preview(token)).statusCode).toBe(200)
  })

  it('an owner disconnects, and the row is gone', async () => {
    const state = new URL((await start(owner)).json().action).searchParams.get('state')!
    await created(owner, 'good-code', state)
    const res = await as(h.app, admin, { method: 'POST', url: '/api/github/disconnect' })
    expect(res.statusCode).toBe(200)
    expect(await connection(owner)).toEqual({ github: null, link: null, pulls: { polledAt: null, error: null } })
  })
})

describe('what the PR poll last did', () => {
  beforeEach(async () => {
    await h.db.run(`DELETE FROM github_repos`)
    await h.db.run(`DELETE FROM github_polls`)
  })

  it('is shown with the App: when PRs were last read, and a repo’s error', async () => {
    expect((await connection(owner)).pulls).toEqual({ polledAt: null, error: null })
    await h.db.run(
      `INSERT INTO github_repos (org_id, repo_owner, repo_name, polled_at, error) VALUES
         ($1, 'acme', 'a', '2026-11-28T10:00:00Z', NULL),
         ($1, 'acme', 'b', '2026-11-28T09:00:00Z', 'GitHub refused to list the pull requests of acme/b (403)'),
         ($2, 'rival', 'c', '2026-11-28T11:00:00Z', 'theirs')`,
      [owner.orgId, rival.orgId],
    )
    expect((await connection(admin)).pulls).toEqual({
      polledAt: '2026-11-28T10:00:00.000Z',
      error: 'GitHub refused to list the pull requests of acme/b (403)',
    })
    // The organization's own error, from its token or its repo list, comes first.
    await h.db.run(
      `INSERT INTO github_polls (org_id, error) VALUES ($1, 'GitHub refused an installation token (401)')`,
      [owner.orgId],
    )
    expect((await connection(owner)).pulls.error).toBe('GitHub refused an installation token (401)')
    expect((await connection(rival)).pulls).toEqual({ polledAt: '2026-11-28T11:00:00.000Z', error: 'theirs' })
  })
})
