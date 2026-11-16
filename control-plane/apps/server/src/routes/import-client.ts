/**
 * The import client (`import-client.ts`), for the Import page and for `npx`.
 *
 * - `GET /api/import/client` names it for the page: its URL and the server to pass it, both at this deployment's
 *   origin (the configured one, else the one the request came in at, as invite links are made).
 * - `GET /api/import/client/:file` is the tarball. Public, like the upload it makes: a developer's terminal has no
 *   session, and the client holds nothing but its own code.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ImportClient } from '../import-client'

export interface ImportClientDeps {
  client: ImportClient | null
  publicOrigin: string | null
}

function originOf(request: FastifyRequest, publicOrigin: string | null): string {
  if (publicOrigin) return publicOrigin
  const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? request.protocol
  return `${proto}://${request.headers.host ?? 'localhost'}`
}

export function registerImportClientRoutes(app: FastifyInstance, deps: ImportClientDeps): void {
  app.get('/api/import/client', async (request, reply) => {
    if (!deps.client) {
      return reply.code(503).send({ error: 'this deployment was built without the import client: run `pnpm build`' })
    }
    const origin = originOf(request, deps.publicOrigin)
    return { client: `${origin}/api/import/client/${deps.client.file}`, server: origin, version: deps.client.version }
  })

  app.get<{ Params: { file: string } }>('/api/import/client/:file', async (request, reply) => {
    if (!deps.client || request.params.file !== deps.client.file) return reply.code(404).send({ error: 'not found' })
    return reply
      .header('content-type', 'application/octet-stream')
      .header('cache-control', 'public, max-age=31536000, immutable')
      .send(deps.client.tgz)
  })
}
