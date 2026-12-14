/**
 * Fastify app assembly.
 *
 * `buildApp(deps)` takes everything it needs rather than reading the
 * environment, so a test builds one against its own schema and injects
 * requests without a listening socket or a second configuration path.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import fastifyCookie from '@fastify/cookie'
import fastifyMultipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import type { BlobReader, MasterKey, Validator } from '@tuneloop/cp-config'
import type { BlobWriter } from '@tuneloop/cp-config/blob-store'
import {
  DEFAULT_BASE_IMAGE,
  githubClient,
  type DeploymentSandboxProvider,
  type GithubClient,
  type PgHandle,
} from '@tuneloop/cp-store'
import { registerGuards } from './auth-hook'
import { registerAnalysisRoutes } from './routes/analysis'
import { registerArtifactRoutes } from './routes/artifacts'
import { registerAuthRoutes } from './routes/auth'
import { registerConfigRoutes } from './routes/config'
import { registerGithubRoutes } from './routes/github'
import { registerImportRepoRoutes } from './routes/import-repos'
import { MAX_UPLOAD_BYTES, registerIngestRoutes } from './routes/ingest'
import { registerImportClientRoutes } from './routes/import-client'
import { loadImportClient, type ImportClient } from './import-client'
import { registerInviteRoutes } from './routes/invites'
import { registerJiraRoutes } from './routes/jira'
import { registerKeyRoutes } from './routes/keys'
import { registerMemberRoutes } from './routes/members'
import { registerMetricRoutes } from './routes/metrics'
import { registerOnboardingRoutes } from './routes/onboarding'
import { registerOrgRoutes } from './routes/org'
import { registerRoutingDraftRoutes } from './routes/routing-drafts'
import { registerSandboxRoutes } from './routes/sandbox'
import { registerSessionRoutes } from './routes/sessions'
import { registerStudyRoutes } from './routes/studies'
import { registerTeamRoutes } from './routes/teams'
import { registerUsageRoutes } from './routes/usage'

export interface AppDeps {
  db: PgHandle
  /** Off by default: closes signup after the first organization unless `OPEN_SIGNUP=true`. */
  openSignup?: boolean
  /** Off only for plain-HTTP localhost development. */
  cookieSecure?: boolean
  /** The origin this control plane is reached at; null derives it per request. */
  publicOrigin?: string | null
  /** The gateway URL a developer's coding agent reaches from the host/browser; null derives it from `gatewayUrl` or the request. */
  publicGatewayUrl?: string | null
  /** The gateway's configured base URL (`TUNELOOP_GATEWAY_URL`), for deriving `gatewayOrigin` when `publicGatewayUrl` is unset. */
  gatewayUrl?: string | null
  /**
   * The gateway's configuration validator. Null leaves the editing surface
   * readable and refuses every write with a 503 -- see `routes/config.ts`.
   */
  validator?: Validator | null
  /**
   * The master key credentials are sealed under. Null leaves the configuration
   * surface working and refuses the routes that touch credential material with
   * a 503 -- see `routes/config.ts`.
   */
  configKey?: MasterKey | null
  /** The gateway's blob store, for a study run's patches, transcript and recorded outputs. Null without a gateway. */
  blobs?: BlobReader | null
  /**
   * The blob store itself, written for imported repos' bundles (`routes/import-repos.ts`): `BLOB_S3_BUCKET` or
   * `ROUTER_BLOB_DIR`, as the gateway has it. Null refuses repos with a 503; sessions still import.
   */
  blobWriter?: BlobWriter | null
  /** The largest repo bundle taken; `MAX_REPO_BUNDLE_BYTES` when absent. */
  maxRepoBundleBytes?: number
  /** GitHub's API, for connecting an organization's App. A fake in tests. */
  github?: GithubClient
  /** Jira's transport, for Settings' connection check. A fake in tests. */
  jiraFetch?: typeof fetch
  /**
   * The sandbox providers this deployment offers for session replay, from
   * `SANDBOX_PROVIDERS`; none when absent. Modal is offered on top.
   */
  sandboxProviders?: readonly DeploymentSandboxProvider[]
  /** The image sandboxes start from when an organization names none; ours when absent. */
  defaultBaseImage?: string
  /** The import client to hand out (`import-client.ts`); the build's when absent, none when null. */
  importClient?: ImportClient | null
  logLevel?: string
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: deps.logLevel ?? 'info' },
  })

  // Catch-all so an unexpected throw never returns its own text. Fastify's
  // default surfaces the message, which for a Postgres error is a SQL
  // fragment, a constraint name, and sometimes the value that violated it. Log
  // the real error; answer with a generic body. Deliberate 4xx -- validation,
  // a handler's own `reply.code(4xx)` -- still carry their message, because
  // those were written to be read by the caller.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500
    if (status >= 500) {
      request.log.error(error)
      return reply.code(500).send({ error: 'internal error' })
    }
    return reply.code(status).send({ error: error.message })
  })

  await app.register(fastifyCookie)
  // Uploaded sessions (`routes/ingest.ts`): one bundle and its `meta` per request. Only multipart requests reach it.
  await app.register(fastifyMultipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 4 } })

  const cookieSecure = deps.cookieSecure ?? true
  const openSignup = deps.openSignup ?? false
  const publicOrigin = deps.publicOrigin ?? null

  // Before the routes: `onRequest` hooks fire in registration order, so
  // cookies are parsed by the time the session guard reads them.
  registerGuards(app, { db: deps.db, expectedOrigin: publicOrigin })

  registerAuthRoutes(app, { db: deps.db, cookieSecure, openSignup })
  registerInviteRoutes(app, { db: deps.db, cookieSecure })
  registerMemberRoutes(app, { db: deps.db, publicOrigin })
  registerTeamRoutes(app, { db: deps.db })
  registerKeyRoutes(app, {
    db: deps.db,
    validator: deps.validator ?? null,
    publicOrigin,
    publicGatewayUrl: deps.publicGatewayUrl ?? null,
    gatewayUrl: deps.gatewayUrl ?? null,
  })
  registerIngestRoutes(app, { db: deps.db, sandboxProviders: deps.sandboxProviders ?? [] })
  registerImportRepoRoutes(app, {
    db: deps.db,
    blobs: deps.blobWriter ?? null,
    ...(deps.maxRepoBundleBytes ? { maxBundleBytes: deps.maxRepoBundleBytes } : {}),
  })
  registerImportClientRoutes(app, {
    client: deps.importClient === undefined ? loadImportClient() : deps.importClient,
    publicOrigin,
  })
  registerOrgRoutes(app, { db: deps.db, cookieSecure })
  registerOnboardingRoutes(app, {
    db: deps.db,
    publicOrigin,
    publicGatewayUrl: deps.publicGatewayUrl ?? null,
    gatewayUrl: deps.gatewayUrl ?? null,
    sandboxProviders: deps.sandboxProviders ?? [],
  })
  registerUsageRoutes(app, { db: deps.db })
  registerSessionRoutes(app, { db: deps.db })
  registerArtifactRoutes(app, { db: deps.db })
  registerMetricRoutes(app, { db: deps.db })
  registerSandboxRoutes(app, {
    db: deps.db,
    configKey: deps.configKey ?? null,
    validator: deps.validator ?? null,
    sandboxProviders: deps.sandboxProviders ?? [],
    defaultBaseImage: deps.defaultBaseImage ?? DEFAULT_BASE_IMAGE,
  })
  registerGithubRoutes(app, {
    db: deps.db,
    configKey: deps.configKey ?? null,
    github: deps.github ?? githubClient(),
    publicOrigin,
  })
  registerJiraRoutes(app, {
    db: deps.db,
    configKey: deps.configKey ?? null,
    ...(deps.jiraFetch ? { fetchImpl: deps.jiraFetch } : {}),
  })
  registerAnalysisRoutes(app, { db: deps.db, configKey: deps.configKey ?? null })
  registerConfigRoutes(app, {
    db: deps.db,
    validator: deps.validator ?? null,
    configKey: deps.configKey ?? null,
  })
  registerRoutingDraftRoutes(app, { db: deps.db, validator: deps.validator ?? null })
  registerStudyRoutes(app, { db: deps.db, validator: deps.validator ?? null, blobs: deps.blobs ?? null })

  app.get('/api/health', async () => ({ ok: true }))

  const client = clientDir()
  if (client) {
    await app.register(fastifyStatic, { root: client, prefix: '/client/' })
    // Every non-API path is the SPA shell: the router runs in the browser, so
    // `/invite?token=...` and `/settings` have to serve index.html rather than
    // 404. Scoped to GET, and `/api/*` is already claimed by the routes above.
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) {
        return reply.sendFile('index.html', client)
      }
      return reply.code(404).send({ error: 'not found' })
    })
  } else {
    app.log.warn('control-plane client bundle not found -- API only (run `pnpm build`)')
  }

  return app
}

/**
 * Locate the built SPA. Resolved by walking up from this module so it works
 * from `dist/` in the container and from `src/` under tsx in development,
 * where the build still emits to `<pkg>/dist/client`.
 */
function clientDir(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'client', 'index.html'))) return join(dir, 'client')
    if (existsSync(join(dir, 'dist', 'client', 'index.html'))) return join(dir, 'dist', 'client')
    dir = dirname(dir)
  }
  return null
}
