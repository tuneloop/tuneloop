/**
 * Studies (docs/internal/studies.md): the Benchmarks tab's API.
 *
 * - `GET /api/studies/options?since&until`: what the New study dialog offers,
 *   and what must be done before one can be made.
 * - `POST /api/studies`: make one, on the published routing or on a `base`
 *   given in its place, or of models alone, over sessions chosen by hand and
 *   as many more as it asks for at random (AL-258), graded and judged by the
 *   mining service's defaults or by criteria edited from them. Every config's routing
 *   draft is validated by the gateway before anything is written, and a config
 *   of one model has none; a refusal writes nothing (400 for what was asked, a
 *   model the Mining key can't be served among them, 409 for what the
 *   organization must do first, 422 with the validator's errors, 503 when it
 *   cannot be reached or there is none).
 * - `GET /api/studies` and `GET /api/studies/:id`: what the mining service has
 *   picked and run so far.
 * - `POST /api/studies/:id/cancel`: stop it, and retire its drafts.
 * - `GET /api/studies/:id/options`, `POST /api/studies/:id/sessions` and
 *   `POST /api/studies/:id/configs` (AL-286): what adding to it can take, and
 *   adding sessions (chosen, or more at random from its range) or configs (a
 *   rule's combinations) to it, which sends it back to picking. A cancelled or
 *   failed study is a 409, and so are configs for a study whose runs were made
 *   at older versions than the mining service runs now.
 * - `GET /api/study-runs/:id`: one session's run under one config, for its
 *   page: how it ended, what it kept, and the names of its blobs.
 * - `GET /api/study-runs/:id/blob?name=`: one of them as text, by name; and
 *   `GET /api/study-runs/:id/transcript`, the candidate's session as the
 *   session viewer's transcript. A blob is read only when the run's own row
 *   names it, since the gateway cannot scope a read by organization itself.
 * - `GET /api/studies/:id/sessions/:session/reference`: a kept session's
 *   reference (the prod session's changes, replayed: a patch per branch
 *   its calls moved, each labelled) and its flags, from its latest prep;
 *   null until a prep makes one. `…/reference/patches/:n` is the nth patch
 *   as text, read when the session's prep names it.
 *
 * Any signed-in role (`canReadStudies`) can view studies and create studies
 * scoped to the sessions they may open (with a lower run cap and `force`
 * restricted to `canEditConfig`). Cancelling or adding to a study requires
 * `canManageStudy` (its creator or an admin), and per-session prompts, patches,
 * and replay transcripts respect `canOpenSession`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ValidatorUnavailable, type BlobReader, type Validator } from '@tuneloop/cp-config'
import {
  MAX_PARALLEL,
  MAX_STUDY_MESSAGES,
  MAX_STUDY_RUNS,
  STUDY_EFFORTS,
  StudyRefused,
  addStudyConfigs,
  addStudySessions,
  canEditConfig,
  canManageStudy,
  canReadStudies,
  cancelStudy,
  createStudy,
  listStudies,
  readStudy,
  readStudyRun,
  readStudySessionReference,
  sessionVisibilityOf,
  studyAddOptions,
  studyMeta,
  studyOptions,
  studyRunBlobDigest,
  studySessionPatchDigest,
  type DB,
} from '@tuneloop/cp-store'
import { policyViewerOf } from '../auth-hook'
import { blobText, readBlob, transcriptOf } from './blob-reads'
import { parseOr400 } from './validate'

export interface StudyDeps {
  db: DB
  /** Null when no gateway is configured: a create with a draft to validate is then a 503. */
  validator: Validator | null
  /** The gateway's blob store; null when no gateway is configured. */
  blobs: BlobReader | null
}

const instant = z.string().datetime({ offset: true })
const model = z.string().trim().min(1).max(200)

const entrySchema = z.object({
  match: z.record(z.string(), z.array(z.string()).max(50)),
  candidates: z.array(model).max(20),
})

const ruleSchema = z.object({
  rules: z.array(entrySchema).max(8).default([]),
  default: z.array(model).max(20).nullable().default(null),
})
const chosenSchema = z.array(z.string().trim().min(1).max(512)).max(MAX_STUDY_RUNS).default([])

