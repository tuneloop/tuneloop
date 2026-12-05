import type { OnboardingStateResponse, SessionListItem } from './api'

/**
 * Grace window after the most recent transcript upload/parse while
 * `npx tuneloop-import` bundles and uploads git repositories (`POST /api/import/repos`).
 */
export const REPO_BUNDLE_GRACE_MS = 30_000

export type ImportStepState = 'waiting' | 'uploading' | 'no_runnable' | 'ready'

export function isWaitingForRepoBundles(
  imports: OnboardingStateResponse['imports'],
  nowMs: number = Date.now(),
): boolean {
  if (imports.uploadsPending > 0) return false
  if (imports.reposImported >= 1 || imports.runnableSessions === 0) return false
  if (!imports.lastUploadAt) return false
  const lastMs = Date.parse(imports.lastUploadAt)
  if (!Number.isFinite(lastMs)) return false
  return nowMs - lastMs < REPO_BUNDLE_GRACE_MS
}

export function importStepState(
  imports: OnboardingStateResponse['imports'],
  nowMs: number = Date.now(),
): ImportStepState {
  if (imports.runnableSessions >= 1 && imports.reposImported >= 1) return 'ready'
  if (imports.uploadsTotal === 0 && imports.sessionsImported === 0) return 'waiting'
  if (imports.uploadsPending > 0) return 'uploading'
  if (isWaitingForRepoBundles(imports, nowMs)) return 'uploading'
  return 'no_runnable'
}

export function isLocalDockerInstall(hostname: string, offersDocker: boolean): boolean {
  return offersDocker && (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]')
}

export type InitialReplayStep = 'welcome' | 1 | 2

export function initialReplayStep(imports: OnboardingStateResponse['imports']): InitialReplayStep {
  if (imports.runnableSessions >= 1 && imports.reposImported >= 1) return 2
  if (imports.uploadsTotal > 0 || imports.sessionsImported > 0) return 1
  return 'welcome'
}

/**
 * Pick `count` sessions for onboarding presets, preferring sessions that
 * actually ran tool calls over zero-tool prompts while keeping newest-first
 * order. Falls back to remaining runnable sessions when fewer than `count`
 * ran tools.
 */
export function pickPresetSessions(sessions: SessionListItem[], count: 1 | 3): SessionListItem[] {
  const withTools = sessions.filter((s) => (s.nToolCalls ?? 0) >= 1)
  if (withTools.length >= count) return withTools.slice(0, count)
  const withoutTools = sessions.filter((s) => (s.nToolCalls ?? 0) < 1)
  return [...withTools, ...withoutTools].slice(0, count)
}
