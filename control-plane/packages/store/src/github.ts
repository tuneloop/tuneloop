/**
 * An organization's GitHub App: registered through GitHub's manifest flow, and
 * read back for Settings (docs/session-analytics.md, E4: the App and a repo
 * mirror). Rows live in the gateway's `org_github` and `github_setups`
 * (repo-root migrations/030_github.sql).
 *
 * The App's private key, client secret and webhook secret are sealed under the
 * organization's id, as provider credentials are, and **never read back to a
 * caller**: nothing here returns them. Tokens are minted from the key when
 * needed (`appJwt`) and never stored.
 */
import { createSign, randomBytes } from 'node:crypto'
import { MasterKey, type Sealed } from '@tuneloop/cp-config'
import type { DB } from './db'

/** github.com. Settings, for GitHub Enterprise Server later. */
export const GITHUB_WEB = 'https://github.com'
export const GITHUB_API = 'https://api.github.com'

/** The API version requests are written against. */
const API_VERSION = '2026-03-10'

/** GitHub gives the manifest flow an hour; a `state` lasts that long. */
const SETUP_TTL_MS = 60 * 60 * 1000

/** What Settings shows of a connection. No secret is in it. */
export interface GithubConnection {
  appId: number
  appSlug: string
  ownerLogin: string
  ownerType: string
  installed: boolean
  installedAt: string | null
  createdAt: string
}

/** What `POST /app-manifests/{code}/conversions` hands over. */
export interface RegisteredApp {
  id: number
  slug: string
  client_id: string
  client_secret: string
  webhook_secret: string | null
  pem: string
  owner: { login: string; type: string }
}

/** An App installation, as the App sees it. */
export interface Installation {
  id: number
  account: { login: string }
}

/** A repo the App's installation reaches, as Settings lists it. */
export interface GithubRepo {
  fullName: string
  private: boolean
  archived: boolean
  defaultBranch: string
}

/** The GitHub calls Settings makes, behind an interface so tests use a fake. */
export interface GithubClient {
  /** Exchange a manifest flow's code for the App it registered. */
  convertManifest(code: string): Promise<RegisteredApp>
  /** One of the App's installations; null when it has none by that id. */
  installation(jwt: string, installationId: number): Promise<Installation | null>
  /** Every installation of the App. */
  installations(jwt: string): Promise<Installation[]>
  /** A token for one installation, good for an hour. */
  installationToken(jwt: string, installationId: number): Promise<string>
  /** The repos an installation token reaches, and how many there are in all. */
  repositories(token: string): Promise<{ repos: GithubRepo[]; total: number }>
}

/** Pages of repos read for Settings, at GitHub's 100 a page. Beyond this the list says how many it left out. */
const REPO_PAGES = 20

/**
 * The manifest for a new App: private, read-only, and no events. No webhook
 * either: GitHub refuses a hook URL it cannot reach, localhost included, even
 * one switched off. E4 adds it on the App's settings page, with no new App.
 */
