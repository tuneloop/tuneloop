/**
 * Settings → Analysis: two switches on one model. Whether the idle pass
 * (docs/artifacts.md §13) enriches an organization's sessions, and whether the
 * defect sweep (docs/metrics.md §6) asks the model where blame alone can't say
 * which PR introduced a bug. One row per organization in the gateway's
 * `org_analysis` (repo-root migrations/074, 075), there while either is on:
 * written here, read by the idle pass and the defect sweep.
 *
 * The model is one the organization's published configuration serves on a
 * credential of its own (`miningModels`: a call made on a key alone has no
 * caller's credential to forward). The idle pass asks it through the gateway on
 * a key minted here for whoever turned enrichment on, named "Analysis", so its
 * spend shows on Usage apart from mining's. The key is sealed and never shown;
 * kept across saves while it works, replaced once it is revoked or expired, and
 * revoked once both are turned off.
 *
 * `enrich_from`: the idle pass takes only sessions active since; null while
 * session enrichment is off. Turning it on sets it to then, or
 * `BACKFILL_DAYS` before with the backfill; changing the model later leaves it
 * where it is. `defects_from`: when defect origin tracking was turned on, null
 * while it is off; the sweep traces again, once, the bugs traced without the
 * model.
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
  'gpt-6-luna',
  'deepseek-v4.1*',
  'glm-5.3',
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
  /** Sessions active since are enriched; null while session enrichment is off. */
  enrichFrom: string | null
  /** When defect origin tracking was turned on; null while it is off. */
  defectsFrom: string | null
  /** Whether an Analysis key is stored. The key itself is never sent back. */
  hasKey: boolean
  updatedAt: string
}

export interface AnalysisInput {
  /** One of `analysisModels`: checked here, against the published configuration. */
  model: string
  /**
   * Session enrichment on or off. Left out: as it was, and for a first save on
   * unless `defects` is named (it was the one switch there used to be).
   */
  sessions?: boolean
  /** Defect origin tracking on or off. Left out: as it was, and off for a first save. */
  defects?: boolean
  /** Turning session enrichment on: from `BACKFILL_DAYS` before rather than now. Ignored once it is on. */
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
  enrichFrom: Date | null
  defectsFrom: Date | null
  hasKey: boolean
  updatedAt: Date
}

const COLUMNS = `model, enrich_from AS "enrichFrom", defects_from AS "defectsFrom", key IS NOT NULL AS "hasKey",
                 updated_at AS "updatedAt"`

const when = (d: Date | null) => (d ? new Date(d).toISOString() : null)

const shown = (row: Row): AnalysisSetup => ({
  model: row.model,
  enrichFrom: when(row.enrichFrom),
  defectsFrom: when(row.defectsFrom),
  hasKey: row.hasKey,
  updatedAt: new Date(row.updatedAt).toISOString(),
})

/** The organization's setup; null while both switches are off. */
export async function analysisSetup(db: DB, orgId: string): Promise<AnalysisSetup | null> {
  const row = await db.get<Row>(`SELECT ${COLUMNS} FROM org_analysis WHERE org_id = $1`, [orgId])
  return row ? shown(row) : null
}

/**
 * Turn either switch on or off, or change the model. An Analysis key is minted
 * for `updatedBy` when no working one is stored, and sealed under the
 * organization. A save that leaves both off is the caller's to make a delete
 * (`deleteAnalysisSetup`), which revokes the key.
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
      `INSERT INTO org_analysis (org_id, model, key_id, key, enrich_from, defects_from, updated_by, updated_at)
       VALUES ($1, $2, $3, $4,
               CASE WHEN $9::boolean THEN now() - $5::integer * interval '24 hours' END,
               CASE WHEN $7::boolean THEN now() END,
               $8, now())
       ON CONFLICT (org_id) DO UPDATE SET
         model = excluded.model, key_id = excluded.key_id, key = excluded.key,
         -- Left out: as it was. Turned on: kept if it was on, else from now (or the backfill).
         enrich_from = CASE WHEN $6::boolean IS NULL THEN org_analysis.enrich_from
                            WHEN $6::boolean THEN COALESCE(org_analysis.enrich_from,
                                                           now() - $5::integer * interval '24 hours')
                       END,
         defects_from = CASE WHEN $7::boolean IS NULL THEN org_analysis.defects_from
                             WHEN $7::boolean THEN COALESCE(org_analysis.defects_from, now())
                        END,
         updated_by = excluded.updated_by, updated_at = now()
       RETURNING ${COLUMNS}`,
      [
        orgId,
        input.model,
        keyId,
        JSON.stringify(sealed),
        input.backfill ? BACKFILL_DAYS : 0,
        input.sessions ?? null,
        input.defects ?? null,
        input.updatedBy,
        input.sessions ?? input.defects === undefined,
      ],
    )
    return shown(row!)
  })
}

/**
 * Turn both off: forget the model and revoke its key, which nothing else
 * uses. What they found stays.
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

/** What asks the model: the idle pass (session enrichment), or the defect sweep (defect origin tracking). */
export type AnalysisUse = 'sessions' | 'defects'

/** The model and its sealed key, while the switch for `use` is on. */
export async function analysisModelOf(
  db: DB,
  orgId: string,
  use: AnalysisUse = 'sessions',
): Promise<{ model: string; sealedKey: Sealed } | undefined> {
  const on = use === 'defects' ? 'defects_from' : 'enrich_from'
  const row = await db.get<{ model: string; key: Sealed }>(
    `SELECT model, key FROM org_analysis WHERE org_id = $1 AND ${on} IS NOT NULL`,
    [orgId],
  )
  return row ? { model: row.model, sealedKey: row.key } : undefined
}
