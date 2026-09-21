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
  canEditConfig,
  canGrantRole,
  canManageKeys,
  canManageMembers,
  canManageOrg,
  canReadConfig,
  canReadKeys,
  wouldStrandOrg,
  type Viewer,
} from './policy'

const owner: Viewer = { userId: 'u_owner', orgId: 'org_1', role: 'owner' }
const admin: Viewer = { userId: 'u_admin', orgId: 'org_1', role: 'admin' }
const member: Viewer = { userId: 'u_member', orgId: 'org_1', role: 'member' }

describe('what each role may do', () => {
  it('every role reads configuration', () => {
    for (const v of [owner, admin, member]) expect(canReadConfig(v)).toBe(true)
  })

  it('a member edits nothing and mints nothing', () => {
    expect(canEditConfig(member)).toBe(false)
    expect(canManageKeys(member)).toBe(false)
    expect(canManageMembers(member)).toBe(false)
    expect(canManageOrg(member)).toBe(false)
  })

  /**
   * Seeing which keys exist is not minting one. The split is deliberate and
   * the reason is on `canReadKeys`: the usage screen already reports spend per
   * key, by name, to every member -- so refusing the list would hide nothing
   * and would put a boundary somewhere it does not hold.
   */
  it('a member sees which keys exist and creates none', () => {
    expect(canReadKeys(member)).toBe(true)
    expect(canManageKeys(member)).toBe(false)
    for (const viewer of [admin, owner]) {
      expect(canReadKeys(viewer)).toBe(true)
      expect(canManageKeys(viewer)).toBe(true)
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
