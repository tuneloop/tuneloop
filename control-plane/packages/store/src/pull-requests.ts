/**
 * The PR record, as the GitHub poll keeps it (docs/artifacts.md §4): the repos
 * an installation reaches (`github_repos`), their PRs (`pull_requests`), a PR's
 * commits (`pr_commits`) and its tickets (`pr_ticket`), and the PR artifacts
 * kept current from them. Tables in the gateway ledger (migrations/071).
 *
 * `upsertPullRequest` is enterprise's (`packages/store/src/pull-requests.ts`),
 * with an organization: it is monotone, because a poll's pages can carry an
 * older state of a PR than the row holds. Mutable fields advance only when the
 * incoming `updated_at` is at or past the row's; an older one may fill blanks
 * but never regress state; `merged_at` is fill-once. Timestamps are GitHub's
 * own, never ours.
 */
import type { DB } from './db'
import { missingKeys } from './jira'
import { keysIn, ticketId } from './ticket-keys'

/** A PR's artifact id: `pr:owner/repo:N`, owner and repo lowercased, as every link names it. */
export function prArtifactId(owner: string, name: string, num: number): string {
  return `pr:${owner.toLowerCase()}/${name.toLowerCase()}:${num}`
}

export type PullRequestState = 'open' | 'merged' | 'closed'

/** One PR, by its repo and number. Owner and repo lowercased. */
export interface PrRef {
  repoOwner: string
  repoName: string
  number: number
}

export interface PullRequestUpsert extends PrRef {
  state: PullRequestState
  title?: string | null
  draft?: boolean
  authorLogin?: string | null
  htmlUrl?: string | null
  headRef?: string | null
  baseRef?: string | null
  headSha?: string | null
  baseSha?: string | null
  /** Only `GET /pulls/{n}` carries these three. */
  additions?: number | null
  deletions?: number | null
  changedFiles?: number | null
  openedAt?: string | null
  mergedAt?: string | null
  closedAt?: string | null
  /** GitHub's `updated_at`: drives the ordering guard. */
  updatedAt?: string | null
}

/**
 * Insert or advance a PR row. Monotone: see the module note. The "incoming is
 * current" gate is incoming `updated_at` >= the row's, or either side null.
 */
export async function upsertPullRequest(db: DB, orgId: string, pr: PullRequestUpsert): Promise<void> {
  const gate = `(pull_requests.updated_at IS NULL OR excluded.updated_at IS NULL
                 OR excluded.updated_at >= pull_requests.updated_at)`
  // Mutable facts: a current page overwrites, a stale one only fills blanks.
  const mutable = (column: string) =>
    `${column} = CASE WHEN ${gate} THEN COALESCE(excluded.${column}, pull_requests.${column})
                      ELSE COALESCE(pull_requests.${column}, excluded.${column}) END`
  const owner = pr.repoOwner.toLowerCase()
  const name = pr.repoName.toLowerCase()
  await db.run(
    `INSERT INTO pull_requests (
       org_id, repo_owner, repo_name, number, artifact_id, title, state, draft,
       author_login, html_url, head_ref, base_ref, head_sha, base_sha,
       additions, deletions, changed_files, opened_at, merged_at, closed_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
     ON CONFLICT (org_id, repo_owner, repo_name, number) DO UPDATE SET
       -- merged is terminal even against a newer page: GitHub's own state field
       -- says 'closed' for a merged PR, so a post-merge edit must not demote it.
       state = CASE WHEN pull_requests.merged_at IS NOT NULL OR excluded.merged_at IS NOT NULL THEN 'merged'
                    WHEN ${gate} THEN excluded.state
                    ELSE pull_requests.state END,
       ${mutable('title')},
       draft = CASE WHEN ${gate} THEN excluded.draft ELSE pull_requests.draft END,
       ${mutable('head_ref')},
       ${mutable('base_ref')},
       ${mutable('head_sha')},
       ${mutable('base_sha')},
       ${mutable('additions')},
       ${mutable('deletions')},
       ${mutable('changed_files')},
       -- closed_at follows state under the same gate: a reopen clears it, a
       -- stale page can't set it.
       closed_at = CASE WHEN ${gate} THEN excluded.closed_at ELSE pull_requests.closed_at END,
       -- Fill-once facts: a merge is irreversible; opened_at and identity never change.
       merged_at = COALESCE(pull_requests.merged_at, excluded.merged_at),
       opened_at = COALESCE(pull_requests.opened_at, excluded.opened_at),
       html_url = COALESCE(pull_requests.html_url, excluded.html_url),
       author_login = COALESCE(pull_requests.author_login, excluded.author_login),
       -- Only advance the ordering cursor, never rewind it.
       updated_at = CASE WHEN ${gate} THEN COALESCE(excluded.updated_at, pull_requests.updated_at)
                         ELSE pull_requests.updated_at END`,
    [
      orgId,
      owner,
      name,
      pr.number,
      prArtifactId(owner, name, pr.number),
      pr.title ?? null,
      pr.mergedAt ? 'merged' : pr.state,
      pr.draft ?? false,
      pr.authorLogin ?? null,
      pr.htmlUrl ?? null,
      pr.headRef ?? null,
      pr.baseRef ?? null,
      pr.headSha ?? null,
      pr.baseSha ?? null,
      pr.additions ?? null,
      pr.deletions ?? null,
      pr.changedFiles ?? null,
      pr.openedAt ?? null,
      pr.mergedAt ?? null,
      pr.closedAt ?? null,
      pr.updatedAt ?? null,
    ],
  )
}

