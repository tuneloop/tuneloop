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
import { newSecret } from './ids'
import { hashToken } from './invites'
import type { PrCommit } from './pull-requests'

/** github.com. Settings, for GitHub Enterprise Server later. */
export const GITHUB_WEB = 'https://github.com'
export const GITHUB_API = 'https://api.github.com'

/** The API version requests are written against. */
const API_VERSION = '2026-03-10'

/**
 * The version pull request reads ask for. 2026-03-10 leaves `merge_commit_sha`
 * out of a pull request (checked 2026-11-30 with an App's installation token),
 * and content match needs it: a merged PR's change is the diff from its merge
 * commit's first parent (mining's `pr_attribution`). GitHub supports a version
 * for at least 24 months after its successor, so this one into 2028; before
 * then the merge commit has to come from elsewhere, such as the PR's `merged`
 * event.
 */
const PULLS_API_VERSION = '2022-11-28'

/** How long a GitHub call may take: a hung one should fail, not hold its request open. */
const GITHUB_TIMEOUT_MS = 10_000

/** GitHub gives the manifest flow an hour; a `state` lasts that long. */
const SETUP_TTL_MS = 60 * 60 * 1000

/** How long a setup link lasts: time to reach someone and for them to act. */
const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000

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

/** GitHub's largest page, which the PR poll reads at. */
export const GITHUB_PAGE_SIZE = 100

/** A pull request as GitHub lists it, or returns it alone (docs/artifacts.md §4). */
export interface GithubPull {
  number: number
  title: string | null
  /** GitHub's own: a merged PR reads `closed` here, with `mergedAt` set. */
  state: 'open' | 'closed'
  draft: boolean
  authorLogin: string | null
  htmlUrl: string | null
  headRef: string | null
  headSha: string | null
  baseRef: string | null
  mergeCommitSha: string | null
  createdAt: string | null
  updatedAt: string | null
  closedAt: string | null
  mergedAt: string | null
  /** Only `GET /pulls/{n}` carries these. */
  additions?: number | null
  deletions?: number | null
  changedFiles?: number | null
}

/** The reads the PR poll makes with an installation token, behind an interface so tests use a fake. */
export interface GithubPulls {
  /** One page of a repo's PRs, open and closed, most recently updated first. */
  pullsPage(token: string, owner: string, repo: string, page: number): Promise<GithubPull[]>
  /** One PR, with its size; null when the repo has none by that number. */
  pull(token: string, owner: string, repo: string, number: number): Promise<GithubPull | null>
  /** One page of a PR's commits, oldest first. GitHub lists at most 250. */
  pullCommitsPage(token: string, owner: string, repo: string, number: number, page: number): Promise<PrCommit[]>
}

/** A PR as the API returns it, in the fields the poll keeps. */
interface RawPull {
  number: number
  title?: string | null
  state?: string
  draft?: boolean
  user?: { login?: string } | null
  html_url?: string | null
  head?: { ref?: string; sha?: string } | null
  base?: { ref?: string } | null
  merge_commit_sha?: string | null
  created_at?: string | null
  updated_at?: string | null
  closed_at?: string | null
  merged_at?: string | null
  additions?: number
  deletions?: number
  changed_files?: number
}

function pullOf(raw: RawPull): GithubPull {
  return {
    number: raw.number,
    title: raw.title ?? null,
    state: raw.state === 'open' ? 'open' : 'closed',
    draft: raw.draft ?? false,
    authorLogin: raw.user?.login ?? null,
    htmlUrl: raw.html_url ?? null,
    headRef: raw.head?.ref ?? null,
    headSha: raw.head?.sha ?? null,
    baseRef: raw.base?.ref ?? null,
    mergeCommitSha: raw.merge_commit_sha ?? null,
    createdAt: raw.created_at ?? null,
    updatedAt: raw.updated_at ?? null,
    closedAt: raw.closed_at ?? null,
    mergedAt: raw.merged_at ?? null,
    ...(typeof raw.additions === 'number' ? { additions: raw.additions } : {}),
    ...(typeof raw.deletions === 'number' ? { deletions: raw.deletions } : {}),
    ...(typeof raw.changed_files === 'number' ? { changedFiles: raw.changed_files } : {}),
  }
}

/** A commit as `GET /pulls/{n}/commits` returns it. */
interface RawCommit {
  sha: string
  commit?: {
    message?: string
    author?: { email?: string; date?: string } | null
    committer?: { email?: string } | null
  }
  author?: { login?: string } | null
  committer?: { login?: string } | null
}

