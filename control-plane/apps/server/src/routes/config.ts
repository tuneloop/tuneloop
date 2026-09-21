/**
 * The configuration editing surface, and publishing.
 *
 * Two things shape every route here.
 *
 * **The gateway is the authority on what is valid.** Nothing in this file
 * decides whether a configuration is acceptable. zod checks shape so a form can
 * mark a field, and then the compiled document goes to the gateway's validator,
 * which runs the same functions the gateway will load with. A rule implemented
 * here as well would be a second definition of "valid", and the failure would
 * be a snapshot this side accepted and the gateway then refused, thirty seconds
 * later, in a log nobody is reading.
 *
 * **Reads degrade, writes do not.** The vocabulary -- the closed label sets the
 * zod schemas are built from -- comes from the gateway too. With the gateway
 * unreachable, this surface still *shows* a configuration and refuses to change
 * or publish one, with a 503 that names the reason. Falling back to a built-in
 * copy of the vocabulary would mean editing against a list that may no longer
 * match the validator's, which is the drift the endpoint exists to close.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  compile,
  modelSchema,
  providerSchema,
  publishSchema,
  routingSchema,
  ruleSchema,
  tierSchema,
  ValidatorUnavailable,
  type Validator,
  type Vocabulary,
} from '@tuneloop/cp-config'
import {
  canEditConfig,
  createModel,
  createProvider,
  createRule,
  createTier,
  deleteModel,
  deleteProvider,
  deleteRule,
  deleteTier,
  disableRouting,
  enableRouting,
  findOrg,
  listVersions,
  publishSnapshot,
  readConfigRows,
  readTemplate,
  rollbackTo,
  rulesNamingTier,
  updateModel,
  updateProvider,
  updateRouting,
  updateRule,
  updateTier,
  type PgHandle,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface ConfigDeps {
  db: PgHandle
  /** Null when no gateway URL is configured -- see the module note. */
  validator: Validator | null
}

/**
 * The vocabulary, cached in memory.
 *
 * It changes when the gateway is redeployed and not otherwise, so a short TTL
 * costs one request a minute and removes the gateway from the hot path of every
 * form submission. Cached on success only: a failure must not pin "the gateway
 * is down" for a minute after it comes back.
 */
const VOCABULARY_TTL_MS = 60_000

function vocabularyCache(validator: Validator | null) {
  let cached: { at: number; value: Vocabulary } | null = null
  return async function get(): Promise<Vocabulary> {
    if (!validator) {
      throw new ValidatorUnavailable(
        'configuration editing needs the gateway: set TUNELOOP_GATEWAY_URL and TUNELOOP_CONFIG_KEY',
      )
    }
    if (cached && Date.now() - cached.at < VOCABULARY_TTL_MS) return cached.value
    const value = await validator.vocabulary()
    cached = { at: Date.now(), value }
    return value
  }
}

