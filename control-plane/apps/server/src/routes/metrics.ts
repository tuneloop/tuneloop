/**
 * The Metrics tab (docs/metrics.md): its first metric, cost per shipped
 * artifact (§4). Enterprise's `/api/cost-artifact` and
 * `/api/cost-artifact-unconverted` (apps/server/src/routes/dashboard.ts),
 * with this repository's scope in place of its team and repo filters.
 *
 * Whose numbers is `resolveMetricScope` (§3): owners and admins the
 * organization's or a team's (`team`, an id or `none`), a team lead their
 * team's, a member their own. Every role reads the tab.
 *
 * The window is the tab's: the last 7, 14, 30 or 90 days, or all time, and
 * the headline is also computed over the same span before it, for its change.
 * The headline counts artifacts completed in the window; the curves date
 * spend when it was spent and artifacts when they shipped (enterprise's
 * `caParams`).
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  costCurves,
  costPerArtifact,
  parseComplexity,
  parseItypes,
  resolveMetricScope,
  ticketItypes,
  unconvertedDetail,
  type Bucket,
  type DB,
} from '@tuneloop/cp-store'
import { policyViewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface MetricDeps {
  db: DB
}

const DAY_MS = 86_400_000

/** The tab's windows, in days. */
export const WINDOWS = ['7', '14', '30', '90', 'all'] as const

/** Enterprise's `bucketForWindow`: a fine bucket for a short window. */
export function bucketForWindow(days: (typeof WINDOWS)[number]): Bucket {
  if (days === 'all') return 'month'
  const n = Number(days)
  return n <= 31 ? 'day' : n <= 180 ? 'week' : 'month'
}

const querySchema = z
  .object({
    kind: z.enum(['pr', 'ticket']),
    days: z.enum(WINDOWS).default('30'),
    bucket: z.enum(['day', 'week', 'month']).optional(),
    /** PR sizes, comma-separated: trivial, small, medium, large, xl. */
    complexity: z.string().max(100).optional(),
    /** Jira issue types for the throughput, comma-separated; tickets only. */
    itypes: z.string().max(500).optional(),
    /** A team id, or `none` for No team. Owners and admins only; anyone else's scope is their own. */
    team: z.string().min(1).max(64).optional(),
    /** The unconverted table's page size. */
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .transform((q) => {
    const now = Date.now()
    const span = q.days === 'all' ? null : Number(q.days) * DAY_MS
    return {
      kind: q.kind,
      days: q.days,
      bucket: q.bucket ?? bucketForWindow(q.days),
      complexity: q.kind === 'pr' ? parseComplexity(q.complexity) : undefined,
      itypes: q.kind === 'ticket' ? parseItypes(q.itypes) : undefined,
      team: q.team,
      limit: q.limit,
      window: span ? { from: new Date(now - span), to: new Date(now) } : null,
      previous: span ? { from: new Date(now - 2 * span), to: new Date(now - span) } : null,
    }
  })

export function registerMetricRoutes(app: FastifyInstance, deps: MetricDeps): void {
  app.get('/api/metrics/cost-artifact', async (request, reply) => {
    const q = parseOr400(querySchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const base = { scope, complexity: q.complexity }
    const [current, previous, curves, itypeOptions] = await Promise.all([
      costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.window }),
      q.previous ? costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.previous }) : null,
      costCurves(deps.db, viewer.orgId, q.kind, q.bucket, { ...base, ...q.window, itypes: q.itypes }),
      // The Type filter's options, from the same window and scope, so each one has rows behind it.
      q.kind === 'ticket' ? ticketItypes(deps.db, viewer.orgId, { scope, ...q.window }) : [],
    ])
    return reply.send({
      kind: q.kind,
      days: q.days,
      bucket: q.bucket,
      complexity: q.complexity ?? null,
      itypes: q.itypes ?? null,
      itypeOptions,
      window: q.window,
      kpi: { current, previous },
      burn: curves.burn,
      throughput: curves.throughput,
      buckets: curves.buckets,
      scope,
    })
  })

  /** The burn's pale band as a table: the same kind, window, sizes and scope as the chart above it. */
  app.get('/api/metrics/cost-artifact/unconverted', async (request, reply) => {
    const q = parseOr400(querySchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    return reply.send(
      await unconvertedDetail(deps.db, viewer.orgId, q.kind, {
        scope,
        complexity: q.complexity,
        limit: q.limit,
        ...q.window,
      }),
    )
  })
}
