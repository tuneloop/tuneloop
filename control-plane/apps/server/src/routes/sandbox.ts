/**
 * Benchmarks → Sandbox: how the organization's sandboxes run, for replaying
 * mined tasks (docs/session-analytics.md, E5 "Setup").
 *
 * - `GET /api/sandbox`: what can be picked (the deployment's providers, then
 *   Modal) and the setup chosen, if any. Never Modal's secret, only whether
 *   one is stored.
 * - `PUT /api/sandbox`: choose, or change, the setup. Modal's secret is sealed
 *   under the organization; left out, the stored one is kept. Every save
 *   clears the mining service's last check, so it checks again.
 * - `DELETE /api/sandbox`: forget it.
 *
 * Owners and admins only (`canEditConfig`), as GitHub is: a member's request
 * is a 403, and another organization's setup is never in reach, since every
 * query is the viewer's own organization's.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { MasterKey } from '@tuneloop/cp-config'
import {
  SANDBOX_PROVIDERS,
  SandboxRefused,
  canEditConfig,
  deleteSandboxSetup,
  offeredSandboxProviders,
  sandboxSetup,
  saveSandboxSetup,
  type DB,
  type DeploymentSandboxProvider,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface SandboxDeps {
  db: DB
  configKey: MasterKey | null
  /** What this deployment offers, from `SANDBOX_PROVIDERS`. Modal is offered on top. */
  sandboxProviders: readonly DeploymentSandboxProvider[]
}

/** An empty field is a field left out: the form sends what was typed. */
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === '' || value === null ? undefined : value), schema.optional())

/**
 * An OCI image reference, loosely: a registry, path, tag and digest are made
 * of these characters, and nothing else is. It may end up on a command line,
 * so the check is on the alphabet rather than on the grammar.
 */
const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/
const IMAGE_HINT = 'an image reference, such as ghcr.io/acme/base:1.2'
const WHOLE = 'a whole number from 1 to 100'

function saveSchema(offered: readonly string[]) {
  return z.object({
    provider: z
      .enum(SANDBOX_PROVIDERS, { errorMap: () => ({ message: `one of ${SANDBOX_PROVIDERS.join(', ')}` }) })
      .refine((p) => offered.includes(p), (p) => ({
        message: `this deployment does not offer ${p} sandboxes; it offers ${offered.join(', ')}`,
      })),
    modalTokenId: optional(
      z.string().trim().min(1).max(128).regex(/^\S+$/, 'a Modal token id, such as ak-…'),
    ),
    modalTokenSecret: optional(z.string().trim().min(1).max(256).regex(/^\S+$/, 'a Modal token secret, such as as-…')),
    baseImage: optional(z.string().trim().min(1).max(512, IMAGE_HINT).regex(IMAGE_REFERENCE, IMAGE_HINT)),
    maxSandboxes: z
      .number({ invalid_type_error: WHOLE })
      .int(WHOLE)
      .min(1, WHOLE)
      .max(100, WHOLE)
      .default(4),
  })
}

export function registerSandboxRoutes(app: FastifyInstance, deps: SandboxDeps): void {
  const offered = offeredSandboxProviders(deps.sandboxProviders)
  const schema = saveSchema(offered)

  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.get('/api/sandbox', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ offered, setup: await sandboxSetup(deps.db, v.orgId) })
  })

  app.put('/api/sandbox', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(schema, request.body, reply)
    if (!body) return
    const modal = body.provider === 'modal'
    if (modal && body.modalTokenSecret && !deps.configKey) {
      return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the Modal token cannot be kept' })
    }
    try {
      const setup = await saveSandboxSetup(deps.db, deps.configKey, v.orgId, {
        provider: body.provider,
        modalTokenId: modal ? (body.modalTokenId ?? null) : null,
        modalTokenSecret: modal ? (body.modalTokenSecret ?? null) : null,
        baseImage: body.baseImage ?? null,
        maxSandboxes: body.maxSandboxes,
        updatedBy: v.userId,
      })
      return reply.send({ offered, setup })
    } catch (error) {
      if (!(error instanceof SandboxRefused)) throw error
      return reply.code(400).send({ error: error.message, fields: [{ path: error.field, message: error.message }] })
    }
  })

  app.delete('/api/sandbox', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ deleted: await deleteSandboxSetup(deps.db, v.orgId) })
  })
}
