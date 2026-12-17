/**
 * The Sessions tab: an organization's sessions, and one session's transcript.
 *
 * Who sees what is `canOpenSession`: owners and admins every session in the
 * organization, a team lead their team's and their own (docs/internal/metrics.md §2),
 * a member only the sessions run on their own keys. A session the viewer may
 * not open is a 404, exactly as one that does not exist, so a member cannot
 * learn which sessions a colleague has by trying ids -- the member and key
 * routes answer the same way.
 *
 * The Artifacts tab's "Sessions →" is this list filtered to one artifact
 * (`artifact_id`), inside the same visibility: a member drilling into a PR
 * sees only their own sessions on it, and `hidden` says how many others
 * worked on it and what they spent on it, so the two add up to its cost.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  artifactInReach,
  artifactSessionsHidden,
  canOpenSession,
  canReadAllSessions,
  fileChanges,
  isTeamLead,
  listSessions,
  loadSession,
  resolveMetricScope,
  sessionArtifacts,
  sessionListMeta,
  sessionTeamId,
  teamMemberIds,
  viewOf,
  type DB,
  type SessionVisibility,
  type Viewer,
} from '@tuneloop/cp-store'
import { policyViewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface SessionDeps {
  db: DB
}

/**
 * The list's query. Both ends of the window are optional: the tab's "All"
 * means all, and sessions are few enough per organization that the cap the
 * usage window has is not needed to bound a page that is itself bounded.
 */
const csvList = (maxItems: number, maxLen: number) =>
  z
    .string()
    .max(maxItems * (maxLen + 1))
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, maxItems),
    )

const listSchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    ids: csvList(50, 512).optional(),
    q: z.string().trim().max(200).optional(),
    /** `me`, or a user id. */
    user: z.string().max(128).optional(),
    /** A team id, or `none`: owners and admins only. */
    team: z.string().min(1).max(64).optional(),
    source: csvList(20, 64).optional(),
    repo: csvList(50, 256).optional(),
    cost_source: z.enum(['gateway', 'import']).optional(),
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
    /** `1`: with `artifact_id`, include `session_artifacts` links even without charged blocks. */
    artifact_linked: z.enum(['0', '1']).optional(),
    sort: z.enum(['started', 'cost', 'tools']).optional(),
    dir: z.enum(['asc', 'desc']).optional(),
    meta: z.enum(['0', '1']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(10_000).optional(),
    beforeAt: z.string().datetime({ offset: true }).optional(),
    beforeId: z.string().max(512).optional(),
    beforeVal: z.coerce.number().finite().optional(),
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
    const sort = q.sort ?? 'started'
    if (sort !== 'started' && q.beforeAt && q.beforeVal === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: '`beforeVal` is required with a cursor when sorting by `cost` or `tools`',
        path: ['beforeVal'],
      })
      return z.NEVER
    }
    return {
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
      ids: q.ids?.length ? q.ids : undefined,
      q: q.q || undefined,
      user: q.user,
      team: q.team,
      sources: q.source?.length ? q.source : undefined,
      repos: q.repo?.length ? q.repo : undefined,
      costSource: q.cost_source,
      runnable: q.runnable === '1',
      imported: q.imported === '1',
      synthetic: q.synthetic === '1',
      artifactId: q.artifact_id,
      artifactSubtree: q.artifact_subtree === '1',
      artifactLinked: q.artifact_linked === '1',
      sort,
      dir: q.dir ?? 'desc',
      meta: q.meta === '1',
      limit: q.limit,
      offset: q.offset ?? 0,
      before:
        q.beforeAt && q.beforeId
          ? {
              startedAt: new Date(q.beforeAt),
              id: q.beforeId,
              ...(q.beforeVal !== undefined ? { val: q.beforeVal } : {}),
            }
          : undefined,
    }
  })

