/**
 * The Metrics tab (docs/internal/metrics.md, docs/internal/metrics-ux.md): cost per shipped
 * artifact (§4), time to ship (§5), and defect rate (§6), with fast dual-kind
 * `kpi` routes for the closed tiles.
 *
 * Whose numbers is `resolveMetricScope` (§3): owners and admins the
 * organization's or a team's (`team`, an id or `none`), a team lead their
 * team's, a member their own. Every role reads the tab.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  analysisSetups,
  canOpenSession,
  costArtifactItems,
  costCurves,
  costKpis,
  costPerArtifact,
  githubConnection,
  isTeamLead,
  loadSession,
  parseComplexity,
  parseItypes,
  resolveMetricScope,
  sessionTeamId,
  shippedItems,
  ticketItypes,
  timeToShip,
  timeToShipBothKpis,
  timeToShipKpi,
  unconvertedDetail,
  type ArtifactKind,
  type Bucket,
  type DB,
  type Viewer,
} from '@tuneloop/cp-store'
import {
  defectRate,
  defectRateKpi,
  listDefectsEnriched,
  type DefectRateDimension,
} from '@tuneloop/cp-store/defect-rate'
import { jiraConnection } from '@tuneloop/cp-store/jira'
import { policyViewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface MetricDeps {
  db: DB
}

const DAY_MS = 86_400_000

/** The tab's windows, in days, plus `all` and `custom`. */
export const WINDOWS = ['7', '14', '30', '90', 'all', 'custom'] as const

/** Enterprise's `bucketForWindow`: a fine bucket for a short window. */
export function bucketForWindow(days: (typeof WINDOWS)[number], from?: Date, to?: Date): Bucket {
  if (days === 'custom' || from || to) {
    if (!from) return 'month'
    const endMs = to ? to.getTime() : Date.now()
    const spanDays = Math.max(1, Math.ceil((endMs - from.getTime()) / DAY_MS))
    return spanDays <= 31 ? 'day' : spanDays <= 180 ? 'week' : 'month'
  }
  if (days === 'all') return 'month'
  const n = Number(days)
  return n <= 31 ? 'day' : n <= 180 ? 'week' : 'month'
}

const queryFields = {
  kind: z.enum(['pr', 'ticket']),
  days: z.enum(WINDOWS).default('30'),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  bucket: z.enum(['day', 'week', 'month']).optional(),
  /** PR sizes, comma-separated: trivial, small, medium, large, xl. */
  complexity: z.string().max(100).optional(),
  /** Jira issue types, comma-separated; tickets only. */
  itypes: z.string().max(500).optional(),
  /** A team id, or `none` for No team. Owners and admins only; anyone else's scope is their own. */
  team: z.string().min(1).max(64).optional(),
  /** The unconverted/items table's page size, or the shipped list's. */
  limit: z.coerce.number().int().min(1).max(500).optional(),
  /** Dimensional breakdown: a PR's repo or size, a ticket's Jira type. */
  by: z.enum(['repo', 'size', 'type']).optional(),
  /** Time to ship's list: newest first (`shipped`) or slowest first (`time`). */
  sort: z.enum(['shipped', 'time']).optional(),
}

