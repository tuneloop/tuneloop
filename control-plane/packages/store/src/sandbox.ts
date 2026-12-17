/**
 * How an organization's sandboxes run, for replaying studied sessions
 * (docs/internal/session-analytics.md, E5 "Setup"). One row per organization in the
 * gateway's `org_sandbox` (repo-root migrations/033_snapshots.sql): written
 * here from the Benchmarks tab, read by the mining service (`mining/`), which
 * also records whether the provider answered (`checked_at`, `check_error`).
 *
 * Modal's token secret is sealed under the organization's id, as the GitHub
 * App's key is, and **never read back to a caller**: what is shown says only
 * whether one is stored.
 *
 * The setup also names the **mining model** (E7): the gateway model every
 * mining step asks, one the organization's published configuration serves on
 * a credential of its own. The mining service asks it through the gateway, on
 * a key minted here for the admin who saved the setup, named "Mining", so its
 * spend shows on Usage beside everyone else's. The key is sealed like Modal's
 * secret and never shown; it is kept across saves while it works, replaced
 * once it is revoked or expired, and revoked with the setup.
 */
import type { MasterKey, Sealed } from '@tuneloop/cp-config'
import type { DB } from './db'
import { createKey } from './keys'

/** Every provider `org_sandbox.provider` admits. */
export const SANDBOX_PROVIDERS = ['kubernetes', 'docker', 'modal'] as const
export type SandboxProvider = (typeof SANDBOX_PROVIDERS)[number]

/**
 * The providers a deployment offers, or not, from `SANDBOX_PROVIDERS`. Modal
 * is not among them: it needs only an organization's own token, so every
 * deployment offers it.
 */
export const DEPLOYMENT_SANDBOX_PROVIDERS = ['kubernetes', 'docker'] as const
export type DeploymentSandboxProvider = (typeof DEPLOYMENT_SANDBOX_PROVIDERS)[number]

/** What can be picked here: what the deployment offers, then Modal. */
export function offeredSandboxProviders(deployment: readonly DeploymentSandboxProvider[]): SandboxProvider[] {
  return [...new Set<SandboxProvider>([...deployment, 'modal'])]
}

/**
 * Sandboxes at once when a setup names no count (`max_sandboxes`, which caps a
 * session's prep and every study's runs together). Docker's run on one machine,
 * often a laptop, where one Rust test build takes about 2.5 GB and two at once
 * swap an 8 GB machine to a crawl (AL-292), so there they take turns. A cluster
 * or a Modal workspace has room for more. Either way the organization can raise it.
 */
export const DEFAULT_MAX_SANDBOXES: Readonly<Record<SandboxProvider, number>> = { kubernetes: 4, docker: 1, modal: 4 }

/**
 * The image sessions start from when an organization names none of its own:
 * `mining/sandbox-image`, published for linux/amd64 and linux/arm64
 * (.github/workflows/images.yml). Public, so that no organization needs
 * credentials to pull it. The same in the mining service (DEFAULT_BASE_IMAGE
 * in worker.py); CI refuses the two apart. A deployment names another with
 * `SANDBOX_BASE_IMAGE`, here and to the mining service alike, and it too must
 * be public: a registry secret goes only with an organization's own image.
 */
export const DEFAULT_BASE_IMAGE = 'ghcr.io/tuneloop/sandbox:2'

/** What the Benchmarks tab shows of a setup. No secret is in it. */
export interface SandboxSetup {
  provider: SandboxProvider
  modalTokenId: string | null
  /** Whether a Modal token secret is stored; never the secret. */
  hasModalSecret: boolean
  /**
   * Modal's only: the name of a Secret in the organization's own Modal
   * workspace that pulls its own base image from a private registry. A name,
   * not a credential. Always null with the deployment's image, which is public.
   */
  modalRegistrySecret: string | null
  /** An image of the organization's own; null is the deployment's (`DEFAULT_BASE_IMAGE`). */
  baseImage: string | null
  maxSandboxes: number
  /** The gateway model id mining asks; null for a setup saved before there was one. */
  miningModel: string | null
  /** Whether a Mining key is stored; never the key. */
  hasMiningKey: boolean
  /** Task replay's judge panel: each comparison draws its judge from these. Empty: the mining model alone. */
  judges: string[]
  /** The mining service's last check: when, and what failed (null when it worked). */
  checkedAt: string | null
  checkError: string | null
  updatedAt: string
}

