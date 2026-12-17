/**
 * The idle pass (docs/internal/artifacts.md §13): enterprise's LLM layers, run on each
 * session once it has been idle 30 minutes, beside the analysis loop, for the
 * organizations that turned enrichment on (Settings → Analysis).
 *
 * For one session:
 *
 * 1. **Its main-thread turns labelled** with the organization's own classifier
 *    (`router labels`, `router-labels.ts`), when it reads a PR review inference
 *    could link: labels have no other reader. No classifier, no labels; another
 *    run labelling the organization hands the session back for later.
 * 2. **Review inference and the ticket call** (`enrichSession`, ported from
 *    enterprise): a PR read in a review block is linked `reviewed`; the
 *    session's ticket candidates and its owner's open tickets are offered to the
 *    analysis model, which charges blocks to them.
 * 3. **Written** in place of what its last enrichment wrote (`finishEnrichment`).
 *
 * Sessions are claimed as `session_enrichment` rows under a lease, as the
 * analysis loop claims its own, so two control planes share the work. The
 * owner's open tickets are cached by person and day (`BacklogCache`), which is
 * what keeps the backfill to a handful of Jira questions per person.
 */
import type { FastifyBaseLogger } from 'fastify'
import type { MasterKey } from '@tuneloop/cp-config'
import {
  ENRICH_VERSION,
  claimEnrichments,
  failEnrichment,
  finishEnrichment,
  releaseEnrichment,
  sessionToEnrich,
  ticketCandidates,
  type ClaimedEnrichment,
  type LabelsNote,
} from '@tuneloop/cp-analysis/enrich-store'
import { loadSessionToAnalyse, sessionOf } from '@tuneloop/cp-analysis'
import type { BacklogPool, LlmClient } from '@tuneloop/cp-analysis/enterprise/core/processor'
import { BacklogCache, emptyBacklog, fetchBacklog } from '@tuneloop/cp-analysis/enterprise/jira/backlog'
import {
  enrichSession,
  readsAPrToReview,
  type Labels,
} from '@tuneloop/cp-analysis/enterprise/processors/enrich-session'
import type { DB } from '@tuneloop/cp-store'
import { analysisModelOf, type AnalysisUse } from '@tuneloop/cp-store/analysis-setup'
import { jiraConfigOf } from '@tuneloop/cp-store/jira'
import { JiraRestGateway, type JiraGateway } from '@tuneloop/cp-store/jira-gateway'
import { gatewayModel, type AnalysisModel, type GatewayModelOptions } from './gateway-model'
import type { Labeller } from './router-labels'

export interface EnrichDeps {
  labeller: Labeller
  /** The organization's analysis model; null when it has none. */
  modelFor(orgId: string): Promise<LlmClient | null>
  /** The organization's Jira, signed in; null when it has none, or it won't sign in. */
  jiraFor(orgId: string): Promise<{ jira: JiraGateway; siteUrl: string } | null>
}

export interface EnrichLoopOptions {
  /** How long a claim holds: longer than labelling a long session and one model call. */
  leaseSeconds?: number
  /** Sessions claimed per pass. */
  batch?: number
  /** Tries before a session's document is given up on under this version. */
  maxAttempts?: number
  /** The wait between passes that found nothing. */
  idleMs?: number
  /** How long a session must have been idle before it is enriched. */
  idleSeconds?: number
}

const DEFAULTS = {
  leaseSeconds: 30 * 60,
  batch: 5,
  maxAttempts: 3,
  idleMs: 60_000,
  idleSeconds: 30 * 60,
}

/** One pass: claim what is due and enrich it. The number claimed. */
export async function enrichDue(
  db: DB,
  deps: EnrichDeps,
  log: FastifyBaseLogger,
  options: EnrichLoopOptions = {},
  cache = new BacklogCache(),
): Promise<number> {
  const o = { ...DEFAULTS, ...options }
  const claimed = await claimEnrichments(db, {
    version: ENRICH_VERSION,
    leaseSeconds: o.leaseSeconds,
    limit: o.batch,
    idleSeconds: o.idleSeconds,
  })
  // One model and one Jira sign-in per organization per pass.
  const models = new Map<string, Promise<LlmClient | null>>()
  const jiras = new Map<string, Promise<{ jira: JiraGateway; siteUrl: string } | null>>()
  const once = <T>(m: Map<string, Promise<T>>, k: string, f: () => Promise<T>) => {
    if (!m.has(k)) m.set(k, f())
    return m.get(k)!
  }
  const perPass: EnrichDeps = {
    labeller: deps.labeller,
    modelFor: (org) => once(models, org, () => deps.modelFor(org)),
    jiraFor: (org) => once(jiras, org, () => deps.jiraFor(org)),
  }
  for (const session of claimed) {
    const at = { org: session.orgId, session: session.sessionId }
    try {
      const done = await enrichOne(db, session, perPass, log, cache)
      if (done === 'busy') log.info(at, 'enrichment: its organization is being labelled; handed back')
      else if (!done) log.warn(at, 'enrichment: the claim lapsed before the enrichment finished')
      else log.info({ ...at, ...done }, 'enrichment: enriched')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn({ ...at, error: message }, 'enrichment: failed')
      await failEnrichment(db, session, { version: ENRICH_VERSION, error: message, maxAttempts: o.maxAttempts })
    }
  }
  return claimed.length
}

