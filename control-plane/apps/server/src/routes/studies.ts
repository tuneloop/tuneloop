/**
 * Studies (docs/studies.md): the Benchmarks V2 tab's API.
 *
 * - `GET /api/studies/options?since&until`: what the New study dialog offers,
 *   and what must be done before one can be made.
 * - `POST /api/studies`: make one, on the published routing or on a `base`
 *   given in its place. Every config's routing draft is validated by the
 *   gateway before anything is written; a refusal writes nothing (400 for what
 *   was asked, a model the Mining key can't be served among them, 409 for what
 *   the organization must do first, 422 with the validator's errors, 503 when
 *   it cannot be reached).
 * - `GET /api/studies` and `GET /api/studies/:id`: what the mining service has
 *   picked and run so far.
 * - `POST /api/studies/:id/cancel`: stop it, and retire its drafts.
 *
 * Making and cancelling need `canEditConfig`, as a routing draft does: a study
 * is routing that runs on the organization's providers and bills to it.
 * Reading needs `canMineDatasets`, as the Benchmarks tab does.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ValidatorUnavailable, type Validator } from '@tuneloop/cp-config'
import {
  MAX_PARALLEL,
  MAX_STUDY_RUNS,
  StudyRefused,
  canEditConfig,
  canMineDatasets,
  cancelStudy,
  createStudy,
  listStudies,
  readStudy,
  studyOptions,
  type DB,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface StudyDeps {
  db: DB
  /** Null when no gateway is configured: every create is then a 503. */
  validator: Validator | null
}

const instant = z.string().datetime({ offset: true })
const model = z.string().trim().min(1).max(200)

const entrySchema = z.object({
  match: z.record(z.array(z.string()).max(50)),
  candidates: z.array(model).max(20),
})

const createSchema = z.object({
  label: z.string().trim().min(1).max(200),
  rule: z.object({
    rules: z.array(entrySchema).max(8).default([]),
    default: z.array(model).max(20).nullable().default(null),
  }),
  /** The lists every config is built from, in place of the published routing's; validated as a draft. */
  base: z
    .object({
      default: z.array(model).max(20),
      rules: z
        .array(z.object({ match: z.record(z.array(z.string()).max(50)), models: z.array(model).max(20) }))
        .max(100),
    })
    .nullable()
    .default(null),
  baseline: z.union([z.object({ routing: z.literal(true) }), z.object({ model })]),
  sessions: z.number().int().min(1).max(MAX_STUDY_RUNS),
  /** Sessions started in [since, until); open at an end left out. */
  since: instant.nullable().optional(),
  until: instant.nullable().optional(),
  settings: z
    .object({
      parallel: z.number().int().min(1).max(MAX_PARALLEL).optional(),
      grader: model.optional(),
      simulator: model.optional(),
      environment: model.optional(),
    })
    .default({}),
})

const optionsSchema = z.object({ since: instant.optional(), until: instant.optional() })

const dateOf = (value: string | null | undefined) => (value ? new Date(value) : null)

export function registerStudyRoutes(app: FastifyInstance, deps: StudyDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.get('/api/studies/options', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const query = parseOr400(optionsSchema, request.query, reply)
    if (!query) return
    return reply.send(await studyOptions(deps.db, v.orgId, dateOf(query.since), dateOf(query.until)))
  })

  app.post('/api/studies', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(createSchema, request.body, reply)
    if (!body) return
    if (!deps.validator) {
      return reply.code(503).send({ error: 'a study’s drafts are validated by the gateway: set TUNELOOP_GATEWAY_URL' })
    }
    try {
      const study = await createStudy(deps.db, deps.validator, {
        orgId: v.orgId,
        label: body.label,
        rule: body.rule,
        base: body.base,
        baseline: body.baseline,
        sessions: body.sessions,
        since: dateOf(body.since),
        until: dateOf(body.until),
        settings: body.settings,
        createdBy: v.userId,
      })
      return reply.code(201).send({ study })
    } catch (error) {
      if (error instanceof ValidatorUnavailable) return reply.code(503).send({ error: error.message })
      if (!(error instanceof StudyRefused)) throw error
      return reply
        .code(error.status)
        .send(error.errors.length ? { error: error.message, errors: error.errors } : { error: error.message })
    }
  })

  app.get('/api/studies', async (request, reply) => {
    const v = viewer(request)
    if (!canMineDatasets(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ studies: await listStudies(deps.db, v.orgId) })
  })

  app.get<{ Params: { id: string } }>('/api/studies/:id', async (request, reply) => {
    const v = viewer(request)
    if (!canMineDatasets(v)) return reply.code(403).send({ error: 'not permitted' })
    const study = await readStudy(deps.db, v.orgId, request.params.id)
    if (!study) return reply.code(404).send({ error: 'no such study' })
    return reply.send({ study })
  })

  app.post<{ Params: { id: string } }>('/api/studies/:id/cancel', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!(await cancelStudy(deps.db, v.orgId, request.params.id))) {
      return reply.code(404).send({ error: 'no such study, or it is already over' })
    }
    return reply.send({ cancelled: true })
  })
}
