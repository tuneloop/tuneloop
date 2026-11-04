/**
 * Task replay's runs, from the Benchmarks tab (docs/task-replay.md §4).
 *
 * - `GET /api/datasets/:id/run-options`: the harnesses and models a run can
 *   be started with, the setup's defaults, and what must be done first.
 * - `POST /api/datasets/:id/runs`: start runs. Each model picked gets a cell
 *   for every task it has no cell for in the harness picked; models missing
 *   the same tasks share a run. `force` runs every task again.
 * - `POST /api/replay-runs/:id/cancel`, `/resume`.
 *
 * The runs themselves are read with their dataset (`GET /api/datasets/:id`).
 * The mining service runs them; nothing here does.
 *
 * Owners and admins only, as datasets are (`canMineDatasets`): a member's
 * request is a 403, and another organization's dataset or run a 404.
 */
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  EFFORTS,
  HARNESSES,
  MAX_PARALLEL,
  RunRefused,
  canMineDatasets,
  cancelRun,
  runOptions,
  resumeRun,
  startRuns,
  type DB,
  type RunUnchanged,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface ReplayDeps {
  db: DB
}

const MODEL = z.string().trim().min(1).max(256).regex(/^\S+$/, 'a gateway model id, such as bedrock/claude-opus-5-5')

const startSchema = z.object({
  harness: z.enum(HARNESSES, { errorMap: () => ({ message: `one of ${HARNESSES.join(', ')}` }) }),
  models: z.array(MODEL).min(1, 'pick at least one model').max(50),
  effort: z.enum(EFFORTS).nullish(),
  parallel: z.number().int().min(1).max(MAX_PARALLEL).nullish(),
  support: z.object({ grader: MODEL.optional(), simulator: MODEL.optional(), environment: MODEL.optional() }).optional(),
  force: z.boolean().optional(),
  label: z.string().trim().min(1).max(120).nullish(),
})

const UNCHANGED: Record<RunUnchanged, { code: number; error: string }> = {
  missing: { code: 404, error: 'no such run' },
  'not-live': { code: 409, error: 'this run is not running' },
  live: { code: 409, error: 'this run is still running' },
  'nothing-left': { code: 409, error: 'every cell of this run finished' },
}

export function registerReplayRoutes(app: FastifyInstance, deps: ReplayDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  /** The dataset, when the viewer may run models on it; the reply sent otherwise. */
  async function dataset(request: Parameters<typeof viewerOf>[0], reply: FastifyReply, id: string) {
    const v = viewer(request)
    if (!canMineDatasets(v)) {
      await reply.code(403).send({ error: 'not permitted' })
      return null
    }
    const found = await deps.db.get(`SELECT 1 FROM datasets WHERE org_id = $1 AND id = $2`, [v.orgId, id])
    if (!found) {
      await reply.code(404).send({ error: 'no such dataset' })
      return null
    }
    return v
  }

  app.get<{ Params: { id: string } }>('/api/datasets/:id/run-options', async (request, reply) => {
    const v = await dataset(request, reply, request.params.id)
    if (!v) return
    return reply.send(await runOptions(deps.db, v.orgId, request.params.id))
  })

  app.post<{ Params: { id: string } }>('/api/datasets/:id/runs', async (request, reply) => {
    const v = await dataset(request, reply, request.params.id)
    if (!v) return
    const body = parseOr400(startSchema, request.body, reply)
    if (!body) return
    try {
      const runs = await startRuns(deps.db, v.orgId, request.params.id, {
        harness: body.harness,
        models: [...new Set(body.models)],
        effort: body.effort ?? null,
        parallel: body.parallel ?? null,
        support: body.support ?? {},
        force: body.force ?? false,
        label: body.label ?? null,
        createdBy: v.userId,
      })
      return reply.code(201).send({ runs })
    } catch (error) {
      if (!(error instanceof RunRefused)) throw error
      return reply.code(error.status).send({ error: error.message })
    }
  })

  for (const [action, change] of [
    ['cancel', cancelRun],
    ['resume', resumeRun],
  ] as const) {
    app.post<{ Params: { id: string } }>(`/api/replay-runs/:id/${action}`, async (request, reply) => {
      const v = viewer(request)
      if (!canMineDatasets(v)) return reply.code(403).send({ error: 'not permitted' })
      const result = await change(deps.db, v.orgId, request.params.id)
      if (typeof result === 'string') {
        const { code, error } = UNCHANGED[result]
        return reply.code(code).send({ error })
      }
      return reply.send({ run: result })
    })
  }
}
