/**
 * Reading a blob a row names from the gateway's blob store, for the routes
 * that show one: a study run's, or a session reference's patch.
 *
 * The gateway cannot scope a read by organization itself, so a route reads
 * only a digest its own organization's row names, and looks that up first.
 */
import { gunzipSync } from 'node:zlib'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { BlobsUnavailable, type BlobReader } from '@tuneloop/cp-config'
import { buildTranscript, type SessionDoc } from '@tuneloop/cp-store'

/** The most of a blob a page is sent: a patch or an output longer than this is cut. */
export const MAX_BLOB_CHARS = 1_000_000

/**
 * The blob's bytes, or null once the reply is sent: a 404 when no row named it
 * (`digest` null) or the store no longer holds it, a 503 when the store is not
 * configured or can't be read.
 */
export async function readBlob(
  blobs: BlobReader | null,
  request: FastifyRequest,
  reply: FastifyReply,
  digest: string | null,
  notNamed: string,
): Promise<Buffer | null> {
  if (!digest) {
    await reply.code(404).send({ error: notNamed })
    return null
  }
  if (!blobs) {
    await reply.code(503).send({ error: "the gateway's blob store is not configured: set TUNELOOP_GATEWAY_URL" })
    return null
  }
  try {
    const bytes = await blobs.read(digest)
    if (!bytes) await reply.code(404).send({ error: 'the blob store no longer holds it' })
    return bytes
  } catch (err) {
    if (!(err instanceof BlobsUnavailable)) throw err
    request.log.warn({ err }, 'reading a blob from the gateway failed')
    await reply.code(503).send({ error: `the gateway's blob store could not be read: ${err.message}` })
    return null
  }
}

/** A blob as a page reads it: its text, cut at `MAX_BLOB_CHARS`. */
export function blobText(bytes: Buffer) {
  const text = bytes.toString('utf8')
  return { text: text.slice(0, MAX_BLOB_CHARS), bytes: bytes.length, truncated: text.length > MAX_BLOB_CHARS }
}

/** A candidate's session, kept rebuilt from capture (gzipped, as the gateway's own session blobs are), as the
 *  session viewer's transcript. */
export function transcriptOf(bytes: Buffer) {
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes
  return buildTranscript(JSON.parse(raw.toString('utf8')) as SessionDoc)
}
