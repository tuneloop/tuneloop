/**
 * Gateway keys, minted and revoked from the UI.
 *
 * These are the credentials a harness sends to the *data plane* -- not a
 * session, not a provider credential. Everything else on this surface
 * configures what the gateway does; this is what gets to ask it.
 *
 * Three properties the routes below are arranged around:
 *
 * - **The raw key exists once, in the 201.** Only its sha256 is stored, so
 *   there is no route that reads a key back and no way to add one. The screen
 *   says so at the moment it shows the value, because a person who assumes
 *   they can come back for it later will close the tab.
 * - **Minting and revoking take effect on the gateway's reconcile pass**, up
 *   to thirty seconds away. Both answers carry that, since a key that does not
 *   work yet and a key that still works reads as a broken feature rather than
 *   a scheduled one.
 * - **No `orgId` parameter, anywhere.** Like the member routes, the
 *   organization comes from the session, so a route that cannot be told which
 *   organization to act on cannot be told the wrong one.
 * - **Every key belongs to a user**, and that is how a request through the
 *   gateway is attributed to a person (docs/internal/session-analytics.md, E0). Anyone
 *   mints their own, scoped to the authenticated creator. A holder revokes
 *   their own keys; an owner or admin may revoke anyone's in the organization.
 *
 * Revoke rather than delete, and there is deliberately no delete: `requests`
 * carries `key_prefix` with no foreign key here, so removing a row turns every
 * dollar that key spent into `(unknown key)` on the usage screen. Revoking
 * stops the key and keeps the label.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Validator } from '@tuneloop/cp-config'
import {
  canReadKeys,
  canRevokeKey,
  createKey,
  findKeyHolder,
  listKeys,
  revokeKey,
  MAX_EXPIRY_DAYS,
  type GatewayKey,
  type PgHandle,
  type Viewer,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { resolveGatewayOrigin } from '../config'

export interface KeyDeps {
  db: PgHandle
  validator?: Pick<Validator, 'reconcile'> | null
  publicOrigin?: string | null
  publicGatewayUrl?: string | null
  gatewayUrl?: string | null
}

function originOf(request: FastifyRequest, publicOrigin: string | null | undefined): string {
  if (publicOrigin) return publicOrigin
  const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? request.protocol
  return `${proto}://${request.headers.host ?? 'localhost'}`
}

/**
 * How long a publish or a revocation takes to reach the gateway, in seconds.
 * `RECONCILE_INTERVAL` in `crates/gateway/src/main.rs`. Stated in the answers
 * rather than only in the UI copy so a caller driving the API directly is told
 * the same thing a browser is.
 */
const RECONCILE_SECONDS = 30

const CreateBody = z
  .object({
    name: z.string().trim().min(1, 'a name is required').max(64, 'a name is at most 64 characters'),
    /**
     * Null is the ordinary case and means no expiry -- the same meaning
     * `api_keys.expires_at` gives null.
     */
    expiresInDays: z
      .number()
      .int('expiry is a whole number of days')
      .min(1, 'expiry is at least one day')
      .max(MAX_EXPIRY_DAYS, `expiry is at most ${MAX_EXPIRY_DAYS} days`)
      .nullable()
      .default(null),
  })
  .strict()

function policyViewer(request: FastifyRequest): Viewer {
  const v = viewerOf(request)
  return { userId: v.id, orgId: v.orgId, role: v.role }
}

/**
 * What a row looks like on the wire.
 *
 * `state` is derived here rather than in the browser because three columns
 * decide it and the precedence matters: a key that is both revoked and expired
 * reads as revoked, because that is the one somebody did on purpose.
 */
