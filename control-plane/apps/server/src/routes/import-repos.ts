/**
 * Repos sent from a developer's machine (docs/internal/local-session-import.md, piece 6), on the import token, beside the
 * sessions that ran in them (`routes/ingest.ts`):
 *
 * - `POST /api/import/repos` names each repo's mirror (`@tuneloop/cp-import/repos`) and the commits the server
 *   already holds of it from earlier imports, which the client leaves out of its bundle.
 * - `POST /api/import/repos/bundle` is one repo: a `meta` part (its remote, folder, machine, default branch, refs,
 *   shallow list) and the git bundle, streamed into the blob store (`BlobWriter`), never held whole. With nothing
 *   new there is no bundle, and the refs alone move. A `repo_bundles` row says which mirror takes it; the mining
 *   worker fetches it in (`mirror.Mirrors.intake`).
 *
 * Both refuse with a 503 where this control plane has no blob store, so a client says so and still sends sessions.
 */
import { Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { TooLarge, type BlobWriter } from '@tuneloop/cp-config/blob-store'
import { repoName } from '@tuneloop/cp-import/repos'
import { findImportToken, importedTips, recordRepoBundle, type PgHandle } from '@tuneloop/cp-store'
import { bearer } from './ingest'

export interface ImportRepoDeps {
  db: PgHandle
  blobs: BlobWriter | null
  /** The largest bundle taken. */
  maxBundleBytes?: number
}

/** The largest bundle taken: about the size of a repo's packed history, which a session snapshot holds anyway. */
export const MAX_REPO_BUNDLE_BYTES = 4 * 1024 ** 3
const MAX_REPOS = 1000
const MAX_REFS = 20_000
const MAX_SHALLOW = 100_000

const NO_STORE =
  'this control plane has no blob store to take repos into: set BLOB_S3_BUCKET (or ROUTER_BLOB_DIR) as the gateway has it'
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MACHINE = /^[0-9a-f]{12,64}$/
/** The namespaces an import's refs are in (the mirror's `_IMPORTED_AS`). */
const REF_SPACES = /^refs\/(?:heads|remotes\/origin|tuneloop\/kept)\//

class NotABundle extends Error {}

export function registerImportRepoRoutes(app: FastifyInstance, deps: ImportRepoDeps): void {
  const maxBytes = deps.maxBundleBytes ?? MAX_REPO_BUNDLE_BYTES

  app.post('/api/import/repos', async (request, reply) => {
    const holder = await holderOf(deps.db, request, reply)
    if (!holder) return reply
    if (!deps.blobs) return reply.code(503).send({ error: NO_STORE })
    const body = (request.body ?? {}) as { machineId?: unknown; repos?: unknown }
    if (!Array.isArray(body.repos) || body.repos.length > MAX_REPOS) {
      return reply.code(400).send({ error: `repos must be a list of at most ${MAX_REPOS}` })
    }
    const machineId = typeof body.machineId === 'string' ? body.machineId : ''
    const asked = body.repos.map((r: { remote?: unknown; folder?: unknown } | null) => {
      const remote = typeof r?.remote === 'string' ? r.remote : null
      const folder = typeof r?.folder === 'string' ? r.folder : ''
      return { remote, folder, name: repoName({ remote, machineId, folder }) }
    })
    const held = await importedTips(deps.db, holder.orgId, [
      ...new Set(asked.flatMap((a: { name: string | null }) => (a.name ? [a.name] : []))),
    ])
    return { repos: asked.map((a: { name: string | null }) => ({ ...a, tips: a.name ? (held[a.name] ?? []) : [] })) }
  })

  app.post('/api/import/repos/bundle', async (request, reply) => {
    const holder = await holderOf(deps.db, request, reply)
    if (!holder) return reply
    if (!deps.blobs) return reply.code(503).send({ error: NO_STORE })
    if (!request.isMultipart()) return reply.code(400).send({ error: 'expected multipart/form-data' })

    let meta: Meta | null = null
    let put: { digest: string; bytes: number } | null = null
    try {
      for await (const part of request.parts({ limits: { fileSize: maxBytes + 1, files: 1, fields: 4 } })) {
        if (part.type === 'field' && part.fieldname === 'meta') {
          const read = readMeta(String(part.value))
          if ('error' in read) return reply.code(400).send({ error: read.error })
          meta = read
        } else if (part.type === 'file' && part.fieldname === 'bundle') {
          // The meta first, so a bundle nobody can take is never stored.
          if (!meta) return reply.code(400).send({ error: 'the meta part goes before the bundle' })
          try {
            put = await deps.blobs.putStream(Readable.from(gitBundle(part.file)), { maxBytes })
          } catch (err) {
            if (err instanceof TooLarge || err instanceof NotABundle) throw err
            if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw err
            // The store's credentials or reach: the operator's to fix, and the client's to report.
            request.log.warn({ err, where: deps.blobs.where }, 'import: a repo bundle could not be stored')
            return reply.code(503).send({ error: `the blob store would not take the bundle (${deps.blobs.where})` })
          }
        } else if (part.type === 'file') {
          part.file.resume()
        }
      }
    } catch (err) {
      if (err instanceof TooLarge || (err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send({ error: `a repo's bundle is taken up to ${maxBytes} bytes` })
      }
      if (err instanceof NotABundle) return reply.code(400).send({ error: err.message })
      throw err
    }
    if (!meta) return reply.code(400).send({ error: 'missing meta part' })

    const { id } = await recordRepoBundle(deps.db, {
      orgId: holder.orgId,
      userId: holder.userId,
      keyId: holder.keyId,
      machineId: meta.machineId,
      repo: meta.repo,
      remote: meta.remote,
      defaultBranch: meta.defaultBranch,
      refs: meta.refs,
      shallow: meta.shallow,
      blob: put?.digest ?? null,
      bytes: put?.bytes ?? 0,
      meta: meta.rest,
    })
    return reply.code(202).send({ ok: true, id, repo: meta.repo, blob: put?.digest ?? null, bytes: put?.bytes ?? 0 })
  })
}

async function holderOf(db: PgHandle, request: FastifyRequest, reply: FastifyReply) {
  const token = bearer(request.headers.authorization)
  if (!token) {
    await reply.code(401).send({ error: 'missing bearer token' })
    return null
  }
  const holder = await findImportToken(db, token)
  if (!holder) await reply.code(401).send({ error: 'invalid import token' })
  return holder
}

/** The upload's chunks, refused unless they begin as a git bundle does (`# v2 git bundle`, `# v3 git bundle`). */
async function* gitBundle(file: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let head: Buffer | null = Buffer.alloc(0)
  for await (const chunk of file) {
    if (head) {
      head = Buffer.concat([head, chunk])
      if (head.length < 16) continue
      if (!/^# v[23] git bundle\n/.test(head.subarray(0, 16).toString('latin1'))) {
        throw new NotABundle('the bundle part is not a git bundle')
      }
      yield head
      head = null
      continue
    }
    yield chunk
  }
  if (head) throw new NotABundle('the bundle part is not a git bundle')
}

interface Meta {
  machineId: string
  repo: string
  remote: string | null
  defaultBranch: string | null
  refs: Record<string, string>
  shallow: string[]
  /** The rest, kept as it came. */
  rest: Record<string, unknown>
}

/** A ref an import sends, named as `git check-ref-format` allows one. */
function validRef(ref: string): boolean {
  if (!REF_SPACES.test(ref) || ref.length > 1024) return false
  if (/\.\.|@\{|\/\/|\/\.|\.lock$|\/$|\.$|[\s~^:?*[\\]/.test(ref)) return false
  return ![...ref].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
}

function readMeta(raw: string): Meta | { error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { error: 'meta is not valid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'meta must be an object' }
  const { machineId, remote, folder, defaultBranch, refs, shallow, ...rest } = parsed as Record<string, unknown>
  if (typeof machineId !== 'string' || !MACHINE.test(machineId)) {
    return { error: "meta.machineId must be the client's machine id" }
  }
  const remoteOf = typeof remote === 'string' ? remote : null
  const repo = repoName({ remote: remoteOf, machineId, folder: typeof folder === 'string' ? folder : '' })
  if (!repo) return { error: `names no repo: neither its remote (${String(remote)}) nor its folder will do` }
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) return { error: 'meta.refs must be {ref: commit}' }
  const entries = Object.entries(refs as Record<string, unknown>)
  if (entries.length > MAX_REFS) return { error: `meta.refs holds at most ${MAX_REFS}` }
  for (const [ref, sha] of entries) {
    if (!validRef(ref) || typeof sha !== 'string' || !SHA.test(sha)) {
      return { error: `meta.refs: ${ref} is no branch, remote-tracking branch or kept commit an import sends` }
    }
  }
  const marks = shallow === undefined ? [] : shallow
  if (
    !Array.isArray(marks) ||
    marks.length > MAX_SHALLOW ||
    !marks.every((s) => typeof s === 'string' && SHA.test(s))
  ) {
    return { error: 'meta.shallow must be a list of commits' }
  }
  return {
    machineId,
    repo,
    remote: remoteOf,
    defaultBranch: typeof defaultBranch === 'string' && defaultBranch.length <= 255 ? defaultBranch : null,
    refs: Object.fromEntries(entries) as Record<string, string>,
    shallow: marks as string[],
    rest: { ...rest, ...(typeof folder === 'string' ? { folder } : {}) },
  }
}
