/**
 * Writing to the gateway's blob store from the control plane (docs/internal/local-session-import.md, piece 6): a repo an
 * import sends, as a git bundle, which the mining worker reads by its digest into the organization's mirror.
 *
 * **Into the store itself, not through the gateway** (`blobs.ts` reads through it): a bundle is the size of a repo's
 * history, and the gateway's pod is kept small. The layout is `crates/core/src/blob.rs`'s, so every reader takes
 * what is written here: a blob named by the sha256 of its bytes and kept zstd-compressed, at
 * `<root>/<2 hex>/<62 hex>.zst` on disk or `<prefix>/<2 hex>/<62 hex>.zst` in S3.
 *
 * **Configured as the gateway and mining are**: `BLOB_S3_BUCKET` (and `BLOB_S3_PREFIX`, default `blobs`), else
 * `ROUTER_BLOB_DIR`. Unlike them the control plane has no default folder: it writes for another process to read, and
 * a folder the two don't share would lose every bundle without a word.
 *
 * **A stream is named only once it is whole.** It goes to a temporary file as it arrives, hashed and compressed on
 * the way, and only then into the store, so nothing of a stream cut short or over its limit is ever stored, a large
 * one is never held in memory, and no partial object is left for a delete the store's credentials may not allow.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { constants, createZstdCompress } from 'node:zlib'

/** The gateway's compression level (`blob.rs`). */
const LEVEL = 3

export interface Put {
  /** sha256 of the bytes, in lowercase hex: the blob's name. */
  digest: string
  bytes: number
}

export interface BlobWriter {
  /** Where it writes, for a log line. */
  readonly where: string
  /** The stream's bytes into the store. Rejects with `TooLarge`, storing nothing, past `maxBytes`. */
  putStream(source: Readable, options?: { maxBytes?: number }): Promise<Put>
}

/** A stream past its limit. */
export class TooLarge extends Error {
  constructor(readonly maxBytes: number) {
    super(`larger than ${maxBytes} bytes`)
    this.name = 'TooLarge'
  }
}

/** What the S3 writer needs of a bucket; the SDK's by default, a fake in tests. */
export interface S3Like {
  exists(key: string): Promise<boolean>
  upload(key: string, body: Readable): Promise<void>
}

/** `source` into `file`, zstd-compressed, with the digest and length of what came in. */
async function compressInto(source: Readable, file: string, maxBytes: number | undefined): Promise<Put> {
  const hash = createHash('sha256')
  let bytes = 0
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      if (maxBytes !== undefined && bytes > maxBytes) return done(new TooLarge(maxBytes))
      hash.update(chunk)
      done(null, chunk)
    },
  })
  const zstd = createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: LEVEL } })
  await pipeline(source, tap, zstd, createWriteStream(file))
  return { digest: hash.digest('hex'), bytes }
}

const fanned = (digest: string) => [digest.slice(0, 2), `${digest.slice(2)}.zst`] as const

export function localBlobWriter(root: string): BlobWriter {
  return {
    where: root,
    async putStream(source, options = {}) {
      // Beside the blobs, so the last step is a rename on one filesystem.
      const incoming = join(root, '.incoming')
      await mkdir(incoming, { recursive: true })
      const part = join(incoming, `${randomUUID()}.part`)
      try {
        const put = await compressInto(source, part, options.maxBytes)
        const [fan, rest] = fanned(put.digest)
        const file = join(root, fan, rest)
        if (!(await present(file))) {
          await mkdir(join(root, fan), { recursive: true })
          await rename(part, file)
        }
        return put
      } finally {
        await rm(part, { force: true })
      }
    },
  }
}

export function s3BlobWriter(bucket: string, prefix: string, client?: S3Like, scratch: string = tmpdir()): BlobWriter {
  let s3: Promise<S3Like> | null = client ? Promise.resolve(client) : null
  return {
    where: `s3://${bucket}/${prefix}`,
    async putStream(source, options = {}) {
      const dir = await mkdtemp(join(scratch, 'cp-blob-'))
      try {
        const part = join(dir, 'blob.zst')
        const put = await compressInto(source, part, options.maxBytes)
        const key = `${prefix}/${fanned(put.digest).join('/')}`
        s3 ??= sdkClient(bucket)
        const store = await s3
        if (!(await store.exists(key))) await store.upload(key, createReadStream(part))
        return put
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

/** The writer the environment names, or null when it names no store. */
export function blobWriterFromEnv(env: NodeJS.ProcessEnv = process.env): BlobWriter | null {
  const bucket = env.BLOB_S3_BUCKET?.trim()
  if (bucket) return s3BlobWriter(bucket, env.BLOB_S3_PREFIX?.trim() || 'blobs')
  const dir = env.ROUTER_BLOB_DIR?.trim()
  return dir ? localBlobWriter(dir) : null
}

async function present(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

/** The SDK, loaded only by a deployment that writes to S3. Credentials and region from the environment (IRSA). */
async function sdkClient(bucket: string): Promise<S3Like> {
  const { S3Client, HeadObjectCommand } = await import('@aws-sdk/client-s3')
  const { Upload } = await import('@aws-sdk/lib-storage')
  const client = new S3Client({})
  return {
    async exists(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
        return true
      } catch (err) {
        if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false
        throw err
      }
    },
    async upload(key, body) {
      await new Upload({ client, params: { Bucket: bucket, Key: key, Body: body } }).done()
    },
  }
}
