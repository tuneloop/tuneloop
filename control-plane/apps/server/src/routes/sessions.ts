/**
 * The Sessions tab: an organization's sessions, and one session's transcript.
 *
 * Who sees what is `canReadAllSessions`: owners and admins every session in
 * the organization, a member only the sessions run on their own keys. A
 * session the viewer may not open is a 404, exactly as one that does not
 * exist, so a member cannot learn which sessions a colleague has by trying
 * ids -- the member and key routes answer the same way.
 *
 * The Artifacts tab's "Sessions →" is this list filtered to one artifact
 * (`artifact_id`), inside the same visibility: a member drilling into a PR
 * sees only their own sessions on it.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  canReadAllSessions,
  fileChanges,
  listSessions,
  loadSession,
  sessionArtifacts,
  viewOf,
  type DB,
  type Viewer,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface SessionDeps {
  db: DB
}

/**
 * The list's query. Both ends of the window are optional: the tab's "All"
 * means all, and sessions are few enough per organization that the cap the
 * usage window has is not needed to bound a page that is itself bounded.
 */
const listSchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    q: z.string().trim().max(200).optional(),
    /** `me`, or a user id. */
    user: z.string().max(128).optional(),
    /** `1`: only sessions a study can run, for the New study dialog to choose from. */
    runnable: z.enum(['0', '1']).optional(),
    /** `1`: only sessions imported from a developer's machine, for the Import tab to start a study of. */
    imported: z.enum(['0', '1']).optional(),
    /** `1`: sessions that aren't developer work as well, which the list leaves out otherwise. */
    synthetic: z.enum(['0', '1']).optional(),
    /** The Artifacts tab's "Sessions →": the sessions with blocks charged to this artifact, by its id. */
    artifact_id: z.string().min(1).max(512).optional(),
    /** `1`: with `artifact_id`, to it or anything under it in the ticket tree. */
    artifact_subtree: z.enum(['0', '1']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    beforeAt: z.string().datetime({ offset: true }).optional(),
    beforeId: z.string().max(512).optional(),
  })
  .transform((q, ctx) => {
    if (q.from && q.to && !(new Date(q.from) < new Date(q.to))) {
      ctx.addIssue({ code: 'custom', message: '`from` must be before `to`', path: ['from'] })
      return z.NEVER
    }
    // Both halves of the cursor or neither.
    if (Boolean(q.beforeAt) !== Boolean(q.beforeId)) {
      ctx.addIssue({ code: 'custom', message: 'a cursor needs both `beforeAt` and `beforeId`', path: ['beforeAt'] })
      return z.NEVER
    }
    return {
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
      q: q.q || undefined,
      user: q.user,
      runnable: q.runnable === '1',
      imported: q.imported === '1',
      synthetic: q.synthetic === '1',
      artifactId: q.artifact_id,
      artifactSubtree: q.artifact_subtree === '1',
      limit: q.limit,
      before: q.beforeAt && q.beforeId ? { startedAt: new Date(q.beforeAt), id: q.beforeId } : undefined,
    }
  })

export function registerSessionRoutes(app: FastifyInstance, deps: SessionDeps): void {
  function policyViewer(request: Parameters<typeof viewerOf>[0]): Viewer {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  /** The session, if this viewer may open it. */
  async function openable(viewer: Viewer, id: string) {
    const loaded = await loadSession(deps.db, viewer.orgId, id)
    if (!loaded) return null
    if (canReadAllSessions(viewer) || loaded.summary.owner?.id === viewer.userId) return loaded
    return null
  }

  app.get('/api/sessions', async (request, reply) => {
    const query = parseOr400(listSchema, request.query, reply)
    if (!query) return
    const viewer = policyViewer(request)
    const asked = query.user === 'me' ? viewer.userId : query.user
    // A member's list is their own; asking for anyone else's is refused rather
    // than quietly answered with their own.
    if (!canReadAllSessions(viewer) && asked !== undefined && asked !== viewer.userId) {
      return reply.code(403).send({ error: 'not permitted' })
    }
    const ownerId = canReadAllSessions(viewer) ? asked : viewer.userId
    const rows = await listSessions(deps.db, viewer.orgId, {
      from: query.from,
      to: query.to,
      q: query.q,
      ownerId,
      runnable: query.runnable,
      imported: query.imported,
      synthetic: query.synthetic,
      artifactId: query.artifactId,
      artifactSubtree: query.artifactSubtree,
      limit: query.limit,
      before: query.before,
    })
    const last = rows.at(-1)
    return reply.send({
      sessions: rows,
      // Null on a short page, which is how a caller knows to stop.
      nextCursor:
        rows.length === query.limit && last?.startedAt ? { beforeAt: last.startedAt, beforeId: last.id } : null,
    })
  })

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    const viewer = policyViewer(request)
    const loaded = await openable(viewer, request.params.id)
    if (!loaded) return reply.code(404).send({ error: 'no such session' })
    return reply.send({
      session: loaded.summary,
      ...viewOf(loaded.doc),
      // Its PRs and tickets, for the drawer's chips.
      artifacts: await sessionArtifacts(deps.db, viewer.orgId, loaded.summary.id),
    })
  })

  app.get<{ Params: { id: string } }>('/api/sessions/:id/files', async (request, reply) => {
    const loaded = await openable(policyViewer(request), request.params.id)
    if (!loaded) return reply.code(404).send({ error: 'no such session' })
    return reply.send({ edits: fileChanges(loaded.doc) })
  })
}
