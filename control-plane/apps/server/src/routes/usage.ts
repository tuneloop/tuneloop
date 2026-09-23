/**
 * What this organization's traffic did, and what it cost.
 *
 * Read-only, and **the gateway is not in the path**: unlike the configuration
 * surface, which needs the validator's vocabulary to build a form, usage is a
 * query against rows the gateway already captured. A usage screen therefore
 * keeps working through a gateway outage, which is exactly when somebody wants
 * to look at it.
 *
 * Readable by every role, including `member`. `docs/control-plane.md`'s policy
 * sketch says a member reads *own* usage, and that could not be implemented as
 * written — see `canReadUsage` in `policy.ts` for why a request has no person
 * on it to scope to.
 *
 * Two routes rather than one, because they answer different questions at
 * different sizes: the aggregates for a window, and the rows behind them. The
 * second is not a footnote — an aggregate that looks wrong is only checkable
 * against the facts under it, which is the whole argument for having no
 * pre-aggregated table in the first place.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  autoRouting,
  canReadUsage,
  recentRequests,
  unpricedReasons,
  usageByDay,
  usageByKey,
  usageByModel,
  usageSummary,
  type PgHandle,
  type UsageWindow,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface UsageDeps {
  db: PgHandle
}

/** The longest window one request may ask for. */
const MAX_WINDOW_DAYS = 366
const DEFAULT_WINDOW_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The window, as query parameters.
 *
 * Absolute instants rather than a `days=30` shorthand, so that a link to a
 * usage view means the same thing tomorrow as it does today — a screenshot of
 * "the last 30 days" is undated, and a support conversation about one is
 * undatable. The UI computes the instants from its buttons and sends them.
 *
 * Capped, and the cap is a refusal rather than a silent clamp. The borrowed
 * policy module clamps rather than 403s, which is right for an authorization
 * limit nobody asked about; here the caller named a window explicitly, and
 * quietly returning a different one would make the figures answer a question
 * that was not asked.
 */
const windowSchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
  })
  .transform((q, ctx) => {
    const to = q.to ? new Date(q.to) : new Date()
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - DEFAULT_WINDOW_DAYS * DAY_MS)
    if (!(from < to)) {
      ctx.addIssue({ code: 'custom', message: '`from` must be before `to`', path: ['from'] })
      return z.NEVER
    }
    if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
      ctx.addIssue({
        code: 'custom',
        message: `a window may span at most ${MAX_WINDOW_DAYS} days`,
        path: ['from'],
      })
      return z.NEVER
    }
    return { from, to } satisfies UsageWindow
  })

const requestsSchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    /** Keyset cursor: the `receivedAt` and `id` of the last row already seen. */
    beforeAt: z.string().datetime({ offset: true }).optional(),
    beforeId: z.string().max(128).optional(),
  })
  .transform((q, ctx) => {
    const win = windowSchema.safeParse({ from: q.from, to: q.to })
    if (!win.success) {
      for (const issue of win.error.issues) ctx.addIssue(issue)
      return z.NEVER
    }
    // Both halves of the cursor or neither: one alone would silently page from
    // a position that does not exist.
    if (Boolean(q.beforeAt) !== Boolean(q.beforeId)) {
      ctx.addIssue({
        code: 'custom',
        message: 'a cursor needs both `beforeAt` and `beforeId`',
        path: ['beforeAt'],
      })
      return z.NEVER
    }
    return {
      window: win.data,
      limit: q.limit,
      before: q.beforeAt && q.beforeId ? { receivedAt: new Date(q.beforeAt), id: q.beforeId } : undefined,
    }
  })

export function registerUsageRoutes(app: FastifyInstance, deps: UsageDeps): void {
  /** Gate: may this viewer read usage at all? Every role, today. */
  function allowed(request: Parameters<typeof viewerOf>[0]): boolean {
    const viewer = viewerOf(request)
    return canReadUsage({ userId: viewer.id, orgId: viewer.orgId, role: viewer.role })
  }

  app.get('/api/usage', async (request, reply) => {
    if (!allowed(request)) return reply.code(403).send({ error: 'not permitted' })
    const window = parseOr400(windowSchema, request.query, reply)
    if (!window) return
    const viewer = viewerOf(request)

    // In parallel: six independent reads over the same index range, and none
    // of them depends on another's answer.
    const [summary, auto, byDay, byModel, byKey, unpriced] = await Promise.all([
      usageSummary(deps.db, viewer.orgId, window),
      autoRouting(deps.db, viewer.orgId, window),
      usageByDay(deps.db, viewer.orgId, window),
      usageByModel(deps.db, viewer.orgId, window),
      usageByKey(deps.db, viewer.orgId, window),
      unpricedReasons(deps.db, viewer.orgId, window),
    ])

    return reply.send({
      // Echoed back as the server resolved it, so a client that sent no
      // parameters knows which window it is looking at rather than guessing
      // the default. Days are UTC; see `usageByDay`.
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      summary,
      auto,
      byDay,
      byModel,
      byKey,
      unpriced,
    })
  })

  app.get('/api/usage/requests', async (request, reply) => {
    if (!allowed(request)) return reply.code(403).send({ error: 'not permitted' })
    const query = parseOr400(requestsSchema, request.query, reply)
    if (!query) return
    const viewer = viewerOf(request)

    const rows = await recentRequests(deps.db, viewer.orgId, query.window, {
      limit: query.limit,
      before: query.before,
    })
    const last = rows.at(-1)
    return reply.send({
      requests: rows,
      // Null on a short page, which is how a caller knows to stop. A cursor
      // handed back on a full page that happens to be the last one costs one
      // empty request and never a missed row.
      nextCursor:
        rows.length === query.limit && last
          ? { beforeAt: new Date(last.receivedAt).toISOString(), beforeId: last.id }
          : null,
    })
  })
}
