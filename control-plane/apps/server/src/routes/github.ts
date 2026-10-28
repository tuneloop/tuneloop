/**
 * Settings → GitHub: connecting an organization's GitHub App through GitHub's
 * manifest flow (docs/session-analytics.md, E4: the App and a repo mirror).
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
  disconnectGithub,
  githubAppKey,
  githubConnection,
  githubRepos,
  installUrl,
  manifest,
  manifestTarget,
  saveGithubApp,
  saveGithubInstallation,
  startGithubSetup,
  syncGithubInstallation,
  takeGithubSetup,
  type DB,
  type GithubClient,
} from '@tuneloop/cp-store'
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
const settings = (outcome: string) => `/settings?github=${outcome}`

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

  app.get('/api/github', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ github: await githubConnection(deps.db, v.orgId) })
  })

  app.post('/api/github/setup', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey) return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the App’s key cannot be kept' })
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

  app.get<{ Querystring: { code?: string; state?: string } }>('/api/github/created', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.redirect(settings('forbidden'))
    const { code, state } = request.query
    if (!code || !state || !(await takeGithubSetup(deps.db, state, v.orgId, v.userId))) {
      return reply.redirect(settings('expired'))
    }
    if (!deps.configKey) return reply.redirect(settings('failed'))
    let registered
    try {
      registered = await deps.github.convertManifest(code)
    } catch (error) {
      request.log.warn({ err: error }, 'GitHub would not exchange the registration code')
      return reply.redirect(settings('failed'))
    }
    await saveGithubApp(deps.db, deps.configKey, v.orgId, registered, v.userId)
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
    await saveGithubInstallation(deps.db, v.orgId, id)
    return reply.redirect(settings('connected'))
  })

  // The installation, looked up as the App rather than taken from GitHub's
  // setup redirect, which goes to whoever approved the install.
  app.post('/api/github/check', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey) return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the App’s key cannot be opened' })
    try {
      await syncGithubInstallation(deps.db, deps.configKey, v.orgId, deps.github)
    } catch (error) {
      request.log.warn({ err: error }, 'GitHub would not list the App’s installations')
      return reply.code(502).send({ error: 'GitHub could not be reached, or refused the App. Try again.' })
    }
    return reply.send({ github: await githubConnection(deps.db, v.orgId) })
  })

  app.get('/api/github/repos', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey) return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the App’s key cannot be opened' })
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