/** One of a PR's commits, as `GET /pulls/{n}/commits` lists it. */
export interface PrCommit {
  sha: string
  authorEmail: string | null
  authorLogin: string | null
  committerEmail: string | null
  committerLogin: string | null
  message: string | null
  authoredAt: string | null
}

/**
 * Replace a PR's commits with what GitHub lists now, and record which version
 * of the PR they were read at (`details_at`: GitHub's `updated_at` as
 * `GET /pulls/{n}` returned it, so the next comparison is GitHub's clock
 * against GitHub's). Emails are lowercased: they are matched to people.
 */
export async function savePrDetails(
  db: DB,
  orgId: string,
  pr: PrRef,
  commits: PrCommit[],
  readAt: string | null,
): Promise<void> {
  const owner = pr.repoOwner.toLowerCase()
  const name = pr.repoName.toLowerCase()
  await db.tx(async (tx) => {
    await tx.run(`DELETE FROM pr_commits WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3 AND number = $4`, [
      orgId,
      owner,
      name,
      pr.number,
    ])
    for (const c of commits) {
      await tx.run(
        `INSERT INTO pr_commits (org_id, repo_owner, repo_name, number, sha, author_email, author_login,
                                 committer_email, committer_login, message, authored_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT DO NOTHING`,
        [
          orgId,
          owner,
          name,
          pr.number,
          c.sha,
          c.authorEmail?.toLowerCase() ?? null,
          c.authorLogin,
          c.committerEmail?.toLowerCase() ?? null,
          c.committerLogin,
          c.message,
          c.authoredAt,
        ],
      )
    }
    await tx.run(
      // `commits_read_at` by our clock: content match waits for it, and matches the PR again when it moves on.
      `UPDATE pull_requests SET details_at = COALESCE($5::timestamptz, now()), commits_read_at = now()
        WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3 AND number = $4`,
      [orgId, owner, name, pr.number, readAt],
    )
  })
}

/** How far back "merged recently" reaches for a details read: content match's window (§6). */
export const RECENT_MERGE_DAYS = 30

/**
 * The PRs whose details (`GET /pulls/{n}` and its commits) are due: every PR
 * that is an artifact, and every PR merged in the last 30 days, whose record
 * changed since they were last read, in a repo the installation still reaches.
 * Also a PR artifact the poll has no record of at all (one last updated before
 * the first poll's window), which the single GET then records. Artifacts first.
 */
