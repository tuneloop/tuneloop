/**
 * The Metrics tab (docs/metrics.md): cost per shipped artifact (§4),
 * enterprise's `/api/cost-artifact` and `/api/cost-artifact-unconverted`
 * (apps/server/src/routes/dashboard.ts), and time to ship (§5), the shape of
 * enterprise's mocked `/api/time-to-ship` (its V2), with this repository's
 * scope in place of its team and repo filters, and AI defect rate (§6),
 * enterprise's `/api/defect-rate` and `/api/defect`. Each metric also has a
 * `kpi` route, for its tile while another metric's panels are open.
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
  shippedItems,
  ticketItypes,
  timeToShip,
  timeToShipKpi,
  unconvertedDetail,
  type ArtifactKind,
  type Bucket,
  type DB,
} from '@tuneloop/cp-store'
import { defectRate, listDefectsEnriched, type DefectRateDimension } from '@tuneloop/cp-store/defect-rate'
import { jiraConnection } from '@tuneloop/cp-store/jira'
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

const queryFields = {
  kind: z.enum(['pr', 'ticket']),
  days: z.enum(WINDOWS).default('30'),
  bucket: z.enum(['day', 'week', 'month']).optional(),
  /** PR sizes, comma-separated: trivial, small, medium, large, xl. */
  complexity: z.string().max(100).optional(),
  /** Jira issue types for the throughput, comma-separated; tickets only. */
  itypes: z.string().max(500).optional(),
  /** A team id, or `none` for No team. Owners and admins only; anyone else's scope is their own. */
  team: z.string().min(1).max(64).optional(),
  /** The unconverted table's page size, or the shipped list's. */
  limit: z.coerce.number().int().min(1).max(500).optional(),
  /** Time to ship's breakdown: a PR's repo or size, a ticket's Jira type. */
  by: z.enum(['repo', 'size', 'type']).optional(),
  /** Time to ship's list: newest first (`shipped`) or slowest first (`time`). */
  sort: z.enum(['shipped', 'time']).optional(),
}

function withWindow(q: z.output<z.ZodObject<typeof queryFields>>) {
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
    by: q.by,
    sort: q.sort,
    window: span ? { from: new Date(now - span), to: new Date(now) } : null,
    previous: span ? { from: new Date(now - 2 * span), to: new Date(now - span) } : null,
  }
}

const querySchema = z.object(queryFields).transform(withWindow)

/** Defect rate's lookbacks (W), in days, or none. */
export const LOOKBACKS = ['7', '14', '30', '90', 'none'] as const

/** Defect rate's query: PRs only, so no kind; its W and its breakdown. */
const defectSchema = z.object({
  days: z.enum(WINDOWS).default('30'),
  lookback: z.enum(LOOKBACKS).default('14'),
  by: z.enum(['harness', 'complexity', 'repo']).optional(),
  team: z.string().min(1).max(64).optional(),
})

/** For time to ship's tile, which shows both kinds: no kind needed. */
const bothKindsSchema = z.object({ ...queryFields, kind: queryFields.kind.default('pr') }).transform(withWindow)

