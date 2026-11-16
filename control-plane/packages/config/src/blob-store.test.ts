import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { zstdDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { blobWriterFromEnv, localBlobWriter, s3BlobWriter, TooLarge, type S3Like } from './blob-store'

const dirs: string[] = []
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'cp-blobs-'))
  dirs.push(d)
  return d
}
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const body = Buffer.from('a repo bundle, '.repeat(20_000))
const chunked = (b: Buffer) => Readable.from([b.subarray(0, 1000), b.subarray(1000)])

describe('the blob writer', () => {
  it("stores a stream in the gateway's layout: by the sha256 of its bytes, zstd-compressed", async () => {
    const root = scratch()
    const put = await localBlobWriter(root).putStream(chunked(body))
    expect(put).toEqual({ digest: sha(body), bytes: body.length })
    const file = join(root, put.digest.slice(0, 2), `${put.digest.slice(2)}.zst`)
    expect(zstdDecompressSync(readFileSync(file))).toEqual(body)
  })

  it('stores the same bytes once, and leaves nothing behind', async () => {
    const root = scratch()
    const writer = localBlobWriter(root)
    await writer.putStream(chunked(body))
    await writer.putStream(chunked(body))
    expect(readdirSync(join(root, sha(body).slice(0, 2)))).toHaveLength(1)
    expect(readdirSync(join(root, '.incoming'))).toEqual([])
  })

  it('stores nothing of a stream over its limit', async () => {
    const root = scratch()
    await expect(localBlobWriter(root).putStream(chunked(body), { maxBytes: 5000 })).rejects.toBeInstanceOf(TooLarge)
    expect(existsSync(join(root, sha(body).slice(0, 2)))).toBe(false)
    expect(readdirSync(join(root, '.incoming'))).toEqual([])
  })

  it('puts to S3 under the prefix only what the bucket lacks', async () => {
    const puts: Array<{ key: string; bytes: Buffer }> = []
    const held = new Set<string>()
    const client: S3Like = {
      async exists(key) {
        return held.has(key)
      },
      async upload(key, stream) {
        const chunks: Buffer[] = []
        for await (const c of stream) chunks.push(c as Buffer)
        puts.push({ key, bytes: Buffer.concat(chunks) })
        held.add(key)
      },
    }
    const writer = s3BlobWriter('bucket', 'blobs', client, scratch())
    const put = await writer.putStream(chunked(body))
    await writer.putStream(chunked(body))
    expect(puts.map((p) => p.key)).toEqual([`blobs/${put.digest.slice(0, 2)}/${put.digest.slice(2)}.zst`])
    expect(zstdDecompressSync(puts[0]!.bytes)).toEqual(body)
  })

  it('is configured as the gateway and mining are: S3 when a bucket is named, else a folder, else none', () => {
    expect(blobWriterFromEnv({ BLOB_S3_BUCKET: 'b' })?.where).toBe('s3://b/blobs')
    expect(blobWriterFromEnv({ BLOB_S3_BUCKET: 'b', BLOB_S3_PREFIX: 'p' })?.where).toBe('s3://b/p')
    expect(blobWriterFromEnv({ ROUTER_BLOB_DIR: '/data/blobs' })?.where).toBe('/data/blobs')
    expect(blobWriterFromEnv({})).toBeNull()
  })
})
