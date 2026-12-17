/**
 * The Jira poll: each connected organization's tickets kept as Jira has them
 * (docs/internal/artifacts.md §7), beside the import loop. Polled rather than sent by
 * webhook (§2); enterprise's webhook only ever refreshed tickets it already held,
 * so polling those is all it did.
 *
 * A pass over an organization:
 *
 * 0. **Sign in** (`signIn`), at the site or, for a token with scopes, through
 *    Atlassian's API. A token Jira won't take stops the pass here, its reason
 *    recorded, before anything is read: such a token reads every issue as one
 *    that "does not exist".
 * 1. **Tickets never read** (a PR's ticket, a key a session's commits name):
 *    fetched in batches of 100. A key the batch leaves out gets one `GET` to
 *    learn why. A 404 is recorded so the key isn't asked about for a day, and
 *    the ticket is kept, its key alone, as it would be without Jira: Jira
 *    answers 404 alike for a key it doesn't know and one this account can't
 *    see. Enterprise's `fetchDetails` dropped it with its links.
 * 2. **Tickets read before:** read again only if Jira changed them since the
 *    last pass that succeeded, with a margin (`key in (…) AND updated >= …`).
 * 3. **Their parents and epics,** climbed to (`climbAncestors`), each given a row.
 *
 * Every issue is written as a snapshot (`applyTicketSnapshot`): status may move
 * backwards, and a reopen clears `completed_at`.
 *
 * Organizations are claimed as rows (`org_jira.claimed_at`), as the GitHub
 * poll's are.
 */
import type { FastifyBaseLogger } from 'fastify'
import type { MasterKey } from '@tuneloop/cp-config'
import type { DB } from '@tuneloop/cp-store'
import {
  applyTicketSnapshot,
  claimJiraPolls,
  finishJiraPoll,
  jiraConfigOf,
  jiraProblem,
  missingKeys,
  recordMissingKey,
  ticketKeys,
  type JiraClaim,
} from '@tuneloop/cp-store/jira'
import { climbAncestors, parentKeyOf } from '@tuneloop/cp-store/jira-ancestors'
import { JiraApiError, JiraRestGateway } from '@tuneloop/cp-store/jira-gateway'
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'

export interface JiraPollOptions {
  /** How long after a pass began an organization is due again. */
  intervalMs?: number
  /** How often to look for an organization that is due. */
  tickMs?: number
  /** Jira's transport; a fake in tests. */
  fetchImpl?: typeof fetch
  /** The 429 pause; instant in tests. */
  sleep?: (ms: number) => Promise<void>
}

const DEFAULTS = { intervalMs: 10 * 60_000, tickMs: 60_000 }

/**
 * Minutes added to the re-read window beyond the last pass's start: for the
 * gap between our clock and Jira's, and an edit that landed as that pass read.
 */
const REREAD_MARGIN_MINUTES = 5

/**
 * `issuesByKeys`, with a search Jira refuses halved until the keys it refused
 * are found. Jira validates `key in (...)` strictly: one key naming no issue (a
 * typo, a project that never existed or was removed) answers 400 for the whole
 * search, which would stop every pass for the organization. The keys isolated
 * are handed back to be asked about one by one, where a 404 drops them.
 * Enterprise asked every key of a failed batch alone; halving asks Jira far
 * less for one bad key among many.
 */
async function issuesIsolatingRefused(
  jira: JiraRestGateway,
  keys: string[],
  and?: string,
): Promise<{ found: Map<string, ParsedIssue>; refused: string[] }> {
  try {
    return { found: await jira.issuesByKeys(keys, and), refused: [] }
  } catch (error) {
    if (!(error instanceof JiraApiError) || error.status !== 400) throw error
    if (keys.length <= 1) return { found: new Map(), refused: keys }
    const half = Math.ceil(keys.length / 2)
    const a = await issuesIsolatingRefused(jira, keys.slice(0, half), and)
    const b = await issuesIsolatingRefused(jira, keys.slice(half), and)
    return { found: new Map([...a.found, ...b.found]), refused: [...a.refused, ...b.refused] }
  }
}

/** One pass: claim the organizations that are due and poll each. The ids claimed. */
export async function pollJiraDue(
  db: DB,
  key: MasterKey,
  log: FastifyBaseLogger,
  options: JiraPollOptions = {},
): Promise<string[]> {
  const o = { ...DEFAULTS, ...options }
  const claimed = await claimJiraPolls(db, o.intervalMs / 1000)
  for (const claim of claimed) await pollJiraOrg(db, key, claim, log, o)
  return claimed.map((c) => c.orgId)
}