/** Time to ship's window, with the span before it read in the same pass. */
function shipSpan(q: z.infer<typeof querySchema>) {
  return q.window ? { from: q.window.from, to: q.window.to, previousFrom: q.previous?.from } : {}
}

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

  /** The headline alone, for the tile while time to ship's panels are open. */
  app.get('/api/metrics/cost-artifact/kpi', async (request, reply) => {
    const q = parseOr400(querySchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const base = { scope: resolveMetricScope(viewer, { team: q.team }), complexity: q.complexity }
    const [current, previous] = await Promise.all([
      costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.window }),
      q.previous ? costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.previous }) : null,
    ])
    return reply.send({ current, previous })
  })

  /**
   * Time to ship for the kind: its headline and the span before, the trend,
   * the breakdown, and the other kind's headline for the tile, which shows
   * both. Filters apply to their own kind (a size to PRs, a type to tickets),
   * so the other kind's figure is unfiltered.
   */
  app.get('/api/metrics/time-to-ship', async (request, reply) => {
    const q = parseOr400(querySchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const other: ArtifactKind = q.kind === 'pr' ? 'ticket' : 'pr'
    const [ship, otherKpi] = await Promise.all([
      timeToShip(deps.db, viewer.orgId, q.kind, q.bucket, {
        scope,
        complexity: q.complexity,
        itypes: q.itypes,
        by: q.by,
        ...shipSpan(q),
      }),
      timeToShipKpi(deps.db, viewer.orgId, other, { scope, ...shipSpan(q) }),
    ])
    return reply.send({
      kind: q.kind,
      days: q.days,
      bucket: q.bucket,
      complexity: q.complexity ?? null,
      itypes: q.itypes ?? null,
      by: q.by ?? null,
      itypeOptions: ship.itypeOptions,
      window: q.window,
      kpi: ship.kpi,
      other: { kind: other, ...otherKpi },
      points: ship.points,
      buckets: ship.buckets,
      breakdown: ship.breakdown,
      series: ship.series,
      scope,
    })
  })

  /** Time to ship's tile while cost per artifact's panels are open: both kinds, unfiltered. */
  app.get('/api/metrics/time-to-ship/kpi', async (request, reply) => {
    const q = parseOr400(bothKindsSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const [pr, ticket] = await Promise.all([
      timeToShipKpi(deps.db, viewer.orgId, 'pr', { scope, ...shipSpan(q) }),
      timeToShipKpi(deps.db, viewer.orgId, 'ticket', { scope, ...shipSpan(q) }),
    ])
    return reply.send({ pr, ticket, scope })
  })

  /**
   * AI defect rate: the headline and the window before, the trend with its
   * maturing buckets, the breakdown, the bugs and the PRs that led to them.
   */
  app.get('/api/metrics/defect-rate', async (request, reply) => {
    const q = parseOr400(defectSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const jira = await jiraConnection(deps.db, viewer.orgId)
    const body = await defectRate(
      deps.db,
      viewer.orgId,
      {
        days: q.days === 'all' ? 'all' : Number(q.days),
        lookback: q.lookback === 'none' ? null : Number(q.lookback),
        bucket: bucketForWindow(q.days),
        by: (q.by ?? '') as DefectRateDimension,
        now: new Date().toISOString(),
        scope,
      },
      jira?.siteUrl ?? null,
    )
    return reply.send({ ...body, days: q.days, bucket: bucketForWindow(q.days), by: q.by ?? null, scope })
  })

  /** Defect rate's headline alone, for its tile while another metric is open. */
  app.get('/api/metrics/defect-rate/kpi', async (request, reply) => {
    const q = parseOr400(defectSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const body = await defectRate(deps.db, viewer.orgId, {
      days: q.days === 'all' ? 'all' : Number(q.days),
      lookback: q.lookback === 'none' ? null : Number(q.lookback),
      bucket: bucketForWindow(q.days),
      by: '',
      now: new Date().toISOString(),
      scope: resolveMetricScope(viewer, { team: q.team }),
    })
    return reply.send({ ...body.kpi, lookback: body.lookback })
  })

  /** One bug's whole chain, its evidence included (enterprise's `/api/defect`), if the viewer's scope reaches it. */
  app.get('/api/metrics/defects/:key', async (request, reply) => {
    const { key } = request.params as { key: string }
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: (request.query as { team?: string }).team })
    const [defect] = await listDefectsEnriched(deps.db, viewer.orgId, scope, key.toUpperCase())
    if (!defect) return reply.code(404).send({ error: 'not_found', message: 'No such bug here.' })
    return reply.send({ defect })
  })

  /** The items behind time to ship: the same kind, window, filters and scope. */
  app.get('/api/metrics/time-to-ship/shipped', async (request, reply) => {
    const q = parseOr400(querySchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    return reply.send(
      await shippedItems(deps.db, viewer.orgId, q.kind, {
        scope: resolveMetricScope(viewer, { team: q.team }),
        complexity: q.complexity,
        itypes: q.itypes,
        sort: q.sort,
        limit: q.limit,
        ...q.window,
      }),
    )
  })
}
