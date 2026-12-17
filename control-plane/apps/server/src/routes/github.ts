/**
 * Settings → GitHub: connecting an organization's GitHub App through GitHub's
 * manifest flow (docs/internal/session-analytics.md, E4: the App and a repo mirror).
 *
 * 1. `POST /api/github/setup` stores a one-hour `state` and returns the
 *    manifest and where to post it. The page posts it to GitHub.
 * 2. GitHub registers the App and sends the browser to
 *    `/api/github/created?code&state`. The state must be this person's and
 *    organization's and fresh; the code is exchanged for the App, whose
 *    secrets are sealed under the organization, and the browser goes on to
 *    install it.
 * 3. GitHub sends the browser to `/api/github/installed?installation_id`. That
 *    id can be spoofed, so it is looked up with the App's own token: the App is
 *    private, so any installation it can see is on its owner.
 *
 * Steps 2 and 3 are top-level navigations from GitHub, so they answer with a
 * redirect, to Settings with what happened. Step 3 can come from a GitHub owner
 * with no session here, sent the install link; they land on a public page
 * saying it worked. Owners and admins only
 * (`canEditConfig`), and nothing here returns a secret.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { MasterKey } from '@tuneloop/cp-config'
import {
  appJwt,
  canEditConfig,
  createGithubLink,
  disconnectGithub,
  endGithubSetup,
  githubAppKey,
  githubConnection,
  githubLinkOf,
  githubLinkOut,
  githubRepos,
  githubSetupOf,
  installUrl,
  manifest,
  manifestTarget,
  revokeGithubLinks,
  saveGithubApp,
  saveGithubInstallation,
  spendGithubLink,
  startGithubSetup,
  syncGithubInstallation,
  type DB,
  type GithubClient,
  type GithubLink,
} from '@tuneloop/cp-store'
import { githubPullsStatus } from '@tuneloop/cp-store/pull-requests'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface GithubDeps {
  db: DB
  configKey: MasterKey | null
  github: GithubClient
  publicOrigin: string | null
}

const setupSchema = z.object({
  /** The GitHub organization to register the App under; null for a personal account. */
  githubOrg: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, 'a GitHub organization name')
    .nullable(),
})

/** Where Settings shows what happened, after GitHub's redirect. */
const settings = (outcome: string) => `/settings/integrations?github=${outcome}`

/** Where someone with no session here, sent a setup link, is told what happened. */
const done = (outcome: string) => `/github/done?outcome=${outcome}`

const linkSchema = z.object({ link: z.string().min(1).max(200) })
const linkSetupSchema = setupSchema.extend({ link: z.string().min(1).max(200) })

/** Why a link cannot be used, as a refusal. Unknown is a 404, as an invite's is. */
function refusal(link: GithubLink | null): { code: number; reason: string } | null {
  if (!link) return { code: 404, reason: 'unknown' }
  if (link.status !== 'ok') return { code: 410, reason: link.status }
  return null
}

/** This control plane's own origin, for the URLs GitHub sends the browser back to. */
function originOf(request: FastifyRequest, publicOrigin: string | null): string {
  if (publicOrigin) return publicOrigin
  const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? request.protocol
  return `${proto}://${request.headers.host ?? 'localhost'}`
}