function withWindow(q: z.output<z.ZodObject<typeof queryFields>>, ctx: z.RefinementCtx) {
  if (q.from && q.to && !(new Date(q.from) < new Date(q.to))) {
    ctx.addIssue({ code: 'custom', message: '`from` must be before `to`', path: ['from'] })
    return z.NEVER
  }
  const now = Date.now()
  const custom = q.days === 'custom' || Boolean(q.from || q.to)
  const fromDate = q.from ? new Date(q.from) : undefined
  const toDate = q.to ? new Date(q.to) : undefined
  const span = custom ? null : q.days === 'all' ? null : Number(q.days) * DAY_MS
  const window = custom
    ? fromDate || toDate
      ? { ...(fromDate ? { from: fromDate } : {}), ...(toDate ? { to: toDate } : {}) }
      : null
    : span
      ? { from: new Date(now - span), to: new Date(now) }
      : null
  const previous = custom
    ? fromDate && toDate
      ? (() => {
          const len = toDate.getTime() - fromDate.getTime()
          return { from: new Date(fromDate.getTime() - len), to: fromDate }
        })()
      : null
    : span
      ? { from: new Date(now - 2 * span), to: new Date(now - span) }
      : null
  return {
    kind: q.kind,
    days: q.days,
    bucket: q.bucket ?? bucketForWindow(q.days, fromDate, toDate),
    complexity: q.kind === 'pr' ? parseComplexity(q.complexity) : undefined,
    itypes: q.kind === 'ticket' ? parseItypes(q.itypes) : undefined,
    team: q.team,
    limit: q.limit,
    by: q.by,
    sort: q.sort,
    window,
    previous,
  }
}

const querySchema = z.object(queryFields).transform(withWindow)

const costItemsSchema = z
  .object({
    ...queryFields,
    status: z.enum(['shipped', 'unmerged']).default('shipped'),
  })
  .transform((q, ctx) => {
    const base = withWindow(q, ctx)
    if (base === z.NEVER) return z.NEVER
    return { ...base, status: q.status }
  })

/** Defect rate's lookbacks (W), in days, or none. */
export const LOOKBACKS = ['7', '14', '30', '90', 'none'] as const

/** Defect rate's query: PRs only, so no kind; its W and its breakdown. */
const defectSchema = z
  .object({
    days: z.enum(WINDOWS).default('30'),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    lookback: z.enum(LOOKBACKS).default('14'),
    by: z.enum(['harness', 'complexity', 'repo']).optional(),
    team: z.string().min(1).max(64).optional(),
  })
  .transform((q, ctx) => {
    if (q.from && q.to && !(new Date(q.from) < new Date(q.to))) {
      ctx.addIssue({ code: 'custom', message: '`from` must be before `to`', path: ['from'] })
      return z.NEVER
    }
    return q
  })

/** For tiles showing both kinds: `kind` defaults to `'pr'`. */
const bothKindsSchema = z.object({ ...queryFields, kind: queryFields.kind.default('pr') }).transform(withWindow)

/** Window + previousFrom span for single-pass current+previous reads. */
function shipSpan(q: z.infer<typeof querySchema>) {
  if (!q.window) return {}
  return {
    ...(q.window.from ? { from: q.window.from } : {}),
    ...(q.window.to ? { to: q.window.to } : {}),
    ...(q.previous?.from ? { previousFrom: q.previous.from } : {}),
  }
}

async function canViewerOpenSession(db: DB, viewer: Viewer, sessionId: string | null): Promise<boolean> {
  if (!sessionId) return false
  const loaded = await loadSession(db, viewer.orgId, sessionId)
  if (!loaded) return false
  const ownerId = loaded.summary.owner?.id ?? null
  const teamId =
    isTeamLead(viewer) && ownerId !== viewer.userId ? await sessionTeamId(db, viewer.orgId, sessionId) : null
  return canOpenSession(viewer, { ownerId, teamId })
}

