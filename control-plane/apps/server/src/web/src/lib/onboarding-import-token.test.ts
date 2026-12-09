import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  prepareImportCommand,
  readCachedImportCommand,
  resetImportCommandCacheForTest,
  type ImportCommandDeps,
  type ImportCommandInfo,
  type StorageLike,
} from './onboarding-import-token'

function makeStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

describe('onboarding-import-token', () => {
  beforeEach(() => {
    resetImportCommandCacheForTest()
  })

  it('pre-mints once and serves the cached command immediately on subsequent reads', async () => {
    const storage = makeStorage()
    const deps: ImportCommandDeps = {
      fetchClient: vi.fn(async () => ({ client: 'pkg.tgz', server: 'http://localhost:4400' })),
      mintToken: vi.fn(async () => ({ token: 'tl_imp_first' })),
      storage,
    }

    const first = await prepareImportCommand('u1', deps)
    expect(first).toEqual({
      client: 'pkg.tgz',
      server: 'http://localhost:4400',
      token: 'tl_imp_first',
    })
    expect(readCachedImportCommand('u1', storage)).toEqual(first)

    const second = await prepareImportCommand('u1', deps)
    expect(second).toEqual(first)
    expect(deps.fetchClient).toHaveBeenCalledTimes(1)
    expect(deps.mintToken).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent calls for the same user (e.g. Welcome pre-mint + clicking Let’s go mid-flight)', async () => {
    const storage = makeStorage()
    let resolveMint!: (value: { token: string }) => void
    const deps: ImportCommandDeps = {
      fetchClient: vi.fn(async () => ({ client: 'pkg.tgz', server: 'http://localhost:4400' })),
      mintToken: vi.fn(
        () =>
          new Promise<{ token: string }>((resolve) => {
            resolveMint = resolve
          }),
      ),
      storage,
    }

    const p1 = prepareImportCommand('u1', deps)
    const p2 = prepareImportCommand('u1', deps)
    await Promise.resolve()

    resolveMint({ token: 'tl_imp_shared' })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(r2)
    expect(r1.token).toBe('tl_imp_shared')
    expect(deps.fetchClient).toHaveBeenCalledTimes(1)
    expect(deps.mintToken).toHaveBeenCalledTimes(1)
  })

  it('clears the in-flight entry after a failure so a subsequent attempt retries cleanly', async () => {
    const storage = makeStorage()
    const mintToken = vi
      .fn<() => Promise<{ token: string }>>()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ token: 'tl_imp_retry' })
    const deps: ImportCommandDeps = {
      fetchClient: vi.fn(async () => ({ client: 'pkg.tgz', server: 'http://localhost:4400' })),
      mintToken,
      storage,
    }

    await expect(prepareImportCommand('u1', deps)).rejects.toThrow('network blip')
    expect(readCachedImportCommand('u1', storage)).toBeNull()

    const recovered = await prepareImportCommand('u1', deps)
    expect(recovered.token).toBe('tl_imp_retry')
    expect(mintToken).toHaveBeenCalledTimes(2)
  })

  it('bypasses cache and overwrites it when forceNew is true', async () => {
    const storage = makeStorage()
    const mintToken = vi
      .fn<() => Promise<{ token: string }>>()
      .mockResolvedValueOnce({ token: 'tl_imp_old' })
      .mockResolvedValueOnce({ token: 'tl_imp_new' })
    const deps: ImportCommandDeps = {
      fetchClient: vi.fn(async () => ({ client: 'pkg.tgz', server: 'http://localhost:4400' })),
      mintToken,
      storage,
    }

    const first = await prepareImportCommand('u1', deps)
    expect(first.token).toBe('tl_imp_old')

    const regenerated = await prepareImportCommand('u1', { ...deps, forceNew: true })
    expect(regenerated.token).toBe('tl_imp_new')
    expect(readCachedImportCommand('u1', storage)?.token).toBe('tl_imp_new')
    expect(mintToken).toHaveBeenCalledTimes(2)
  })

  it('does not mint an orphan token when fetchClient fails, and preserves minted key id', async () => {
    const storage = makeStorage()
    const mintToken = vi.fn(async () => ({ id: 'key_123', token: 'tl_imp_kept' }))
    await expect(
      prepareImportCommand('u1', {
        fetchClient: vi.fn(async () => {
          throw new Error('503 no import client')
        }),
        mintToken,
        storage,
      }),
    ).rejects.toThrow('503 no import client')
    expect(mintToken).not.toHaveBeenCalled()

    const ok = await prepareImportCommand('u1', {
      fetchClient: vi.fn(async () => ({ client: 'pkg.tgz', server: 'http://localhost:4400' })),
      mintToken,
      storage,
    })
    expect(ok).toEqual({
      id: 'key_123',
      client: 'pkg.tgz',
      server: 'http://localhost:4400',
      token: 'tl_imp_kept',
    })
    expect(readCachedImportCommand('u1', storage)?.id).toBe('key_123')
  })

  it('keeps an in-memory fallback when sessionStorage throws', async () => {
    const brokenStorage: StorageLike = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    const deps: ImportCommandDeps = {
      fetchClient: vi.fn(async () => ({ client: 'pkg.tgz', server: 'http://localhost:4400' })),
      mintToken: vi.fn(async () => ({ token: 'tl_imp_mem' })),
      storage: brokenStorage,
    }

    const minted: ImportCommandInfo = await prepareImportCommand('u1', deps)
    expect(readCachedImportCommand('u1', brokenStorage)).toEqual(minted)
    await prepareImportCommand('u1', deps)
    expect(deps.mintToken).toHaveBeenCalledTimes(1)
  })
})