const prose = z.string().max(4000)
const criterionName = z.string().max(40)
const gradeRubricSchema = z.object({
  decisions: z.object({ weight: z.number() }),
  cap: z.object({ criterion: criterionName, label: criterionName, value: z.number() }).nullable(),
  criteria: z
    .array(
      z.object({
        name: criterionName,
        weight: z.number(),
        question: prose,
        na: prose.nullable(),
        items: prose.nullable(),
        labels: z.array(z.object({ label: criterionName, meaning: prose })).max(10),
      }),
    )
    .max(20),
})
const judgeCriteriaSchema = z.array(z.object({ name: criterionName, question: prose })).max(20)
/** A study's grading and judging criteria as the user edited them (`study-rubrics.ts`); never the rules. */
const rubricsSchema = z.object({
  grading: z.object({ session: gradeRubricSchema, session_answer: gradeRubricSchema }),
  judging: z.object({ session: judgeCriteriaSchema, session_answer: judgeCriteriaSchema }),
})

const createSchema = z.object({
  label: z.string().trim().min(1).max(200),
  rule: ruleSchema,
  /** The lists a current-routing baseline runs, in place of the published routing's; validated as a draft. */
  base: z
    .object({
      default: z.array(model).max(20),
      rules: z
        .array(z.object({ match: z.record(z.string(), z.array(z.string()).max(50)), models: z.array(model).max(20) }))
        .max(100),
    })
    .nullable()
    .default(null),
  baseline: z.union([z.object({ routing: z.literal(true) }), z.object({ model })]),
  /** How many to pick at random from the range, besides those chosen: none, when they are all its sessions. */
  sessions: z.number().int().min(0).max(MAX_STUDY_RUNS),
  /** Skip random picks longer than this many user messages; null disables the cap; omitted defaults to 15 when sampling at random. */
  maxMessages: z.number().int().min(1).max(MAX_STUDY_MESSAGES).nullable().optional(),
  /** Sessions chosen by hand (AL-258), anywhere in time; refused when a study can't run one. */
  chosen: chosenSchema,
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
  /** The effort the baseline's runs start their harness with, and every candidate's (AL-270); null or left out, the harness's own. */
  effort: z
    .object({ baseline: z.enum(STUDY_EFFORTS).nullish(), candidates: z.enum(STUDY_EFFORTS).nullish() })
    .default({}),
  /** Run every config of every session again, reusing no earlier study's run of it (AL-245). */
  force: z.boolean().default(false),
  /** Its grading and judging criteria, edited; left out, the mining service's defaults. */
  rubrics: rubricsSchema.optional(),
})

const optionsSchema = z.object({ since: instant.optional(), until: instant.optional() })

/** Sessions to add (AL-286): chosen by hand, and how many more at random from the study's own range. */
const addSessionsSchema = z.object({
  chosen: chosenSchema,
  sessions: z.number().int().min(0).max(MAX_STUDY_RUNS).default(0),
  maxMessages: z.number().int().min(1).max(MAX_STUDY_MESSAGES).nullable().optional(),
})
/** Configs to add (AL-286): a rule, whose combinations are made as a new study's are. */
const addConfigsSchema = z.object({ rule: ruleSchema })

const dateOf = (value: string | null | undefined) => (value ? new Date(value) : null)

