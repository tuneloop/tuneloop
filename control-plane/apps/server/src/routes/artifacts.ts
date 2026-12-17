/**
 * The Artifacts tab (docs/internal/artifacts.md §8): an organization's PRs and
 * tickets, what each cost, and the headline cost per merged PR and per done
 * ticket.
 *
 * Whose artifacts is the metric scope (docs/internal/metrics.md §3,
 * `resolveMetricScope`): owners and admins the organization's, or a team's
 * (`team`, an id or `none`); a team lead their team's; a member their own.
 * Under a scope the list is what its sessions touched, each row at its whole
 * cost with the scope's share beside it, and the headline counts the share.
 * Enterprise's tab is unscoped; its numbers are an owner's here.
 *
 * Both routes take an optional window on when each artifact was completed (a
 * PR merged, a ticket resolved), enterprise's basis for the headline. With no
 * window the list holds every row, open PRs too.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  analysisSetups,
  artifactListWithTotals,
  costPerArtifact,
  githubConnection,
  resolveMetricScope,
  type DB,
} from '@tuneloop/cp-store'
import { jiraConnection } from '@tuneloop/cp-store/jira'
import { policyViewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface ArtifactDeps {
  db: DB
}

const querySchema = z
  .object({
    kind: z.enum(['pr', 'ticket']),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    /** A team id, or `none` for No team. Owners and admins only; anyone else's scope is their own. */
    team: z.string().min(1).max(64).optional(),
    /** `1`: include open/active items with session activity or creation in `[from, to)` alongside completed items. */
    include_active: z.enum(['0', '1']).optional(),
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
      team: q.team,
      includeActive: q.include_active === '1',
    }
  })

export function registerArtifactRoutes(app: FastifyInstance, deps: ArtifactDeps): void {
  function scopeOf(request: FastifyRequest, team: string | undefined) {
    return resolveMetricScope(policyViewerOf(request), { team })
  }

  app.get('/api/artifacts', async (request, reply) => {
    const query = parseOr400(querySchema, request.query, reply)
    if (!query) return
    const viewer = policyViewerOf(request)
    const scope = scopeOf(request, query.team)
    const [res, github, hasRepoRow, jira, analysis] = await Promise.all([
      artifactListWithTotals(deps.db, viewer.orgId, query.kind, {
        from: query.from,
        to: query.to,
        scope,
        includeActive: query.includeActive,
      }),
      githubConnection(deps.db, viewer.orgId),
      deps.db.get('SELECT 1 FROM github_repos WHERE org_id = $1 LIMIT 1', [viewer.orgId]),
      jiraConnection(deps.db, viewer.orgId),
      analysisSetups(deps.db, viewer.orgId),
    ])
    return reply.send({
      artifacts: res.artifacts,
      totals: res.totals,
      githubConnected: Boolean(github?.installed || hasRepoRow),
      jiraConnected: jira != null,
      llmSessionsEnabled: analysis.sessions != null,
      scope,
    })
  })

  app.get('/api/artifacts/summary', async (request, reply) => {
    const query = parseOr400(querySchema, request.query, reply)
    if (!query) return
    const viewer = policyViewerOf(request)
    return reply.send(
      await costPerArtifact(deps.db, viewer.orgId, query.kind, {
        from: query.from,
        to: query.to,
        scope: scopeOf(request, query.team),
      }),
    )
  })
}
