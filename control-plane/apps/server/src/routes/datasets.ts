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
 * Creating one needs the organization's GitHub App installed, since mining
 * reads repo history through it, and its sandboxes set up, since tasks are
 * replayed in them (E5 "Setup"). Without either it is a 409 saying what to do.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  canMineDatasets,
  createDataset,
  githubConnection,
  listDatasets,
  loadDataset,
  peopleIn,
  sandboxSetup,
  type DB,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface DatasetDeps {
  db: DB
}

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  /** Tasks asked for. */
  size: z.number().int().min(1).max(1000),
  /** Sessions started in the last this many days; all of them when absent. */
  days: z.number().int().min(1).max(365).optional(),
  /** Only sessions run on these people's keys; everyone's when absent. */
  owners: z.array(z.string().min(1).max(128)).min(1).max(500).optional(),
})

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

  app.post('/api/datasets', async (request, reply) => {
    const v = viewer(request)
    if (!canMineDatasets(v)) return reply.code(403).send({ error: 'not permitted' })
    const unready = await missingForMining(deps.db, v.orgId)
    if (unready) return reply.code(409).send(unready)
    const body = parseOr400(createSchema, request.body, reply)
    if (!body) return
    const owners = body.owners ? [...new Set(body.owners)] : null
    if (owners && (await peopleIn(deps.db, v.orgId, owners)).length !== owners.length) {
      return reply.code(400).send({ error: 'every owner must be a person in this organization' })
    }
    const id = await createDataset(deps.db, v.orgId, {
      name: body.name,
      size: body.size,
      since: body.days ? new Date(Date.now() - body.days * 86_400_000) : null,
      until: null,
      owners,
      createdBy: v.userId,
    })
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
