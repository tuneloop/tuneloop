/**
 * The analysis loop (docs/internal/artifacts.md §3): each rebuilt session's usage rows,
 * blocks and links from tool calls, written to the gateway ledger's tables
 * (migration 071) for the Artifacts tab's cost queries.
 *
 * In the control plane's process because the code it runs is enterprise's,
 * ported in TypeScript (`@tuneloop/cp-analysis`). It claims sessions as the
 * import loop claims uploads, under a lease, so two control planes share the
 * work and one that dies mid-analysis hands its sessions on. A session is due
 * once its rebuild has written a document, again whenever the rebuild writes a
 * new one, and again for every session when `ANALYSIS_VERSION` moves on.
 *
 * **An imported session's replies are priced as the import priced them**
 * (`costsOf` in `import-loop.ts`): each reply's model and tokens, by the
 * gateway's table. The import kept only their sum (`sessions.cost_usd`), and
 * each reply's share is what its blocks are charged. With no gateway they have
 * no cost, as the session has none; when the gateway can't be asked, the
 * session is tried again rather than written with none.
 */
import type { FastifyBaseLogger } from 'fastify'
import type { PricedCall, Validator } from '@tuneloop/cp-config'
import {
  ANALYSIS_VERSION,
  analyzeSession,
  claimAnalyses,
  failAnalysis,
  finishAnalysis,
  loadSessionToAnalyse,
  sessionRequests,
  type ClaimedAnalysis,
  type SessionUsage,
} from '@tuneloop/cp-analysis'
import type { DB } from '@tuneloop/cp-store'
import type { SessionDoc } from '@tuneloop/cp-store/session-doc'

export interface AnalysisLoopOptions {
  /** How long a claim holds: longer than the longest analysis. */
  leaseSeconds?: number
  /** Sessions claimed per pass. */
  batch?: number
  /** Tries before a session's document is given up on under this version. */
  maxAttempts?: number
  /** The wait between passes that found nothing. */
  idleMs?: number
  /** The gateway, which prices an imported session's replies; null or absent prices none. */
  pricer?: Pick<Validator, 'price'> | null
}

const DEFAULTS = { leaseSeconds: 600, batch: 10, maxAttempts: 3, idleMs: 10_000 }

/** One pass: claim what is due and analyse it. The number claimed. */
export async function analyzeDue(db: DB, log: FastifyBaseLogger, options: AnalysisLoopOptions = {}): Promise<number> {
  const o = { ...DEFAULTS, ...options }
  const claimed = await claimAnalyses(db, { version: ANALYSIS_VERSION, leaseSeconds: o.leaseSeconds, limit: o.batch })
  for (const session of claimed) {
    const at = { org: session.orgId, session: session.sessionId }
    try {
      const recorded = await analyzeOne(db, session, o.pricer ?? null)
      if (!recorded) log.warn(at, 'analysis: the claim lapsed before the analysis finished')
      else log.info({ ...at, ...recorded }, 'analysis: analysed')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn({ ...at, error: message }, 'analysis: failed')
      await failAnalysis(db, session, { version: ANALYSIS_VERSION, error: message, maxAttempts: o.maxAttempts })
    }
  }
  return claimed.length
}

/** Analyse one claimed session and record it: what it found, or null when the claim lapsed first. */
export async function analyzeOne(
  db: DB,
  claimed: ClaimedAnalysis,
  pricer: Pick<Validator, 'price'> | null,
): Promise<{ usage: number; blocks: number; links: number } | null> {
  const loaded = await loadSessionToAnalyse(db, claimed.orgId, claimed.sessionId)
  if (!loaded) throw new Error('its document is gone')
  const usage: SessionUsage =
    loaded.costSource === 'import'
      ? { kind: 'imported', costs: await estimatedCosts(loaded.doc, pricer) }
      : {
          kind: 'captured',
          requests: await sessionRequests(db, claimed.orgId, claimed.sessionId, loaded.rebuiltThrough),
        }
  const analysis = analyzeSession(loaded.doc, usage)
  const written = await finishAnalysis(db, claimed, {
    version: ANALYSIS_VERSION,
    contentHash: loaded.contentHash,
    analysis,
  })
  return written ? { usage: analysis.usage.length, blocks: analysis.blocks.length, links: analysis.links.length } : null
}

/** Each reply's cost by the gateway's table, in the document's order: null for one with no model. */
async function estimatedCosts(doc: SessionDoc, pricer: Pick<Validator, 'price'> | null): Promise<Array<number | null>> {
  const replies = doc.events.flatMap((e) => (e.kind === 'assistant' ? [e] : []))
  const calls = replies.flatMap((e): PricedCall[] => (e.model ? [{ model: e.model, usage: e.usage }] : []))
  if (!pricer || calls.length === 0) return replies.map(() => null)
  let usd: Array<number | null>
  try {
    usd = await pricer.price(calls)
  } catch (error) {
    throw new Error(`pricing its replies: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
  let at = 0
  return replies.map((e) => (e.model ? (usd[at++] ?? null) : null))
}

/**
 * Run passes until stopped: straight on while there is a backlog, a wait between passes once there isn't, and the
 * same wait after an error (a database restart, say), which is logged and outlived.
 */
export function startAnalysisLoop(
  db: DB,
  log: FastifyBaseLogger,
  options: AnalysisLoopOptions = {},
): { stop(): Promise<void> } {
  const o = { ...DEFAULTS, ...options }
  let stopping = false
  let wake: (() => void) | null = null
  const run = (async () => {
    while (!stopping) {
      let claimed = 0
      try {
        claimed = await analyzeDue(db, log, o)
      } catch (error) {
        log.error({ error: error instanceof Error ? error.message : String(error) }, 'analysis: a pass failed')
      }
      if (claimed >= o.batch || stopping) continue
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, o.idleMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      wake = null
    }
  })()
  return {
    async stop() {
      stopping = true
      wake?.()
      await run
    },
  }
}