function publicKey(key: GatewayKey, now: number): Record<string, unknown> {
  const expired = key.expiresAt !== null && now >= key.expiresAt.getTime()
  return {
    id: key.id,
    name: key.name,
    // `import`: a token that uploads local sessions (`routes/ingest.ts`) and that the gateway refuses.
    kind: key.kind,
    prefix: key.prefix,
    createdAt: key.createdAt,
    expiresAt: key.expiresAt,
    revokedAt: key.revokedAt,
    state: key.revokedAt !== null ? 'revoked' : expired ? 'expired' : 'active',
    user: { id: key.userId, email: key.userEmail, name: key.userName },
  }
}

export function registerKeyRoutes(app: FastifyInstance, deps: KeyDeps): void {
  /**
   * Every key in the organization, revoked ones included.
   *
   * Readable at every role -- see `canReadKeys`. The usage screen already
   * names these keys to a member; what it does not do is say which ones exist
   * and have never been used, which is exactly the key somebody should be
   * asking about.
   */
  app.get('/api/keys', async (request, reply) => {
    const viewer = viewerOf(request)
    if (!canReadKeys(policyViewer(request))) {
      return reply.code(403).send({ error: 'not permitted' })
    }
    const now = Date.now()
    const keys = await listKeys(deps.db, viewer.orgId)
    const gatewayOrigin = resolveGatewayOrigin(originOf(request, deps.publicOrigin), {
      publicGatewayUrl: deps.publicGatewayUrl ?? null,
      gatewayUrl: deps.gatewayUrl ?? null,
    })
    return { keys: keys.map((k) => publicKey(k, now)), reconcileSeconds: RECONCILE_SECONDS, gatewayOrigin }
  })

  /**
   * Mint one. The 201 carries the raw key and is the only time it exists.
   *
   * There is no confirmation step and no second look at the value: a minted
   * key that was not copied is revoked and re-minted, which costs nothing,
   * where a route that could show it again would be a route that can read
   * a credential out of the database.
   */
  app.post('/api/keys', async (request, reply) => {
    const body = CreateBody.safeParse(request.body ?? {})
    if (!body.success) {
      return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'invalid request' })
    }
    const viewer = policyViewer(request)
    const created = await createKey(deps.db, {
      orgId: viewer.orgId,
      userId: viewer.userId,
      name: body.data.name,
      expiresInDays: body.data.expiresInDays,
    })
    if (!created) return reply.code(404).send({ error: 'no such member' })
    await deps.validator?.reconcile().catch((err: unknown) => {
      request.log.warn({ err }, 'gateway reconcile nudge after key mint failed')
    })
    return reply.code(201).send({
      ...publicKey(created, Date.now()),
      key: created.raw,
      reconcileSeconds: RECONCILE_SECONDS,
    })
  })

  /**
   * Revoke one. The gateway stops accepting it on its next reconcile pass.
   *
   * `already-revoked` is a 200 rather than a 409: the caller asked for a state
   * the row is already in, and a second click on a stale tab is not an error.
   * A key belonging to nobody in this organization is a 404, which is what a
   * foreign id gets. It comes before the 403, which says nothing a member
   * could not already read: the key list is open to every role.
   */
  app.post('/api/keys/:id/revoke', async (request, reply) => {
    const viewer = policyViewer(request)
    const { id } = request.params as { id: string }
    const holder = await findKeyHolder(deps.db, viewer.orgId, id)
    if (holder === undefined) return reply.code(404).send({ error: 'no such key' })
    if (!canRevokeKey(viewer, { userId: holder })) {
      return reply.code(403).send({ error: 'a member can revoke only their own keys' })
    }
    const outcome = await revokeKey(deps.db, viewer.orgId, id)
    if (outcome === 'missing') return reply.code(404).send({ error: 'no such key' })
    await deps.validator?.reconcile().catch((err: unknown) => {
      request.log.warn({ err }, 'gateway reconcile nudge after key revoke failed')
    })
    return reply.send({
      ok: true,
      alreadyRevoked: outcome === 'already-revoked',
      reconcileSeconds: RECONCILE_SECONDS,
    })
  })
}