export async function prsDueForDetails(db: DB, orgId: string, limit: number): Promise<PrRef[]> {
  return db.all<PrRef>(
    `WITH unrecorded AS (
       SELECT substring(a.id FROM '^pr:([^/]+)/') AS repo_owner,
              substring(a.id FROM '^pr:[^/]+/([^:]+):') AS repo_name,
              substring(a.id FROM ':([0-9]+)$')::integer AS number
         FROM artifacts a
        WHERE a.org_id = $1 AND a.kind = 'pr' AND a.id ~ '^pr:[^/]+/[^:]+:[0-9]{1,9}$'
          AND NOT EXISTS (SELECT 1 FROM pull_requests p WHERE p.org_id = a.org_id AND p.artifact_id = a.id)
     ), missing AS (
       SELECT repo_owner, repo_name, number, checked_at FROM github_missing_prs
        WHERE org_id = $1 AND checked_at > now() - make_interval(days => $4)
     ), due AS (
       SELECT p.repo_owner, p.repo_name, p.number,
              EXISTS (SELECT 1 FROM artifacts a WHERE a.org_id = p.org_id AND a.id = p.artifact_id) AS artifact,
              p.updated_at
         FROM pull_requests p
        WHERE p.org_id = $1
          -- Or merged with no base commit recorded, as every PR was before the poll kept it: content match
          -- diffs from it.
          AND (p.details_at IS NULL OR p.updated_at > p.details_at
               OR (p.state = 'merged' AND p.base_sha IS NULL))
          AND (EXISTS (SELECT 1 FROM artifacts a WHERE a.org_id = p.org_id AND a.id = p.artifact_id)
               OR p.merged_at > now() - make_interval(days => $3))
          -- One GitHub said it has no PR for since it was last listed.
          AND NOT EXISTS (SELECT 1 FROM missing m
                           WHERE m.repo_owner = p.repo_owner AND m.repo_name = p.repo_name AND m.number = p.number
                             AND (p.updated_at IS NULL OR m.checked_at >= p.updated_at))
       UNION ALL
       SELECT u.repo_owner, u.repo_name, u.number, true, NULL FROM unrecorded u
        WHERE NOT EXISTS (SELECT 1 FROM missing m
                           WHERE m.repo_owner = u.repo_owner AND m.repo_name = u.repo_name AND m.number = u.number)
     )
     SELECT d.repo_owner AS "repoOwner", d.repo_name AS "repoName", d.number
       FROM due d
       JOIN github_repos r ON r.org_id = $1 AND r.repo_owner = d.repo_owner AND r.repo_name = d.repo_name
      ORDER BY d.artifact DESC, d.updated_at DESC NULLS FIRST, d.repo_owner, d.repo_name, d.number
      LIMIT $2`,
    [orgId, limit, RECENT_MERGE_DAYS, MISSING_RECHECK_DAYS],
  )
}

/** How long a PR GitHub answered 404 for is left alone. */
const MISSING_RECHECK_DAYS = 30

/** A PR GitHub answered 404 for: not asked about again for a while. */
export async function recordMissingPr(db: DB, orgId: string, pr: PrRef): Promise<void> {
  await db.run(
    `INSERT INTO github_missing_prs (org_id, repo_owner, repo_name, number) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, repo_owner, repo_name, number) DO UPDATE SET checked_at = now()`,
    [orgId, pr.repoOwner, pr.repoName, pr.number],
  )
}

/**
 * Keep the organization's PR artifacts current from the PR record, as
 * enterprise's `applyPrWebhookUpdate` kept them from the webhook: status from
 * the monotone record, and every other field only ever filled or advanced,
 * never blanked by a null. Update-only: a PR no session linked has no artifact.
 * The number of artifacts changed.
 */
export async function syncPrArtifacts(db: DB, orgId: string): Promise<number> {
  return db.run(
    `WITH next AS (
       SELECT a.org_id, a.id,
              p.state AS status,
              COALESCE(p.title, a.title) AS title,
              COALESCE(p.author_login, a.owner) AS owner,
              COALESCE(p.opened_at, a.created_at) AS created_at,
              COALESCE(p.merged_at, a.completed_at) AS completed_at,
              COALESCE(p.html_url, a.external_id) AS external_id,
              COALESCE((p.additions + p.deletions)::double precision, a.complexity) AS complexity,
              CASE WHEN p.additions + p.deletions IS NOT NULL THEN 'diff_size' ELSE a.complexity_basis END
                AS complexity_basis
         FROM artifacts a
         JOIN pull_requests p ON p.org_id = a.org_id AND p.artifact_id = a.id
        WHERE a.org_id = $1 AND a.kind = 'pr'
     )
     UPDATE artifacts a SET
         status = n.status, title = n.title, owner = n.owner, created_at = n.created_at,
         completed_at = n.completed_at, external_id = n.external_id, complexity = n.complexity,
         complexity_basis = n.complexity_basis, updated_at = now()
       FROM next n
      WHERE a.org_id = n.org_id AND a.id = n.id
        AND (a.status, a.title, a.owner, a.created_at, a.completed_at, a.external_id, a.complexity, a.complexity_basis)
            IS DISTINCT FROM
            (n.status, n.title, n.owner, n.created_at, n.completed_at, n.external_id, n.complexity, n.complexity_basis)`,
    [orgId],
  )
}

/** Where a PR's ticket key was found (`pr_ticket.source`). */
export type PrTicketSource = 'title' | 'branch' | 'commits'