export function manifest(origin: string, orgName: string): Record<string, unknown> {
  return {
    name: `tuneloop-${orgName}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 34),
    url: origin,
    description: 'Reads repo history for tuneloop task mining. Read-only.',
    public: false,
    // Under /api/, so the session guard authenticates GitHub's redirects back.
    redirect_url: `${origin}/api/github/created`,
    setup_url: `${origin}/api/github/installed`,
    default_permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
    default_events: [],
  }
}

/** Where the manifest is posted: a GitHub organization's settings, or the person's own. */
export function manifestTarget(state: string, githubOrg: string | null, web = GITHUB_WEB): string {
  const base = githubOrg
    ? `${web}/organizations/${encodeURIComponent(githubOrg)}/settings/apps/new`
    : `${web}/settings/apps/new`
  return `${base}?state=${encodeURIComponent(state)}`
}

/** Where to install an App, once registered. */
export function installUrl(slug: string, web = GITHUB_WEB): string {
  return `${web}/apps/${encodeURIComponent(slug)}/installations/new`
}

/**
 * The JWT the App authenticates as: RS256, issued by its client ID, a minute
 * early for clock drift, and inside GitHub's ten minutes.
 */
export function appJwt(clientId: string, pem: string, nowS = Math.floor(Date.now() / 1000)): string {
  const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64url')
  const iat = nowS - 60
  const signed = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64(JSON.stringify({ iat, exp: iat + 540, iss: clientId }))}`
  const signature = createSign('RSA-SHA256').update(signed).sign(pem)
  return `${signed}.${b64(signature)}`
}

/** github.com's API, through `fetch`. */
export function githubClient(api = GITHUB_API): GithubClient {
  const headers = (bearer?: string) => ({
    accept: 'application/vnd.github+json',
    'x-github-api-version': API_VERSION,
    'user-agent': 'tuneloop-control-plane',
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
  })
  return {
    async convertManifest(code) {
      const res = await fetch(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST',
        headers: headers(),
      })
      if (!res.ok) throw new Error(`GitHub refused the registration code (${res.status})`)
      return (await res.json()) as RegisteredApp
    },
    async installation(jwt, installationId) {
      const res = await fetch(`${api}/app/installations/${installationId}`, { headers: headers(jwt) })
      if (res.status === 404) return null
      if (!res.ok) throw new Error(`GitHub refused to look up the installation (${res.status})`)
      return (await res.json()) as Installation
    },
    async installations(jwt) {
      // A private App installs only on its owner, so one page is all of them.
      const res = await fetch(`${api}/app/installations?per_page=100`, { headers: headers(jwt) })
      if (!res.ok) throw new Error(`GitHub refused to list the App's installations (${res.status})`)
      return (await res.json()) as Installation[]
    },
    async installationToken(jwt, installationId) {
      const res = await fetch(`${api}/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: headers(jwt),
      })
      if (!res.ok) throw new Error(`GitHub refused an installation token (${res.status})`)
      return ((await res.json()) as { token: string }).token
    },
    async repositories(token) {
      const repos: GithubRepo[] = []
      let total = 0
      for (let page = 1; page <= REPO_PAGES; page++) {
        const res = await fetch(`${api}/installation/repositories?per_page=100&page=${page}`, {
          headers: headers(token),
        })
        if (!res.ok) throw new Error(`GitHub refused to list the App's repos (${res.status})`)
        const body = (await res.json()) as {
          total_count: number
          repositories: Array<{ full_name: string; private: boolean; archived: boolean; default_branch: string }>
        }
        total = body.total_count
        for (const r of body.repositories) {
          repos.push({ fullName: r.full_name, private: r.private, archived: r.archived, defaultBranch: r.default_branch })
        }
        if (repos.length >= total || body.repositories.length === 0) break
      }
      return { repos, total }
    },
  }
}

/** Start a manifest flow: the `state` GitHub will hand back. */
export async function startGithubSetup(db: DB, orgId: string, userId: string): Promise<string> {
  const state = randomBytes(24).toString('base64url')
  await db.run(`DELETE FROM github_setups WHERE created_at < now() - interval '1 hour'`)
  await db.run(`INSERT INTO github_setups (state, org_id, user_id) VALUES ($1, $2, $3)`, [state, orgId, userId])
  return state
}

/**
 * Take a `state` back, once: it must be this organization's and person's, and
 * within the hour. False otherwise, and a state used once is gone.
 */
export async function takeGithubSetup(db: DB, state: string, orgId: string, userId: string): Promise<boolean> {
  const taken = await db.get<{ fresh: boolean }>(
    `DELETE FROM github_setups WHERE state = $1 AND org_id = $2 AND user_id = $3
     RETURNING created_at > now() - make_interval(secs => $4) AS fresh`,
    [state, orgId, userId, SETUP_TTL_MS / 1000],
  )
  return Boolean(taken?.fresh)
}

/** Keep a newly registered App, its secrets sealed under the organization. Replaces any earlier one. */
export async function saveGithubApp(
  db: DB,
  key: MasterKey,
  orgId: string,
  app: RegisteredApp,
  createdBy: string,
): Promise<void> {
  const seal = (plain: string): Sealed => key.seal(plain, orgId)
  await db.run(
    `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type,
                             private_key, client_secret, webhook_secret, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (org_id) DO UPDATE SET
       app_id = excluded.app_id, app_slug = excluded.app_slug, client_id = excluded.client_id,
       owner_login = excluded.owner_login, owner_type = excluded.owner_type,
       private_key = excluded.private_key, client_secret = excluded.client_secret,
       webhook_secret = excluded.webhook_secret, created_by = excluded.created_by,
       installation_id = NULL, installed_at = NULL, created_at = now()`,
    [
      orgId,
      app.id,
      app.slug,
      app.client_id,
      app.owner.login,
      app.owner.type,
      JSON.stringify(seal(app.pem)),
      JSON.stringify(seal(app.client_secret)),
      app.webhook_secret ? JSON.stringify(seal(app.webhook_secret)) : null,
      createdBy,
    ],
  )
}

