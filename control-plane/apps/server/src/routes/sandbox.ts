/**
 * Benchmarks → Sandbox: how the organization's sandboxes run, for
 * replaying studied sessions (docs/internal/session-analytics.md, E5 "Setup").
 *
 * - `GET /api/sandbox`: what can be picked (the deployment's providers, then
 *   Modal, and the models mining may ask), the image sandboxes start from when
 *   an organization names none, each provider's sandboxes at once when a save
 *   names no count (one on Docker), and the setup chosen, if any. Never Modal's
 *   secret or the Mining key, only whether one is stored.
 * - `PUT /api/sandbox`: choose, or change, the setup. Modal's secret is sealed
 *   under the organization; left out, the stored one is kept. Modal's registry
 *   secret is only the name of a Secret in the organization's own Modal
 *   workspace, for a base image of its own in a private registry; it is kept
 *   as given with such an image, and dropped with the deployment's, which is
 *   public. The mining model
 *   is one the published configuration serves on a credential of its own, and
 *   the first save mints a "Mining" key for whoever saves it (`sandbox.ts` in
 *   the store). Every save clears the mining service's last check, so it
 *   checks again.
 * - `DELETE /api/sandbox`: forget it, and revoke its Mining key.
 * - `GET /api/sandbox/recipe`: the organization's sandbox recipe (docs/internal/sandbox-images.md, AL-283): the version
 *   sessions use, the latest, the history, and what the recipe agent is doing. `POST /api/sandbox/recipe`: save
 *   an edit of the Dockerfile and scripts, a new version queued to build. `POST /api/sandbox/recipe/again`: ask
 *   the agent to write it again (`recipe.ts` in the store).
 *
 * Any signed-in member (`canReadConfig`) may read `GET /api/sandbox` and
 * `GET /api/sandbox/recipe` (which never expose secrets) so `Benchmarks` can
 * display sandbox readiness. Saving or deleting sandbox setup or editing
 * recipes requires `canEditConfig` (owners and admins only), and every query
 * is scoped to the viewer's own organization.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { MasterKey, Validator } from '@tuneloop/cp-config'
import {
  DEFAULT_MAX_SANDBOXES,
  RecipeRefused,
  SANDBOX_PROVIDERS,
  SandboxRefused,
  askSandboxRecipeAgain,
  sandboxRecipe,
  saveSandboxRecipe,
  canEditConfig,
  canReadConfig,
  deleteSandboxSetup,
  miningModels,
  offeredSandboxProviders,
  sandboxSetup,
  saveSandboxSetup,
  type DB,
  type DeploymentSandboxProvider,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface SandboxDeps {
  db: DB
  configKey: MasterKey | null
  validator?: Pick<Validator, 'reconcile'> | null
  /** What this deployment offers, from `SANDBOX_PROVIDERS`. Modal is offered on top. */
  sandboxProviders: readonly DeploymentSandboxProvider[]
  /** The image sandboxes start from when an organization names none (`SANDBOX_BASE_IMAGE`). */
  defaultBaseImage: string
}

/** An empty field is a field left out: the form sends what was typed. */
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === '' || value === null ? undefined : value), schema.optional())

/**
 * An OCI image reference, loosely: a registry, path, tag and digest are made
 * of these characters, and nothing else is. It may end up on a command line,
 * so the check is on the alphabet rather than on the grammar.
 */
const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/
const IMAGE_HINT = 'an image reference, such as ghcr.io/acme/base:1.2'
/** A Modal object name, by the SDK's own rule (`is_valid_object_name`). */
const MODAL_NAME = /^[A-Za-z0-9._-]+$/
const MODAL_NAME_HINT = 'a Modal Secret name: letters, digits, dashes, periods and underscores, up to 64'
const WHOLE = 'a whole number from 1 to 100'
const MODEL_HINT = 'a gateway model id, such as bedrock/claude-opus-5-5'

function saveSchema(offered: readonly string[]) {
  return z.object({
    provider: z
      .enum(SANDBOX_PROVIDERS, { errorMap: () => ({ message: `one of ${SANDBOX_PROVIDERS.join(', ')}` }) })
      .refine(
        (p) => offered.includes(p),
        (p) => ({
          message: `this deployment does not offer ${p} sandboxes; it offers ${offered.join(', ')}`,
        }),
      ),
    modalTokenId: optional(z.string().trim().min(1).max(128).regex(/^\S+$/, 'a Modal token id, such as ak-…')),
    modalTokenSecret: optional(z.string().trim().min(1).max(256).regex(/^\S+$/, 'a Modal token secret, such as as-…')),
    modalRegistrySecret: optional(z.string().trim().min(1).max(64, MODAL_NAME_HINT).regex(MODAL_NAME, MODAL_NAME_HINT)),
    baseImage: optional(z.string().trim().min(1).max(512, IMAGE_HINT).regex(IMAGE_REFERENCE, IMAGE_HINT)),
    // Left out: the provider's own (`DEFAULT_MAX_SANDBOXES`).
    maxSandboxes: z.number({ invalid_type_error: WHOLE }).int(WHOLE).min(1, WHOLE).max(100, WHOLE).optional(),
    miningModel: z
      .string({ required_error: 'choose the model mining asks' })
      .trim()
      .min(1, 'choose the model mining asks')
      .max(256, MODEL_HINT)
      .regex(/^\S+$/, MODEL_HINT),
    judges: z.array(z.string().trim().min(1).max(256, MODEL_HINT).regex(/^\S+$/, MODEL_HINT)).max(10).default([]),
  })
}

