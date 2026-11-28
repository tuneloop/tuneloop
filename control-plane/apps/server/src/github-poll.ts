/**
 * The GitHub poll: each organization's PRs into the PR record (docs/artifacts.md
 * §4), beside the import loop. Polled rather than sent by webhook, since a
 * deployment may sit where GitHub can't reach it (§2); the cost is one interval's
 * lag on a PR's state.
 *
 * A pass over an organization, with a token minted from its App:
 *
 * 1. `GET /installation/repositories` into `github_repos`, forgetting repos it
 *    no longer reaches.
 * 2. Per repo, its PRs most recently updated first, paged back to where the
 *    last pass got to (the first goes back 30 days), into `pull_requests`
 *    through enterprise's monotone upsert.
 * 3. Details (`GET /pulls/{n}` and its commits) for every PR that is an
 *    artifact and every PR merged in the last 30 days, when it changed since
 *    they were read: its size (the complexity pill), its commit messages (its
 *    ticket) and its committers (content match, §6).
 * 4. The PR artifacts kept current from the record, as enterprise's
 *    `applyPrWebhookUpdate` kept them from the webhook, and each changed PR's
 *    ticket worked out again.
 *
 * Organizations are claimed as rows, as everywhere else (§2): one is due when
 * its last pass started an interval ago, and claiming it starts the next, so two
 * control planes don't both poll it.
 */
import type { FastifyBaseLogger } from 'fastify'
import type { MasterKey } from '@tuneloop/cp-config'
import {
  appJwt,
  GITHUB_PAGE_SIZE,
  githubAppKey,
  type DB,
  type GithubClient,
  type GithubPull,
  type GithubPulls,
} from '@tuneloop/cp-store'
import {
  claimGithubPolls,
  finishGithubPoll,
  finishRepoPoll,
  recordMissingPr,
  githubReposOf,
  prsDueForDetails,
  recomputePrTickets,
  saveGithubRepos,
  savePrDetails,
  syncPrArtifacts,
  upsertPullRequest,
  type PolledRepo,
  type PrCommit,
  type PrRef,
  type PullRequestUpsert,
} from '@tuneloop/cp-store/pull-requests'

/** What the poll asks GitHub. A fake in tests. */
export type GithubPollClient = Pick<GithubClient, 'installationToken' | 'repositories'> & GithubPulls

export interface GithubPollOptions {
  /** How long after a pass began an organization is due again. */
  intervalMs?: number
  /** How often to look for an organization that is due. */
  tickMs?: number
  /** PRs whose details are read in one pass; the rest wait for the next. */
  detailsPerPass?: number
  /** Pages of one repo's PR list read in one pass: a stop for a runaway list. */
  maxPages?: number
}

const DEFAULTS = { intervalMs: 10 * 60_000, tickMs: 60_000, detailsPerPass: 200, maxPages: 50 }

/** How far back the first pass over a repo reads (docs/artifacts.md §4). */
const FIRST_POLL_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
/** GitHub lists at most 250 of a PR's commits. */
const COMMIT_PAGES = 3

/**
 * An error as Settings shows it: the client's own sentences pass through, and
 * anything else (a database error, a bug) is logged and said in general words,
 * so no SQL reaches a page.
 */
function shown(error: unknown, log: FastifyBaseLogger, what: string): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.startsWith('GitHub ')) return message
  log.error({ error: message }, `github poll: ${what} failed`)
  return 'Something went wrong reading pull requests from GitHub. It will be tried again in a few minutes.'
}

function upsertOf(repo: { repoOwner: string; repoName: string }, pr: GithubPull): PullRequestUpsert {
  return {
    repoOwner: repo.repoOwner,
    repoName: repo.repoName,
    number: pr.number,
    // Merged means merged_at is set; GitHub's own state says closed for it.
    state: pr.mergedAt ? 'merged' : pr.state,
    title: pr.title,
    draft: pr.draft,
    authorLogin: pr.authorLogin,
    htmlUrl: pr.htmlUrl,
    headRef: pr.headRef,
    baseRef: pr.baseRef,
    headSha: pr.headSha,
    mergeCommitSha: pr.mergeCommitSha,
    additions: pr.additions ?? null,
    deletions: pr.deletions ?? null,
    changedFiles: pr.changedFiles ?? null,
    openedAt: pr.createdAt,
    mergedAt: pr.mergedAt,
    closedAt: pr.closedAt,
    updatedAt: pr.updatedAt,
  }
}

/** One pass: claim the organizations that are due and poll each. The ids claimed. */
export async function pollGithubDue(
  db: DB,
  key: MasterKey,
  github: GithubPollClient,
  log: FastifyBaseLogger,
  options: GithubPollOptions = {},
): Promise<string[]> {
  const o = { ...DEFAULTS, ...options }
  const claimed = await claimGithubPolls(db, o.intervalMs / 1000)
  for (const orgId of claimed) await pollGithubOrg(db, key, github, orgId, log, o)
  return claimed
}

