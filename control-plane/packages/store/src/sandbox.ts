/**
 * How an organization's sandboxes run, for replaying mined tasks
 * (docs/session-analytics.md, E5 "Setup"). One row per organization in the
 * gateway's `org_sandbox` (repo-root migrations/033_snapshots.sql): written
 * here from the Benchmarks tab, read by the mining service (`mining/`), which
 * also records whether the provider answered (`checked_at`, `check_error`).
 *
 * Modal's token secret is sealed under the organization's id, as the GitHub
 * App's key is, and **never read back to a caller**: what is shown says only
 * whether one is stored.
 */
import type { MasterKey, Sealed } from '@tuneloop/cp-config'
import type { DB } from './db'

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

/** What the Benchmarks tab shows of a setup. No secret is in it. */
export interface SandboxSetup {
  provider: SandboxProvider
  modalTokenId: string | null
  /** Whether a Modal token secret is stored; never the secret. */
  hasModalSecret: boolean
  /** An image of the organization's own; null is the deployment's. */
  baseImage: string | null
  maxSandboxes: number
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
  baseImage: string | null
  maxSandboxes: number
  updatedBy: string
}

/** Why a setup could not be kept, for the field to blame. */
export class SandboxRefused extends Error {
  constructor(
    readonly field: 'modalTokenId' | 'modalTokenSecret',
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
  baseImage: string | null
  maxSandboxes: number
  checkedAt: Date | null
  checkError: string | null
  updatedAt: Date
}

const COLUMNS = `provider, modal_token_id AS "modalTokenId", modal_token_secret IS NOT NULL AS "hasModalSecret",
                 base_image AS "baseImage", max_sandboxes AS "maxSandboxes",
                 checked_at AS "checkedAt", check_error AS "checkError", updated_at AS "updatedAt"`

function shown(row: Row): SandboxSetup {
  return {
    provider: row.provider,
    modalTokenId: row.modalTokenId,
    hasModalSecret: row.hasModalSecret,
    baseImage: row.baseImage,
    maxSandboxes: row.maxSandboxes,
    checkedAt: row.checkedAt ? new Date(row.checkedAt).toISOString() : null,
    checkError: row.checkError,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }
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
 * Throws `SandboxRefused` for a Modal setup missing either half. `key` is
 * needed only to seal a new secret.
 */
export async function saveSandboxSetup(
  db: DB,
  key: MasterKey | null,
  orgId: string,
  input: SandboxInput,
): Promise<SandboxSetup> {
  const modal = input.provider === 'modal'
  return db.tx(async (tx) => {
    // Locked, so a concurrent save cannot leave this one keeping a secret it
    // has just replaced or removed.
    const stored = await tx.get<{ modalTokenId: string | null; secret: Sealed | null }>(
      `SELECT modal_token_id AS "modalTokenId", modal_token_secret AS secret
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
    const row = await tx.get<Row>(
      `INSERT INTO org_sandbox (org_id, provider, modal_token_id, modal_token_secret, base_image,
                                max_sandboxes, updated_by, updated_at, checked_at, check_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), NULL, NULL)
       ON CONFLICT (org_id) DO UPDATE SET
         provider = excluded.provider, modal_token_id = excluded.modal_token_id,
         modal_token_secret = excluded.modal_token_secret, base_image = excluded.base_image,
         max_sandboxes = excluded.max_sandboxes, updated_by = excluded.updated_by,
         updated_at = now(), checked_at = NULL, check_error = NULL
       RETURNING ${COLUMNS}`,
      [
        orgId,
        input.provider,
        tokenId,
        secret ? JSON.stringify(secret) : null,
        input.baseImage,
        input.maxSandboxes,
        input.updatedBy,
      ],
    )
    return shown(row!)
  })
}

/** Forget the setup. Datasets cannot be created again until one is chosen. */
export async function deleteSandboxSetup(db: DB, orgId: string): Promise<boolean> {
  return (await db.run(`DELETE FROM org_sandbox WHERE org_id = $1`, [orgId])) > 0
}
