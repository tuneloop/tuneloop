import { describe, expect, it, vi } from 'vitest'
import type { GatewayKey } from './api'
import { findExistingGatewayKey, resolveInitialGatewayKey } from './onboarding-gateway-key'

function makeKey(overrides: Partial<GatewayKey> & Pick<GatewayKey, 'id' | 'name' | 'prefix'>): GatewayKey {
  return {
    kind: 'gateway',
    createdAt: '2026-12-05T00:00:00Z',
    expiresAt: null,
    revokedAt: null,
    state: 'active',
    user: { id: 'u1', email: 'admin@example.com', name: 'Admin' },
    ...overrides,
  }
}

describe('findExistingGatewayKey', () => {
  it('ignores import tokens, revoked/expired keys, and other users keys', () => {
    const keys: GatewayKey[] = [
      makeKey({ id: 'k_imp', name: 'Import', prefix: 'tl_imp_1111', kind: 'import' }),
      makeKey({ id: 'k_rev', name: 'Old', prefix: 'tl_sk_2222', state: 'revoked', revokedAt: '2026-12-05T01:00:00Z' }),
      makeKey({ id: 'k_exp', name: 'Expired', prefix: 'tl_sk_3333', state: 'expired' }),
      makeKey({ id: 'k_other', name: 'Teammate', prefix: 'tl_sk_4444', user: { id: 'u2', email: 'b@x', name: null } }),
    ]
    expect(findExistingGatewayKey(keys, 'u1')).toBeNull()
  })

  it('returns the newest active gateway key owned by the user', () => {
    const older = makeKey({ id: 'k1', name: 'Default', prefix: 'tl_sk_1111', createdAt: '2026-12-04T10:00:00Z' })
    const newer = makeKey({ id: 'k2', name: 'Laptop', prefix: 'tl_sk_2222', createdAt: '2026-12-05T10:00:00Z' })
    expect(findExistingGatewayKey([older, newer], 'u1')).toEqual(newer)
  })
})

describe('resolveInitialGatewayKey', () => {
  it('auto-mints Default when the user has no active gateway key', async () => {
    const listKeys = vi.fn(async () => ({
      keys: [makeKey({ id: 'k_imp', name: 'Import', prefix: 'tl_imp_aaa', kind: 'import' })],
      reconcileSeconds: 30,
    }))
    const createKey = vi.fn(async () => ({
      ...makeKey({ id: 'k_new', name: 'Default', prefix: 'tl_sk_9999' }),
      key: 'tl_sk_9999_secret',
    }))

    const result = await resolveInitialGatewayKey('u1', { listKeys, createKey })
    expect(result).toEqual({ kind: 'minted', key: 'tl_sk_9999_secret', prefix: 'tl_sk_9999' })
    expect(createKey).toHaveBeenCalledWith('Default', null)
  })

  it('returns existing key metadata without minting a duplicate when an active gateway key already exists', async () => {
    const listKeys = vi.fn(async () => ({
      keys: [makeKey({ id: 'k_existing', name: 'Default', prefix: 'tl_sk_abcd' })],
      reconcileSeconds: 30,
    }))
    const createKey = vi.fn()

    const result = await resolveInitialGatewayKey('u1', { listKeys, createKey })
    expect(result).toEqual({ kind: 'existing', name: 'Default', prefix: 'tl_sk_abcd' })
    expect(createKey).not.toHaveBeenCalled()
  })
})
