import { describe, expect, it } from 'vitest'
import { defaultSettingsTab, settingsPath, settingsTabFor, settingsTabsForRole } from './settings-route'

describe('settings-route', () => {
  it('exposes 5 tabs for admins and owners, defaulting /settings to organization', () => {
    expect(settingsTabsForRole('owner').map((t) => t.tab)).toEqual([
      'organization',
      'teams',
      'integrations',
      'analysis',
      'account',
    ])
    expect(settingsTabsForRole('admin').map((t) => t.tab)).toEqual([
      'organization',
      'teams',
      'integrations',
      'analysis',
      'account',
    ])
    expect(defaultSettingsTab('owner')).toBe('organization')
    expect(settingsTabFor('/settings', 'admin')).toBe('organization')
  })

  it('exposes account, organization, and teams for members and team leads, defaulting /settings to account', () => {
    expect(settingsTabsForRole('member').map((t) => t.tab)).toEqual(['account', 'organization', 'teams'])
    expect(settingsTabsForRole('team-lead').map((t) => t.tab)).toEqual(['account', 'organization', 'teams'])
    expect(defaultSettingsTab('member')).toBe('account')
    expect(settingsTabFor('/settings', 'member')).toBe('account')
    expect(settingsTabFor('/settings', 'team-lead')).toBe('account')
  })

  it('resolves deep links, legacy paths, and GitHub callback queries while clamping admin-only subtabs', () => {
    expect(settingsPath('teams')).toBe('/settings/teams')
    expect(settingsTabFor('/settings/teams', 'member')).toBe('teams')
    expect(settingsTabFor('/settings/organization', 'member')).toBe('organization')
    expect(settingsTabFor('/members', 'admin')).toBe('organization')
    expect(settingsTabFor('/members', 'member')).toBe('organization')
    expect(settingsTabFor('/teams', 'team-lead')).toBe('teams')

    // Admin-only tabs clamp to account for non-admins.
    expect(settingsTabFor('/settings/integrations', 'admin')).toBe('integrations')
    expect(settingsTabFor('/settings/integrations', 'member')).toBe('account')
    expect(settingsTabFor('/settings/analysis', 'team-lead')).toBe('account')

    // Legacy /settings?github=... callbacks land on integrations for admins.
    expect(settingsTabFor('/settings', 'owner', '?github=connected')).toBe('integrations')
    expect(settingsTabFor('/settings/integrations', 'owner', '?github=connected')).toBe('integrations')
    expect(settingsTabFor('/settings', 'member', '?github=forbidden')).toBe('account')

    // Unknown subtabs fall back to role default; non-settings paths return null.
    expect(settingsTabFor('/settings/unknown', 'admin')).toBe('organization')
    expect(settingsTabFor('/settings/unknown', 'member')).toBe('account')
    expect(settingsTabFor('/gateway/keys', 'owner')).toBeNull()
  })
})
