/**
 * The defect sweep (docs/internal/metrics.md §6): each organization's closed Jira
 * Bugs found and traced to the PRs behind them, beside the Jira poll.
 * Enterprise traced a bug when Jira's webhook said it closed, and swept
 * history with a backfill command; here, as every other read of Jira, a poll
 * (docs/internal/artifacts.md §2):
 *
 * 1. **The sweep.** The first pass asks for the bugs resolved in the last 30
 *    days, as far back as the GitHub poll's first pass reads PRs (enterprise's
 *    backfill went 90). Every later one asks for the bugs updated since the
 *    last pass that succeeded, with a margin, which catches both a close and a
 *    reopen.
 * 2. **What is queued.** A done bug whose close isn't the one its row was
 *    traced from (or that has no row); a bug that isn't done and has a row,
 *    so the trace retracts it. And, once a day for two weeks after its close
 *    or its first trace, whichever is later, a row with no fix PR (the GitHub
 *    poll may not have stored it yet), no blame (GitHub named no merge
 *    commit), or a blame GitHub failed, wholly or for some files, to try
 *    again. While defect origin tracking is on (Settings → Analysis), a
 *    pass's worth of blamed rows the model was never asked about: those
 *    traced with blame alone, once, whenever written; and those whose model
 *    call failed, a day later, or once more when the switch is next turned
 *    on.
 * 3. **The trace,** a few tickets a pass, oldest first, under a token from
 *    the organization's GitHub App, with its analysis model while defect
 *    origin tracing is on. A ticket that fails is tried again an hour later,
 *    five times at most, and, when its row is one to try again, a day after
 *    the last.
 *
 * Needs both Jira and the GitHub App: an organization without either is never
 * claimed. Claimed as rows, as the Jira poll is.
 */
