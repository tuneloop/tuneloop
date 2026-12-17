/**
 * Routing drafts (docs/internal/draft-routing-configs.md): a routing block served
 * beside an organization's published configuration on its Mining key, for a
 * study to run sessions under. Rows live in the gateway's `routing_drafts`
 * (repo-root migrations/047_routing_drafts.sql). The gateway serves them, the
 * mining service reads them, and this module is the one writer.
 *
 * A draft has no providers, classifier or signals of its own: it is served
 * with the organization's active ones. So it is **validated as the published
 * snapshot with its block in place of the published one**, by the gateway,
 * before anything is written. What is stored is the block the validator
 * returned, with the rank prices compiling wrote. A refusal fails here, with
 * the validator's errors, rather than a session run later.
 *
 * Two things are fixed here, whatever the block says:
 *
 * - **It is served as `<model_id>-<id>`**, `model_id` being the published
 *   routing's, and the block carries that as its `model_id`. The gateway routes
 *   a draft by its own `model_id`, on its key alone, and refuses one that does
 *   not end in the draft's id.
 * - **`use_subscription_models_first` is off.** The Mining key belongs to an
 *   admin, and with the flag on, a list would climb to that admin's
 *   subscription models, so a run would measure something other than the
 *   draft. The gateway refuses a draft with it on.
 *
 * Rows are never changed but to retire them. A change is a new draft, as a
 * change to a published configuration is a new version.
 */
import { ValidatorUnavailable, type ValidationError, type Validator } from '@tuneloop/cp-config'
import type { DB } from './db'
import { newRoutingDraftId } from './ids'

export interface RoutingDraft {
  id: string
  /** The model id a request names to be routed by it, on its key. */
  servedAs: string
  /** The `api_keys` row it is served on: the Mining key when it was made. */
  keyId: string
  /** The compiled routing block, as the validator returned it. */
  routing: Record<string, unknown>
  label: string | null
  createdBy: string | null
  createdAt: string
  retiredAt: string | null
}

export interface RoutingDraftInput {
  orgId: string
  /**
   * The routing block to serve, as a routing section is written: rules, the
   * default list and the EV settings. Null copies the published one, which is
   * how a study freezes its baseline, so a publish mid-study can't move it.
   */
  routing: Record<string, unknown> | null
  label: string | null
  createdBy: string | null
}

/** Why a draft could not be made. */
export class RoutingDraftRefused extends Error {
  constructor(
    readonly reason: 'unpublished' | 'no_mining_key' | 'no_model_id' | 'invalid',
    message: string,
    /** The validator's, for `invalid`. */
    readonly errors: ValidationError[] = [],
  ) {
    super(message)
    this.name = 'RoutingDraftRefused'
  }
}

interface Row {
  id: string
  keyId: string
  routing: Record<string, unknown>
  label: string | null
  createdBy: string | null
  createdAt: Date
  retiredAt: Date | null
}

const COLUMNS = `id, key_id AS "keyId", routing, label, created_by AS "createdBy",
                 created_at AS "createdAt", retired_at AS "retiredAt"`

