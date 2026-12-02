/**
 * Settings → Analysis: whether the idle pass enriches the organization's
 * sessions (docs/artifacts.md §13), whether the defect sweep asks the model
 * where blame can't say which PR introduced a bug (docs/metrics.md §6), and
 * the one model both ask (`analysis-setup.ts` in the store).
 *
 * - `GET /api/analysis`: the setup, null while both are off; the models it may
 *   ask; the one offered by default, null when none of ours is served; and how
 *   far back the backfill reaches.
 * - `PUT /api/analysis`: turn either on or off (`sessions`, `defects`; one left
 *   out stays as it was, and a first save naming neither turns on session
 *   enrichment), or change the model. `backfill` with turning session
 *   enrichment on enriches the last `backfillDays` too; once it is on, it is
 *   ignored. The first save mints an "Analysis" key for whoever saves it. A save
 *   that leaves both off is a delete.
 * - `DELETE /api/analysis`: turn both off, and revoke its key.
 *
 * Owners and admins only (`canEditConfig`), as GitHub and Jira are.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { MasterKey } from '@tuneloop/cp-config'
import { canEditConfig, type DB } from '@tuneloop/cp-store'
import {
  AnalysisRefused,
  BACKFILL_DAYS,
  analysisModels,
  analysisSetup,
  defaultAnalysisModel,
  deleteAnalysisSetup,
  saveAnalysisSetup,
} from '@tuneloop/cp-store/analysis-setup'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface AnalysisDeps {
  db: DB
  configKey: MasterKey | null
}

const MODEL_HINT = 'a gateway model id, such as bedrock/claude-sonnet-5'

const saveSchema = z.object({
  model: z
    .string({ required_error: 'choose the model enrichment asks' })
    .trim()
    .min(1, 'choose the model enrichment asks')
    .max(256, MODEL_HINT)
    .regex(/^\S+$/, MODEL_HINT),
  backfill: z.boolean().default(false),
  sessions: z.boolean().optional(),
  defects: z.boolean().optional(),
})

export function registerAnalysisRoutes(app: FastifyInstance, deps: AnalysisDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  async function shown(orgId: string) {
    const models = await analysisModels(deps.db, orgId)
    return {
      setup: await analysisSetup(deps.db, orgId),
      models,
      defaultModel: defaultAnalysisModel(models),
      backfillDays: BACKFILL_DAYS,
    }
  }

  app.get('/api/analysis', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send(await shown(v.orgId))
  })

  app.put('/api/analysis', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(saveSchema, request.body, reply)
    if (!body) return
    const now = await analysisSetup(deps.db, v.orgId)
    const sessions = body.sessions ?? (now ? now.enrichFrom !== null : body.defects === undefined)
    const defects = body.defects ?? (now ? now.defectsFrom !== null : false)
    if (!sessions && !defects) {
      await deleteAnalysisSetup(deps.db, v.orgId)
      return reply.send(await shown(v.orgId))
    }
    if (!deps.configKey) {
      return reply.code(503).send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the Analysis key cannot be kept' })
    }
    try {
      await saveAnalysisSetup(deps.db, deps.configKey, v.orgId, {
        model: body.model,
        sessions: body.sessions,
        defects: body.defects,
        backfill: body.backfill,
        updatedBy: v.userId,
      })
      return reply.send(await shown(v.orgId))
    } catch (error) {
      if (!(error instanceof AnalysisRefused)) throw error
      return reply.code(400).send({ error: error.message, fields: [{ path: error.field, message: error.message }] })
    }
  })

  app.delete('/api/analysis', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ deleted: await deleteAnalysisSetup(deps.db, v.orgId) })
  })
}
