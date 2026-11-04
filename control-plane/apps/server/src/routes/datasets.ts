/**
 * The Benchmarks tab's datasets: task mining on demand
 * (docs/session-analytics.md, E7).
 *
 * Creating a dataset queues it for the mining service, which picks sessions from
 * its window, labels them with the organization's own classifier and segments them
 * into candidate tasks. Reading one shows how far that got, and its candidates.
 *
 * Owners and admins only (`canMineDatasets`): a dataset is mined from
 * everyone's sessions. A member's list is a 403 and every dataset a 404, as
 * another organization's is.
 *
 * A dataset is filtered by signals and by when its sessions started
 * (docs/dataset-builder.md). The builder lists the frozen tasks it could
 * reuse (`GET /api/datasets/pool`) and sends the ones it picked; the rest are
 * mined.
 *
 * Mining one needs the organization's GitHub App installed, since mining
 * reads repo history through it, and its sandboxes set up, since tasks are
 * replayed in them (E5 "Setup"). Without either, a dataset its reused tasks do
 * not fill is a 409 saying what to do.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  canMineDatasets,
  checkFilters,
  createDataset,
  datasetPool,
  githubConnection,
  listDatasets,
  loadDataset,
  publishedSignals,
  sandboxSetup,
  TasksRefused,
  type DB,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface DatasetDeps {
  db: DB
}

const instant = z.string().datetime({ offset: true })

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  /** Tasks asked for. */
  size: z.number().int().min(1).max(1000),
  /** Sessions started in [since, until); open at an end left out. */
  since: instant.optional(),
  until: instant.optional(),
  /** Each signal filtered on, and the values a task's label must be one of. */
  filters: z.record(z.string().min(1).max(64), z.array(z.string().max(1000)).max(100)).optional(),
  /** Frozen tasks to hold from the start, from its pool. */
  tasks: z.array(z.string().min(1).max(128)).max(1000).optional(),
})

const poolSchema = z.object({ since: instant.optional(), until: instant.optional() })

/**
 * What the organization must set up before a dataset can be mined, and the
 * sentence that says so; null when nothing is missing. GitHub counts once the
 * App is installed: registered alone, it reaches no repos.
 */
async function missingForMining(
  db: DB,
  orgId: string,
): Promise<{ missing: Array<'github' | 'sandbox'>; error: string } | null> {
  const [github, sandbox] = await Promise.all([githubConnection(db, orgId), sandboxSetup(db, orgId)])
  const needsGithub = !github?.installed
  if (!needsGithub && sandbox) return null
  const githubStep = github ? 'Install your GitHub App (Settings → GitHub)' : 'Connect GitHub in Settings'
  if (needsGithub && !sandbox) {
    return {
      missing: ['github', 'sandbox'],
      error: `${githubStep}, and choose how sandboxes run on the Benchmarks tab, before creating a dataset.`,
    }
  }
  if (needsGithub) {
    const why = github
      ? 'until it is installed, mining cannot read your repos.'
      : 'mining reads your repos’ history through your GitHub App.'
    return { missing: ['github'], error: `${githubStep} before creating a dataset: ${why}` }
  }
  return {
    missing: ['sandbox'],
    error: 'Choose how sandboxes run, on the Benchmarks tab, before creating a dataset: tasks are replayed in them.',
  }
}

export function registerDatasetRoutes(app: FastifyInstance, deps: DatasetDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.get('/api/datasets', async (request, reply) => {
    const v = viewer(request)
    if (!canMineDatasets(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ datasets: await listDatasets(deps.db, v.orgId) })
  })

  app.get('/api/datasets/pool', async (request, reply) => {
    const v = viewer(request)
    if (!canMineDatasets(v)) return reply.code(403).send({ error: 'not permitted' })
    const query = parseOr400(poolSchema, request.query, reply)
    if (!query) return
    const since = query.since ? new Date(query.since) : null
    const until = query.until ? new Date(query.until) : null
    return reply.send(await datasetPool(deps.db, v.orgId, since, until))
  })

  app.post('/api/datasets', async (request, reply) => {
    const v = viewer(request)
    if (!canMineDatasets(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(createSchema, request.body, reply)
    if (!body) return
    const since = body.since ? new Date(body.since) : null
    const until = body.until ? new Date(body.until) : null
    if (since && until && until <= since) {
      return reply.code(400).send({ error: 'the range must end after it starts' })
    }
    const tasks = [...new Set(body.tasks ?? [])]
    if (tasks.length > body.size) {
      return reply.code(400).send({ error: `${tasks.length} tasks sent for a dataset of ${body.size}` })
    }
    let filters = null
    if (body.filters) {
      const checked = checkFilters(body.filters, await publishedSignals(deps.db, v.orgId))
      if ('error' in checked) return reply.code(400).send({ error: checked.error })
      filters = checked.filters
    }
    // Only a dataset its reused tasks leave short is mined.
    if (tasks.length < body.size) {
      const unready = await missingForMining(deps.db, v.orgId)
      if (unready) return reply.code(409).send(unready)
    }
    let id: string
    try {
      id = await createDataset(deps.db, v.orgId, {
        name: body.name,
        size: body.size,
        since,
        until,
        filters,
        tasks,
        createdBy: v.userId,
      })
    } catch (e) {
      if (e instanceof TasksRefused) return reply.code(400).send({ error: e.message })
      throw e
    }
    const loaded = await loadDataset(deps.db, v.orgId, id)
    return reply.code(201).send({ dataset: loaded!.dataset })
  })

  app.get<{ Params: { id: string } }>('/api/datasets/:id', async (request, reply) => {
    const v = viewer(request)
    const loaded = canMineDatasets(v) ? await loadDataset(deps.db, v.orgId, request.params.id) : null
    if (!loaded) return reply.code(404).send({ error: 'no such dataset' })
    return reply.send(loaded)
  })
}
