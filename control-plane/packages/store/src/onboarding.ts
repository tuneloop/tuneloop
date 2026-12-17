/**
 * First-run admin onboarding state and step readiness (`docs/internal/onboarding.md` §5).
 *
 * Kept in `org_onboarding` (control-plane migration 024). An organization with
 * no row yet reads as `in_progress` so a fresh signup enters onboarding with no
 * extra insert; creating a study (`studies.ts`) marks it `completed`.
 */
import type { DB } from './db'
import { HARNESSES } from './replay'
import { REBUILT } from './sessions'

export const ONBOARDING_STATUSES = ['in_progress', 'completed', 'skipped'] as const
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number]

export interface OnboardingState {
  status: OnboardingStatus
  hasStudies: boolean
  serverNow: string
  imports: {
    uploadsTotal: number
    uploadsPending: number
    sessionsImported: number
    runnableSessions: number
    reposImported: number
    lastUploadAt: string | null
  }
  capture: {
    requestsCaptured: number
  }
}

export async function readOnboardingSummary(
  db: DB,
  orgId: string,
): Promise<{ onboardingStatus: OnboardingStatus; hasStudies: boolean }> {
  const row = await db.get<{ status: OnboardingStatus | null; hasStudies: boolean }>(
    `SELECT (SELECT status FROM org_onboarding WHERE org_id = $1) AS status,
            EXISTS (SELECT 1 FROM studies WHERE org_id = $1) AS "hasStudies"`,
    [orgId],
  )
  return {
    onboardingStatus: row?.status ?? 'in_progress',
    hasStudies: row?.hasStudies === true,
  }
}

export async function setOnboardingStatus(db: DB, orgId: string, status: OnboardingStatus): Promise<void> {
  await db.run(
    `INSERT INTO org_onboarding (org_id, status, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (org_id) DO UPDATE SET status = EXCLUDED.status, updated_at = now()`,
    [orgId, status],
  )
}

export async function readOnboardingState(db: DB, orgId: string): Promise<OnboardingState> {
  const [summary, uploads, sessions, repos, requests] = await Promise.all([
    readOnboardingSummary(db, orgId),
    db.get<{ total: number; pending: number; lastUploadAt: Date | null; serverNow: Date }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE parsed_at IS NULL)::int AS pending,
              MAX(GREATEST(received_at, COALESCE(parsed_at, received_at))) AS "lastUploadAt",
              now() AS "serverNow"
         FROM session_uploads
        WHERE org_id = $1`,
      [orgId],
    ),
    db.get<{ imported: number; runnable: number }>(
      `SELECT COUNT(*) FILTER (WHERE s.cost_source = 'import')::int AS imported,
              COUNT(*) FILTER (
                WHERE s.cost_source = 'import'
                  AND ${REBUILT}
                  AND s.synthetic IS NULL
                  AND s.source = ANY($2)
              )::int AS runnable
         FROM sessions s
        WHERE s.org_id = $1`,
      [orgId, [...HARNESSES]],
    ),
    db.get<{ n: number }>(
      `SELECT COUNT(DISTINCT repo)::int AS n
         FROM repo_bundles
        WHERE org_id = $1
          AND (taken_at IS NOT NULL OR error IS NULL)`,
      [orgId],
    ),
    // Bounded with LIMIT 100 so a busy org never scans millions of rows during polling.
    db.get<{ n: number }>(
      `SELECT COUNT(*)::int AS n
         FROM (SELECT 1 FROM requests WHERE org_id = $1 LIMIT 100) r`,
      [orgId],
    ),
  ])

  return {
    status: summary.onboardingStatus,
    hasStudies: summary.hasStudies,
    serverNow: (uploads?.serverNow ?? new Date()).toISOString(),
    imports: {
      uploadsTotal: uploads?.total ?? 0,
      uploadsPending: uploads?.pending ?? 0,
      sessionsImported: sessions?.imported ?? 0,
      runnableSessions: sessions?.runnable ?? 0,
      reposImported: repos?.n ?? 0,
      lastUploadAt: uploads?.lastUploadAt ? uploads.lastUploadAt.toISOString() : null,
    },
    capture: {
      requestsCaptured: requests?.n ?? 0,
    },
  }
}
