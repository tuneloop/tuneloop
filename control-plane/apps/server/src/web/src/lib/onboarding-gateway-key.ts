/**
 * Show-once gateway key initialization for Gateway onboarding Step B2 (AL-328).
 *
 * Raw gateway keys are never persisted to `sessionStorage` or `localStorage`.
 * Entering Step B2 inspects existing keys via `GET /api/keys`: if the user has
 * no active `gateway` key yet, it mints `Default` once in memory; otherwise it
 * reports the existing key's prefix so the UI never re-displays a stored secret
 * or mints silent duplicates across Skip / Finish setup or reloads.
 */
import { keys as keysApi, type GatewayKey, type MintedKey } from './api'

export type InitialGatewayKey =
  { kind: 'minted'; key: string; prefix: string } | { kind: 'existing'; name: string; prefix: string }

export interface GatewayKeyDeps {
  listKeys?: () => Promise<{ keys: GatewayKey[]; reconcileSeconds: number }>
  createKey?: (name: string, expiresInDays: number | null) => Promise<MintedKey>
}

export function findExistingGatewayKey(keys: readonly GatewayKey[], userId: string): GatewayKey | null {
  const active = keys.filter((k) => k.kind === 'gateway' && k.state === 'active' && k.user.id === userId)
  if (active.length === 0) return null
  return [...active].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!
}

export async function resolveInitialGatewayKey(userId: string, deps: GatewayKeyDeps = {}): Promise<InitialGatewayKey> {
  const listKeys = deps.listKeys ?? (() => keysApi.list())
  const createKey = deps.createKey ?? ((name, expiresInDays) => keysApi.create(name, expiresInDays))

  const { keys } = await listKeys()
  const existing = findExistingGatewayKey(keys, userId)
  if (existing) {
    return { kind: 'existing', name: existing.name, prefix: existing.prefix }
  }
  const minted = await createKey('Default', null)
  return { kind: 'minted', key: minted.key, prefix: minted.prefix }
}
