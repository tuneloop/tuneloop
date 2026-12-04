import type { OnboardingStateResponse, SessionListItem } from './api'

export type ImportStepState = 'waiting' | 'uploading' | 'no_runnable' | 'ready'

export function importStepState(imports: OnboardingStateResponse['imports']): ImportStepState {
  if (imports.runnableSessions >= 1 && imports.reposImported >= 1) return 'ready'
  if (imports.uploadsTotal === 0 && imports.sessionsImported === 0) return 'waiting'
  if (imports.uploadsPending > 0) return 'uploading'
  return 'no_runnable'
}

export function initialReplayStep(imports: OnboardingStateResponse['imports']): 1 | 2 {
  return imports.runnableSessions >= 1 && imports.reposImported >= 1 ? 2 : 1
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

function rewriteLoopbackForDocker(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      u.hostname = 'host.docker.internal'
      return u.toString().replace(/\/+$/, rawUrl.endsWith('/') ? '/' : '')
    }
    return rawUrl
  } catch {
    return rawUrl
  }
}

/**
 * Fallback command for hosts without Node 22+: runs `npx` inside `node:22-slim`
 * mounting `$HOME` read-only and mapping `host.docker.internal` so both macOS
 * Docker Desktop and Linux Docker Engine reach the control plane.
 */
export function dockerImportCommand(clientUrl: string, serverUrl: string, token: string): string {
  const containerClient = rewriteLoopbackForDocker(clientUrl)
  const containerServer = rewriteLoopbackForDocker(serverUrl)
  return [
    'docker run --rm --add-host=host.docker.internal:host-gateway -v "$HOME:/root:ro" node:22-slim',
    `npx -y ${containerClient} --server ${containerServer} --token ${token}`,
  ].join(' ')
}
