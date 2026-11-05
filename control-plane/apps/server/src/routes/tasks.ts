/**
 * The Benchmarks tab's frozen tasks (docs/benchmarks-ui.md): one task, for its
 * page, with its replay results. A task can be in several datasets, so it is
 * read by its own id.
 *
 * Owners and admins only (`canMineDatasets`), as datasets are: a task is mined
 * from someone's session. A member's read is a 404, as another
 * organization's task is.
 */
import type { FastifyInstance } from 'fastify'
import { BlobsUnavailable, type BlobReader } from '@tuneloop/cp-config'
import { canMineDatasets, loadTask, resultsOf, taskBlobDigests, type DB } from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'

export interface TaskDeps {
  db: DB
  /** The gateway's blob store; null when no gateway is configured. */
  blobs: BlobReader | null
}

/** The most of a blob a page is sent: a patch or an output longer than this is cut. */
export const MAX_BLOB_CHARS = 1_000_000

export function registerTaskRoutes(app: FastifyInstance, deps: TaskDeps): void {
  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (request, reply) => {
    const v = viewerOf(request)
    const loaded = canMineDatasets({ userId: v.id, orgId: v.orgId, role: v.role })
      ? await loadTask(deps.db, v.orgId, request.params.id)
      : null
    if (!loaded) return reply.code(404).send({ error: 'no such task' })
    // Its results: every cell that started on it, in any run.
    return reply.send({ ...loaded, results: await resultsOf(deps.db, v.orgId, request.params.id) })
  })

  /**
   * One of the task's blobs, as text: only a digest its own rows name, read
   * from the gateway, which cannot scope a read by organization itself.
   */
  app.get<{ Params: { id: string; digest: string } }>('/api/tasks/:id/blobs/:digest', async (request, reply) => {
    const v = viewerOf(request)
    const named = canMineDatasets({ userId: v.id, orgId: v.orgId, role: v.role })
      ? await taskBlobDigests(deps.db, v.orgId, request.params.id)
      : null
    if (!named?.has(request.params.digest)) return reply.code(404).send({ error: 'no such blob for this task' })
    if (!deps.blobs) {
      return reply.code(503).send({ error: "the gateway's blob store is not configured: set TUNELOOP_GATEWAY_URL" })
    }
    try {
      const bytes = await deps.blobs.read(request.params.digest)
      if (!bytes) return reply.code(404).send({ error: 'the blob store no longer holds it' })
      const text = bytes.toString('utf8')
      return reply.send({
        text: text.slice(0, MAX_BLOB_CHARS),
        bytes: bytes.length,
        truncated: text.length > MAX_BLOB_CHARS,
      })
    } catch (err) {
      if (err instanceof BlobsUnavailable) {
        request.log.warn({ err }, 'reading a blob from the gateway failed')
        return reply.code(503).send({ error: `the gateway's blob store could not be read: ${err.message}` })
      }
      throw err
    }
  })
}