export function registerStudyRoutes(app: FastifyInstance, deps: StudyDeps): void {
  const viewer = policyViewerOf

  app.get('/api/studies/options', async (request, reply) => {
    const v = viewer(request)
    if (!canReadStudies(v)) return reply.code(403).send({ error: 'not permitted' })
    const query = parseOr400(optionsSchema, request.query, reply)
    if (!query) return
    const visible = sessionVisibilityOf(v) ?? undefined
    return reply.send(
      await studyOptions(deps.db, v.orgId, dateOf(query.since), dateOf(query.until), visible, deps.validator),
    )
  })

  app.post('/api/studies', async (request, reply) => {
    const v = viewer(request)
    if (!canReadStudies(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(createSchema, request.body, reply)
    if (!body) return
    if (body.force && !canEditConfig(v)) {
      return reply.code(403).send({ error: 'only owners and admins can disable run reuse' })
    }
    try {
      const study = await createStudy(deps.db, deps.validator, {
        orgId: v.orgId,
        label: body.label,
        rule: body.rule,
        base: body.base,
        baseline: body.baseline,
        sessions: body.sessions,
        maxMessages: body.maxMessages,
        chosen: body.chosen,
        since: dateOf(body.since),
        until: dateOf(body.until),
        settings: body.settings,
        rubrics: body.rubrics,
        effort: { baseline: body.effort.baseline ?? null, candidates: body.effort.candidates ?? null },
        force: body.force,
        createdBy: v.userId,
        visibleTo: sessionVisibilityOf(v) ?? undefined,
      })
      await deps.validator?.reconcile().catch((err: unknown) => {
        request.log.warn({ err }, 'gateway reconcile nudge after study create failed')
      })
      return reply.code(201).send({ study })
    } catch (error) {
      return refused(reply, error)
    }
  })

  app.get('/api/studies', async (request, reply) => {
    const v = viewer(request)
    if (!canReadStudies(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ studies: await listStudies(deps.db, v.orgId) })
  })

  app.get<{ Params: { id: string } }>('/api/studies/:id', async (request, reply) => {
    const v = viewer(request)
    if (!canReadStudies(v)) return reply.code(403).send({ error: 'not permitted' })
    const study = await readStudy(
      deps.db,
      v.orgId,
      request.params.id,
      sessionVisibilityOf(v) ?? undefined,
      deps.validator,
    )
    if (!study) return reply.code(404).send({ error: 'no such study' })
    return reply.send({ study })
  })

  app.post<{ Params: { id: string } }>('/api/studies/:id/cancel', async (request, reply) => {
    const v = viewer(request)
    const meta = await studyMeta(deps.db, v.orgId, request.params.id)
    if (!meta) return reply.code(404).send({ error: 'no such study, or it is already over' })
    if (!canManageStudy(v, meta)) return reply.code(403).send({ error: 'not permitted' })
    if (!(await cancelStudy(deps.db, v.orgId, request.params.id))) {
      return reply.code(404).send({ error: 'no such study, or it is already over' })
    }
    return reply.send({ cancelled: true })
  })

  /** A refusal's reply, or rethrows what isn't one. */
  function refused(reply: FastifyReply, error: unknown) {
    if (error instanceof ValidatorUnavailable) return reply.code(503).send({ error: error.message })
    if (!(error instanceof StudyRefused)) throw error
    return reply
      .code(error.status)
      .send(error.errors.length ? { error: error.message, errors: error.errors } : { error: error.message })
  }

  app.get<{ Params: { id: string } }>('/api/studies/:id/options', async (request, reply) => {
    const v = viewer(request)
    const meta = await studyMeta(deps.db, v.orgId, request.params.id)
    if (!meta) return reply.code(404).send({ error: 'no such study' })
    if (!canManageStudy(v, meta)) return reply.code(403).send({ error: 'not permitted' })
    const options = await studyAddOptions(
      deps.db,
      v.orgId,
      request.params.id,
      sessionVisibilityOf(v) ?? undefined,
      deps.validator,
    )
    if (!options) return reply.code(404).send({ error: 'no such study' })
    return reply.send(options)
  })

  app.post<{ Params: { id: string } }>('/api/studies/:id/sessions', async (request, reply) => {
    const v = viewer(request)
    const meta = await studyMeta(deps.db, v.orgId, request.params.id)
    if (!meta) return reply.code(404).send({ error: 'no such study' })
    if (!canManageStudy(v, meta)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(addSessionsSchema, request.body, reply)
    if (!body) return
    try {
      const study = await addStudySessions(deps.db, {
        orgId: v.orgId,
        id: request.params.id,
        chosen: body.chosen,
        sessions: body.sessions,
        maxMessages: body.maxMessages,
        visibleTo: sessionVisibilityOf(v) ?? undefined,
      })
      if (!study) return reply.code(404).send({ error: 'no such study' })
      return reply.send({ study })
    } catch (error) {
      return refused(reply, error)
    }
  })

  app.post<{ Params: { id: string } }>('/api/studies/:id/configs', async (request, reply) => {
    const v = viewer(request)
    const meta = await studyMeta(deps.db, v.orgId, request.params.id)
    if (!meta) return reply.code(404).send({ error: 'no such study' })
    if (!canManageStudy(v, meta)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(addConfigsSchema, request.body, reply)
    if (!body) return
    try {
      const study = await addStudyConfigs(deps.db, deps.validator, {
        orgId: v.orgId,
        id: request.params.id,
        rule: body.rule,
        createdBy: v.userId,
        visibleTo: sessionVisibilityOf(v) ?? undefined,
      })
      if (!study) return reply.code(404).send({ error: 'no such study' })
      return reply.send({ study })
    } catch (error) {
      return refused(reply, error)
    }
  })

  app.get<{ Params: { id: string }; Querystring: { study?: string } }>(
    '/api/study-runs/:id',
    async (request, reply) => {
      const v = viewer(request)
      if (!canReadStudies(v)) return reply.code(403).send({ error: 'not permitted' })
      const studyId =
        typeof request.query.study === 'string' && request.query.study.trim() ? request.query.study.trim() : null
      const run = await readStudyRun(deps.db, v.orgId, request.params.id, studyId, sessionVisibilityOf(v) ?? undefined)
      if (!run) return reply.code(404).send({ error: 'no such run' })
      return reply.send({ run })
    },
  )

  /** A blob the run's row names, read from the gateway; null once the reply is sent when it can't be. */
  async function runBlob(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, name: string) {
    const v = viewer(request)
    if (!canReadStudies(v)) {
      await reply.code(403).send({ error: 'not permitted' })
      return null
    }
    const digest = await studyRunBlobDigest(
      deps.db,
      v.orgId,
      request.params.id,
      name,
      sessionVisibilityOf(v) ?? undefined,
    )
    return readBlob(deps.blobs, request, reply, digest, 'no such blob for this run')
  }

  app.get<{ Params: { id: string }; Querystring: { name?: string } }>(
    '/api/study-runs/:id/blob',
    async (request, reply) => {
      const bytes = await runBlob(request, reply, String(request.query.name ?? ''))
      if (!bytes) return
      return reply.send(blobText(bytes))
    },
  )

  app.get<{ Params: { id: string } }>('/api/study-runs/:id/transcript', async (request, reply) => {
    const bytes = await runBlob(request, reply, 'transcript')
    if (!bytes) return
    return reply.send(transcriptOf(bytes))
  })

  app.get<{ Params: { id: string; session: string } }>(
    '/api/studies/:id/sessions/:session/reference',
    async (request, reply) => {
      const v = viewer(request)
      if (!canReadStudies(v)) return reply.code(403).send({ error: 'not permitted' })
      const { id, session } = request.params
      const reference = await readStudySessionReference(
        deps.db,
        v.orgId,
        id,
        session,
        sessionVisibilityOf(v) ?? undefined,
      )
      if (reference === undefined) return reply.code(404).send({ error: 'no such session in this study' })
      return reply.send({ reference })
    },
  )

  app.get<{ Params: { id: string; session: string; n: string } }>(
    '/api/studies/:id/sessions/:session/reference/patches/:n',
    async (request, reply) => {
      const v = viewer(request)
      if (!canReadStudies(v)) return reply.code(403).send({ error: 'not permitted' })
      const { id, session, n } = request.params
      const at = /^\d{1,4}$/.test(n) ? Number(n) : null
      const digest =
        at === null
          ? null
          : await studySessionPatchDigest(deps.db, v.orgId, id, session, at, sessionVisibilityOf(v) ?? undefined)
      const bytes = await readBlob(deps.blobs, request, reply, digest, 'no reference patch for this session')
      if (!bytes) return
      return reply.send(blobText(bytes))
    },
  )
}