function commitOf(raw: RawCommit): PrCommit {
  return {
    sha: raw.sha,
    authorEmail: raw.commit?.author?.email ?? null,
    authorLogin: raw.author?.login ?? null,
    committerEmail: raw.commit?.committer?.email ?? null,
    committerLogin: raw.committer?.login ?? null,
    message: raw.commit?.message ?? null,
    authoredAt: raw.commit?.author?.date ?? null,
  }
}

/**
 * The manifest for a new App: private, read-only, and no events. No webhook
 * either: GitHub refuses a hook URL it cannot reach, localhost included, even
 * one switched off. E4 adds it on the App's settings page, with no new App.
 */
export function manifest(origin: string, orgName: string): Record<string, unknown> {
  return {
    name: `tuneloop-${orgName}`
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .slice(0, 34),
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
export function githubClient(api = GITHUB_API): GithubClient & GithubPulls {
  const headers = (bearer?: string, version = API_VERSION) => ({
    accept: 'application/vnd.github+json',
    'x-github-api-version': version,
    'user-agent': 'tuneloop-control-plane',
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
  })
  /**
   * A GET with an installation token; null on 404 when `absent` allows it.
   * Its errors are shown in Settings, so they say what was refused, in words.
   */
  async function read<T>(path: string, token: string, refused: string, absent = false): Promise<T | null> {
    let res: Response
    try {
      res = await fetch(`${api}${path}`, {
        headers: headers(token, PULLS_API_VERSION),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      })
    } catch {
      throw new Error('GitHub could not be reached')
    }
    if (absent && res.status === 404) return null
    if (!res.ok) throw new Error(`GitHub refused to ${refused} (${res.status})`)
    return (await res.json()) as T
  }
  const repoPath = (owner: string, repo: string) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  return {
    async pullsPage(token, owner, repo, page) {
      const raw = await read<RawPull[]>(
        `${repoPath(owner, repo)}/pulls?state=all&sort=updated&direction=desc&per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
        token,
        `list the pull requests of ${owner}/${repo}`,
      )
      return (raw ?? []).map(pullOf)
    },
    async pull(token, owner, repo, number) {
      const raw = await read<RawPull>(
        `${repoPath(owner, repo)}/pulls/${number}`,
        token,
        `read pull request ${owner}/${repo}#${number}`,
        true,
      )
      return raw ? pullOf(raw) : null
    },
    async pullCommitsPage(token, owner, repo, number, page) {
      const raw = await read<RawCommit[]>(
        `${repoPath(owner, repo)}/pulls/${number}/commits?per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
        token,
        `list the commits of ${owner}/${repo}#${number}`,
      )
      return (raw ?? []).map(commitOf)
    },
    async convertManifest(code) {
      const res = await fetch(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST',
        headers: headers(),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`GitHub refused the registration code (${res.status})`)
      return (await res.json()) as RegisteredApp
    },
    async installation(jwt, installationId) {
      const res = await fetch(`${api}/app/installations/${installationId}`, {
        headers: headers(jwt),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      })
      if (res.status === 404) return null
      if (!res.ok) throw new Error(`GitHub refused to look up the installation (${res.status})`)
      return (await res.json()) as Installation
    },
    async installations(jwt) {
      // A private App installs only on its owner, so one page is all of them.
      const res = await fetch(`${api}/app/installations?per_page=100`, {
        headers: headers(jwt),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`GitHub refused to list the App's installations (${res.status})`)
      return (await res.json()) as Installation[]
    },
    async installationToken(jwt, installationId) {
      const res = await fetch(`${api}/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: headers(jwt),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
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
          signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
        })
        if (!res.ok) throw new Error(`GitHub refused to list the App's repos (${res.status})`)
        const body = (await res.json()) as {
          total_count: number
          repositories: Array<{ full_name: string; private: boolean; archived: boolean; default_branch: string }>
        }
        total = body.total_count
        for (const r of body.repositories) {
          repos.push({
            fullName: r.full_name,
            private: r.private,
            archived: r.archived,
            defaultBranch: r.default_branch,
          })
        }
        if (repos.length >= total || body.repositories.length === 0) break
      }
      return { repos, total }
    },
  }
}

/**
 * Start a manifest flow: the `state` GitHub will hand back. `linkHash` when
 * it was started from a setup link, by someone with no session here; `userId`
 * is then the link's maker.
 */
export async function startGithubSetup(
  db: DB,
  orgId: string,
  userId: string,
  linkHash: string | null = null,
): Promise<string> {
  const state = randomBytes(24).toString('base64url')
  await db.run(`DELETE FROM github_setups WHERE created_at < now() - interval '1 hour'`)
  await db.run(`INSERT INTO github_setups (state, org_id, user_id, link_hash) VALUES ($1, $2, $3, $4)`, [
    state,
    orgId,
    userId,
    linkHash,
  ])
  return state
}

/** A manifest flow in progress, as its `state` recorded it. */
export interface GithubSetup {
  orgId: string
  userId: string
  /** The setup link it was started from, if any. */
  linkHash: string | null
  /** Within GitHub's hour. */
  fresh: boolean
}

/**
 * The flow a `state` names, without ending it: whoever presents it may not be
 * the person it belongs to, and a refusal must leave theirs usable.
 */
export async function githubSetupOf(db: DB, state: string): Promise<GithubSetup | null> {
  const row = await db.get<GithubSetup>(
    `SELECT org_id AS "orgId", user_id AS "userId", link_hash AS "linkHash",
            created_at > now() - make_interval(secs => $2) AS fresh
       FROM github_setups WHERE state = $1`,
    [state, SETUP_TTL_MS / 1000],
  )
  return row ?? null
}

/** End a flow, once: false when another request already had it. */
export async function endGithubSetup(db: DB, state: string): Promise<boolean> {
  return (await db.run(`DELETE FROM github_setups WHERE state = $1`, [state])) > 0
}

/** What a setup link says to whoever opens it, and whether it can still be used. */
export interface GithubLink {
  hash: string
  orgId: string
  /** The organization's name, and who asked: the link's maker. */
  org: string
  by: string
  createdBy: string
  expiresAt: string
  /** `ok`, or why it cannot be used: spent, lapsed, or an App is already connected. */
  status: 'ok' | 'used' | 'expired' | 'connected'
}

/**
 * Make a setup link for the organization, replacing any it had out. The token
 * is returned once, in the URL; only its hash is kept.
 */
export async function createGithubLink(
  db: DB,
  orgId: string,
  userId: string,
): Promise<{ token: string; expiresAt: string }> {
  const token = newSecret()
  // One statement against the unique org index: two made at once leave one.
  const row = await db.get<{ expiresAt: Date }>(
    `INSERT INTO github_links (token_hash, org_id, created_by, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))
     ON CONFLICT (org_id) DO UPDATE SET
       token_hash = excluded.token_hash, created_by = excluded.created_by,
       created_at = now(), expires_at = excluded.expires_at, used_at = NULL
     RETURNING expires_at AS "expiresAt"`,
    [hashToken(token), orgId, userId, LINK_TTL_MS / 1000],
  )
  return { token, expiresAt: new Date(row!.expiresAt).toISOString() }
}

/** A setup link by its token, or by its hash; null when there is none. */
export async function githubLinkOf(db: DB, link: { token: string } | { hash: string }): Promise<GithubLink | null> {
  const hash = 'token' in link ? hashToken(link.token) : link.hash
  const row = await db.get<{
    orgId: string
    org: string
    by: string
    createdBy: string
    expiresAt: Date
    used: boolean
    expired: boolean
    connected: boolean
  }>(
    `SELECT l.org_id AS "orgId", o.name AS org, coalesce(u.name, u.email, 'an admin') AS by,
            l.created_by AS "createdBy", l.expires_at AS "expiresAt",
            l.used_at IS NOT NULL AS used, l.expires_at <= now() AS expired,
            EXISTS (SELECT 1 FROM org_github g WHERE g.org_id = l.org_id) AS connected
       FROM github_links l
       JOIN organizations o ON o.id = l.org_id
       LEFT JOIN users u ON u.id = l.created_by AND u.org_id = l.org_id
      WHERE l.token_hash = $1`,
    [hash],
  )
  if (!row) return null
  return {
    hash,
    orgId: row.orgId,
    org: row.org,
    by: row.by,
    createdBy: row.createdBy,
    expiresAt: new Date(row.expiresAt).toISOString(),
    status: row.used ? 'used' : row.expired ? 'expired' : row.connected ? 'connected' : 'ok',
  }
}

/** Spend a link, once: false when another flow from it got there first. */
export async function spendGithubLink(db: DB, hash: string): Promise<boolean> {
  return (await db.run(`UPDATE github_links SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL`, [hash])) > 0
}

/** The organization's link still out, for Settings: never its token. */
export async function githubLinkOut(db: DB, orgId: string): Promise<{ createdAt: string; expiresAt: string } | null> {
  const row = await db.get<{ createdAt: Date; expiresAt: Date }>(
    `SELECT created_at AS "createdAt", expires_at AS "expiresAt" FROM github_links
      WHERE org_id = $1 AND used_at IS NULL AND expires_at > now()`,
    [orgId],
  )
  return row
    ? { createdAt: new Date(row.createdAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString() }
    : null
}

/** Revoke the organization's link. */
export async function revokeGithubLinks(db: DB, orgId: string): Promise<boolean> {
  return (await db.run(`DELETE FROM github_links WHERE org_id = $1`, [orgId])) > 0
}

/**
 * Keep a newly registered App, its secrets sealed under the organization.
 * Replaces any earlier one, unless `replace` is false: then an App already
 * connected stays, and this returns false.
 */
export async function saveGithubApp(
  db: DB,
  key: MasterKey,
  orgId: string,
  app: RegisteredApp,
  createdBy: string,
  replace = true,
): Promise<boolean> {
  const seal = (plain: string): Sealed => key.seal(plain, orgId)
  const written = await db.run(
    `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type,
                             private_key, client_secret, webhook_secret, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (org_id) DO ${
       replace
         ? `UPDATE SET
       app_id = excluded.app_id, app_slug = excluded.app_slug, client_id = excluded.client_id,
       owner_login = excluded.owner_login, owner_type = excluded.owner_type,
       private_key = excluded.private_key, client_secret = excluded.client_secret,
       webhook_secret = excluded.webhook_secret, created_by = excluded.created_by,
       installation_id = NULL, installed_at = NULL, created_at = now()`
         : 'NOTHING'
     }`,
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
  return written > 0
}

/** The App's identity and opened key, for minting its own token. Null when there is none. */
export async function githubAppKey(
  db: DB,
  key: MasterKey,
  orgId: string,
): Promise<{
  appId: number
  clientId: string
  pem: string
  appSlug: string
  ownerLogin: string
  installationId: number | null
} | null> {
  const row = await db.get<{
    app_id: string
    client_id: string
    private_key: Sealed
    app_slug: string
    owner_login: string
    installation_id: string | null
  }>(
    `SELECT app_id, client_id, private_key, app_slug, owner_login, installation_id FROM org_github WHERE org_id = $1`,
    [orgId],
  )
  if (!row) return null
  return {
    appId: Number(row.app_id),
    clientId: row.client_id,
    pem: key.open(row.private_key, orgId),
    appSlug: row.app_slug,
    ownerLogin: row.owner_login,
    installationId: row.installation_id === null ? null : Number(row.installation_id),
  }
}

/**
 * Record the installation GitHub confirmed for App `appId`; null for none, as
 * after it was uninstalled. An unchanged one keeps when it was first seen.
 *
 * Only onto that App: GitHub can take a while to answer, and an organization
 * that reconnected meanwhile has another App, which this must not touch.
 */
export async function saveGithubInstallation(
  db: DB,
  orgId: string,
  appId: number,
  installationId: number | null,
): Promise<void> {
  await db.run(
    `UPDATE org_github SET installation_id = $3,
            installed_at = CASE WHEN $3::bigint IS NULL THEN NULL
                                WHEN installation_id IS NOT DISTINCT FROM $3::bigint THEN installed_at
                                ELSE now() END
      WHERE org_id = $1 AND app_id = $2`,
    [orgId, appId, installationId],
  )
}

/**
 * The App's installation on its owner, looked up as the App. A private App
 * installs only on the account that owns it, so this is the one GitHub's
 * setup redirect would have named: found this way when that redirect went to
 * someone else's browser, an owner approving an install another person asked
 * for. Records what it finds, an uninstalled App included.
 */
export async function syncGithubInstallation(
  db: DB,
  key: MasterKey,
  orgId: string,
  github: GithubClient,
): Promise<void> {
  const app = await githubAppKey(db, key, orgId)
  if (!app) return
  const owner = app.ownerLogin.toLowerCase()
  const found = (await github.installations(appJwt(app.clientId, app.pem))).find(
    (i) => i.account.login.toLowerCase() === owner,
  )
  await saveGithubInstallation(db, orgId, app.appId, found?.id ?? null)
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