/** A setup to keep. Everything it names replaces what was stored, except as noted. */
export interface SandboxInput {
  provider: SandboxProvider
  /** Modal's only; dropped for any other provider. */
  modalTokenId: string | null
  /** A new Modal token secret, or null to keep the one stored. Dropped for any other provider. */
  modalTokenSecret: string | null
  /** Modal's, with an image of the organization's own; dropped otherwise. */
  modalRegistrySecret: string | null
  baseImage: string | null
  maxSandboxes: number
  /** One of `miningModels`: checked here, against the published configuration. */
  miningModel: string
  /** Each one of `miningModels`; empty for the mining model alone. */
  judges: string[]
  updatedBy: string
}

/** Why a setup could not be kept, for the field to blame. */
export class SandboxRefused extends Error {
  constructor(
    readonly field: 'modalTokenId' | 'modalTokenSecret' | 'miningModel' | 'judges',
    message: string,
  ) {
    super(message)
    this.name = 'SandboxRefused'
  }
}

interface Row {
  provider: SandboxProvider
  modalTokenId: string | null
  hasModalSecret: boolean
  modalRegistrySecret: string | null
  baseImage: string | null
  maxSandboxes: number
  miningModel: string | null
  hasMiningKey: boolean
  judges: string[] | null
  checkedAt: Date | null
  checkError: string | null
  updatedAt: Date
}

const COLUMNS = `provider, modal_token_id AS "modalTokenId", modal_token_secret IS NOT NULL AS "hasModalSecret",
                 modal_registry_secret AS "modalRegistrySecret", base_image AS "baseImage", max_sandboxes AS "maxSandboxes", mining_model AS "miningModel",
                 mining_key IS NOT NULL AS "hasMiningKey", judges,
                 checked_at AS "checkedAt", check_error AS "checkError", updated_at AS "updatedAt"`

function shown(row: Row): SandboxSetup {
  return {
    provider: row.provider,
    modalTokenId: row.modalTokenId,
    hasModalSecret: row.hasModalSecret,
    modalRegistrySecret: row.modalRegistrySecret,
    baseImage: row.baseImage,
    maxSandboxes: row.maxSandboxes,
    miningModel: row.miningModel,
    hasMiningKey: row.hasMiningKey,
    judges: row.judges ?? [],
    checkedAt: row.checkedAt ? new Date(row.checkedAt).toISOString() : null,
    checkError: row.checkError,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }
}

/**
 * The models mining may ask: every model of each provider the organization's
 * published configuration (the one the gateway serves it from) gives a
 * credential of its own. A provider that only forwards each caller's has none
 * to give mining, which calls with no credential but its key.
 */
export async function miningModels(db: DB, orgId: string): Promise<string[]> {
  const row = await db.get<{ compiled: { providers?: unknown } | null }>(
    `SELECT v.compiled FROM organizations o
       JOIN org_config_versions v ON v.org_id = o.id AND v.version = o.active_config_version
      WHERE o.id = $1`,
    [orgId],
  )
  const providers = Array.isArray(row?.compiled?.providers) ? row!.compiled!.providers : []
  const out: string[] = []
  for (const p of providers as { id?: unknown; credential?: unknown; models?: unknown }[]) {
    if (typeof p?.id !== 'string' || !p.credential || !Array.isArray(p.models)) continue
    for (const m of p.models as unknown[]) {
      // A model is its catalog id, or `{id, upstream_id}` where the account names it otherwise.
      const id = typeof m === 'string' ? m : (m as { id?: unknown } | null)?.id
      if (typeof id === 'string') out.push(`${p.id}/${id}`)
    }
  }
  return [...new Set(out)].sort()
}

/** The organization's setup; null when it has chosen none. */
export async function sandboxSetup(db: DB, orgId: string): Promise<SandboxSetup | null> {
  const row = await db.get<Row>(`SELECT ${COLUMNS} FROM org_sandbox WHERE org_id = $1`, [orgId])
  return row ? shown(row) : null
}

/**
 * Keep a setup, replacing the one before it. Modal needs a token id and a
 * secret, each given now or already stored; a new token id needs its own
 * secret. Any other provider keeps no Modal token, so switching away forgets
 * it. Every save clears the last check: the mining service checks again.
 *
 * The mining model must be one of `miningModels`. A Mining key is minted for
 * `updatedBy` when no working one is stored, and sealed.
 *
 * Throws `SandboxRefused` for a Modal setup missing either half, or a model
 * mining can't ask. `key` seals a new secret and a new Mining key.
 */
