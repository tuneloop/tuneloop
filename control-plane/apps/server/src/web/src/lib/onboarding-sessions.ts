import type { OnboardingStateResponse, SessionListItem } from './api'

export type ImportStepState = 'waiting' | 'uploading' | 'no_runnable' | 'ready'

export function importStepState(imports: OnboardingStateResponse['imports']): ImportStepState {
  if (imports.runnableSessions >= 1 && imports.reposImported >= 1) return 'ready'
  if (imports.uploadsTotal === 0 && imports.sessionsImported === 0) return 'waiting'
  if (imports.uploadsPending > 0) return 'uploading'
  return 'no_runnable'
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