export function registerGithubRoutes(app: FastifyInstance, deps: GithubDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  /**
   * What Settings shows: the App, a setup link still out, and when the PR poll
   * last read the organization's PRs (docs/internal/artifacts.md §4). Never a secret or
   * a token.
   */
  async function shown(orgId: string) {
    return {
      github: await githubConnection(deps.db, orgId),
      link: await githubLinkOut(deps.db, orgId),
      pulls: await githubPullsStatus(deps.db, orgId),
    }
  }

  app.get('/api/github', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send(await shown(v.orgId))
  })

  // A setup link: for an admin who cannot register a GitHub App to send to
  // someone who can. It is the token in the URL, shown once.
  app.post('/api/github/links', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey)
      return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the App’s key cannot be kept' })
    if (await githubConnection(deps.db, v.orgId))
      return reply.code(409).send({ error: 'a GitHub App is already connected' })
    const { token, expiresAt } = await createGithubLink(deps.db, v.orgId, v.userId)
    const url = `${originOf(request, deps.publicOrigin)}/github/setup?link=${encodeURIComponent(token)}`
    return reply.code(201).send({ url, expiresAt })
  })

  app.post('/api/github/links/revoke', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ revoked: await revokeGithubLinks(deps.db, v.orgId) })
  })

  // Public (`PUBLIC_API`): the link is the credential.
  app.get<{ Querystring: { link?: string } }>('/api/github/links/preview', async (request, reply) => {
    const query = parseOr400(linkSchema, request.query, reply)
    if (!query) return
    const link = await githubLinkOf(deps.db, { token: query.link })
    const refused = refusal(link)
    if (refused)
      return reply.code(refused.code).send({ error: 'this setup link cannot be used', reason: refused.reason })
    return reply.send({ org: link!.org, by: link!.by, expiresAt: link!.expiresAt })
  })

  // Public: begins the manifest flow for the link's organization.
  app.post('/api/github/links/setup', async (request, reply) => {
    const body = parseOr400(linkSetupSchema, request.body, reply)
    if (!body) return
    if (!deps.configKey) return reply.code(503).send({ error: 'this control plane cannot keep a GitHub App’s key yet' })
    const link = await githubLinkOf(deps.db, { token: body.link })
    const refused = refusal(link)
    if (refused)
      return reply.code(refused.code).send({ error: 'this setup link cannot be used', reason: refused.reason })
    const state = await startGithubSetup(deps.db, link!.orgId, link!.createdBy, link!.hash)
    const org = await deps.db.get<{ slug: string }>(`SELECT slug FROM organizations WHERE id = $1`, [link!.orgId])
    return reply.send({
      action: manifestTarget(state, body.githubOrg),
      manifest: manifest(originOf(request, deps.publicOrigin), org?.slug ?? 'org'),
    })
  })

  app.post('/api/github/setup', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey)
      return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the App’s key cannot be kept' })
    const body = parseOr400(setupSchema, request.body, reply)
    if (!body) return
    const state = await startGithubSetup(deps.db, v.orgId, v.userId)
    // The App's suggested name, which GitHub lets the admin change.
    const org = await deps.db.get<{ slug: string }>(`SELECT slug FROM organizations WHERE id = $1`, [v.orgId])
    return reply.send({
      action: manifestTarget(state, body.githubOrg),
      manifest: manifest(originOf(request, deps.publicOrigin), org?.slug ?? 'org'),
    })
  })

  // Public (`PUBLIC_API`): a flow begun from a setup link has no session. One
  // begun in Settings still needs its own, and the state must be that
  // person's. A state is read before it is ended, so a refusal leaves the flow
  // usable by whoever it belongs to.
  app.get<{ Querystring: { code?: string; state?: string } }>('/api/github/created', async (request, reply) => {
    const { code, state } = request.query
    const setup = state ? await githubSetupOf(deps.db, state) : null

    if (setup?.linkHash) {
      const link = await githubLinkOf(deps.db, { hash: setup.linkHash })
      // Gone because the organization connected an App another way since,
      // which revokes its link: say so, rather than that it lapsed.
      if (!link && (await githubConnection(deps.db, setup.orgId))) return reply.redirect(done('connected'))
      if (!setup.fresh || !link || link.orgId !== setup.orgId) return reply.redirect(done('expired'))
      if (link.status !== 'ok') return reply.redirect(done(link.status))
      if (!deps.configKey) return reply.redirect(done('failed'))
      if (!code || !(await endGithubSetup(deps.db, state!))) return reply.redirect(done('expired'))
      let registered
      try {
        registered = await deps.github.convertManifest(code)
      } catch (error) {
        request.log.warn({ err: error }, 'GitHub would not exchange the registration code')
        return reply.redirect(done('failed'))
      }
      if (!(await spendGithubLink(deps.db, link.hash))) return reply.redirect(done('used'))
      // Never over an App connected meanwhile.
      if (!(await saveGithubApp(deps.db, deps.configKey, link.orgId, registered, link.createdBy, false))) {
        return reply.redirect(done('connected'))
      }
      return reply.redirect(installUrl(registered.slug))
    }

    if (!request.viewer) return reply.redirect(done('expired'))
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.redirect(settings('forbidden'))
    if (!code || !setup || !setup.fresh || setup.orgId !== v.orgId || setup.userId !== v.userId) {
      return reply.redirect(settings('expired'))
    }
    if (!deps.configKey) return reply.redirect(settings('failed'))
    if (!(await endGithubSetup(deps.db, state!))) return reply.redirect(settings('expired'))
    let registered
    try {
      registered = await deps.github.convertManifest(code)
    } catch (error) {
      request.log.warn({ err: error }, 'GitHub would not exchange the registration code')
      return reply.redirect(settings('failed'))
    }
    await saveGithubApp(deps.db, deps.configKey, v.orgId, registered, v.userId)
    // Connected now, so a link still out has nothing left to do.
    await revokeGithubLinks(deps.db, v.orgId)
    return reply.redirect(installUrl(registered.slug))
  })

  app.get<{ Querystring: { installation_id?: string } }>('/api/github/installed', async (request, reply) => {
    // Public (`PUBLIC_API`): someone else may have installed it, a GitHub owner
    // a link was sent to, with no session here. They are told it worked, and
    // nothing is recorded: whoever connected GitHub sees it on their next
    // check, which looks the installation up as the App.
    if (!request.viewer) return reply.redirect('/github/installed')
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.redirect(settings('forbidden'))
    if (!deps.configKey) return reply.redirect(settings('failed'))
    const id = Number(request.query.installation_id)
    if (!Number.isSafeInteger(id) || id <= 0) return reply.redirect(settings('not-installed'))
    const key = await githubAppKey(deps.db, deps.configKey, v.orgId)
    if (!key) return reply.redirect(settings('not-connected'))
    let found
    try {
      found = await deps.github.installation(appJwt(key.clientId, key.pem), id)
    } catch (error) {
      request.log.warn({ err: error }, 'GitHub would not look up the installation')
      return reply.redirect(settings('failed'))
    }
    if (!found || found.id !== id) return reply.redirect(settings('not-installed'))
    await saveGithubInstallation(deps.db, v.orgId, key.appId, id)
    return reply.redirect(settings('connected'))
  })

  // The installation, looked up as the App rather than taken from GitHub's
  // setup redirect, which goes to whoever approved the install.
  app.post('/api/github/check', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey)
      return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the App’s key cannot be opened' })
    try {
      await syncGithubInstallation(deps.db, deps.configKey, v.orgId, deps.github)
    } catch (error) {
      request.log.warn({ err: error }, 'GitHub would not list the App’s installations')
      return reply.code(502).send({ error: 'GitHub could not be reached, or refused the App. Try again.' })
    }
    return reply.send(await shown(v.orgId))
  })

  app.get('/api/github/repos', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey)
      return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the App’s key cannot be opened' })
    let listed
    try {
      listed = await githubRepos(deps.db, deps.configKey, v.orgId, deps.github)
    } catch (error) {
      request.log.warn({ err: error }, 'GitHub would not list the App’s repos')
      return reply.code(502).send({ error: 'GitHub could not be reached, or refused the App. Try again.' })
    }
    if (!listed) return reply.code(409).send({ error: 'the GitHub App is not installed' })
    return reply.send(listed)
  })

  app.post('/api/github/disconnect', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ disconnected: await disconnectGithub(deps.db, v.orgId) })
  })
}