/** One organization's pass. Never throws: what went wrong is recorded for Settings. */
export async function pollJiraOrg(
  db: DB,
  key: MasterKey,
  claim: JiraClaim,
  log: FastifyBaseLogger,
  options: JiraPollOptions = {},
): Promise<void> {
  const { orgId } = claim
  try {
    const config = await jiraConfigOf(db, key, orgId)
    if (!config) return
    const jira = new JiraRestGateway(config, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    })
    // 0. Sign in: a token Jira won't take throws here, and the pass records why.
    await jira.signIn()
    /** Every issue written this pass, by key: the climb's seeds and its stop. */
    const applied = new Map<string, ParsedIssue>()
    const apply = async (issue: ParsedIssue, insert = false) => {
      if ((await applyTicketSnapshot(db, orgId, config.siteUrl, issue, { insert })) === 'applied') {
        applied.set(issue.key.toUpperCase(), issue)
      }
    }
    const { unread, read } = await ticketKeys(db, orgId)

    // 1. Never read, but for keys Jira answered 404 for within the day.
    const known = await missingKeys(db, orgId, unread)
    /** One key on its own: written, or kept as it is when Jira won't show it, a 404 recorded. */
    const alone = async (k: string) => {
      let single: ParsedIssue | null
      try {
        single = await jira.issue(k)
      } catch (error) {
        // 401/403 (it exists, and we can't see it) or 429/5xx (we couldn't
        // tell): keep the ticket, and a later pass asks again.
        log.debug({ org: orgId, key: k, error: String(error) }, 'jira poll: kept a ticket Jira would not show')
        return
      }
      if (!single) {
        await recordMissingKey(db, orgId, k)
        return
      }
      await apply(single)
    }
    const askable = unread.filter((k) => !known.has(k))
    const { found } = await issuesIsolatingRefused(jira, askable)
    for (const k of askable) {
      const issue = found.get(k)
      if (issue) await apply(issue)
      else await alone(k)
    }

    // 2. Read before: only what changed since the last pass that succeeded.
    // Relative minutes rather than a date, since JQL reads a date in the
    // account's own time zone: counted from now, when the query runs, since
    // step 1 can take minutes. Before any pass succeeded, everything.
    let since: string | undefined
    if (claim.lastPolledAt) {
      const elapsed = Date.now() - new Date(claim.lastPolledAt).getTime()
      since = `updated >= "-${Math.max(1, Math.ceil(elapsed / 60_000)) + REREAD_MARGIN_MINUTES}m"`
    }
    const reread = await issuesIsolatingRefused(jira, read, since)
    for (const issue of reread.found.values()) await apply(issue)
    for (const k of reread.refused) await alone(k)

    // 3. Parents and epics, from every issue written this pass, each given a
    // row. An issue written this pass is fresh already, so the climb stops there.
    const seeds = new Set<string>()
    for (const issue of applied.values()) {
      const parent = parentKeyOf(issue)
      if (parent && !applied.has(parent)) seeds.add(parent)
    }
    const ancestors = await climbAncestors(jira, seeds, {
      stop: (k) => applied.has(k),
      askable: async (keys) => {
        const gone = await missingKeys(db, orgId, keys)
        return keys.filter((k) => !gone.has(k))
      },
      log: { debug: (message) => log.debug({ org: orgId }, message) },
      label: 'jira poll: ancestor climb',
    })
    for (const issue of ancestors.values()) await apply(issue, true)

    await finishJiraPoll(db, orgId, { startedAt: claim.startedAt })
    log.info({ org: orgId, tickets: applied.size }, 'jira poll: polled')
  } catch (error) {
    const problem = jiraProblem(error)
    if (!problem) log.error({ org: orgId, error: String(error) }, 'jira poll: the pass failed')
    await finishJiraPoll(db, orgId, {
      error: problem ?? 'Something went wrong reading tickets from Jira. It will be tried again shortly.',
    })
  }
}

/**
 * Run passes until stopped: a look for due organizations every tick, and the
 * same wait after an error, which is logged and outlived.
 */
export function startJiraPoll(
  db: DB,
  key: MasterKey,
  log: FastifyBaseLogger,
  options: JiraPollOptions = {},
): { stop(): Promise<void> } {
  const o = { ...DEFAULTS, ...options }
  let stopping = false
  let wake: (() => void) | null = null
  const run = (async () => {
    while (!stopping) {
      try {
        await pollJiraDue(db, key, log, o)
      } catch (error) {
        log.error({ error: error instanceof Error ? error.message : String(error) }, 'jira poll: a pass failed')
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
