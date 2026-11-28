/**
 * The Jira poll: each connected organization's tickets kept as Jira has them
 * (docs/artifacts.md §7), beside the import loop. Polled rather than sent by
 * webhook (§2); enterprise's webhook only ever refreshed tickets it already held,
 * so polling those is all it did.
 *
 * A pass over an organization:
 *
 * 1. **Tickets never read** (a PR's ticket, a key a session's commits name):
 *    fetched in batches of 100. A key the batch leaves out gets one `GET` to
 *    learn why, since a batch can't tell a key Jira doesn't know from one this
 *    account can't see; only a definitive 404 drops it, with its links, and
 *    records it so it isn't asked about for 30 days. A key already recorded is
 *    dropped without asking. This is enterprise's `fetchDetails`.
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
  dropTicket,
  finishJiraPoll,
  jiraConfigOf,
  jiraProblem,
  missingKeys,
  recordMissingKey,
  ticketKeys,
  type JiraClaim,
} from '@tuneloop/cp-store/jira'
import { climbAncestors, parentKeyOf } from '@tuneloop/cp-store/jira-ancestors'
import { JiraRestGateway } from '@tuneloop/cp-store/jira-gateway'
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
    /** Every issue written this pass, by key: the climb's seeds and its stop. */
    const applied = new Map<string, ParsedIssue>()
    const apply = async (issue: ParsedIssue, insert = false) => {
      if ((await applyTicketSnapshot(db, orgId, config.siteUrl, issue, { insert })) === 'applied') {
        applied.set(issue.key.toUpperCase(), issue)
      }
    }
    const { unread, read } = await ticketKeys(db, orgId)

    // 1. Never read.
    const known = await missingKeys(db, orgId, unread)
    for (const k of unread) if (known.has(k)) await dropTicket(db, orgId, k)
    const askable = unread.filter((k) => !known.has(k))
    const found = await jira.issuesByKeys(askable)
    for (const k of askable) {
      const issue = found.get(k)
      if (issue) {
        await apply(issue)
        continue
      }
      let single: ParsedIssue | null
      try {
        single = await jira.issue(k)
      } catch (error) {
        // 401/403 (it exists, and we can't see it) or 429/5xx (we couldn't
        // tell): keep the ticket, and a later pass asks again.
        log.debug({ org: orgId, key: k, error: String(error) }, 'jira poll: kept a ticket Jira would not show')
        continue
      }
      if (!single) {
        await recordMissingKey(db, orgId, k)
        await dropTicket(db, orgId, k)
        continue
      }
      await apply(single)
    }

    // 2. Read before: only what changed since the last pass that succeeded.
    // Relative minutes rather than a date, since JQL reads a date in the
    // account's own time zone. Before any pass succeeded, everything.
    let since: string | undefined
    if (claim.lastPolledAt) {
      const elapsed = claim.startedAt.getTime() - new Date(claim.lastPolledAt).getTime()
      since = `updated >= "-${Math.max(1, Math.ceil(elapsed / 60_000)) + REREAD_MARGIN_MINUTES}m"`
    }
    for (const issue of (await jira.issuesByKeys(read, since)).values()) await apply(issue)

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