export async function saveSandboxSetup(
  db: DB,
  key: MasterKey | null,
  orgId: string,
  input: SandboxInput,
): Promise<SandboxSetup> {
  const modal = input.provider === 'modal'
  return db.tx(async (tx) => {
    const served = await miningModels(tx, orgId)
    if (!served.includes(input.miningModel)) {
      throw new SandboxRefused(
        'miningModel',
        'not a model this organization’s published configuration serves on a credential of its own',
      )
    }
    const judges = [...new Set(input.judges)]
    const unserved = judges.filter((m) => !served.includes(m))
    if (unserved.length) {
      throw new SandboxRefused(
        'judges',
        `not a model this organization’s published configuration serves on a credential of its own: ${unserved.join(', ')}`,
      )
    }
    // Locked, so a concurrent save cannot leave this one keeping a secret it
    // has just replaced or removed, or mint a second Mining key.
    const stored = await tx.get<{
      modalTokenId: string | null
      secret: Sealed | null
      miningKeyId: string | null
      miningKey: Sealed | null
    }>(
      `SELECT modal_token_id AS "modalTokenId", modal_token_secret AS secret,
              mining_key_id AS "miningKeyId", mining_key AS "miningKey"
         FROM org_sandbox WHERE org_id = $1 FOR UPDATE`,
      [orgId],
    )
    let tokenId: string | null = null
    let secret: Sealed | null = null
    if (modal) {
      tokenId = input.modalTokenId ?? stored?.modalTokenId ?? null
      if (!tokenId) throw new SandboxRefused('modalTokenId', 'Modal needs a token id')
      if (input.modalTokenSecret !== null) {
        if (!key) throw new Error('no master key to seal the Modal token secret under')
        secret = key.seal(input.modalTokenSecret, orgId)
      } else if (stored?.secret && stored.modalTokenId === tokenId) {
        secret = stored.secret
      } else {
        throw new SandboxRefused(
          'modalTokenSecret',
          stored?.secret ? 'a new token id needs its secret' : 'Modal needs the token’s secret',
        )
      }
    }
    // The stored key while it works; a new one, for whoever saves, once it doesn't.
    let miningKeyId = stored?.miningKeyId ?? null
    let miningKey = stored?.miningKey ?? null
    const working = miningKeyId
      ? await tx.get(
          `SELECT 1 FROM api_keys WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > now())`,
          [miningKeyId, orgId],
        )
      : undefined
    if (!working || !miningKey) {
      if (!key) throw new Error('no master key to seal the Mining key under')
      const minted = await createKey(tx, { orgId, userId: input.updatedBy, name: 'Mining', expiresInDays: null })
      if (!minted) throw new Error('the admin saving the setup is not an active member of the organization')
      miningKeyId = minted.id
      miningKey = key.seal(minted.raw, orgId)
    }
    const row = await tx.get<Row>(
      `INSERT INTO org_sandbox (org_id, provider, modal_token_id, modal_token_secret, base_image,
                                max_sandboxes, mining_model, mining_key_id, mining_key, updated_by, updated_at,
                                checked_at, check_error, modal_registry_secret, judges)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), NULL, NULL, $11, $12)
       ON CONFLICT (org_id) DO UPDATE SET
         provider = excluded.provider, modal_token_id = excluded.modal_token_id,
         modal_token_secret = excluded.modal_token_secret, modal_registry_secret = excluded.modal_registry_secret,
         base_image = excluded.base_image,
         max_sandboxes = excluded.max_sandboxes, mining_model = excluded.mining_model,
         mining_key_id = excluded.mining_key_id, mining_key = excluded.mining_key,
         judges = excluded.judges,
         updated_by = excluded.updated_by, updated_at = now(), checked_at = NULL, check_error = NULL
       RETURNING ${COLUMNS}`,
      [
        orgId,
        input.provider,
        tokenId,
        secret ? JSON.stringify(secret) : null,
        input.baseImage,
        input.maxSandboxes,
        input.miningModel,
        miningKeyId,
        JSON.stringify(miningKey),
        input.updatedBy,
        modal && input.baseImage ? input.modalRegistrySecret : null,
        judges.length ? judges : null,
      ],
    )
    return shown(row!)
  })
}

/**
 * Forget the setup, and revoke its Mining key: nothing else uses it.
 * Datasets cannot be created again until one is chosen.
 */
export async function deleteSandboxSetup(db: DB, orgId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const gone = await tx.get<{ miningKeyId: string | null }>(
      `DELETE FROM org_sandbox WHERE org_id = $1 RETURNING mining_key_id AS "miningKeyId"`,
      [orgId],
    )
    if (gone?.miningKeyId) {
      await tx.run(`UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`, [
        gone.miningKeyId,
        orgId,
      ])
    }
    return gone !== undefined
  })
}
