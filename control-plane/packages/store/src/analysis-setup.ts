/**
 * Settings → Analysis: whether the idle pass (docs/artifacts.md §13) enriches an
 * organization's sessions, and the model it asks. One row per organization in
 * the gateway's `org_analysis` (repo-root migrations/074), there while
 * enrichment is on: written here, read by the control plane's idle pass.
 *
 * The model is one the organization's published configuration serves on a
 * credential of its own (`miningModels`: a call made on a key alone has no
 * caller's credential to forward). The idle pass asks it through the gateway on
 * a key minted here for whoever turned enrichment on, named "Analysis", so its
 * spend shows on Usage apart from mining's. The key is sealed and never shown;
 * kept across saves while it works, replaced once it is revoked or expired, and
 * revoked when enrichment is turned off.
 *
 * `enrich_from`: the idle pass takes only sessions active since. Turning
 * enrichment on sets it to then, or `BACKFILL_DAYS` before with the backfill;
 * changing the model later leaves it where it is.
 */
import type { MasterKey, Sealed } from '@tuneloop/cp-config'
import type { DB } from './db'
import { createKey } from './keys'
import { miningModels } from './sandbox'

/** How far back the backfill offered when enrichment is turned on reaches. */
export const BACKFILL_DAYS = 30

/**
 * The models offered by default, best first, by the model's name in its
 * provider (what follows `provider/`). A trailing `*` takes any variant.
 */
export const DEFAULT_ANALYSIS_MODELS = [
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'gpt-6-luna',
  'gpt-5.6-luna',
  'deepseek-v4.1*',
  'glm-5.4',
  'gemini-4-neon',
] as const

/**
 * The model offered when enrichment is turned on: the first of
 * `DEFAULT_ANALYSIS_MODELS` among `models`, and between providers serving it,
 * the first listed. Null when none is: the admin chooses.
 */
export function defaultAnalysisModel(models: readonly string[]): string | null {
  const name = (m: string) => m.slice(m.indexOf('/') + 1)
  for (const wanted of DEFAULT_ANALYSIS_MODELS) {
    const hit = wanted.endsWith('*')
      ? models.find((m) => name(m).startsWith(wanted.slice(0, -1)))
      : models.find((m) => name(m) === wanted)
    if (hit) return hit
  }
  return null
}

/** The models enrichment may ask: those mining may (`miningModels`). */
export const analysisModels = miningModels

export interface AnalysisSetup {
  model: string
  /** Sessions active since are enriched. */
  enrichFrom: string
  /** Whether an Analysis key is stored. The key itself is never sent back. */
  hasKey: boolean
  updatedAt: string
}

export interface AnalysisInput {
  /** One of `analysisModels`: checked here, against the published configuration. */
  model: string
  /** Turning enrichment on: from `BACKFILL_DAYS` before rather than now. Ignored once it is on. */
  backfill: boolean
  updatedBy: string
}

/** A save refused for what it named. */
export class AnalysisRefused extends Error {
  constructor(
    readonly field: 'model',
    message: string,
  ) {
    super(message)
  }
}

interface Row {
  model: string
  enrichFrom: Date
  hasKey: boolean
  updatedAt: Date
}

const COLUMNS = `model, enrich_from AS "enrichFrom", key IS NOT NULL AS "hasKey", updated_at AS "updatedAt"`

const shown = (row: Row): AnalysisSetup => ({
  model: row.model,
  enrichFrom: new Date(row.enrichFrom).toISOString(),
  hasKey: row.hasKey,
  updatedAt: new Date(row.updatedAt).toISOString(),
})

/** The organization's setup; null while enrichment is off. */
export async function analysisSetup(db: DB, orgId: string): Promise<AnalysisSetup | null> {
  const row = await db.get<Row>(`SELECT ${COLUMNS} FROM org_analysis WHERE org_id = $1`, [orgId])
  return row ? shown(row) : null
}

/**
 * Turn enrichment on, or change its model. An Analysis key is minted for
 * `updatedBy` when no working one is stored, and sealed under the organization.
 *
 * Throws `AnalysisRefused` for a model the published configuration doesn't
 * serve on a credential of its own.
 */
export async function saveAnalysisSetup(
  db: DB,
  key: MasterKey,
  orgId: string,
  input: AnalysisInput,
): Promise<AnalysisSetup> {
  return db.tx(async (tx) => {
    if (!(await analysisModels(tx, orgId)).includes(input.model)) {
      throw new AnalysisRefused(
        'model',
        'not a model this organization’s published configuration serves on a credential of its own',
      )
    }
    // Locked, so two saves at once can't mint two keys.
    const stored = await tx.get<{ keyId: string; key: Sealed }>(
      `SELECT key_id AS "keyId", key FROM org_analysis WHERE org_id = $1 FOR UPDATE`,
      [orgId],
    )
    const working = stored
      ? await tx.get(
          `SELECT 1 FROM api_keys WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > now())`,
          [stored.keyId, orgId],
        )
      : undefined
    let keyId = stored?.keyId ?? null
    let sealed = stored?.key ?? null
    if (!working || !keyId || !sealed) {
      const minted = await createKey(tx, { orgId, userId: input.updatedBy, name: 'Analysis', expiresInDays: null })
      if (!minted) throw new Error('whoever is turning enrichment on is not an active member of the organization')
      keyId = minted.id
      sealed = key.seal(minted.raw, orgId)
    }
    const row = await tx.get<Row>(
      `INSERT INTO org_analysis (org_id, model, key_id, key, enrich_from, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now() - $5::integer * interval '24 hours', $6, now())
       ON CONFLICT (org_id) DO UPDATE SET
         model = excluded.model, key_id = excluded.key_id, key = excluded.key,
         updated_by = excluded.updated_by, updated_at = now()
       RETURNING ${COLUMNS}`,
      [orgId, input.model, keyId, JSON.stringify(sealed), input.backfill ? BACKFILL_DAYS : 0, input.updatedBy],
    )
    return shown(row!)
  })
}

/**
 * Turn enrichment off: forget the model and revoke its key, which nothing else
 * uses. What it found stays.
 */
export async function deleteAnalysisSetup(db: DB, orgId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const gone = await tx.get<{ keyId: string }>(
      `DELETE FROM org_analysis WHERE org_id = $1 RETURNING key_id AS "keyId"`,
      [orgId],
    )
    if (gone) {
      await tx.run(`UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`, [
        gone.keyId,
        orgId,
      ])
    }
    return gone !== undefined
  })
}

/** The model the idle pass asks and its sealed key, while enrichment is on. */
export async function analysisModelOf(
  db: DB,
  orgId: string,
): Promise<{ model: string; sealedKey: Sealed } | undefined> {
  const row = await db.get<{ model: string; key: Sealed }>(`SELECT model, key FROM org_analysis WHERE org_id = $1`, [
    orgId,
  ])
  return row ? { model: row.model, sealedKey: row.key } : undefined
}
