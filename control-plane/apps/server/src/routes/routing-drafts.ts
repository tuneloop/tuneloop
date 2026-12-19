/**
 * Routing drafts (docs/internal/draft-routing-configs.md): what a study runs sessions
 * under. Nothing in the UI calls these: a study, on the Benchmarks tab,
 * makes its own drafts as it is created.
 *
 * - `POST /api/routing-drafts`: make one from a routing block, or with none,
 *   from the published one (a study's baseline). The gateway validates it as
 *   the published snapshot with the block in its place, so a refusal is a
 *   422 with the validator's errors, and an unreachable gateway a 503;
 *   neither writes anything. Served as `<model_id>-<id>` on the Mining key,
 *   so an organization with nothing published or no Mining key is a 409.
 * - `POST /api/routing-drafts/:id/retire`: stop serving it. The row stays,
 *   for the request rows that name it.
 *
 * Owners and admins only (`canEditConfig`), as configuration is: a draft is
 * routing that runs on the organization's providers and bills to it.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ValidatorUnavailable, type Validator } from '@tuneloop/cp-config'
import { RoutingDraftRefused, canEditConfig, createRoutingDraft, retireRoutingDraft, type DB } from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface RoutingDraftDeps {
  db: DB
  /** Null when no gateway is configured: every create is then a 503. */
  validator: Validator | null
}

const createSchema = z.object({
  routing: z.record(z.string(), z.unknown()).optional(),
  label: z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z.string().trim().max(200).optional(),
  ),
})

export function registerRoutingDraftRoutes(app: FastifyInstance, deps: RoutingDraftDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.post('/api/routing-drafts', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(createSchema, request.body, reply)
    if (!body) return
    if (!deps.validator) {
      return reply.code(503).send({ error: 'a routing draft is validated by the gateway: set TUNELOOP_GATEWAY_URL' })
    }
    try {
      const draft = await createRoutingDraft(deps.db, deps.validator, {
        orgId: v.orgId,
        routing: body.routing ?? null,
        label: body.label ?? null,
        createdBy: v.userId,
      })
      return reply.code(201).send({ draft })
    } catch (error) {
      if (error instanceof ValidatorUnavailable) return reply.code(503).send({ error: error.message })
      if (!(error instanceof RoutingDraftRefused)) throw error
      return error.reason === 'invalid'
        ? reply.code(422).send({ error: error.message, errors: error.errors })
        : reply.code(409).send({ error: error.message })
    }
  })

  app.post<{ Params: { id: string } }>('/api/routing-drafts/:id/retire', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!(await retireRoutingDraft(deps.db, v.orgId, request.params.id))) {
      return reply.code(404).send({ error: 'no such draft, or it is already retired' })
    }
    return reply.send({ retired: true })
  })
}