export function registerSessionRoutes(app: FastifyInstance, deps: SessionDeps): void {
  const policyViewer = policyViewerOf

  /** The session, if this viewer may open it. */
  async function openable(viewer: Viewer, id: string) {
    const loaded = await loadSession(deps.db, viewer.orgId, id)
    if (!loaded) return null
    const ownerId = loaded.summary.owner?.id ?? null
    // Its team only matters to a team lead, so only theirs asks.
    const teamId =
      isTeamLead(viewer) && ownerId !== viewer.userId ? await sessionTeamId(deps.db, viewer.orgId, id) : null
    return canOpenSession(viewer, { ownerId, teamId }) ? loaded : null
  }

  /** Whose sessions a viewer below admin may open; null for one who opens every session. */
  function visibilityOf(viewer: Viewer): SessionVisibility | null {
    if (canReadAllSessions(viewer)) return null
    return { userId: viewer.userId, teamId: isTeamLead(viewer) ? viewer.teamId! : null }
  }

  app.get('/api/sessions', async (request, reply) => {
    const query = parseOr400(listSchema, request.query, reply)
    if (!query) return
    const viewer = policyViewer(request)
    const asked = query.user === 'me' ? viewer.userId : query.user
    const visible = visibilityOf(viewer)
    // A member's list is their own, and a team lead's their team's; asking for
    // anyone else's is refused rather than quietly answered with their own.
    if (visible && asked !== undefined && asked !== viewer.userId) {
      const teammates = visible.teamId ? await teamMemberIds(deps.db, viewer.orgId, visible.teamId) : []
      if (!teammates.includes(asked)) return reply.code(403).send({ error: 'not permitted' })
    }
    const listOpts = {
      from: query.from,
      to: query.to,
      ids: query.ids,
      q: query.q,
      ownerId: visible && !visible.teamId ? viewer.userId : asked,
      // A team is an owner's or admin's filter; anyone else's list is already narrowed.
      teamId: visible ? undefined : query.team,
      visibleTo: visible ?? undefined,
      sources: query.sources,
      repos: query.repos,
      costSource: query.costSource,
      runnable: query.runnable,
      imported: query.imported,
      synthetic: query.synthetic,
      artifactId: query.artifactId,
      artifactSubtree: query.artifactSubtree,
      artifactLinked: query.artifactLinked,
      sort: query.sort,
      dir: query.dir,
      limit: query.limit,
      offset: query.offset,
      before: query.before,
    }
    const includeMeta = query.meta && !query.before && query.offset === 0
    const [rows, meta] = await Promise.all([
      listSessions(deps.db, viewer.orgId, listOpts),
      includeMeta ? sessionListMeta(deps.db, viewer.orgId, listOpts) : Promise.resolve(null),
    ])
    const last = rows.at(-1)
    // A drill-in by someone who can't open every session: what the rest spent on it. Only on an artifact the
    // viewer's own scope reaches, the rule the Artifacts tab lists by; an id is easy to guess.
    const hidden =
      visible &&
      query.artifactId &&
      !query.before &&
      query.offset === 0 &&
      (await artifactInReach(
        deps.db,
        viewer.orgId,
        resolveMetricScope(viewer),
        query.artifactId,
        query.artifactSubtree,
      ))
        ? await artifactSessionsHidden(
            deps.db,
            viewer.orgId,
            query.artifactId,
            query.artifactSubtree,
            visible,
            query.artifactLinked,
          )
        : null
    const useKeyset = query.offset === 0
    const nextCursor =
      useKeyset && rows.length === query.limit && last
        ? query.sort === 'started'
          ? last.startedAt
            ? { beforeAt: last.startedAt, beforeId: last.id }
            : null
          : {
              beforeVal:
                query.sort === 'cost'
                  ? query.artifactId
                    ? (last.artifactCostUsd ?? -1)
                    : (last.costUsd ?? -1)
                  : (last.nToolCalls ?? -1),
              beforeAt: last.startedAt ?? '1970-01-01T00:00:00.000Z',
              beforeId: last.id,
            }
        : null
    return reply.send({
      sessions: rows,
      hidden,
      ...(meta ? { totals: meta.totals, facets: meta.facets } : {}),
      // Null on a short page, which is how a caller knows to stop.
      nextCursor,
      nextOffset: !useKeyset && rows.length === query.limit ? query.offset + rows.length : null,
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
