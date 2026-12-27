/**
 * Settings → Analysis: two switches, each with its own model and key. Whether
 * the idle pass (docs/internal/artifacts.md §13) enriches an organization's sessions
 * (`sessions`), and whether the defect sweep (docs/internal/metrics.md §6) asks a model
 * where blame alone can't say which PR introduced a bug (`defects`). A row per
 * switch in the gateway's `org_analysis` (repo-root migrations/074, 075), there
 * while it is on: written here, read by the idle pass and the defect sweep.
 *
 * Each model is one the organization's published configuration serves on a
 * credential of its own (`miningModels`: a call made on a key alone has no
 * caller's credential to forward), asked through the gateway on a key minted
 * here for whoever turned the switch on (`ANALYSIS_KEY_NAMES`), so each one's
 * spend shows on Usage apart from mining's and the other's. A key is sealed and
 * never shown; kept across saves while it works, replaced once it is revoked or
 * expired, and revoked when its switch is turned off.
 *
 * `since`: for enrichment, the idle pass takes only sessions active since, set
 * on turning it on to then, or `BACKFILL_DAYS` before with the backfill; for
 * defect origin tracking, when it was turned on, and the sweep traces again,
 * once, the bugs whose model failed before then (those traced without a model
 * it traces again whenever they were traced, AL-315). Changing the model
 * later leaves it where it is.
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
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'gpt-6-luna',
  'deepseek-v4.1*',
  'glm-5.3',
  'gemini-4-neon',
] as const

/**
 * The model offered when either switch is turned on: the first of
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

/** The models either switch may ask: those mining may (`miningModels`). */
export const analysisModels = miningModels

/** What asks a model: the idle pass (session enrichment), or the defect sweep (defect origin tracking). */
export type AnalysisUse = 'sessions' | 'defects'

export const ANALYSIS_USES: readonly AnalysisUse[] = ['sessions', 'defects']

/** The key each switch mints, by its name on Usage. */
export const ANALYSIS_KEY_NAMES: Record<AnalysisUse, string> = {
  sessions: 'Analysis',
  defects: 'Defect tracking',
}

/** A switch while it is on. */
export interface AnalysisSetup {
  model: string
  /** Enrichment: sessions active since are enriched. Defect origin tracking: when it was turned on. */
  since: string
  /** Whether its key is stored. The key itself is never sent back. */
  hasKey: boolean
  updatedAt: string
}

/** Each switch's setup; null while it is off. */
export type AnalysisSetups = Record<AnalysisUse, AnalysisSetup | null>

export interface AnalysisInput {
  /** One of `analysisModels`: checked here, against the published configuration. */
  model: string
  /** Turning enrichment on: from `BACKFILL_DAYS` before rather than now. Ignored once it is on, and for defects. */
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
  use: AnalysisUse
  model: string
  since: Date
  hasKey: boolean
  updatedAt: Date
}

const COLUMNS = `use, model, since, key IS NOT NULL AS "hasKey", updated_at AS "updatedAt"`

const shown = (row: Row): AnalysisSetup => ({
  model: row.model,
  since: new Date(row.since).toISOString(),
  hasKey: row.hasKey,
  updatedAt: new Date(row.updatedAt).toISOString(),
})

/** The organization's two switches. */
export async function analysisSetups(db: DB, orgId: string): Promise<AnalysisSetups> {
  const rows = await db.all<Row>(`SELECT ${COLUMNS} FROM org_analysis WHERE org_id = $1`, [orgId])
  const of = (use: AnalysisUse) => rows.find((r) => r.use === use)
  return {
    sessions: of('sessions') ? shown(of('sessions')!) : null,
    defects: of('defects') ? shown(of('defects')!) : null,
  }
}

/**
 * Turn a switch on, or change its model. Its key is minted for `updatedBy`
 * when no working one is stored, and sealed under the organization.
 *
 * Throws `AnalysisRefused` for a model the published configuration doesn't
 * serve on a credential of its own.
 */
export async function saveAnalysisSetup(
  db: DB,
  key: MasterKey,
  orgId: string,
  use: AnalysisUse,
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
      `SELECT key_id AS "keyId", key FROM org_analysis WHERE org_id = $1 AND use = $2 FOR UPDATE`,
      [orgId, use],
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
      const minted = await createKey(tx, {
        orgId,
        userId: input.updatedBy,
        name: ANALYSIS_KEY_NAMES[use],
        expiresInDays: null,
      })
      if (!minted) throw new Error('whoever is turning analysis on is not an active member of the organization')
      keyId = minted.id
      sealed = key.seal(minted.raw, orgId)
    }
    const row = await tx.get<Row>(
      `INSERT INTO org_analysis (org_id, use, model, key_id, key, since, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, now() - $6::integer * interval '24 hours', $7, now())
       ON CONFLICT (org_id, use) DO UPDATE SET
         model = excluded.model, key_id = excluded.key_id, key = excluded.key,
         updated_by = excluded.updated_by, updated_at = now()
       RETURNING ${COLUMNS}`,
      [
        orgId,
        use,
        input.model,
        keyId,
        JSON.stringify(sealed),
        use === 'sessions' && input.backfill ? BACKFILL_DAYS : 0,
        input.updatedBy,
      ],
    )
    return shown(row!)
  })
}

/** Turn a switch off: forget its model and revoke its key, which nothing else uses. What it found stays. */
export async function deleteAnalysisSetup(db: DB, orgId: string, use: AnalysisUse): Promise<boolean> {
  return db.tx(async (tx) => {
    const gone = await tx.get<{ keyId: string }>(
      `DELETE FROM org_analysis WHERE org_id = $1 AND use = $2 RETURNING key_id AS "keyId"`,
      [orgId, use],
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

/** The model and its sealed key, while the switch for `use` is on. */
export async function analysisModelOf(
  db: DB,
  orgId: string,
  use: AnalysisUse,
): Promise<{ model: string; sealedKey: Sealed } | undefined> {
  const row = await db.get<{ model: string; key: Sealed }>(
    `SELECT model, key FROM org_analysis WHERE org_id = $1 AND use = $2`,
    [orgId, use],
  )
  return row ? { model: row.model, sealedKey: row.key } : undefined
}
