/**
 * Settings → Analysis: two switches, each with its own model and key
 * (`analysis-setup.ts` in the store). `sessions`: whether the idle pass enriches
 * the organization's sessions (docs/internal/artifacts.md §13). `defects`: whether the
 * defect sweep asks a model where blame can't settle which PR introduced a bug
 * (docs/internal/metrics.md §6).
 *
 * - `GET /api/analysis`: each switch's setup, null while it is off; the models
 *   either may ask; the one offered by default, null when none of ours is
 *   served; and how far back enrichment's backfill reaches.
 * - `PUT /api/analysis/:use`: turn a switch on, or change its model. `backfill`
 *   with turning enrichment on enriches the last `backfillDays` too; once it is
 *   on, and for defects, it is ignored. Turning one on mints its key for
 *   whoever does.
 * - `DELETE /api/analysis/:use`: turn a switch off, and revoke its key.
 *
 * Owners and admins only (`canEditConfig`), as GitHub and Jira are.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { MasterKey } from '@tuneloop/cp-config'
import { canEditConfig, type DB } from '@tuneloop/cp-store'
import {
  ANALYSIS_KEY_NAMES,
  ANALYSIS_USES,
  AnalysisRefused,
  BACKFILL_DAYS,
  analysisModels,
  analysisSetups,
  defaultAnalysisModel,
  deleteAnalysisSetup,
  saveAnalysisSetup,
  type AnalysisUse,
} from '@tuneloop/cp-store/analysis-setup'
import { viewerOf } from '../auth-hook'
import { parseOr400, whenMissing } from './validate'

export interface AnalysisDeps {
  db: DB
  configKey: MasterKey | null
}

const MODEL_HINT = 'a gateway model id, such as bedrock/claude-sonnet-5'

const saveSchema = z.object({
  model: z
    .string({ error: whenMissing('choose the model it asks') })
    .trim()
    .min(1, 'choose the model it asks')
    .max(256, MODEL_HINT)
    .regex(/^\S+$/, MODEL_HINT),
  backfill: z.boolean().default(false),
})

export function registerAnalysisRoutes(app: FastifyInstance, deps: AnalysisDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  async function shown(orgId: string) {
    const models = await analysisModels(deps.db, orgId)
    return {
      ...(await analysisSetups(deps.db, orgId)),
      models,
      defaultModel: defaultAnalysisModel(models),
      backfillDays: BACKFILL_DAYS,
    }
  }

  const useOf = (params: unknown): AnalysisUse | null => {
    const use = (params as { use?: string }).use
    return ANALYSIS_USES.find((u) => u === use) ?? null
  }

  app.get('/api/analysis', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send(await shown(v.orgId))
  })

  app.put('/api/analysis/:use', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const use = useOf(request.params)
    if (!use) return reply.code(404).send({ error: 'no such analysis' })
    const body = parseOr400(saveSchema, request.body, reply)
    if (!body) return
    if (!deps.configKey) {
      return reply
        .code(503)
        .send({ error: `TUNELOOP_CONFIG_KEY is not set, so the ${ANALYSIS_KEY_NAMES[use]} key cannot be kept` })
    }
    try {
      await saveAnalysisSetup(deps.db, deps.configKey, v.orgId, use, {
        model: body.model,
        backfill: body.backfill,
        updatedBy: v.userId,
      })
      return reply.send(await shown(v.orgId))
    } catch (error) {
      if (!(error instanceof AnalysisRefused)) throw error
      return reply.code(400).send({ error: error.message, fields: [{ path: error.field, message: error.message }] })
    }
  })

  app.delete('/api/analysis/:use', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const use = useOf(request.params)
    if (!use) return reply.code(404).send({ error: 'no such analysis' })
    return reply.send({ deleted: await deleteAnalysisSetup(deps.db, v.orgId, use) })
  })
}