export function registerSandboxRoutes(app: FastifyInstance, deps: SandboxDeps): void {
  const offered = offeredSandboxProviders(deps.sandboxProviders)
  const schema = saveSchema(offered)

  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.get('/api/sandbox', async (request, reply) => {
    const v = viewer(request)
    if (!canReadConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({
      offered,
      defaultBaseImage: deps.defaultBaseImage,
      defaultMaxSandboxes: DEFAULT_MAX_SANDBOXES,
      setup: await sandboxSetup(deps.db, v.orgId),
      miningModels: await miningModels(deps.db, v.orgId),
    })
  })

  app.put('/api/sandbox', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(schema, request.body, reply)
    if (!body) return
    const modal = body.provider === 'modal'
    if (!deps.configKey) {
      return reply
        .code(503)
        .send({ error: 'TUNELOOP_CONFIG_KEY is not set, so the Mining key and the Modal token cannot be kept' })
    }
    try {
      const setup = await saveSandboxSetup(deps.db, deps.configKey, v.orgId, {
        provider: body.provider,
        modalTokenId: modal ? (body.modalTokenId ?? null) : null,
        modalTokenSecret: modal ? (body.modalTokenSecret ?? null) : null,
        modalRegistrySecret: modal ? (body.modalRegistrySecret ?? null) : null,
        baseImage: body.baseImage ?? null,
        maxSandboxes: body.maxSandboxes ?? DEFAULT_MAX_SANDBOXES[body.provider],
        miningModel: body.miningModel,
        judges: body.judges,
        updatedBy: v.userId,
      })
      await deps.validator?.reconcile().catch((err: unknown) => {
        request.log.warn({ err }, 'gateway reconcile nudge after sandbox save failed')
      })
      return reply.send({
        offered,
        defaultBaseImage: deps.defaultBaseImage,
        defaultMaxSandboxes: DEFAULT_MAX_SANDBOXES,
        setup,
        miningModels: await miningModels(deps.db, v.orgId),
      })
    } catch (error) {
      if (!(error instanceof SandboxRefused)) throw error
      return reply.code(400).send({ error: error.message, fields: [{ path: error.field, message: error.message }] })
    }
  })

  app.delete('/api/sandbox', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const deleted = await deleteSandboxSetup(deps.db, v.orgId)
    if (deleted) {
      await deps.validator?.reconcile().catch((err: unknown) => {
        request.log.warn({ err }, 'gateway reconcile nudge after sandbox delete failed')
      })
    }
    return reply.send({ deleted })
  })

  const repoSchema = z.object({ repo: z.string({ required_error: 'the repo' }).min(1, 'the repo') })
  const recipeSchema = repoSchema.extend({
    dockerfile: z.string({ required_error: 'the Dockerfile' }).min(1, 'the Dockerfile'),
    install: z.string().default(''),
  })

  app.get('/api/sandbox/recipe', async (request, reply) => {
    const v = viewer(request)
    if (!canReadConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send(await sandboxRecipe(deps.db, v.orgId, deps.defaultBaseImage))
  })

  app.post('/api/sandbox/recipe', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(recipeSchema, request.body, reply)
    if (!body) return
    try {
      return reply.send(
        await saveSandboxRecipe(deps.db, v.orgId, { ...body, savedBy: v.userId }, deps.defaultBaseImage),
      )
    } catch (error) {
      if (!(error instanceof RecipeRefused)) throw error
      return reply.code(error.status).send({ error: error.message })
    }
  })

  app.post('/api/sandbox/recipe/again', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const body = parseOr400(repoSchema, request.body, reply)
    if (!body) return
    try {
      return reply.send(await askSandboxRecipeAgain(deps.db, v.orgId, body.repo, deps.defaultBaseImage))
    } catch (error) {
      if (!(error instanceof RecipeRefused)) throw error
      return reply.code(error.status).send({ error: error.message })
    }
  })
}
