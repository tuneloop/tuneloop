/**
 * The policy module, which is pure and therefore testable exhaustively.
 *
 * The cases worth writing down are the escalations: an admin minting an owner,
 * an admin demoting one, and anybody leaving the organization with nobody who
 * can administer it. Each is a way for the three roles to collapse into two.
 */
import { describe, expect, it } from 'vitest'
import {
  canActOnMember,
  canManageStudy,
  canManageTeams,
  canOpenSession,
  canReadAllSessions,
  canReadStudies,
  isTeamLead,
  resolveMetricScope,
  canEditConfig,
  canGrantRole,
  canManageKeys,
  canManageMembers,
  canManageOrg,
  canReadConfig,
  canReadKeys,
  canRevokeKey,
  wouldStrandOrg,
  type Viewer,
} from './policy'

const owner: Viewer = { userId: 'u_owner', orgId: 'org_1', role: 'owner' }
const admin: Viewer = { userId: 'u_admin', orgId: 'org_1', role: 'admin' }
const member: Viewer = { userId: 'u_member', orgId: 'org_1', role: 'member' }

describe('what each role may do', () => {
  it('every role reads configuration and studies; creators and admins manage a study', () => {
    const lead: Viewer = { userId: 'u_lead', orgId: 'org_1', role: 'team-lead', teamId: 'team_a' }
    for (const v of [owner, admin, lead, member]) {
      expect(canReadConfig(v)).toBe(true)
      expect(canReadStudies(v)).toBe(true)
    }
    expect(canManageStudy(member, { createdBy: member.userId })).toBe(true)
    expect(canManageStudy(member, { createdBy: owner.userId })).toBe(false)
    expect(canManageStudy(lead, { createdBy: lead.userId })).toBe(true)
    expect(canManageStudy(lead, { createdBy: owner.userId })).toBe(false)
    expect(canManageStudy(admin, { createdBy: member.userId })).toBe(true)
    expect(canManageStudy(owner, { createdBy: member.userId })).toBe(true)
  })

  it('a member cannot edit configuration or manage other members', () => {
    expect(canEditConfig(member)).toBe(false)
    expect(canManageKeys(member)).toBe(false)
    expect(canManageMembers(member)).toBe(false)
    expect(canManageOrg(member)).toBe(false)
  })

  /**
   * Every key belongs to a person, and a person may hold their own: a member
   * mints and revokes keys for themselves and for nobody else. Seeing which
   * keys exist is wider still, for the reason on `canReadKeys`.
   */
  it('a member reads keys and revokes only their own', () => {
    expect(canReadKeys(member)).toBe(true)
    expect(canManageKeys(member)).toBe(false)
    expect(canRevokeKey(member, { userId: member.userId })).toBe(true)
    expect(canRevokeKey(member, { userId: owner.userId })).toBe(false)
  })

  it('an owner or admin revokes keys for anyone', () => {
    for (const viewer of [admin, owner]) {
      expect(canReadKeys(viewer)).toBe(true)
      expect(canManageKeys(viewer)).toBe(true)
      expect(canRevokeKey(viewer, { userId: member.userId })).toBe(true)
    }
  })

  it('an admin runs the configuration but not the organization', () => {
    expect(canEditConfig(admin)).toBe(true)
    expect(canManageKeys(admin)).toBe(true)
    expect(canManageMembers(admin)).toBe(true)
    expect(canManageOrg(admin)).toBe(false)
  })
})

describe('ownership cannot be reached sideways', () => {
  it('an admin cannot grant it', () => {
    expect(canGrantRole(admin, 'owner')).toBe(false)
    expect(canGrantRole(admin, 'admin')).toBe(true)
    expect(canGrantRole(owner, 'owner')).toBe(true)
  })

  it('an admin cannot act on an owner', () => {
    expect(canActOnMember(admin, { id: 'u_other_owner', role: 'owner' })).toBe(false)
    expect(canActOnMember(owner, { id: 'u_other_owner', role: 'owner' })).toBe(true)
  })

  it('nobody acts on themselves through the member routes', () => {
    expect(canActOnMember(owner, { id: owner.userId, role: 'owner' })).toBe(false)
    expect(canActOnMember(admin, { id: admin.userId, role: 'admin' })).toBe(false)
  })

  it('a member cannot act on anyone', () => {
    expect(canActOnMember(member, { id: 'u_admin', role: 'admin' })).toBe(false)
  })
})