/** The App's identity and opened key, for minting its own token. Null when there is none. */
export async function githubAppKey(
  db: DB,
  key: MasterKey,
  orgId: string,
): Promise<{ clientId: string; pem: string; appSlug: string; ownerLogin: string; installationId: number | null } | null> {
  const row = await db.get<{
    client_id: string
    private_key: Sealed
    app_slug: string
    owner_login: string
    installation_id: string | null
  }>(`SELECT client_id, private_key, app_slug, owner_login, installation_id FROM org_github WHERE org_id = $1`, [orgId])
  if (!row) return null
  return {
    clientId: row.client_id,
    pem: key.open(row.private_key, orgId),
    appSlug: row.app_slug,
    ownerLogin: row.owner_login,
    installationId: row.installation_id === null ? null : Number(row.installation_id),
  }
}

/**
 * Record the App's installation, once GitHub has confirmed it is this App's;
 * null for none, as after it was uninstalled. An unchanged one keeps when it
 * was first seen.
 */
export async function saveGithubInstallation(db: DB, orgId: string, installationId: number | null): Promise<void> {
  await db.run(
    `UPDATE org_github SET installation_id = $2,
            installed_at = CASE WHEN $2::bigint IS NULL THEN NULL
                                WHEN installation_id IS NOT DISTINCT FROM $2::bigint THEN installed_at
                                ELSE now() END
      WHERE org_id = $1`,
    [orgId, installationId],
  )
}

/**
 * The App's installation on its owner, looked up as the App. A private App
 * installs only on the account that owns it, so this is the one GitHub's
 * setup redirect would have named: found this way when that redirect went to
 * someone else's browser, an owner approving an install another person asked
 * for. Records what it finds, an uninstalled App included.
 */
export async function syncGithubInstallation(db: DB, key: MasterKey, orgId: string, github: GithubClient): Promise<void> {
  const app = await githubAppKey(db, key, orgId)
  if (!app) return
  const owner = app.ownerLogin.toLowerCase()
  const found = (await github.installations(appJwt(app.clientId, app.pem))).find(
    (i) => i.account.login.toLowerCase() === owner,
  )
  await saveGithubInstallation(db, orgId, found?.id ?? null)
}

/** The repos the App's installation reaches. Null when it is not installed. */
export async function githubRepos(
  db: DB,
  key: MasterKey,
  orgId: string,
  github: GithubClient,
): Promise<{ repos: GithubRepo[]; total: number } | null> {
  const app = await githubAppKey(db, key, orgId)
  if (!app?.installationId) return null
  const token = await github.installationToken(appJwt(app.clientId, app.pem), app.installationId)
  return github.repositories(token)
}

/** What Settings shows. Null when the organization has connected no App. */
export async function githubConnection(db: DB, orgId: string): Promise<GithubConnection | null> {
  const row = await db.get<{
    appId: string
    appSlug: string
    ownerLogin: string
    ownerType: string
    installationId: string | null
    installedAt: Date | null
    createdAt: Date
  }>(
    `SELECT app_id AS "appId", app_slug AS "appSlug", owner_login AS "ownerLogin", owner_type AS "ownerType",
            installation_id AS "installationId", installed_at AS "installedAt", created_at AS "createdAt"
       FROM org_github WHERE org_id = $1`,
    [orgId],
  )
  if (!row) return null
  return {
    appId: Number(row.appId),
    appSlug: row.appSlug,
    ownerLogin: row.ownerLogin,
    ownerType: row.ownerType,
    installed: row.installationId !== null,
    installedAt: row.installedAt ? new Date(row.installedAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
  }
}

/** Forget the App. The App itself stays on GitHub until someone deletes it there. */
export async function disconnectGithub(db: DB, orgId: string): Promise<boolean> {
  return (await db.run(`DELETE FROM org_github WHERE org_id = $1`, [orgId])) > 0
}
