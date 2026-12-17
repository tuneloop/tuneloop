/**
 * Sessions from a developer's machine (docs/internal/local-session-import.md).
 *
 * - `POST /api/import/tokens` mints the viewer an import token, the credential the client uploads with.
 * - `POST /api/ingest/transcript` is the upload: the path and shape plugin-setup's client already posts, so either
 *   client works against it. A Bearer import token, a `meta` JSON part and the gzipped session bundle.
 *
 * **The upload is stored and answered; nothing slow happens on the request.** The parse loop (`import-loop.ts`)
 * turns stored uploads into sessions. What is checked here is what the client should hear about from the upload it
 * just made rather than never: the token, the format, that the bytes are gzip and the bundle reads.
 *
 * **The token is the credential, so the route takes no cookie** and is public to the session guard. It is no CSRF
 * risk: a browser can't send an `Authorization` header to another origin without that origin's CORS consent, which
 * this server never gives.
 */
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import type { FastifyInstance } from 'fastify'
import { isFormat, opencodeRowsOf, parseBundle } from '@tuneloop/cp-import/upload'
import {
  createKey,
  findImportToken,
  readUserImportStatus,
  recordUpload,
  type DeploymentSandboxProvider,
  type PgHandle,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'

export interface IngestDeps {
  db: PgHandle
  sandboxProviders?: readonly DeploymentSandboxProvider[]
}

/** The largest gzipped bundle taken. A day of heavy agent use compresses to a few MB. */
export const MAX_UPLOAD_BYTES = 128 * 1024 * 1024
/** The largest a bundle may grow to, unzipped: a bound on what a small upload can make the server allocate. */
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024

export function registerIngestRoutes(app: FastifyInstance, deps: IngestDeps): void {
  /**
   * An import token for the viewer, shown once. Revocable from the Keys tab like any key, and refused by the
   * gateway, so a token left in a shell history uploads sessions and does nothing else.
   */
  app.post('/api/import/tokens', async (request, reply) => {
    const viewer = viewerOf(request)
    const created = await createKey(deps.db, {
      orgId: viewer.orgId,
      userId: viewer.id,
      name: 'Import',
      expiresInDays: null,
      kind: 'import',
    })
    if (!created) return reply.code(404).send({ error: 'no such member' })
    return reply.code(201).send({ id: created.id, prefix: created.prefix, token: created.raw })
  })

  app.get('/api/import/status', async (request, reply) => {
    const viewer = viewerOf(request)
    const status = await readUserImportStatus(deps.db, viewer.orgId, viewer.id)
    const offersDocker = (deps.sandboxProviders ?? []).includes('docker')
    return reply.send({ ...status, offersDocker })
  })

  app.post('/api/ingest/transcript', async (request, reply) => {
    const token = bearer(request.headers.authorization)
    if (!token) return reply.code(401).send({ error: 'missing bearer token' })
    const holder = await findImportToken(deps.db, token)
    if (!holder) return reply.code(401).send({ error: 'invalid import token' })

    if (!request.isMultipart()) return reply.code(400).send({ error: 'expected multipart/form-data' })
    let meta: Record<string, unknown> = {}
    let gz: Buffer | null = null
    for await (const part of request.parts()) {
      if (part.type === 'file' && part.fieldname === 'transcript') {
        gz = await part.toBuffer()
      } else if (part.type === 'field' && part.fieldname === 'meta') {
        try {
          const parsed: unknown = JSON.parse(String(part.value))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>
        } catch {
          return reply.code(400).send({ error: 'meta is not valid JSON' })
        }
      }
    }
    if (!gz || gz.length === 0) return reply.code(400).send({ error: 'missing transcript part' })

    const format = typeof meta.format === 'string' ? meta.format : 'claude-code-jsonl'
    if (!isFormat(format)) return reply.code(415).send({ error: `unsupported format "${format}"` })

    // The bytes, not the client's claim: identity is the hash of what arrived.
    let body: Buffer
    try {
      body = gunzipSync(gz, { maxOutputLength: MAX_BUNDLE_BYTES })
    } catch {
      return reply.code(400).send({ error: 'transcript part is not valid gzip, or unzips past the limit' })
    }
    const bundle = parseBundle(body.toString('utf8'))
    if (!bundle.ok) return reply.code(400).send({ error: `invalid bundle: ${bundle.error}` })

    let parentKey: string | null = null
    if (format === 'opencode-raw') {
      const rows = opencodeRowsOf(bundle.bundle)
      if (!rows) return reply.code(400).send({ error: 'invalid bundle: no OpenCode session rows' })
      parentKey = rows.session.parent_id ?? null
    }

    const stored = await recordUpload(deps.db, {
      orgId: holder.orgId,
      userId: holder.userId,
      keyId: holder.keyId,
      format,
      sessionKey: bundle.bundle.sessionKey ?? (typeof meta.sessionKey === 'string' ? meta.sessionKey : null),
      parentKey,
      contentHash: createHash('sha256').update(body).digest('hex'),
      bytes: body.length,
      meta,
      gz,
    })
    return reply
      .code(stored.deduped ? 200 : 202)
      .send({ ok: true, uploadId: stored.id, deduped: stored.deduped, bytes: body.length })
  })
}

export function bearer(header: string | undefined): string | null {
  const match = header ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null
  return match ? match[1]!.trim() : null
}