import type { FastifyBaseLogger } from 'fastify'
import type { MasterKey } from '@tuneloop/cp-config'
import { appJwt, githubAppKey, githubClient, type DB, type GithubClient } from '@tuneloop/cp-store'
import {
  claimDefectSweeps,
  dueDefectTraces,
  enqueueDefectTraces,
  failDefectTrace,
  finishDefectSweep,
  finishDefectTrace,
  MAX_TRACE_ATTEMPTS,
  type DefectSweepClaim,
} from '@tuneloop/cp-store/defects'
import { jiraConfigOf, jiraProblem } from '@tuneloop/cp-store/jira'
import { JiraApiError, JiraRestGateway, type JiraGateway } from '@tuneloop/cp-store/jira-gateway'
import { isBugIssueType, type ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import { traceDefect } from './defect-trace'
import { githubApi, type GithubApi } from './github-api'
import type { AnalysisModel } from './gateway-model'
import { FIRST_POLL_DAYS } from './github-poll'

/** What the sweep asks Jira. */
export type SweepJira = Pick<JiraGateway, 'search' | 'issue' | 'issueText' | 'issueTypes'> & {
  signIn(): Promise<unknown>
}

export interface DefectLoopOptions {
  /** How long after a pass began an organization is due again. */
  intervalMs?: number
  /** How often to look for an organization that is due. */
  tickMs?: number
  /** Tickets traced in one pass. */
  tracesPerPass?: number
  /** The organization's Jira; the real one by default. */
  jiraFor?: (db: DB, key: MasterKey, orgId: string) => Promise<SweepJira | null>
  /** GitHub under the organization's installation; the real one by default. */
  githubFor?: (db: DB, key: MasterKey, orgId: string) => Promise<GithubApi | null>
  /** The organization's analysis model while defect origin tracking is on; none by default (blame alone). */
  modelFor?: (orgId: string) => Promise<AnalysisModel | null>
}

const DEFAULTS = { intervalMs: 10 * 60_000, tickMs: 60_000, tracesPerPass: 20 }

/**
 * The first sweep's reach: the GitHub poll's. A fix PR merged before the PR
 * record begins is never found, so an older bug could only ever be unlinked.
 * Enterprise's backfill read 90 days.
 */
export const FIRST_SWEEP_DAYS = FIRST_POLL_DAYS

/** Minutes added to a later sweep's window, for clock skew and an edit that landed as the last one read. */
const SWEEP_MARGIN_MINUTES = 5

/** How many unlinked or unblamed rows one pass sends back to be traced again. */
const RETRY_UNTRACED = 5

/**
 * Blamed rows the model was never asked about, while defect origin tracking is
 * on: traced with blame alone, however old and whenever written (once: the
 * re-trace asks the model, or marks it failed); with a model that failed,
 * before the switch was last turned on (once, the same); or with a model call
 * that failed a day or more ago (daily, for two weeks after the close, as the
 * untraced retry). Blame alone is told by the row rather than by when it was
 * written, since a pass that began while the switch was off writes after it
 * went on (AL-315). A row with no fix (unlinked) or no blame gives the model
 * nothing to read. Oldest first, a pass's worth at a time, so the one-off
 * re-trace spreads over passes; keys already queued wait their turn there.
 */
async function unasked(db: DB, orgId: string, limit: number): Promise<string[]> {
  const rows = await db.all<{ key: string }>(
    `SELECT d.ticket_key AS key FROM defects d
       JOIN org_analysis a ON a.org_id = d.org_id AND a.use = 'defects'
      WHERE d.org_id = $1 AND d.llm_model IS NULL AND d.origin_resolver IN ('gate', 'none')
        AND (NOT d.llm_failed
             OR d.updated_at < a.since
             OR (d.updated_at <= now() - interval '1 day' AND d.ticket_closed_at > now() - interval '14 days'))
        AND NOT EXISTS (SELECT 1 FROM defect_queue q WHERE q.org_id = d.org_id AND q.ticket_key = d.ticket_key)
      ORDER BY d.updated_at, d.ticket_key
      LIMIT $2`,
    [orgId, limit],
  )
  return rows.map((r) => r.key)
}

function quoteJqlValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function issueTypeClause(issueTypes: readonly string[]): string {
  if (issueTypes.length === 1 && issueTypes[0] === 'Bug') return 'issuetype = Bug'
  if (issueTypes.length === 1) return `issuetype = ${quoteJqlValue(issueTypes[0]!)}`
  return `issuetype in (${issueTypes.map(quoteJqlValue).join(', ')})`
}

export function sweepJql(lastSweptAt: Date | null, now = Date.now(), issueTypes: readonly string[] = ['Bug']): string {
  const typeClause = issueTypeClause(issueTypes)
  if (!lastSweptAt) return `${typeClause} AND statusCategory = Done AND resolved >= -${FIRST_SWEEP_DAYS}d`
  // Relative minutes rather than a date, since JQL reads a date in the account's own time zone.
  const minutes = Math.max(1, Math.ceil((now - new Date(lastSweptAt).getTime()) / 60_000)) + SWEEP_MARGIN_MINUTES
  return `${typeClause} AND updated >= "-${minutes}m"`
}

async function resolveBugIssueTypes(jira: SweepJira, log: FastifyBaseLogger, orgId: string): Promise<string[]> {
  if (!jira.issueTypes) return ['Bug']
  try {
    return (await jira.issueTypes()).filter(isBugIssueType)
  } catch (error) {
    if (error instanceof JiraApiError && (error.status === 403 || error.status === 404)) {
      log.warn({ org: orgId, status: error.status }, 'defect sweep: cannot list issue types, falling back to Bug')
      return ['Bug']
    }
    throw error
  }
}

async function realJira(db: DB, key: MasterKey, orgId: string): Promise<SweepJira | null> {
  const config = await jiraConfigOf(db, key, orgId)
  return config ? new JiraRestGateway(config) : null
}

function realGithub(client: Pick<GithubClient, 'installationToken'> = githubClient()) {
  return async (db: DB, key: MasterKey, orgId: string): Promise<GithubApi | null> => {
    const app = await githubAppKey(db, key, orgId)
    if (!app?.installationId) return null
    return githubApi(await client.installationToken(appJwt(app.clientId, app.pem), app.installationId))
  }
}

/** Which of the sweep's bugs need a trace: a new close, or a row to retract. */
async function needingTrace(db: DB, orgId: string, issues: ParsedIssue[]): Promise<string[]> {
  if (!issues.length) return []
  const rows = await db.all<{ key: string; closedAt: Date | null }>(
    `SELECT ticket_key AS key, ticket_closed_at AS "closedAt" FROM defects
      WHERE org_id = $1 AND ticket_key = ANY($2::text[])`,
    [orgId, issues.map((i) => i.key.toUpperCase())],
  )
  const traced = new Map(rows.map((r) => [r.key, r.closedAt ? new Date(r.closedAt).toISOString() : null]))
  const out: string[] = []
  for (const issue of issues) {
    const k = issue.key.toUpperCase()
    const closedAt = issue.resolvedAt ? new Date(issue.resolvedAt).toISOString() : null
    if (issue.state === 'done') {
      if (!traced.has(k) || traced.get(k) !== closedAt) out.push(k)
    } else if (traced.has(k)) {
      out.push(k)
    }
  }
  return out
}

/** One pass: claim the organizations that are due and sweep each. The ids claimed. */
export async function sweepDefectsDue(
  db: DB,
  key: MasterKey,
  log: FastifyBaseLogger,
  options: DefectLoopOptions = {},
): Promise<string[]> {
  const o = { ...DEFAULTS, ...options }
  const claimed = await claimDefectSweeps(db, o.intervalMs / 1000)
  for (const claim of claimed) await sweepDefectsOrg(db, key, claim, log, o)
  return claimed.map((c) => c.orgId)
}

/** One organization's pass. Never throws: what went wrong is recorded on its row. */
export async function sweepDefectsOrg(
  db: DB,
  key: MasterKey,
  claim: DefectSweepClaim,
  log: FastifyBaseLogger,
  options: DefectLoopOptions = {},
): Promise<void> {
  const o = { ...DEFAULTS, ...options }
  const { orgId } = claim
  try {
    const jira = await (o.jiraFor ?? realJira)(db, key, orgId)
    if (!jira) return
    await jira.signIn()

    // 1–2. The sweep, and what it queues.
    const bugTypes = await resolveBugIssueTypes(jira, log, orgId)
    const bugs = bugTypes.length
      ? await jira.search(sweepJql(claim.lastSweptAt, Date.now(), bugTypes), { pageSize: 100, maxPages: 20 })
      : []
    await enqueueDefectTraces(db, orgId, await needingTrace(db, orgId, bugs))
    // A fix PR the GitHub poll stores after the trace, or GitHub failing the blame (wholly or in part), leaves a row
    // that a later trace would complete; nothing in Jira changes to queue it again. Two weeks from the close or from
    // the first trace, whichever is later: a new organization's first sweep traces bugs closed a month before.
    // Keys queued wait their turn there; a dead one (a trace that failed every try) comes back a day after its last.
    const untraced = await db.all<{ key: string }>(
      `SELECT d.ticket_key AS key FROM defects d
        WHERE d.org_id = $1
          AND (d.status = 'unlinked' OR d.origin_resolver IN ('no-blame', 'blame-failed')
               OR cardinality(d.unblamed_paths) > 0)
          AND (d.ticket_closed_at > now() - interval '14 days' OR d.created_at > now() - interval '14 days')
          AND d.updated_at <= now() - interval '1 day'
          AND NOT EXISTS (SELECT 1 FROM defect_queue q WHERE q.org_id = d.org_id AND q.ticket_key = d.ticket_key
                            AND (q.attempts < $3 OR q.tried_at IS NULL OR q.tried_at > now() - interval '1 day'))
        ORDER BY d.updated_at LIMIT $2`,
      [orgId, RETRY_UNTRACED, MAX_TRACE_ATTEMPTS],
    )
    await enqueueDefectTraces(
      db,
      orgId,
      untraced.map((r) => r.key),
    )
    // Only with a model to ask: without one (no gateway, a key that won't open) the re-trace would be blame again.
    const llm = (await o.modelFor?.(orgId)) ?? null
    if (llm) await enqueueDefectTraces(db, orgId, await unasked(db, orgId, o.tracesPerPass))
    await finishDefectSweep(db, orgId, { startedAt: claim.startedAt })

    // 3. The trace. Without a GitHub token every fix would be recorded unblamed, so none is traced.
    const due = await dueDefectTraces(db, orgId, o.tracesPerPass)
    if (!due.length) return
    let github: GithubApi | null
    try {
      github = await (o.githubFor ?? realGithub())(db, key, orgId)
    } catch (error) {
      log.warn({ org: orgId, error: String(error) }, 'defect sweep: no GitHub token, traces wait')
      await finishDefectSweep(db, orgId, { error: 'GitHub would not give a token, so closed bugs wait to be traced.' })
      return
    }
    if (!github) return
    const counts: Record<string, number> = {}
    for (const k of due) {
      try {
        // The queue holds only tickets the sweep found changed, so each is traced again whatever its row says.
        const outcome = await traceDefect({ db, orgId, jira, github, llm, log }, { key: k, force: true })
        counts[outcome] = (counts[outcome] ?? 0) + 1
        await finishDefectTrace(db, orgId, k)
      } catch (error) {
        log.warn({ org: orgId, key: k, error: String(error) }, 'defect sweep: a trace failed')
        await failDefectTrace(db, orgId, k, String(error))
      }
    }
    log.info({ org: orgId, bugs: bugs.length, ...counts }, 'defect sweep: traced')
  } catch (error) {
    const problem = jiraProblem(error)
    if (!problem) log.error({ org: orgId, error: String(error) }, 'defect sweep: the pass failed')
    await finishDefectSweep(db, orgId, {
      error: problem ?? 'Something went wrong reading closed bugs from Jira. It will be tried again shortly.',
    })
  }
}

/** Run passes until stopped: a look for due organizations every tick, and the same wait after an error. */
export function startDefectLoop(
  db: DB,
  key: MasterKey,
  log: FastifyBaseLogger,
  options: DefectLoopOptions = {},
): { stop(): Promise<void> } {
  const o = { ...DEFAULTS, ...options }
  let stopping = false
  let wake: (() => void) | null = null
  const run = (async () => {
    while (!stopping) {
      try {
        await sweepDefectsDue(db, key, log, o)
      } catch (error) {
        log.error({ error: error instanceof Error ? error.message : String(error) }, 'defect sweep: a pass failed')
      }
      if (stopping) break
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, o.tickMs)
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
