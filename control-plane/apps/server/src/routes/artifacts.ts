/**
 * The Artifacts tab (docs/artifacts.md §8): an organization's PRs and
 * tickets, what each cost, and the headline cost per merged PR and per done
 * ticket.
 *
 * Who sees what follows the Sessions tab, as §2 decides: owners and admins
 * every artifact at its whole cost, a member the artifacts their own sessions
 * link to, costed from those sessions alone (`artifactScope`). Enterprise's
 * tab is unscoped; its numbers are an owner's here.
 *
 * Both routes take an optional window on when each artifact was completed (a
 * PR merged, a ticket resolved), enterprise's basis for the headline. With no
 * window the list holds every row, open PRs too.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  artifactList,
  artifactScope,
  costPerArtifact,
  githubConnection,
  type DB,
  type Viewer,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface ArtifactDeps {
  db: DB
}

const querySchema = z
  .object({
    kind: z.enum(['pr', 'ticket']),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
  })
  .transform((q, ctx) => {
    if (q.from && q.to && !(new Date(q.from) < new Date(q.to))) {
      ctx.addIssue({ code: 'custom', message: '`from` must be before `to`', path: ['from'] })
      return z.NEVER
    }
    return {
      kind: q.kind,
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
    }
  })

export function registerArtifactRoutes(app: FastifyInstance, deps: ArtifactDeps): void {
  function policyViewer(request: Parameters<typeof viewerOf>[0]): Viewer {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.get('/api/artifacts', async (request, reply) => {
    const query = parseOr400(querySchema, request.query, reply)
    if (!query) return
    const viewer = policyViewer(request)
    const artifacts = await artifactList(deps.db, viewer.orgId, query.kind, {
      from: query.from,
      to: query.to,
      scope: artifactScope(viewer),
    })
    // Without the App installed there are no PR records, and every PR is in a repo it doesn't reach, so the PRs view
    // is empty: the page says why.
    const github = await githubConnection(deps.db, viewer.orgId)
    return reply.send({ artifacts, githubConnected: github?.installed ?? false })
  })

  app.get('/api/artifacts/summary', async (request, reply) => {
    const query = parseOr400(querySchema, request.query, reply)
    if (!query) return
    const viewer = policyViewer(request)
    return reply.send(
      await costPerArtifact(deps.db, viewer.orgId, query.kind, {
        from: query.from,
        to: query.to,
        scope: artifactScope(viewer),
      }),
    )
  })
}
