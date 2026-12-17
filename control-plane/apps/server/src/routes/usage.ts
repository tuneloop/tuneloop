/**
 * What this organization's traffic did, and what it cost.
 *
 * Read-only, and **the gateway is not in the path**: unlike the configuration
 * surface, which needs the validator's vocabulary to build a form, usage is a
 * query against rows the gateway already captured. A usage screen therefore
 * keeps working through a gateway outage, which is exactly when somebody wants
 * to look at it.
 *
 * Readable by every role, including `member`. `docs/internal/control-plane.md`'s policy
 * sketch says a member reads *own* usage, and that could not be implemented as
 * written — see `canReadUsage` in `policy.ts` for why a request has no person
 * on it to scope to.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  autoRouting,
  canReadUsage,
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
}