export function registerConfigRoutes(app: FastifyInstance, deps: ConfigDeps): void {
  const vocabulary = vocabularyCache(deps.validator)

  /**
   * The validator, or the same refusal a down one produces.
   *
   * Without this a control plane with no gateway configured reaches
   * `deps.validator!` and throws a `TypeError`, which the error handler masks
   * as a 500 -- turning "nobody set TUNELOOP_GATEWAY_URL" into "something broke
   * here". Found by the test that asserts the 503.
   */
  function requireValidator(): Validator {
    if (!deps.validator) {
      throw new ValidatorUnavailable(
        'configuration editing needs the gateway: set TUNELOOP_GATEWAY_URL and TUNELOOP_CONFIG_KEY',
      )
    }
    return deps.validator
  }

  /** Gate: may this viewer change configuration? A member may read it all. */
  function requireEdit(request: FastifyRequest, reply: FastifyReply): boolean {
    const viewer = viewerOf(request)
    if (!canEditConfig({ userId: viewer.id, orgId: viewer.orgId, role: viewer.role })) {
      reply.code(403).send({ error: 'only an admin or owner can change configuration' })
      return false
    }
    return true
  }

  /**
   * Run `work`, turning an unreachable validator into a 503.
   *
   * The distinction this preserves is the one that matters: "the validator said
   * no" is a 422 the user fixes by editing, and "the validator is unreachable"
   * is a 503 an operator fixes. Collapsing them would have somebody edit a
   * configuration that was never wrong.
   */
  async function withValidator<T>(reply: FastifyReply, work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await work()
    } catch (err) {
      if (err instanceof ValidatorUnavailable) {
        reply.code(503).send({ error: err.message })
        return undefined
      }
      throw err
    }
  }

  // ---- reading -------------------------------------------------------

  /** Every closed set the forms may offer, straight from the validator. */
  app.get('/api/config/vocabulary', async (request, reply) => {
    return withValidator(reply, async () => vocabulary())
  })

  /**
   * The whole draft: rows as edited, plus the document they compile to.
   *
   * The compiled preview is served beside the rows deliberately. It is what
   * will be published, it is what a person compares against the version history,
   * and building it here means the UI never has a second opinion about what the
   * rows mean.
   */
  app.get('/api/config/draft', async (request) => {
    const viewer = viewerOf(request)
    const [rows, org, versions, template] = await Promise.all([
      readConfigRows(deps.db, viewer.orgId),
      findOrg(deps.db, viewer.orgId),
      listVersions(deps.db, viewer.orgId, 20),
      readTemplate(deps.db),
    ])
    return {
      rows,
      compiled: compile(rows),
      routingSource: org?.routingSource ?? 'template',
      activeConfigVersion: org?.activeConfigVersion ?? null,
      templateVersion: template?.version ?? null,
      versions,
    }
  })

  app.get('/api/config/versions', async (request) => {
    const viewer = viewerOf(request)
    return { versions: await listVersions(deps.db, viewer.orgId, 100) }
  })

  // ---- providers and models -------------------------------------------

  app.post('/api/providers', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(providerSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const id = await createProvider(deps.db, viewer.orgId, body)
    return reply.code(201).send({ id })
  })

  app.post('/api/providers/:id', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(providerSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    if (!(await updateProvider(deps.db, viewer.orgId, id, body))) {
      return reply.code(404).send({ error: 'no such provider' })
    }
    return reply.send({ ok: true })
  })

  app.post('/api/providers/:id/delete', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    if (!(await deleteProvider(deps.db, viewer.orgId, id))) {
      return reply.code(404).send({ error: 'no such provider' })
    }
    return reply.send({ ok: true })
  })

  app.post('/api/providers/:id/models', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(modelSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    const modelId = await createModel(deps.db, viewer.orgId, id, body)
    if (!modelId) return reply.code(404).send({ error: 'no such provider' })
    return reply.code(201).send({ id: modelId })
  })

  app.post('/api/models/:id', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(modelSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    if (!(await updateModel(deps.db, viewer.orgId, id, body))) {
      return reply.code(404).send({ error: 'no such model' })
    }
    return reply.send({ ok: true })
  })

  app.post('/api/models/:id/delete', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    if (!(await deleteModel(deps.db, viewer.orgId, id))) {
      return reply.code(404).send({ error: 'no such model' })
    }
    return reply.send({ ok: true })
  })

  // ---- routing ---------------------------------------------------------

  /** Seed this organization's ladder from the platform template. */
  app.post('/api/routing/enable', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const created = await enableRouting(deps.db, viewer.orgId)
    return reply.code(created ? 201 : 200).send({ created })
  })

  app.post('/api/routing/disable', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    await disableRouting(deps.db, viewer.orgId)
    return reply.send({ ok: true })
  })

  app.post('/api/routing', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(routingSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    if (!(await updateRouting(deps.db, viewer.orgId, body))) {
      return reply.code(404).send({ error: 'routing is not enabled for this organization' })
    }
    return reply.send({ ok: true })
  })

  app.post('/api/tiers', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(tierSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    return reply.code(201).send({ id: await createTier(deps.db, viewer.orgId, body) })
  })

  app.post('/api/tiers/:id', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(tierSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    if (!(await updateTier(deps.db, viewer.orgId, id, body))) {
      return reply.code(404).send({ error: 'no such tier' })
    }
    return reply.send({ ok: true })
  })

  /**
   * Deleting a tier that rules route to is refused, with a count.
   *
   * The foreign key is `on delete restrict`, so the database would refuse it
   * anyway -- as a constraint violation, which the error handler turns into a
   * 500. Asking first turns it into a sentence the UI can render.
   */
  app.post('/api/tiers/:id/delete', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    const naming = await rulesNamingTier(deps.db, viewer.orgId, id)
    if (naming > 0) {
      return reply.code(409).send({
        error: `${naming} rule${naming === 1 ? '' : 's'} route to this tier; change or remove them first`,
      })
    }
    if (!(await deleteTier(deps.db, viewer.orgId, id))) {
      return reply.code(404).send({ error: 'no such tier' })
    }
    return reply.send({ ok: true })
  })

  app.post('/api/rules', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(ruleSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    return reply.code(201).send({ id: await createRule(deps.db, viewer.orgId, body) })
  })

  app.post('/api/rules/:id', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(ruleSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    if (!(await updateRule(deps.db, viewer.orgId, id, body))) {
      return reply.code(404).send({ error: 'no such rule' })
    }
    return reply.send({ ok: true })
  })

  app.post('/api/rules/:id/delete', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    if (!(await deleteRule(deps.db, viewer.orgId, id))) {
      return reply.code(404).send({ error: 'no such rule' })
    }
    return reply.send({ ok: true })
  })

  // ---- validating and publishing ---------------------------------------

  /**
   * A dry run: compile the draft and ask the validator, changing nothing.
   *
   * Readable by any role. A member who cannot see that the tier ladder is
   * broken cannot tell anyone it is.
   */
  app.post('/api/config/validate', async (request, reply) => {
    const viewer = viewerOf(request)
    const rows = await readConfigRows(deps.db, viewer.orgId)
    const compiled = compile(rows)
    const report = await withValidator(reply, () => requireValidator().validate(compiled))
    if (!report) return
    return reply.send({ ...report, compiled })
  })

  /**
   * Publish: compile, validate, write an immutable version, move the pointer.
   *
   * The order is `docs/control-plane.md`'s, and the step that must not move is
   * the third: **nothing is written until the validator has accepted it.** A
   * version row that the gateway cannot load is not merely useless -- it is a
   * rollback target somebody will reach for.
   */
  app.post('/api/config/publish', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(publishSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)

    const rows = await readConfigRows(deps.db, viewer.orgId)
    const compiled = compile(rows)
    const report = await withValidator(reply, () => requireValidator().validate(compiled))
    if (!report) return
    if (!report.ok) {
      // 422, not 400: the request was well formed and the *document* is not.
      return reply.code(422).send({ error: 'this configuration was refused', errors: report.errors })
    }

    const version = await publishSnapshot(deps.db, {
      orgId: viewer.orgId,
      compiled,
      publishedBy: viewer.id,
      label: body.label,
    })
    return reply.code(201).send({ version })
  })

  /**
   * Roll back to a version already published. One UPDATE, which is what the
   * immutable-version design was chosen for.
   *
   * Not re-validated. The snapshot was validated when it was published and is
   * immutable, so the only thing that could have changed is the gateway's own
   * rules -- and in that case refusing here would leave an organization with no
   * reachable good version at all, which is worse than letting it return to one
   * that was serving an hour ago.
   */
  app.post('/api/config/rollback', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const version = Number((request.body as { version?: unknown })?.version)
    if (!Number.isInteger(version) || version < 1) {
      return reply.code(400).send({ error: 'a version number is required' })
    }
    if (!(await rollbackTo(deps.db, viewer.orgId, version))) {
      return reply.code(404).send({ error: 'this organization never published that version' })
    }
    return reply.send({ ok: true })
  })
}