/**
 * Enrich one claimed session and record it: what it found; null when the claim
 * lapsed first; `busy` when it was handed back.
 */
export async function enrichOne(
  db: DB,
  claimed: ClaimedEnrichment,
  deps: EnrichDeps,
  log: FastifyBaseLogger,
  cache: BacklogCache,
): Promise<{ labels: LabelsNote; asked: boolean; links: number; charges: number } | null | 'busy'> {
  const { orgId, sessionId } = claimed
  const loaded = await loadSessionToAnalyse(db, orgId, sessionId)
  const meta = await sessionToEnrich(db, orgId, sessionId)
  if (!loaded || !meta) throw new Error('its document is gone')

  const session = sessionOf(loaded.doc)

  let labels = new Map<string, Labels | null>()
  let note: LabelsNote = 'no PR read'
  if (readsAPrToReview(session)) {
    const answer = await deps.labeller(orgId, sessionId)
    if (answer.kind === 'busy') {
      await releaseEnrichment(db, claimed)
      return 'busy'
    }
    if (answer.kind === 'labelled') labels = answer.labels
    note = answer.kind === 'labelled' ? 'labelled' : `refused: ${answer.reason}`
  }

  const llm = await deps.modelFor(orgId)
  // Without a model the pool has no reader, so Jira isn't asked (enterprise's `no_resolver`).
  const jira = llm ? await deps.jiraFor(orgId) : null
  let backlog: BacklogPool = emptyBacklog('no_resolver')
  if (jira) {
    if (!meta.owner) backlog = emptyBacklog('no_owner')
    else if (!meta.startedAt) backlog = emptyBacklog('no_timestamp')
    else {
      const req = { owner: meta.owner, startedAt: meta.startedAt.toISOString() }
      const poolLog = {
        debug: (message: string) => log.debug({ org: orgId }, message),
        warn: (message: string) => log.warn({ org: orgId }, message),
      }
      backlog = await cache.get(req, () => fetchBacklog(jira.jira, req, { log: poolLog }))
    }
  }

  const result = await enrichSession.run({
    session,
    repo: meta.repo,
    log: { warn: (message) => log.warn({ org: orgId, session: sessionId }, message) },
    llm,
    ticketCandidates: await ticketCandidates(db, orgId, sessionId),
    backlog,
    labels,
  })
  const written = await finishEnrichment(db, claimed, {
    version: ENRICH_VERSION,
    contentHash: loaded.contentHash,
    labels: note,
    result,
    jiraSiteUrl: jira?.siteUrl ?? null,
  })
  return written
    ? {
        labels: note,
        asked: result.asked,
        links: result.sessionArtifacts.length,
        charges: result.blockArtifacts.length,
      }
    : null
}

/**
 * The organization's analysis model through the gateway, or null while the
 * switch for `use` is off (session enrichment, or defect origin tracking) or
 * the gateway isn't known.
 */
export function analysisModelFor(
  db: DB,
  key: MasterKey,
  gatewayUrl: string | null,
  log: FastifyBaseLogger,
  options: Pick<GatewayModelOptions, 'fetchImpl'> = {},
  use: AnalysisUse = 'sessions',
) {
  return async (orgId: string): Promise<AnalysisModel | null> => {
    if (!gatewayUrl) return null
    const setup = await analysisModelOf(db, orgId, use)
    if (!setup) return null
    try {
      return gatewayModel({ ...options, gatewayUrl, key: key.open(setup.sealedKey, orgId), model: setup.model })
    } catch (error) {
      log.warn({ org: orgId, use, error: String(error) }, 'analysis: its key will not open; no model call')
      return null
    }
  }
}

/** The organization's Jira, signed in as the poll signs in, or null. */
export function jiraFor(db: DB, key: MasterKey, log: FastifyBaseLogger) {
  return async (orgId: string): Promise<{ jira: JiraGateway; siteUrl: string } | null> => {
    const config = await jiraConfigOf(db, key, orgId)
    if (!config) return null
    const jira = new JiraRestGateway(config)
    try {
      await jira.signIn()
    } catch (error) {
      log.warn({ org: orgId, error: String(error) }, "enrichment: Jira won't sign in; no owner's tickets")
      return null
    }
    return { jira, siteUrl: config.siteUrl }
  }
}

/**
 * Run passes until stopped: straight on while there is a backlog, a wait between
 * passes once there isn't, and the same wait after an error, which is logged and
 * outlived.
 */
export function startEnrichLoop(
  db: DB,
  deps: EnrichDeps,
  log: FastifyBaseLogger,
  options: EnrichLoopOptions = {},
): { stop(): Promise<void> } {
  const o = { ...DEFAULTS, ...options }
  const cache = new BacklogCache()
  let stopping = false
  let wake: (() => void) | null = null
  const run = (async () => {
    while (!stopping) {
      let claimed = 0
      try {
        claimed = await enrichDue(db, deps, log, o, cache)
      } catch (error) {
        log.error({ error: error instanceof Error ? error.message : String(error) }, 'enrichment: a pass failed')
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