export function registerMetricRoutes(app: FastifyInstance, deps: MetricDeps): void {
  app.get('/api/metrics/cost-artifact', async (request, reply) => {
    const q = parseOr400(querySchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const hasSubFilter = Boolean(q.complexity?.length || q.itypes)
    const base = { scope, complexity: q.complexity, itypes: q.itypes }
    const [tile, filteredCur, filteredPrev, curves, itypeOptions] = await Promise.all([
      costKpis(deps.db, viewer.orgId, { scope, ...shipSpan(q) }),
      hasSubFilter ? costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.window }) : null,
      hasSubFilter && q.previous ? costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.previous }) : null,
      costCurves(deps.db, viewer.orgId, q.kind, q.bucket, { ...base, ...q.window, by: q.by }),
      q.kind === 'ticket' ? ticketItypes(deps.db, viewer.orgId, { scope, ...q.window }) : [],
    ])
    const kpi = hasSubFilter ? { current: filteredCur!, previous: filteredPrev } : tile[q.kind]
    return reply.send({
      kind: q.kind,
      days: q.days,
      bucket: q.bucket,
      complexity: q.complexity ?? null,
      itypes: q.itypes ?? null,
      by: q.by ?? null,
      itypeOptions,
      window: q.window,
      kpi,
      tile,
      burn: curves.burn,
      throughput: curves.throughput,
      breakdown: curves.breakdown,
      series: curves.series,
      buckets: curves.buckets,
      scope,
    })
  })

  /** Unified items-by-spend table (`status=shipped` or `status=unmerged`). */
  app.get('/api/metrics/cost-artifact/items', async (request, reply) => {
    const q = parseOr400(costItemsSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    return reply.send(
      await costArtifactItems(deps.db, viewer.orgId, q.kind, {
        scope,
        complexity: q.complexity,
        itypes: q.itypes,
        status: q.status,
        limit: q.limit,
        ...q.window,
      }),
    )
  })

  /** The burn's pale band as a table: preserved for backwards compatibility. */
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

  /** Both kinds' cost headlines for the tile while another metric is open. */
  app.get('/api/metrics/cost-artifact/kpi', async (request, reply) => {
    const q = parseOr400(bothKindsSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    if (q.complexity?.length || q.itypes) {
      const base = { scope, complexity: q.complexity, itypes: q.itypes }
      const [current, previous, tile] = await Promise.all([
        costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.window }),
        q.previous ? costPerArtifact(deps.db, viewer.orgId, q.kind, { ...base, ...q.previous }) : null,
        costKpis(deps.db, viewer.orgId, { scope, ...shipSpan(q) }),
      ])
      return reply.send({ current, previous, pr: tile.pr, ticket: tile.ticket, scope })
    }
    const tile = await costKpis(deps.db, viewer.orgId, { scope, ...shipSpan(q) })
    const chosen = tile[q.kind]
    return reply.send({ current: chosen.current, previous: chosen.previous, pr: tile.pr, ticket: tile.ticket, scope })
  })

  /**
   * Time to ship for the kind: its headline and the span before, the trend,
   * the breakdown, and both kinds' unfiltered headlines for the tile.
   */
  app.get('/api/metrics/time-to-ship', async (request, reply) => {
    const q = parseOr400(querySchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const other: ArtifactKind = q.kind === 'pr' ? 'ticket' : 'pr'
    const hasSubFilter = Boolean(q.complexity?.length || q.itypes)
    const [ship, otherKpi, unfilteredTile] = await Promise.all([
      timeToShip(deps.db, viewer.orgId, q.kind, q.bucket, {
        scope,
        complexity: q.complexity,
        itypes: q.itypes,
        by: q.by,
        ...shipSpan(q),
      }),
      hasSubFilter ? null : timeToShipKpi(deps.db, viewer.orgId, other, { scope, ...shipSpan(q) }),
      hasSubFilter ? timeToShipBothKpis(deps.db, viewer.orgId, { scope, ...shipSpan(q) }) : null,
    ])
    const tile =
      unfilteredTile ??
      ({ [q.kind]: ship.kpi, [other]: otherKpi! } as {
        pr: typeof ship.kpi
        ticket: typeof ship.kpi
      })
    const resolvedOther = otherKpi ?? tile[other]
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
      other: { kind: other, ...resolvedOther },
      tile,
      points: ship.points,
      buckets: ship.buckets,
      breakdown: ship.breakdown,
      series: ship.series,
      scope,
    })
  })

  /** Time to ship's tile while another metric's panels are open: single SQL pass for both kinds. */
  app.get('/api/metrics/time-to-ship/kpi', async (request, reply) => {
    const q = parseOr400(bothKindsSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const both = await timeToShipBothKpis(deps.db, viewer.orgId, { scope, ...shipSpan(q) })
    return reply.send({ pr: both.pr, ticket: both.ticket, scope })
  })

  /**
   * Defect rate: the headline and the window before, the trend with its
   * maturing buckets, the breakdown, the bugs and the PRs that led to them.
   */
  app.get('/api/metrics/defect-rate', async (request, reply) => {
    const q = parseOr400(defectSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: q.team })
    const nowIso = new Date().toISOString()
    const bucket = bucketForWindow(q.days, q.from ? new Date(q.from) : undefined, q.to ? new Date(q.to) : undefined)
    const [jira, github, hasRepoRow, analysis] = await Promise.all([
      jiraConnection(deps.db, viewer.orgId),
      githubConnection(deps.db, viewer.orgId),
      deps.db.get('SELECT 1 FROM github_repos WHERE org_id = $1 LIMIT 1', [viewer.orgId]),
      analysisSetups(deps.db, viewer.orgId),
    ])
    const custom = q.days === 'custom' || Boolean(q.from || q.to)
    const daysVal = custom ? 30 : q.days === 'all' ? ('all' as const) : Number(q.days)
    const [body, pinnedTileKpi] = await Promise.all([
      defectRate(
        deps.db,
        viewer.orgId,
        {
          days: daysVal,
          from: custom ? (q.from ?? null) : null,
          to: custom ? (q.to ?? null) : null,
          lookback: q.lookback === 'none' ? null : Number(q.lookback),
          bucket,
          by: (q.by ?? '') as DefectRateDimension,
          now: nowIso,
          scope,
        },
        jira?.siteUrl ?? null,
      ),
      q.lookback === '14'
        ? null
        : defectRateKpi(deps.db, viewer.orgId, {
            days: daysVal,
            from: custom ? (q.from ?? null) : null,
            to: custom ? (q.to ?? null) : null,
            lookback: 14,
            now: nowIso,
            scope,
          }),
    ])
    return reply.send({
      ...body,
      tileKpi: pinnedTileKpi ? { current: pinnedTileKpi.current, previous: pinnedTileKpi.previous } : body.kpi,
      days: q.days,
      bucket,
      by: q.by ?? null,
      scope,
      githubConnected: Boolean(github?.installed || hasRepoRow),
      jiraConnected: jira != null,
      llmDefectsEnabled: analysis.defects != null,
    })
  })

  /** Defect rate's headline alone, for its tile while another metric is open. */
  app.get('/api/metrics/defect-rate/kpi', async (request, reply) => {
    const q = parseOr400(defectSchema, request.query, reply)
    if (!q) return
    const viewer = policyViewerOf(request)
    const custom = q.days === 'custom' || Boolean(q.from || q.to)
    const daysVal = custom ? 30 : q.days === 'all' ? ('all' as const) : Number(q.days)
    const body = await defectRateKpi(deps.db, viewer.orgId, {
      days: daysVal,
      from: custom ? (q.from ?? null) : null,
      to: custom ? (q.to ?? null) : null,
      lookback: q.lookback === 'none' ? null : Number(q.lookback),
      now: new Date().toISOString(),
      scope: resolveMetricScope(viewer, { team: q.team }),
    })
    return reply.send(body)
  })

  /** One bug's whole chain, its evidence included, if the viewer's scope reaches it. */
  app.get('/api/metrics/defects/:key', async (request, reply) => {
    const { key } = request.params as { key: string }
    const viewer = policyViewerOf(request)
    const scope = resolveMetricScope(viewer, { team: (request.query as { team?: string }).team })
    const [defect] = await listDefectsEnriched(deps.db, viewer.orgId, scope, key.toUpperCase())
    if (!defect) return reply.code(404).send({ error: 'not_found', message: 'Bug not found.' })
    const [originSessionOpenable, fixSessionOpenable] = await Promise.all([
      canViewerOpenSession(deps.db, viewer, defect.originSessionId),
      canViewerOpenSession(deps.db, viewer, defect.fixSessionId),
    ])
    return reply.send({ defect: { ...defect, originSessionOpenable, fixSessionOpenable } })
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
