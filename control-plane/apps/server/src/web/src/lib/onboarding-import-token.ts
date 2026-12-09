/**
 * Cached, deduplicated import-command minting for onboarding.
 *
 * Pre-minting runs in the background on the Welcome screen so the `npx`
 * command is already ready when the user clicks `Let's go`. Caching in
 * `sessionStorage` (with an in-memory fallback for restricted storage) avoids
 * minting orphan tokens across reloads, and tracking in-flight promises per
 * user ensures clicking through mid-mint shares the single request.
 */
import { imports as importsApi } from './api'

export interface ImportCommandInfo {
  id?: string
  client: string
  server: string
  token: string
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface ImportCommandDeps {
  fetchClient?: () => Promise<{ client: string; server: string }>
  mintToken?: () => Promise<{ id?: string; token: string }>
  storage?: StorageLike | null
}

const memoryCache = new Map<string, ImportCommandInfo>()
const inFlight = new Map<string, Promise<ImportCommandInfo>>()

function cacheKey(userId: string): string {
  return `tl_onboarding_import_token_${userId}`
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch {
    return null
  }
}

export function readCachedImportCommand(
  userId: string,
  storage: StorageLike | null = defaultStorage(),
): ImportCommandInfo | null {
  try {
    const raw = storage?.getItem(cacheKey(userId))
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ImportCommandInfo>
      if (parsed.client && parsed.server && parsed.token) {
        return {
          ...(parsed.id ? { id: parsed.id } : {}),
          client: parsed.client,
          server: parsed.server,
          token: parsed.token,
        }
      }
    }
  } catch {
    // Fall back to in-memory cache when storage access throws.
  }
  return memoryCache.get(userId) ?? null
}

export function writeCachedImportCommand(
  userId: string,
  value: ImportCommandInfo,
  storage: StorageLike | null = defaultStorage(),
): void {
  memoryCache.set(userId, value)
  try {
    storage?.setItem(cacheKey(userId), JSON.stringify(value))
  } catch {
    // Ignore private-mode storage errors; in-memory cache still holds the token.
  }
}

export async function prepareImportCommand(
  userId: string,
  options: ImportCommandDeps & { forceNew?: boolean } = {},
): Promise<ImportCommandInfo> {
  const {
    forceNew = false,
    fetchClient = () => importsApi.client(),
    mintToken = () => importsApi.mintToken(),
    storage = defaultStorage(),
  } = options

  if (!forceNew) {
    const cached = readCachedImportCommand(userId, storage)
    if (cached) return cached
    const pending = inFlight.get(userId)
    if (pending) return pending
  }

  // Fetch client metadata first so a 503 (no bundled import client) never mints an orphan token.
  const request: Promise<ImportCommandInfo> = fetchClient().then(async (client) => {
    const minted = await mintToken()
    const next: ImportCommandInfo = {
      ...(minted.id ? { id: minted.id } : {}),
      client: client.client,
      server: client.server,
      token: minted.token,
    }
    if (inFlight.get(userId) === request) {
      writeCachedImportCommand(userId, next, storage)
    }
    return next
  })

  inFlight.set(userId, request)
  try {
    return await request
  } finally {
    if (inFlight.get(userId) === request) {
      inFlight.delete(userId)
    }
  }
}

export function resetImportCommandCacheForTest(): void {
  memoryCache.clear()
  inFlight.clear()
}
