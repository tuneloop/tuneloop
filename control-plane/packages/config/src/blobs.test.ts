/**
 * The gateway's blob store, as the control plane reads it: by digest, through
 * `/internal/blobs/:digest` and the token the validator takes.
 */
import { describe, expect, it } from 'vitest'
import { BlobsUnavailable, httpBlobReader } from './blobs'

const DIGEST = 'a'.repeat(64)

function reader(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const seen: Array<{ url: string; auth: string | null }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get('authorization') })
    return answer(url, init)
  }) as unknown as typeof fetch
  return { seen, blobs: httpBlobReader({ baseUrl: 'http://gateway:4000/', token: 'tok', fetchImpl }) }
}

describe('reading a blob from the gateway', () => {
  it('asks for it by digest with the token, and gives back its bytes', async () => {
    const { seen, blobs } = reader(() => new Response('diff --git a/x b/x\n'))
    expect((await blobs.read(DIGEST))?.toString()).toBe('diff --git a/x b/x\n')
    expect(seen).toEqual([{ url: `http://gateway:4000/internal/blobs/${DIGEST}`, auth: 'Bearer tok' }])
  })

  it('is null for a blob the store does not hold', async () => {
    const { blobs } = reader(() => new Response('{}', { status: 404 }))
    expect(await blobs.read(DIGEST)).toBeNull()
  })

  it('is unavailable when the gateway refuses, fails or cannot be reached', async () => {
    await expect(reader(() => new Response('{}', { status: 401 })).blobs.read(DIGEST)).rejects.toThrow(
      /TUNELOOP_CONFIG_KEY/,
    )
    await expect(reader(() => new Response('{}', { status: 502 })).blobs.read(DIGEST)).rejects.toBeInstanceOf(
      BlobsUnavailable,
    )
    await expect(
      reader(() => {
        throw new TypeError('fetch failed')
      }).blobs.read(DIGEST),
    ).rejects.toBeInstanceOf(BlobsUnavailable)
  })
})