/**
 * A PR's ticket (docs/artifacts.md §7): the key in its title, else in its head
 * branch, else the key its commit messages name most, the first seen winning a
 * tie. A commit counts once however often its message repeats a key. A key Jira
 * answered 404 for lately loses to any other; with no other, it is the PR's
 * ticket all the same, as it would be without Jira.
 *
 * One ticket is this version's simplification, not a rule: `pr_ticket` holds any
 * number, and nothing downstream assumes one (§11 names them all).
 */
export function choosePrTicket(
  pr: { title: string | null; headRef: string | null; commitMessages: readonly (string | null)[] },
  missing: ReadonlySet<string>,
): { key: string; source: PrTicketSource } | null {
  return (missing.size ? chooseAmong(pr, missing) : null) ?? chooseAmong(pr, new Set())
}

function chooseAmong(
  pr: { title: string | null; headRef: string | null; commitMessages: readonly (string | null)[] },
  missing: ReadonlySet<string>,
): { key: string; source: PrTicketSource } | null {
  const usable = (text: string | null, opts?: { caseInsensitive?: boolean }) =>
    keysIn(text, opts).filter((k) => !missing.has(k))
  const inTitle = usable(pr.title)[0]
  if (inTitle) return { key: inTitle, source: 'title' }
  const inBranch = usable(pr.headRef, { caseInsensitive: true })[0]
  if (inBranch) return { key: inBranch, source: 'branch' }
  // A Map keeps first-seen order, so a strict "more than" keeps the first on a tie.
  const counts = new Map<string, number>()
  for (const message of pr.commitMessages) {
    for (const key of usable(message)) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  let best: { key: string; n: number } | null = null
  for (const [key, n] of counts) if (!best || n > best.n) best = { key, n }
  return best ? { key: best.key, source: 'commits' } : null
}

/**
 * Work out each PR's ticket again from its title, branch and commits, and keep
 * `pr_ticket` and a minimal ticket row for it. Only for a PR whose details were
 * read, since without its commits the choice would change once they arrive.
 * Commits are read oldest first (by author date), which is the order "first
 * seen" means.
 */
export async function recomputePrTickets(db: DB, orgId: string, prs: PrRef[]): Promise<void> {
  for (const pr of prs) {
    const owner = pr.repoOwner.toLowerCase()
    const name = pr.repoName.toLowerCase()
    const record = await db.get<{ artifactId: string; title: string | null; headRef: string | null }>(
      `SELECT artifact_id AS "artifactId", title, head_ref AS "headRef" FROM pull_requests
        WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3 AND number = $4 AND details_at IS NOT NULL`,
      [orgId, owner, name, pr.number],
    )
    if (!record) continue
    const commits = await db.all<{ message: string | null }>(
      `SELECT message FROM pr_commits
        WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3 AND number = $4
        ORDER BY authored_at ASC NULLS LAST, sha`,
      [orgId, owner, name, pr.number],
    )
    const messages = commits.map((c) => c.message)
    const named = [
      ...new Set([
        ...keysIn(record.title),
        ...keysIn(record.headRef, { caseInsensitive: true }),
        ...messages.flatMap((t) => keysIn(t)),
      ]),
    ]
    const chosen = choosePrTicket({ ...record, commitMessages: messages }, await missingKeys(db, orgId, named))
    await db.tx(async (tx) => {
      await tx.run(`DELETE FROM pr_ticket WHERE org_id = $1 AND pr_id = $2`, [orgId, record.artifactId])
      if (!chosen) return
      await tx.run(`INSERT INTO pr_ticket (org_id, pr_id, ticket_id, source) VALUES ($1, $2, $3, $4)`, [
        orgId,
        record.artifactId,
        ticketId(chosen.key),
        chosen.source,
      ])
      // Minimal: the Jira poll fills it in, and drops it if Jira doesn't know the key.
      await tx.run(
        `INSERT INTO artifacts (org_id, id, kind, ident, source, producer)
         VALUES ($1, $2, 'ticket', $3, 'jira', 'pr-ticket')
         ON CONFLICT (org_id, id) DO NOTHING`,
        [orgId, ticketId(chosen.key), chosen.key],
      )
    })
  }
}

// ---------------------------------------------------------------------------
// github_repos and github_polls
// ---------------------------------------------------------------------------

/** A repo the installation reaches, and how far its PR list has been read. */
export interface PolledRepo {
  repoOwner: string
  repoName: string
  /** The newest `updated_at` applied from its PR list; null before the first read. */
  cursor: Date | null
}

/**
 * Record the repos an installation reaches (`owner/name`, lowercased). When
 * the listing is complete, rows for repos it no longer reaches are deleted; a
 * listing cut short deletes nothing, since a repo past the cut is still reached.
 */
export async function saveGithubRepos(db: DB, orgId: string, fullNames: string[], complete: boolean): Promise<void> {
  const owners: string[] = []
  const names: string[] = []
  for (const full of fullNames) {
    const [owner, name] = full.toLowerCase().split('/')
    if (!owner || !name) continue
    owners.push(owner)
    names.push(name)
  }
  await db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO github_repos (org_id, repo_owner, repo_name)
       SELECT $1, o, n FROM unnest($2::text[], $3::text[]) AS t(o, n)
       ON CONFLICT DO NOTHING`,
      [orgId, owners, names],
    )
    if (complete) {
      await tx.run(
        `DELETE FROM github_repos r
          WHERE r.org_id = $1
            AND NOT EXISTS (SELECT 1 FROM unnest($2::text[], $3::text[]) AS t(o, n)
                             WHERE t.o = r.repo_owner AND t.n = r.repo_name)`,
        [orgId, owners, names],
      )
    }
  })
}

export async function githubReposOf(db: DB, orgId: string): Promise<PolledRepo[]> {
  return db.all<PolledRepo>(
    `SELECT repo_owner AS "repoOwner", repo_name AS "repoName", cursor FROM github_repos
      WHERE org_id = $1 ORDER BY repo_owner, repo_name`,
    [orgId],
  )
}

/**
 * Record a repo's read: on success the cursor advances (never back) and
 * `polled_at` is now; on failure only the error is kept, so the next read
 * starts where the last good one stopped.
 */
export async function finishRepoPoll(
  db: DB,
  orgId: string,
  repo: { repoOwner: string; repoName: string },
  outcome: { newest: string | null; note?: string } | { error: string },
): Promise<void> {
  if ('error' in outcome) {
    await db.run(`UPDATE github_repos SET error = $4 WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3`, [
      orgId,
      repo.repoOwner,
      repo.repoName,
      outcome.error,
    ])
    return
  }
  await db.run(
    `UPDATE github_repos SET cursor = GREATEST(cursor, $4::timestamptz), polled_at = now(), error = $5
      WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3`,
    [orgId, repo.repoOwner, repo.repoName, outcome.newest, outcome.note ?? null],
  )
}

/**
 * Claim every organization with an installed App whose latest pass started at
 * least `intervalSeconds` ago, or never: the claim is the start of its pass, so
 * two control planes don't both poll one organization. The claimed ids.
 */
export async function claimGithubPolls(db: DB, intervalSeconds: number): Promise<string[]> {
  const rows = await db.all<{ org_id: string }>(
    `INSERT INTO github_polls (org_id, claimed_at)
     SELECT org_id, now() FROM org_github WHERE installation_id IS NOT NULL
     ON CONFLICT (org_id) DO UPDATE SET claimed_at = now()
      WHERE github_polls.claimed_at IS NULL OR github_polls.claimed_at <= now() - make_interval(secs => $1)
     RETURNING org_id`,
    [intervalSeconds],
  )
  return rows.map((r) => r.org_id)
}

/** What went wrong with an organization's pass as a whole; null when nothing did. */
export async function finishGithubPoll(db: DB, orgId: string, error: string | null): Promise<void> {
  await db.run(`UPDATE github_polls SET error = $2 WHERE org_id = $1`, [orgId, error])
}

/**
 * What Settings shows of the poll: when the organization's PRs were last read
 * from GitHub (the latest repo read), and what went wrong, if anything: the
 * organization's own error first, else a repo's.
 */
export async function githubPullsStatus(
  db: DB,
  orgId: string,
): Promise<{ polledAt: string | null; error: string | null }> {
  const row = await db.get<{ polledAt: Date | null; error: string | null }>(
    `SELECT (SELECT max(polled_at) FROM github_repos WHERE org_id = $1) AS "polledAt",
            COALESCE(
              (SELECT error FROM github_polls WHERE org_id = $1),
              (SELECT error FROM github_repos WHERE org_id = $1 AND error IS NOT NULL
                ORDER BY repo_owner, repo_name LIMIT 1)
            ) AS error`,
    [orgId],
  )
  return { polledAt: row?.polledAt ? new Date(row.polledAt).toISOString() : null, error: row?.error ?? null }
}
