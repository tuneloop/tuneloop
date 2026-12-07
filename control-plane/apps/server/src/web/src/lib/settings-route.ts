/**
 * The Settings tab's subtabs, and which one a path shows.
 *
 * Admins and owners manage organization details and members (`organization`),
 * teams (`teams`), GitHub and Jira connections (`integrations`), and AI
 * enrichment/defect tracking (`analysis`), separated from their personal
 * profile and password (`account`). Members and team leads see their own
 * account first, alongside read-only `organization` and `teams` directories.
 */
import type { OrgRole } from './api'
import { isAdmin } from './roles'

export type SettingsTab = 'organization' | 'teams' | 'integrations' | 'analysis' | 'account'

export interface SettingsTabEntry {
  tab: SettingsTab
  label: string
}

const ADMIN_TABS: readonly SettingsTabEntry[] = [
  { tab: 'organization', label: 'Organization' },
  { tab: 'teams', label: 'Teams' },
  { tab: 'integrations', label: 'Integrations' },
  { tab: 'analysis', label: 'Analysis' },
  { tab: 'account', label: 'Your account' },
]

const MEMBER_TABS: readonly SettingsTabEntry[] = [
  { tab: 'account', label: 'Your account' },
  { tab: 'organization', label: 'Organization' },
  { tab: 'teams', label: 'Teams' },
]

export function settingsTabsForRole(role: OrgRole | null | undefined): readonly SettingsTabEntry[] {
  return isAdmin(role) ? ADMIN_TABS : MEMBER_TABS
}

export function defaultSettingsTab(role: OrgRole | null | undefined): SettingsTab {
  return isAdmin(role) ? 'organization' : 'account'
}

export function settingsPath(tab: SettingsTab): string {
  return `/settings/${tab}`
}

/**
 * The Settings subtab a path (and optional query string) resolves to, or `null`
 * for paths outside Settings. Clamps admin-only subtabs (`integrations`,
 * `analysis`) to the viewer's role default when visited by a member or team
 * lead.
 */
export function settingsTabFor(
  path: string,
  role: OrgRole | null | undefined,
  search: string = '',
): SettingsTab | null {
  const admin = isAdmin(role)
  const fallback = defaultSettingsTab(role)
  if (path === '/members') return 'organization'
  if (path === '/teams') return 'teams'
  if (path !== '/settings' && !path.startsWith('/settings/')) return null

  const hasGithubOutcome = search ? new URLSearchParams(search).has('github') : false
  if (path === '/settings') {
    if (admin && hasGithubOutcome) return 'integrations'
    return fallback
  }

  const sub = path.slice('/settings/'.length)
  const allowed = settingsTabsForRole(role)
  return allowed.find((entry) => entry.tab === sub)?.tab ?? fallback
}
