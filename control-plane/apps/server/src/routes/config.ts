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
 *
 * **The vocabulary covers closed platform sets, and signals are not one.** An
 * organization's signals and their values are its own rows (`docs/internal/signals.md`
 * §11), so a rule's patterns are checked here for shape only, and the signal
 * routes need no vocabulary at all. Whether a pattern covers a declared value
 * is the validator's question at publish, asked against the document's own
 * `signals:`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  aliasingSchema,
  compile,
  ConversionRefused,
  credentialLegs,
  credentialKeyVersion,
  credentialSchema,
  CustomProviderRefused,
  customListSchema,
  EMPTY_ROWS,
  listModels,
  openCredential,
  expectedKindFor,
  importSchema,
  ImportRefused,
  kindFitsTransport,
  planImport,
  providerSchema,
  providerTypeOf,
  publicRows,
  publishSchema,
  redactCompiled,
  reorderSchema,
  routingSchema,
  ruleSchema,
  signalSchema,
  classifierSchema,
  classifierPromptSchema,
  sealChecked,
  SealError,
  SourceParseError,
  ValidatorUnavailable,
  type ImportPlan,
  type MasterKey,
  type ValidationError,
  type ValidationReport,
  type Validator,
  type Vocabulary,
  unpublishedSections,
} from '@tuneloop/cp-config'
import {
  canEditConfig,
  clearCredential,
  CredentialKindConflict,
  createProvider,
  createRule,
  deleteProvider,
  deleteRule,
  disableRouting,
  enableRouting,
  findOrg,
  findProvider,
  listVersions,
  markForked,
  publishSnapshot,
  readConfigRows,
  readTemplate,
  readVersionSource,
  reorderProviders,
  reorderRules,
  replaceAliases,
  replaceClassifier,
  replaceProviders,
  replaceRouting,
  replaceSignals,
  rollbackTo,
  createSignal,
  seedDefaultSignals,
  updateSignal,
  deleteSignal,
  updateClassifier,
  updateClassifierPrompt,
  SignalInUse,
  setBareAliasFallback,
  setCredential,
  updateProvider,
  updateRouting,
  updateRule,
  type ProviderImportOutcome,
  type PgHandle,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

/**
 * How the import transaction gets undone.
 *
 * `db.tx` commits unless the callback throws, and there is no "abort without
 * failing" -- so both the refusal and the dry run leave by throwing this, and
 * it is caught immediately outside the transaction. Carrying the status makes
 * the two distinguishable without a second flag: 422 is a document the
 * validator refused, 200 is a preview that was never meant to stick.
 */
class ImportRolledBack extends Error {
  constructor(
    readonly status: 200,
    readonly payload: Record<string, unknown>,
  ) {
    super('the import transaction was rolled back deliberately')
    this.name = 'ImportRolledBack'
  }
}

/**
 * Providers the import left with no credential.
 *
 * A warning rather than a refusal: a draft may be incomplete, and a typed
 * provider published without one is an account switched off, whose models
 * answer 403 naming the fix. Types that forward the caller's own credential
 * are not listed, because for them having none is the ordinary setup.
 */
function credentialWarnings(outcome: ProviderImportOutcome | null): string[] {
  if (!outcome || outcome.credentialsMissing.length === 0) return []
  return [
    `No credential is set on ${outcome.credentialsMissing.join(', ')}. ` +
      'A document cannot carry one; set each on its provider card before publishing.',
  ]
}

/**
 * A Postgres constraint violation, as a sentence about the document.
 *
 * Every one of these is the document repeating itself or naming a signal it
 * does not define, and the validator says so in better words -- but the constraint
 * fires first, inside the transaction, and the app's error handler would
 * otherwise turn it into "internal error". That is the one answer somebody
 * holding a page of YAML cannot act on.
 *
 * Deliberately a map of *constraint names*, not a reimplementation of the
 * rules: what is being translated here is the database's refusal, which is the
 * only thing this function knows about.
 */
function constraintRefusal(error: unknown): string | null {
  const pg = error as { code?: string; constraint?: string }
  if (pg?.code !== '23505' && pg?.code !== '23503') return null
  switch (pg.constraint) {
    case 'org_providers_org_id_provider_key_key':
      return 'two providers in this document share an `id`; each must be unique.'
    case 'org_provider_models_provider_id_model_id_key':
      return 'a provider in this document lists the same model twice.'
    case 'org_rule_models_rule_id_model_key':
      return 'a rule in this document lists the same model twice.'
    case 'org_default_models_org_id_model_key':
      return '`default` in this document lists the same model twice.'
    case 'org_signals_org_id_name_key':
      return 'two signals in this document share a `name`; each must be unique.'
    case 'org_signal_values_signal_id_value_key':
      return 'a signal in this document lists the same value twice.'
    case 'org_rule_matches_org_id_signal_name_fkey':
      return 'a rule matches on a signal this document does not define.'
    default:
      return pg.code === '23505'
        ? 'this document names the same thing twice.'
        : 'this document refers to something it does not define.'
  }
}

export interface ConfigDeps {
  db: PgHandle
  /** Null when no gateway URL is configured -- see the module note. */
  validator: Validator | null
  /**
   * The master key credentials are sealed under. Null leaves every other route
   * here working and refuses the two that touch credential material, which is
   * the same degradation as an unreachable validator and for the same reason:
   * an operator fixes it, and guessing would be worse than saying so.
   */
  configKey: MasterKey | null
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

  /**
   * The expanded snapshot from an accepting report.
   *
   * **This, not `compile(rows)`, is what gets stored.** The rows compile to
   * the authored document -- providers by type, models by catalog id -- and
   * the gateway's compiler expands it: every type into the full provider it
   * fixes, every model into its upstream id, wire and capabilities, and the
   * alias table. The gateway loads snapshots without reading the catalog, so a
   * snapshot that was not expanded would name types nothing on the request
   * path understands.
   *
   * A validator that accepted and sent nothing back is one older than this
   * control plane, which is a deployment to fix rather than a document to
   * store.
   */
  function snapshotOf(report: ValidationReport): Record<string, unknown> {
    if (!report.compiled) {
      throw new ValidatorUnavailable(
        'the gateway accepted the configuration but returned no compiled snapshot; it is older than this control plane',
      )
    }
    return report.compiled
  }

  /**
   * The master key, or a 503 naming what is missing.
   *
   * Separate from `requireValidator` because the two are different outages
   * with different fixes, and a route that collapsed them would send an
   * operator to restart a gateway that is fine.
   */
  function requireConfigKey(reply: FastifyReply): MasterKey | null {
    if (!deps.configKey) {
      reply.code(503).send({
        error: 'credentials need the master key: set TUNELOOP_CONFIG_KEY',
      })
      return null
    }
    return deps.configKey
  }

  /**
   * Whether the material this organization is about to publish opens under the
   * key this deployment holds.
   *
   * **This is the check the validator structurally cannot do**, and it closes
   * the gap `docs/internal/control-plane.md` names.
   * `/internal/config/validate` substitutes a placeholder for every sealed blob
   * (`config::structural_opener`), which is what makes it stateless -- whether a
   * blob decrypts is a property of a *key*, not of a document. The control plane
   * holds both the key and the organization id, so it is the side that can
   * answer, and answering here turns "the org went Broken thirty seconds after
   * publishing" into a refusal on the screen where the credential was typed.
   *
   * One refusal per provider rather than one per leg: an AWS triple sealed
   * under a key that has since rotated produces three identical sentences, and
   * the action is the same for all of them.
   */
  function credentialRefusals(
    key: MasterKey,
    orgId: string,
    rows: Awaited<ReturnType<typeof readConfigRows>>,
  ): ValidationError[] {
    const refused = new Map<string, ValidationError>()
    for (const { provider, leg, sealed } of credentialLegs(rows)) {
      if (refused.has(provider)) continue
      try {
        key.open(sealed, orgId)
      } catch (err) {
        const why = err instanceof SealError ? err.message : 'it could not be opened'
        refused.set(provider, {
          // The control plane's own refusal, not one of the validator's tagged
          // kinds -- named distinctly so the UI does not have to guess which
          // side produced it, and rendered by the same list.
          kind: 'CredentialWillNotOpen',
          provider,
          leg,
          message:
            `provider \`${provider}\`: the sealed ${leg} will not open under this ` +
            `deployment's $TUNELOOP_CONFIG_KEY (${why}). Set the credential again.`,
        })
      }
    }
    return [...refused.values()]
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
   *
   * `unpublished` names the sections publishing would change, against the rows
   * the running version was published from. With nothing running, or a version
   * whose rows were not kept, the baseline is an organization that has written
   * nothing -- so every section with anything in it counts, which is the most
   * anybody can say, and the next publish makes it exact.
   */
  app.get('/api/config/draft', async (request) => {
    const viewer = viewerOf(request)
    const [rows, org, versions, template] = await Promise.all([
      readConfigRows(deps.db, viewer.orgId),
      findOrg(deps.db, viewer.orgId),
      listVersions(deps.db, viewer.orgId, 20),
      readTemplate(deps.db),
    ])
    const running = org?.activeConfigVersion
      ? await readVersionSource(deps.db, viewer.orgId, org.activeConfigVersion)
      : null
    return {
      // **Redacted, both halves.** The rows carry the sealed credential because
      // the compiler needs it; the compiled preview carries it one level
      // further in. Neither leaves this process -- see `public.ts`.
      rows: publicRows(rows),
      compiled: redactCompiled(compile(rows)),
      routingSource: org?.routingSource ?? 'template',
      activeConfigVersion: org?.activeConfigVersion ?? null,
      templateVersion: template?.version ?? null,
      versions,
      unpublished: unpublishedSections(rows, running?.rows ?? EMPTY_ROWS),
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

  /**
   * Changing a provider: its name, type, region or enabled models.
   *
   * A type change onto another transport is refused while a credential of the
   * wrong kind is set,
   * on the same principle as deleting a signal that rules read: the database
   * would not stop it, the validator would refuse the *publish* a week later,
   * and the person who made the change is here now. The credential is never
   * cleared automatically -- discarding material somebody pasted is not a
   * repair, and there is a button for it.
   */
  app.post('/api/providers/:id', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(providerSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }

    const existing = await findProvider(deps.db, viewer.orgId, id)
    if (!existing) return reply.code(404).send({ error: 'no such provider' })
    // A custom provider is no catalog type, and is reached over HTTP.
    const transport = providerTypeOf(vocab, body.providerType)?.transport ?? 'http'
    if (existing.credentialKind && !kindFitsTransport(existing.credentialKind, transport)) {
      return reply.code(409).send({
        error:
          `this provider holds a \`${existing.credentialKind}\` credential and a ` +
          `${body.providerType} provider expects ${expectedKindFor(transport)}; ` +
          'clear the credential first',
      })
    }

    if (!(await updateProvider(deps.db, viewer.orgId, id, body))) {
      return reply.code(404).send({ error: 'no such provider' })
    }
    return reply.send({ ok: true })
  })

  /**
   * A custom gateway's model list, for the provider form's pick list
   * (docs/internal/custom-providers.md, "Listing models").
   *
   * Read through the gateway, which holds the address to the rule a request
   * is held to. The key is the one typed into the form, or for a provider
   * already saved the one it holds, opened here for this one call and sent no
   * further than the gateway. Nothing is stored.
   */
  app.post('/api/providers/custom/models', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(customListSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)

    let apiKey = body.apiKey || null
    if (!apiKey && body.providerId) {
      const rows = await readConfigRows(deps.db, viewer.orgId)
      const held = rows.providers.find((p) => p.id === body.providerId)
      if (!held) return reply.code(404).send({ error: 'no such provider' })
      if (held.credential) {
        const key = requireConfigKey(reply)
        if (!key) return
        const opened = openCredential(key, viewer.orgId, held.credential)
        apiKey = opened.kind === 'api_key' ? opened.key : null
      }
    }

    const headers = body.headers
    try {
      const validator = requireValidator()
      const listing = await listModels(body.preset, (path) =>
        validator.fetchCustom({ baseUrl: body.baseUrl, path, authHeader: body.authHeader, headers, apiKey }),
      )
      return reply.send(listing)
    } catch (err) {
      if (err instanceof CustomProviderRefused) return reply.code(422).send({ error: err.message })
      if (err instanceof ValidatorUnavailable) return reply.code(503).send({ error: err.message })
      throw err
    }
  })

  // ---- credentials -----------------------------------------------------

  /**
   * Seal a credential and store it. **Nothing reads one back.**
   *
   * The order is deliberate: find the provider (so another organization's id is
   * a 404 before anything is encrypted), parse against the *provider's*
   * transport, seal, and only then write. `sealChecked` opens what it just
   * sealed and refuses a credential that does not come back -- see `sealed.ts`
   * for what that catches and what it cannot.
   */
  app.post('/api/providers/:id/credential', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const key = requireConfigKey(reply)
    if (!key) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }

    const provider = await findProvider(deps.db, viewer.orgId, id)
    if (!provider) return reply.code(404).send({ error: 'no such provider' })

    const transport = providerTypeOf(vocab, provider.providerType)?.transport ?? 'http'
    const body = parseOr400(credentialSchema(vocab, transport), request.body, reply)
    if (!body) return

    // Sealed under the organization id, which is the AAD: a blob lifted into
    // another organization's row does not open. That is the whole of what the
    // crypto contributes to isolation.
    const sealed = sealChecked(key, viewer.orgId, body)
    if (
      !(await setCredential(deps.db, viewer.orgId, id, {
        credential: sealed,
        keyVersion: credentialKeyVersion(sealed),
        setBy: viewer.id,
      }))
    ) {
      return reply.code(404).send({ error: 'no such provider' })
    }
    return reply.send({ credentialSet: true, credentialKind: sealed.kind })
  })

  /**
   * Clear it.
   *
   * Not the same as removing the provider: a typed provider with no credential
   * publishes as an account switched off, and its models answer 403 naming the
   * fix rather than going upstream unauthenticated.
   */
  app.post('/api/providers/:id/credential/delete', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }

    const provider = await findProvider(deps.db, viewer.orgId, id)
    if (!provider) return reply.code(404).send({ error: 'no such provider' })
    await clearCredential(deps.db, viewer.orgId, id)
    return reply.send({ credentialSet: false })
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

  app.post('/api/providers/reorder', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(reorderSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    if (!(await reorderProviders(deps.db, viewer.orgId, body.ids))) {
      return reply.code(400).send({ error: 'provider ids do not match this organization' })
    }
    return reply.send({ ok: true })
  })

  /**
   * `routing.bare_alias_fallback`: which further providers a bare name the
   * compiler generates may fall to after its owner. Its own route because it
   * is not routing's -- an organization that has not turned auto-routing on
   * still has bare names.
   */
  app.post('/api/config/aliasing', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(aliasingSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    await setBareAliasFallback(deps.db, viewer.orgId, body.bareAliasFallback)
    return reply.send({ ok: true })
  })

  // ---- routing ---------------------------------------------------------

  /** Seed this organization's routing from the platform template. */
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

  app.post('/api/rules', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(ruleSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const id = await signalWrite(reply, () => createRule(deps.db, viewer.orgId, body))
    if (id !== undefined) return reply.code(201).send({ id })
  })

  app.post('/api/rules/:id', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return
    const body = parseOr400(ruleSchema(vocab), request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    const found = await signalWrite(reply, () => updateRule(deps.db, viewer.orgId, id, body))
    if (found === undefined) return
    if (!found) return reply.code(404).send({ error: 'no such rule' })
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

  app.post('/api/rules/reorder', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(reorderSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    if (!(await reorderRules(deps.db, viewer.orgId, body.ids))) {
      return reply.code(400).send({ error: 'rule ids do not match this organization' })
    }
    return reply.send({ ok: true })
  })

  // ---- signals ---------------------------------------------------------

  /**
   * An edit that would break a rule is refused with a sentence naming the
   * rules, rather than as the constraint violation the database would raise.
   */
  async function signalWrite(reply: FastifyReply, write: () => Promise<unknown>) {
    try {
      return await write()
    } catch (error) {
      if (error instanceof SignalInUse) {
        reply.code(409).send({ error: error.message })
        return undefined
      }
      const refusal = constraintRefusal(error)
      if (refusal) {
        reply.code(409).send({ error: refusal })
        return undefined
      }
      throw error
    }
  }

  app.post('/api/signals', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(signalSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const id = await signalWrite(reply, () => createSignal(deps.db, viewer.orgId, body))
    if (id !== undefined) return reply.code(201).send({ id })
  })

  app.post('/api/signals/seed', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const { added } = await seedDefaultSignals(deps.db, viewer.orgId)
    return reply.code(added > 0 ? 201 : 200).send({ ok: true, added })
  })

  app.post('/api/signals/:id', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(signalSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    const found = await signalWrite(reply, () => updateSignal(deps.db, viewer.orgId, id, body))
    if (found === undefined) return
    if (!found) return reply.code(404).send({ error: 'no such signal' })
    return reply.send({ ok: true })
  })

  app.post('/api/signals/:id/delete', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const viewer = viewerOf(request)
    const { id } = request.params as { id: string }
    const found = await signalWrite(reply, () => deleteSignal(deps.db, viewer.orgId, id))
    if (found === undefined) return
    if (!found) return reply.code(404).send({ error: 'no such signal' })
    return reply.send({ ok: true })
  })

  /** Classifier settings, editable independently of auto-routing. */
  app.post('/api/classifier', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(classifierSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    await updateClassifier(deps.db, viewer.orgId, body)
    return reply.send({ ok: true })
  })

  /** The classifier's two templates. Null reverts one to the gateway default. */
  app.post('/api/routing/classifier-prompt', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(classifierPromptSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)
    await updateClassifierPrompt(deps.db, viewer.orgId, body)
    return reply.send({ ok: true })
  })

  // ---- validating and publishing ---------------------------------------

  /**
   * A dry run: compile the draft and ask the validator, changing nothing.
   *
   * Readable by any role. A member who cannot see that routing is broken
   * cannot tell anyone it is.
   */
  app.post('/api/config/validate', async (request, reply) => {
    const viewer = viewerOf(request)
    const rows = await readConfigRows(deps.db, viewer.orgId)
    const compiled = compile(rows)
    const report = await withValidator(reply, () => requireValidator().validate(compiled))
    if (!report) return
    // The credential sweep needs the key; without one this still answers what
    // the validator said, which is most of the question.
    const opening = deps.configKey ? credentialRefusals(deps.configKey, viewer.orgId, rows) : []
    return reply.send({
      ok: report.ok && opening.length === 0,
      errors: [...report.errors, ...opening],
      // The expanded snapshot when the validator accepted, since that is what
      // publishing would store; the authored document otherwise, which is all
      // there is. Redacted either way: this is a preview, and the *real*
      // document is what went to the validator a line above.
      compiled: redactCompiled(report.compiled ?? compiled),
      aliases: report.aliases ?? [],
      warnings: report.warnings ?? [],
    })
  })

  /**
   * Publish: compile, validate, write an immutable version, move the pointer.
   *
   * The order is `docs/internal/control-plane.md`'s, and the step that must not move is
   * the third: **nothing is written until the validator has accepted it.** A
   * version row that the gateway cannot load is not merely useless -- it is a
   * rollback target somebody will reach for.
   */
  app.post('/api/config/publish', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(publishSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)

    const key = requireConfigKey(reply)
    if (!key) return

    const [rows, org] = await Promise.all([readConfigRows(deps.db, viewer.orgId), findOrg(deps.db, viewer.orgId)])
    const compiled = compile(rows)
    const report = await withValidator(reply, () => requireValidator().validate(compiled))
    if (!report) return
    // Both refusals in one answer. The validator's are about the document and
    // this one is about the material, so a configuration wrong in both ways
    // should say so once rather than twice, a round trip apart.
    const errors = [...report.errors, ...credentialRefusals(key, viewer.orgId, rows)]
    if (errors.length > 0) {
      // 422, not 400: the request was well formed and the *document* is not.
      return reply.code(422).send({ error: 'this configuration was refused', errors })
    }

    const snapshot = await withValidator(reply, async () => snapshotOf(report))
    if (!snapshot) return
    const version = await publishSnapshot(deps.db, {
      orgId: viewer.orgId,
      compiled: snapshot,
      publishedBy: viewer.id,
      label: body.label,
      // The rows this snapshot was made from, which is what lets the draft be
      // compared against it and a rollback restore it.
      source: { rows, routingSource: org?.routingSource ?? 'template' },
    })
    await deps.validator?.reconcile().catch((err: unknown) => {
      request.log.warn({ err }, 'gateway reconcile nudge after publish failed')
    })
    return reply.code(201).send({ version, aliases: report.aliases ?? [], warnings: report.warnings ?? [] })
  })

  /**
   * Import a whole configuration document.
   *
   * The paste box. `docs/internal/control-plane.md` deleted `router.config.yaml` along
   * with the idea that a repository owns a deployment's configuration; it did
   * not delete the *format*, which is still what the gateway reads and what
   * `router publish --config` accepts. This is that format arriving through a
   * browser instead of a shell.
   *
   * Five stages, and each has its own kind of refusal:
   *
   * 1. **Parse**, on the gateway -- the one YAML parser in the system. A
   *    failure is a 400 carrying a line and column, because the caller has a
   *    textarea and a caret to put somewhere.
   * 2. **Convert**, on the gateway too, because it needs the catalog: a
   *    provider written before types existed is recognised as its type, its
   *    model ids mapped onto the catalog's, and the routing section renamed
   *    to match. A provider no type matches is a 422 naming the nearest.
   * 3. **Plan**, here -- does every field have a column? A failure is a 422
   *    naming the path, and the one that matters is an unknown key under a
   *    model, which serde would have absorbed in silence.
   * 4. **Write**, in a transaction, preserving every credential by
   *    `provider_key`.
   * 5. **Validate**, inside the same transaction, through the same validator
   *    publishing uses -- and **report** the verdict without refusing on it.
   *
   * That last one is the decision worth writing down, because refusing looks
   * obviously right and is wrong. **A draft is allowed to be invalid**; that is
   * what the draft is for, and every form on this surface already writes one --
   * a provider is created before its credential is set, a rule before the
   * models it names exist. Refusing an import on the validator's verdict would
   * make two ordinary things impossible: pasting a pre-R5 file, whose bedrock
   * provider has no credential until somebody sets one on a provider that does
   * not exist yet, and pasting `routing:` before `providers:`, where every list
   * names a model nothing serves for as long as it takes to paste the second
   * half. So the verdict rides along in the answer, Publish is still the gate,
   * and **nothing in front of a gateway changes either way** -- an import
   * writes rows, never a version.
   *
   * A section the document does not mention is left alone. Within a section
   * the document is the state, because that is the only way to say "this
   * provider is gone".
   *
   * **This does not publish.** The import lands in the editing rows, the same
   * place the forms write, and somebody still presses Publish -- so an import
   * shows up as unpublished changes against the version that is running, and
   * so there is exactly one path from rows to a snapshot.
   */
  app.post('/api/config/import', async (request, reply) => {
    if (!requireEdit(request, reply)) return
    const body = parseOr400(importSchema, request.body, reply)
    if (!body) return
    const viewer = viewerOf(request)

    const vocab = await withValidator(reply, vocabulary)
    if (!vocab) return

    let document: unknown
    try {
      // Wrapped in an object so that "the validator was unreachable and
      // `withValidator` already answered 503" stays distinguishable from a
      // document that legitimately parsed to nothing -- an empty paste is
      // `null`, which is a value.
      const parsed = await withValidator(reply, async () => ({
        document: await requireValidator().parseSource(body.source),
      }))
      if (!parsed) return
      document = parsed.document
    } catch (error) {
      if (error instanceof SourceParseError) {
        return reply.code(400).send({
          error: error.message,
          location: error.location,
          stage: 'parse',
        })
      }
      throw error
    }

    let notes: string[]
    try {
      const converted = await withValidator(reply, () => requireValidator().convert(document))
      if (!converted) return
      document = converted.document
      notes = converted.notes
    } catch (error) {
      if (error instanceof ConversionRefused) {
        return reply.code(422).send({ error: error.message, path: error.path, stage: 'convert' })
      }
      throw error
    }

    let plan: ImportPlan
    try {
      plan = planImport(document, vocab)
    } catch (error) {
      if (error instanceof ImportRefused) {
        return reply.code(422).send({ error: error.message, path: error.path, stage: 'plan' })
      }
      throw error
    }

    if (
      !plan.providers &&
      !plan.routing &&
      !plan.aliases &&
      !plan.bareAliasFallback &&
      !plan.classifier &&
      !plan.signals
    ) {
      return reply.code(400).send({
        error:
          'this document changes nothing: it carries none of `providers:`, `aliases:`, `signals:`, `classifier:` or `routing:`',
        stage: 'plan',
      })
    }
    if (plan.signals && !plan.routing) {
      const ruleInUse = await deps.db.get(`SELECT 1 FROM org_rule_matches WHERE org_id = $1 LIMIT 1`, [viewer.orgId])
      if (ruleInUse) {
        return reply.code(409).send({
          error:
            'auto-routing rules reference existing signals: include `routing:` in the imported document, or edit signals on the Signals page',
          stage: 'write',
        })
      }
    }
    const warnings = [...notes, ...plan.warnings]

    // Everything below is one transaction, and the two deliberate throws are
    // how it gets rolled back. `tx` has no "abort without failing", so a
    // refusal and a dry run both leave by throwing a sentinel that is caught
    // immediately outside.
    try {
      const outcome = await deps.db.tx(async (tx) => {
        const providers = plan.providers ? await replaceProviders(tx, viewer.orgId, plan.providers) : null
        if (plan.aliases) await replaceAliases(tx, viewer.orgId, plan.aliases)
        if (plan.bareAliasFallback) {
          await setBareAliasFallback(tx, viewer.orgId, plan.bareAliasFallback)
        }
        if (plan.routing) {
          await replaceRouting(tx, viewer.orgId, plan.routing)
          // An organization editing its ladder owns it, and stops tracking a
          // platform template it is no longer running.
          await markForked(tx, viewer.orgId)
        } else {
          if (plan.signals) await replaceSignals(tx, viewer.orgId, plan.signals)
          if (plan.classifier) await replaceClassifier(tx, viewer.orgId, plan.classifier)
        }

        // Read back rather than trusting the plan: this is the document the
        // gateway would be handed, credentials and all, produced by the same
        // compiler a publish uses.
        const rows = await readConfigRows(tx, viewer.orgId)
        const compiled = compile(rows)
        const validation = await requireValidator().validate(compiled)
        const preview = redactCompiled(validation.compiled ?? compiled)
        if (body.dryRun) {
          throw new ImportRolledBack(200, { dryRun: true, validation, compiled: preview })
        }
        return { providers, validation, compiled: preview }
      })

      return reply.send({
        ok: true,
        applied: {
          providers: plan.providers ? outcome.providers : null,
          aliases: plan.aliases ? plan.aliases.length : null,
          routing: plan.routing ? { rules: plan.routing.rules.length } : null,
        },
        // Reported, not enforced. See the note above: Publish is the gate, and
        // this is what makes "you still have to set a credential" visible now
        // rather than at the end of the next thing somebody does.
        validation: outcome.validation,
        warnings: [...warnings, ...credentialWarnings(outcome.providers)],
        compiled: outcome.compiled,
      })
    } catch (error) {
      if (error instanceof ImportRolledBack) {
        return reply.send({ ok: true, ...error.payload, warnings, applied: null })
      }
      if (error instanceof CredentialKindConflict) {
        return reply.code(409).send({ error: error.message, stage: 'write' })
      }
      // A unique or foreign-key violation here is the document repeating
      // itself or naming a signal it does not define. The validator says the
      // same thing in better words, but the constraint fires first -- and the
      // app's error handler would otherwise turn it into "internal error",
      // which is exactly what a person pasting YAML cannot act on.
      const constraint = constraintRefusal(error)
      if (constraint) return reply.code(422).send({ error: constraint, stage: 'write' })
      throw error
    }
  })

  /**
   * Roll back to a version already published: its rows become the draft again
   * and the organization is pointed at it, in one transaction. Whatever the
   * draft held unpublished is discarded -- so rolling back to the running
   * version is how the Publish bar's Discard works.
   *
   * A version whose rows were not kept is refused with a 409 rather than
   * pointed at alone: that would leave the draft one Publish from undoing it.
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
    const outcome = await rollbackTo(deps.db, viewer.orgId, version)
    if (outcome === 'missing') {
      return reply.code(404).send({ error: 'this organization never published that version' })
    }
    if (outcome === 'untracked') {
      return reply.code(409).send({
        error: `version ${version} was published before the control plane kept what it was made from, so it cannot be restored`,
      })
    }
    return reply.send({ ok: true })
  })
}