/** One organization's pass. Never throws: what went wrong is recorded for Settings. */
export async function pollGithubOrg(
  db: DB,
  key: MasterKey,
  github: GithubPollClient,
  orgId: string,
  log: FastifyBaseLogger,
  options: GithubPollOptions = {},
): Promise<void> {
  const o = { ...DEFAULTS, ...options }
  let error: string | null = null
  try {
    const app = await githubAppKey(db, key, orgId)
    if (!app?.installationId) return
    const token = await github.installationToken(appJwt(app.clientId, app.pem), app.installationId)
    const listed = await github.repositories(token)
    await saveGithubRepos(
      db,
      orgId,
      listed.repos.map((r) => r.fullName),
      listed.repos.length >= listed.total,
    )

    const touched: PrRef[] = []
    for (const repo of await githubReposOf(db, orgId)) {
      try {
        const { newest, cut } = await pollRepo(db, github, token, orgId, repo, o.maxPages, touched)
        // The cursor still moves on, or the same pages would be read every pass and the older ones never: those
        // are left out, and Settings says so.
        const note = cut
          ? `Only the ${o.maxPages * GITHUB_PAGE_SIZE} most recently updated pull requests of ${repo.repoOwner}/${repo.repoName} were read; older ones were left out.`
          : undefined
        await finishRepoPoll(db, orgId, repo, { newest, ...(note ? { note } : {}) })
      } catch (e) {
        await finishRepoPoll(db, orgId, repo, { error: shown(e, log, `${repo.repoOwner}/${repo.repoName}`) })
      }
    }

    const detailed: PrRef[] = []
    for (const pr of await prsDueForDetails(db, orgId, o.detailsPerPass)) {
      try {
        if (await readDetails(db, github, token, orgId, pr)) detailed.push(pr)
      } catch (e) {
        // Kept for Settings; the PR's details stay due, so the next pass tries again.
        error = shown(e, log, `${pr.repoOwner}/${pr.repoName}#${pr.number}`)
      }
    }

    await syncPrArtifacts(db, orgId)
    await recomputePrTickets(db, orgId, unique([...touched, ...detailed]))
    log.info({ org: orgId, prs: touched.length, detailed: detailed.length }, 'github poll: polled')
  } catch (e) {
    error = shown(e, log, 'the pass')
  }
  await finishGithubPoll(db, orgId, error)
}

/**
 * Read a repo's PRs, most recently updated first, back to its cursor (the
 * first time, 30 days). A PR updated at the cursor itself is read again: two
 * can share a second, and the upsert makes the repeat harmless. The newest
 * `updated_at` applied, for the cursor.
 */
async function pollRepo(
  db: DB,
  github: GithubPollClient,
  token: string,
  orgId: string,
  repo: PolledRepo,
  maxPages: number,
  touched: PrRef[],
): Promise<{ newest: string | null; cut: boolean }> {
  const floor = repo.cursor ? new Date(repo.cursor).getTime() : Date.now() - FIRST_POLL_DAYS * DAY_MS
  let newest: string | null = null
  for (let page = 1; page <= maxPages; page++) {
    const pulls = await github.pullsPage(token, repo.repoOwner, repo.repoName, page)
    let reached = false
    for (const pr of pulls) {
      const at = pr.updatedAt ? Date.parse(pr.updatedAt) : NaN
      if (Number.isFinite(at) && at < floor) {
        reached = true
        break
      }
      await upsertPullRequest(db, orgId, upsertOf(repo, pr))
      touched.push({ repoOwner: repo.repoOwner, repoName: repo.repoName, number: pr.number })
      if (Number.isFinite(at) && (newest === null || at > Date.parse(newest))) newest = pr.updatedAt
    }
    if (reached || pulls.length < GITHUB_PAGE_SIZE) return { newest, cut: false }
  }
  return { newest, cut: true }
}

/** A PR's size and commits. False when GitHub has no PR by that number. */
async function readDetails(
  db: DB,
  github: GithubPollClient,
  token: string,
  orgId: string,
  pr: PrRef,
): Promise<boolean> {
  const full = await github.pull(token, pr.repoOwner, pr.repoName, pr.number)
  if (!full) {
    await recordMissingPr(db, orgId, pr)
    return false
  }
  await upsertPullRequest(db, orgId, upsertOf(pr, full))
  const commits: PrCommit[] = []
  for (let page = 1; page <= COMMIT_PAGES; page++) {
    const listed = await github.pullCommitsPage(token, pr.repoOwner, pr.repoName, pr.number, page)
    commits.push(...listed)
    if (listed.length < GITHUB_PAGE_SIZE) break
  }
  await savePrDetails(db, orgId, pr, commits, full.updatedAt)
  return true
}

function unique(prs: PrRef[]): PrRef[] {
  const seen = new Map<string, PrRef>()
  for (const pr of prs) seen.set(`${pr.repoOwner}/${pr.repoName}#${pr.number}`, pr)
  return [...seen.values()]
}

/**
 * Run passes until stopped: a look for due organizations every tick, and the
 * same wait after an error (a database restart, say), which is logged and
 * outlived.
 */
export function startGithubPoll(
  db: DB,
  key: MasterKey,
  github: GithubPollClient,
  log: FastifyBaseLogger,
  options: GithubPollOptions = {},
): { stop(): Promise<void> } {
  const o = { ...DEFAULTS, ...options }
  let stopping = false
  let wake: (() => void) | null = null
  const run = (async () => {
    while (!stopping) {
      try {
        await pollGithubDue(db, key, github, log, o)
      } catch (error) {
        log.error({ error: error instanceof Error ? error.message : String(error) }, 'github poll: a pass failed')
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
