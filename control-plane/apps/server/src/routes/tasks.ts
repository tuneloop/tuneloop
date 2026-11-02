/**
 * The Benchmarks tab's frozen tasks (docs/benchmarks-ui.md): one task, for its
 * page. A task can be in several datasets, so it is read by its own id.
 *
 * Owners and admins only (`canMineDatasets`), as datasets are: a task is mined
 * from someone's session. A member's read is a 404, as another
 * organization's task is.
 */
import type { FastifyInstance } from 'fastify'
import { canMineDatasets, loadTask, type DB } from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'

export interface TaskDeps {
  db: DB
}

export function registerTaskRoutes(app: FastifyInstance, deps: TaskDeps): void {
  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (request, reply) => {
    const v = viewerOf(request)
    const loaded = canMineDatasets({ userId: v.id, orgId: v.orgId, role: v.role })
      ? await loadTask(deps.db, v.orgId, request.params.id)
      : null
    if (!loaded) return reply.code(404).send({ error: 'no such task' })
    return reply.send(loaded)
  })
}