describe('an organization keeps an owner', () => {
  it('refuses the change that takes the last owner seat', () => {
    expect(wouldStrandOrg({ role: 'owner' }, { to: 'admin' }, 1)).toBe(true)
    expect(wouldStrandOrg({ role: 'owner' }, { remove: true }, 1)).toBe(true)
  })

  it('allows it when somebody else holds the seat', () => {
    expect(wouldStrandOrg({ role: 'owner' }, { to: 'admin' }, 2)).toBe(false)
    expect(wouldStrandOrg({ role: 'owner' }, { remove: true }, 2)).toBe(false)
  })

  it('says nothing about a target who is not an owner', () => {
    expect(wouldStrandOrg({ role: 'admin' }, { remove: true }, 1)).toBe(false)
    expect(wouldStrandOrg({ role: 'member' }, { to: 'admin' }, 0)).toBe(false)
  })

  it('an owner staying an owner is not a change', () => {
    expect(wouldStrandOrg({ role: 'owner' }, { to: 'owner' }, 1)).toBe(false)
  })
})

describe('team leads (docs/internal/metrics.md §2)', () => {
  const lead: Viewer = { userId: 'u_lead', orgId: 'org_1', role: 'team-lead', teamId: 'team_a' }
  const teamless: Viewer = { userId: 'u_lead2', orgId: 'org_1', role: 'team-lead', teamId: null }

  it('is a member everywhere but their team: no config, no members, no keys of others', () => {
    expect(canReadConfig(lead)).toBe(true)
    expect(canEditConfig(lead)).toBe(false)
    expect(canManageMembers(lead)).toBe(false)
    expect(canManageKeys(lead)).toBe(false)
    expect(canManageTeams(lead)).toBe(false)
    expect(canReadAllSessions(lead)).toBe(false)
  })

  it("opens their team's sessions and their own, and no one else's", () => {
    expect(canOpenSession(lead, { ownerId: 'u_x', teamId: 'team_a' })).toBe(true)
    expect(canOpenSession(lead, { ownerId: 'u_lead', teamId: null })).toBe(true)
    expect(canOpenSession(lead, { ownerId: 'u_x', teamId: 'team_b' })).toBe(false)
    expect(canOpenSession(lead, { ownerId: 'u_x', teamId: null })).toBe(false)
    expect(canOpenSession(member, { ownerId: 'u_x', teamId: 'team_a' })).toBe(false)
    expect(canOpenSession(admin, { ownerId: 'u_x', teamId: 'team_b' })).toBe(true)
  })

  it('on no team, is treated as a member', () => {
    expect(isTeamLead(teamless)).toBe(false)
    expect(canOpenSession(teamless, { ownerId: 'u_x', teamId: null })).toBe(false)
  })

  it('an admin may grant the role; nobody below admin may', () => {
    expect(canGrantRole(admin, 'team-lead')).toBe(true)
    expect(canGrantRole(lead, 'member')).toBe(false)
  })
})

describe('whose numbers (resolveMetricScope, docs/internal/metrics.md §3)', () => {
  const lead: Viewer = { userId: 'u_lead', orgId: 'org_1', role: 'team-lead', teamId: 'team_a' }

  it('an owner or admin gets the organization, or the team or person asked for', () => {
    expect(resolveMetricScope(admin)).toEqual({ team: null, userId: null })
    expect(resolveMetricScope(owner, { team: 'team_b' })).toEqual({ team: 'team_b', userId: null })
    expect(resolveMetricScope(admin, { team: 'none', user: 'u_x' })).toEqual({ team: 'none', userId: 'u_x' })
  })

  it("a team lead gets their team, whatever was asked; a person only when they're on it", () => {
    expect(resolveMetricScope(lead)).toEqual({ team: 'team_a', userId: null })
    expect(resolveMetricScope(lead, { team: 'team_b' })).toEqual({ team: 'team_a', userId: null })
    expect(resolveMetricScope(lead, { user: 'u_x' }, { requestedUserOnTeam: false })).toEqual({
      team: 'team_a',
      userId: null,
    })
    expect(resolveMetricScope(lead, { user: 'u_x' }, { requestedUserOnTeam: true })).toEqual({
      team: 'team_a',
      userId: 'u_x',
    })
  })

  it('a member, and a lead on no team, get themselves, whatever was asked', () => {
    expect(resolveMetricScope(member, { team: 'team_a', user: 'u_x' })).toEqual({ team: null, userId: 'u_member' })
    expect(
      resolveMetricScope({ userId: 'u_l', orgId: 'org_1', role: 'team-lead', teamId: null }, { team: 'team_a' }),
    ).toEqual({ team: null, userId: 'u_l' })
  })
})