function shown(row: Row): RoutingDraft {
  return {
    id: row.id,
    servedAs: String(row.routing.model_id ?? ''),
    keyId: row.keyId,
    routing: row.routing,
    label: row.label,
    createdBy: row.createdBy,
    createdAt: new Date(row.createdAt).toISOString(),
    retiredAt: row.retiredAt ? new Date(row.retiredAt).toISOString() : null,
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * What every draft of an organization is made against, read once: its
 * published snapshot, the routing block in it, and the Mining key the draft is
 * served on. A study reads it once for all its drafts, so they are validated
 * against one snapshot.
 */
export interface DraftBase {
  orgId: string
  /** The active snapshot, as compiled. */
  compiled: Record<string, unknown>
  /** Its routing block; null when it does not route. */
  active: Record<string, unknown> | null
  keyId: string
}

/** A draft the validator accepted, not yet kept. */
export interface ValidatedDraft {
  id: string
  /** The compiled block, as the validator returned it. */
  routing: Record<string, unknown>
}

/**
 * The organization's published snapshot and Mining key. Throws
 * `RoutingDraftRefused` when nothing is published or there is no working
 * Mining key.
 */
export async function draftBase(db: DB, orgId: string): Promise<DraftBase> {
  const published = await db.get<{ compiled: Record<string, unknown> }>(
    `SELECT v.compiled FROM organizations o
       JOIN org_config_versions v ON v.org_id = o.id AND v.version = o.active_config_version
      WHERE o.id = $1`,
    [orgId],
  )
  if (!published) {
    throw new RoutingDraftRefused(
      'unpublished',
      'this organization has published no configuration, and a draft is served with its providers; publish first',
    )
  }
  // The key it is served on, and the only one: so it must work now.
  const key = await db.get<{ keyId: string }>(
    `SELECT s.mining_key_id AS "keyId" FROM org_sandbox s
       JOIN api_keys k ON k.id = s.mining_key_id AND k.org_id = s.org_id
      WHERE s.org_id = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())`,
    [orgId],
  )
  if (!key) {
    throw new RoutingDraftRefused(
      'no_mining_key',
      'a draft is served on the Mining key, and this organization has no working one; save its sandbox setup on the Benchmarks tab to mint one',
    )
  }
  const active = isObject(published.compiled.routing) ? published.compiled.routing : null
  return { orgId, compiled: published.compiled, active, keyId: key.keyId }
}

/**
 * Validate a block as the published snapshot with it in place of the
 * published routing, under an id drawn now: served as `<model_id>-<id>`, with
 * subscription-first off. Nothing is written. Null copies the published block.
 *
 * Throws `RoutingDraftRefused` for no `model_id` to serve it under and for a
 * block the validator refuses; `ValidatorUnavailable` passes through.
 */
export async function validateRoutingDraft(
  validator: Pick<Validator, 'validate'>,
  base: DraftBase,
  routing: Record<string, unknown> | null,
): Promise<ValidatedDraft> {
  const block = routing ?? base.active
  if (!block) {
    throw new RoutingDraftRefused(
      'no_model_id',
      'the published configuration does not route, so there is no routing to copy; give the draft a routing block',
    )
  }
  const served = base.active?.model_id ?? block.model_id
  if (typeof served !== 'string' || served === '') {
    throw new RoutingDraftRefused(
      'no_model_id',
      'the published configuration does not route, so the draft needs a `model_id` to be served under',
    )
  }

  const id = newRoutingDraftId()
  // `rank_prices` is never authored: compiling writes it from the price table.
  const { rank_prices: _authored, ...rest } = block
  const candidate = {
    ...base.compiled,
    routing: { ...rest, model_id: `${served}-${id}`, use_subscription_models_first: false },
  }
  const report = await validator.validate(candidate)
  if (!report.ok) {
    throw new RoutingDraftRefused('invalid', 'this routing draft was refused', report.errors)
  }
  const compiled = report.compiled?.routing
  if (!isObject(compiled)) {
    throw new ValidatorUnavailable(
      'the gateway accepted the draft but returned no compiled routing; it is older than this control plane',
    )
  }
  return { id, routing: compiled }
}

/** Keep a validated draft, bound to the base's Mining key. */
export async function insertRoutingDraft(
  db: DB,
  base: DraftBase,
  draft: ValidatedDraft,
  label: string | null,
  createdBy: string | null,
): Promise<RoutingDraft> {
  const row = await db.get<Row>(
    `INSERT INTO routing_drafts (org_id, id, key_id, routing, label, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${COLUMNS}`,
    [base.orgId, draft.id, base.keyId, JSON.stringify(draft.routing), label, createdBy],
  )
  return shown(row!)
}

/**
 * Make a draft: validate it through the gateway, then keep it.
 *
 * Throws `RoutingDraftRefused` for an organization with nothing published or
 * no working Mining key, for no `model_id` to serve it under, and for a block
 * the validator refuses. `ValidatorUnavailable` passes through: an
 * unreachable gateway is an outage, not a refusal.
 */
export async function createRoutingDraft(
  db: DB,
  validator: Pick<Validator, 'validate'>,
  input: RoutingDraftInput,
): Promise<RoutingDraft> {
  const base = await draftBase(db, input.orgId)
  const draft = await validateRoutingDraft(validator, base, input.routing)
  return insertRoutingDraft(db, base, draft, input.label, input.createdBy)
}

/**
 * Stop serving a draft from the gateway's next reconcile on. The row stays,
 * for the request rows that name it. False for a draft this organization
 * does not have, or has already retired.
 */
export async function retireRoutingDraft(db: DB, orgId: string, id: string): Promise<boolean> {
  return (
    (await db.run(`UPDATE routing_drafts SET retired_at = now() WHERE org_id = $1 AND id = $2 AND retired_at IS NULL`, [
      orgId,
      id,
    ])) > 0
  )
}
