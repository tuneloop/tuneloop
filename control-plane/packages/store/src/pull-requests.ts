/**
 * The PR record, as the GitHub poll keeps it (docs/internal/artifacts.md §4): the repos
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
 * A PR's ticket (docs/internal/artifacts.md §7): the key in its title, else in its head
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

/** A repo the installation reaches, as handed to `saveGithubRepos`. */
export type PollableRepoInput = string | { id?: number | null; fullName: string }

/**
 * Rename or merge an organization's GitHub repository from `oldFull` to
 * `newFull` (`owner/name`) across every PR, artifact, attribution, defect,
 * session and sandbox-recipe table.
 *
 * Safe when rows already exist under `newFull` (for example, when a session
 * touched `pr:<new>:N` before the poll noticed the rename, or when reconciling
 * a rename after an initial poll already ran under the new name): overlapping
 * rows merge onto `newFull` and remove the `oldFull` duplicate before remaining
 * rows are updated in place.
 */
export async function renameGithubRepo(db: DB, orgId: string, oldFull: string, newFull: string): Promise<void> {
  const [oldOwner, oldName] = oldFull.toLowerCase().split('/')
  const [newOwner, newName] = newFull.toLowerCase().split('/')
  if (!oldOwner || !oldName || !newOwner || !newName) return
  const oldLower = `${oldOwner}/${oldName}`
  const newLower = `${newOwner}/${newName}`
  if (oldLower === newLower) return
  const oldPrefix = `pr:${oldLower}:`
  const newPrefix = `pr:${newLower}:`

  await db.tx(async (tx) => {
    // 1. github_repos: merge cursor/polled_at if the target row already exists, else rename in place.
    const existingNew = await tx.get<{ repo_owner: string }>(
      `SELECT repo_owner FROM github_repos WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3`,
      [orgId, newOwner, newName],
    )
    if (existingNew) {
      await tx.run(
        `UPDATE github_repos dst
            SET cursor = GREATEST(dst.cursor, src.cursor),
                polled_at = GREATEST(dst.polled_at, src.polled_at),
                github_id = COALESCE(dst.github_id, src.github_id)
           FROM github_repos src
          WHERE dst.org_id = $1 AND dst.repo_owner = $2 AND dst.repo_name = $3
            AND src.org_id = $1 AND src.repo_owner = $4 AND src.repo_name = $5`,
        [orgId, newOwner, newName, oldOwner, oldName],
      )
      await tx.run(`DELETE FROM github_repos WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3`, [
        orgId,
        oldOwner,
        oldName,
      ])
    } else {
      await tx.run(
        `UPDATE github_repos SET repo_owner = $2, repo_name = $3
          WHERE org_id = $1 AND repo_owner = $4 AND repo_name = $5`,
        [orgId, newOwner, newName, oldOwner, oldName],
      )
    }

    // 2. pull_requests: merge overlapping PR numbers onto newOwner/newName, delete old duplicates, then rename rest.
    await tx.run(
      `UPDATE pull_requests dst
          SET state = CASE WHEN dst.merged_at IS NOT NULL OR src.merged_at IS NOT NULL THEN 'merged' ELSE dst.state END,
              title = COALESCE(dst.title, src.title),
              author_login = COALESCE(dst.author_login, src.author_login),
              head_ref = COALESCE(dst.head_ref, src.head_ref),
              base_ref = COALESCE(dst.base_ref, src.base_ref),
              head_sha = COALESCE(dst.head_sha, src.head_sha),
              base_sha = COALESCE(dst.base_sha, src.base_sha),
              additions = COALESCE(dst.additions, src.additions),
              deletions = COALESCE(dst.deletions, src.deletions),
              changed_files = COALESCE(dst.changed_files, src.changed_files),
              opened_at = COALESCE(dst.opened_at, src.opened_at),
              merged_at = COALESCE(dst.merged_at, src.merged_at),
              closed_at = COALESCE(dst.closed_at, src.closed_at),
              updated_at = GREATEST(dst.updated_at, src.updated_at),
              details_at = GREATEST(dst.details_at, src.details_at),
              commits_read_at = GREATEST(dst.commits_read_at, src.commits_read_at)
         FROM pull_requests src
        WHERE dst.org_id = $1 AND dst.repo_owner = $2 AND dst.repo_name = $3
          AND src.org_id = $1 AND src.repo_owner = $4 AND src.repo_name = $5
          AND dst.number = src.number`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `DELETE FROM pull_requests src
        USING pull_requests dst
        WHERE src.org_id = $1 AND src.repo_owner = $4 AND src.repo_name = $5
          AND dst.org_id = $1 AND dst.repo_owner = $2 AND dst.repo_name = $3
          AND src.number = dst.number`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `UPDATE pull_requests
          SET repo_owner = $2,
              repo_name = $3,
              artifact_id = $6 || number::text,
              html_url = CASE
                WHEN html_url IS NOT NULL AND starts_with(lower(html_url), 'https://github.com/' || $7 || '/pull/')
                THEN 'https://github.com/' || $8 || '/pull/' || number::text
                ELSE html_url
              END
        WHERE org_id = $1 AND repo_owner = $4 AND repo_name = $5`,
      [orgId, newOwner, newName, oldOwner, oldName, newPrefix, oldLower, newLower],
    )

    // 3. pr_commits & github_missing_prs
    await tx.run(
      `DELETE FROM pr_commits src
        USING pr_commits dst
        WHERE src.org_id = $1 AND src.repo_owner = $4 AND src.repo_name = $5
          AND dst.org_id = $1 AND dst.repo_owner = $2 AND dst.repo_name = $3
          AND src.number = dst.number AND src.sha = dst.sha`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `UPDATE pr_commits SET repo_owner = $2, repo_name = $3
        WHERE org_id = $1 AND repo_owner = $4 AND repo_name = $5`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )

    await tx.run(
      `DELETE FROM github_missing_prs src
        USING github_missing_prs dst
        WHERE src.org_id = $1 AND src.repo_owner = $4 AND src.repo_name = $5
          AND dst.org_id = $1 AND dst.repo_owner = $2 AND dst.repo_name = $3
          AND src.number = dst.number`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `UPDATE github_missing_prs SET repo_owner = $2, repo_name = $3
        WHERE org_id = $1 AND repo_owner = $4 AND repo_name = $5`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )

    // 4. artifacts (kind = 'pr')
    await tx.run(
      `UPDATE artifacts dst
          SET title = COALESCE(dst.title, src.title),
              owner = COALESCE(dst.owner, src.owner),
              complexity = COALESCE(dst.complexity, src.complexity),
              complexity_basis = COALESCE(dst.complexity_basis, src.complexity_basis),
              status = CASE WHEN dst.status = 'merged' OR src.status = 'merged' THEN 'merged' ELSE COALESCE(dst.status, src.status) END,
              created_at = COALESCE(dst.created_at, src.created_at),
              completed_at = COALESCE(dst.completed_at, src.completed_at),
              external_id = COALESCE(dst.external_id, src.external_id)
         FROM artifacts src
        WHERE dst.org_id = $1 AND dst.kind = 'pr'
          AND src.org_id = $1 AND src.kind = 'pr' AND starts_with(src.id, $2)
          AND dst.id = $3 || substring(src.id FROM length($2) + 1)`,
      [orgId, oldPrefix, newPrefix],
    )
    await tx.run(
      `DELETE FROM artifacts src
        USING artifacts dst
        WHERE src.org_id = $1 AND src.kind = 'pr' AND starts_with(src.id, $2)
          AND dst.org_id = $1 AND dst.kind = 'pr'
          AND dst.id = $3 || substring(src.id FROM length($2) + 1)`,
      [orgId, oldPrefix, newPrefix],
    )
    await tx.run(
      `UPDATE artifacts
          SET id = $3 || substring(id FROM length($2) + 1),
              repo = $5,
              external_id = CASE
                WHEN external_id IS NOT NULL AND starts_with(lower(external_id), 'https://github.com/' || $4 || '/pull/')
                THEN 'https://github.com/' || $5 || '/pull/' || ident
                ELSE external_id
              END
        WHERE org_id = $1 AND kind = 'pr' AND (starts_with(id, $2) OR lower(repo) = $4)`,
      [orgId, oldPrefix, newPrefix, oldLower, newLower],
    )

    // 5. session_artifacts, block_artifacts, pr_ticket
    await tx.run(
      `DELETE FROM session_artifacts src
        USING session_artifacts dst
        WHERE src.org_id = $1 AND starts_with(src.artifact_id, $2)
          AND dst.org_id = $1 AND dst.session_id = src.session_id
          AND dst.artifact_id = $3 || substring(src.artifact_id FROM length($2) + 1)
          AND dst.role = src.role AND dst.producer = src.producer`,
      [orgId, oldPrefix, newPrefix],
    )
    await tx.run(
      `UPDATE session_artifacts
          SET artifact_id = $3 || substring(artifact_id FROM length($2) + 1)
        WHERE org_id = $1 AND starts_with(artifact_id, $2)`,
      [orgId, oldPrefix, newPrefix],
    )

    await tx.run(
      `DELETE FROM block_artifacts src
        USING block_artifacts dst
        WHERE src.org_id = $1 AND starts_with(src.artifact_id, $2)
          AND dst.org_id = $1 AND dst.session_id = src.session_id AND dst.block_idx = src.block_idx
          AND dst.artifact_id = $3 || substring(src.artifact_id FROM length($2) + 1)
          AND dst.role = src.role AND dst.producer = src.producer`,
      [orgId, oldPrefix, newPrefix],
    )
    await tx.run(
      `UPDATE block_artifacts
          SET artifact_id = $3 || substring(artifact_id FROM length($2) + 1)
        WHERE org_id = $1 AND starts_with(artifact_id, $2)`,
      [orgId, oldPrefix, newPrefix],
    )

    await tx.run(
      `DELETE FROM pr_ticket src
        USING pr_ticket dst
        WHERE src.org_id = $1 AND starts_with(src.pr_id, $2)
          AND dst.org_id = $1 AND dst.pr_id = $3 || substring(src.pr_id FROM length($2) + 1)
          AND dst.ticket_id = src.ticket_id`,
      [orgId, oldPrefix, newPrefix],
    )
    await tx.run(
      `UPDATE pr_ticket
          SET pr_id = $3 || substring(pr_id FROM length($2) + 1)
        WHERE org_id = $1 AND starts_with(pr_id, $2)`,
      [orgId, oldPrefix, newPrefix],
    )

    // 6. session_reference_lines, pr_attribution_lines, pr_attributions
    await tx.run(
      `DELETE FROM session_reference_lines src
        USING session_reference_lines dst
        WHERE src.org_id = $1 AND lower(src.repo_owner) = $4 AND lower(src.repo_name) = $5
          AND dst.org_id = $1 AND lower(dst.repo_owner) = $2 AND lower(dst.repo_name) = $3
          AND dst.session_id = src.session_id AND dst.path = src.path
          AND dst.side = src.side AND dst.line_hash = src.line_hash AND dst.nth = src.nth`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `UPDATE session_reference_lines SET repo_owner = $2, repo_name = $3
        WHERE org_id = $1 AND lower(repo_owner) = $4 AND lower(repo_name) = $5`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )

    await tx.run(
      `DELETE FROM pr_attribution_lines src
        USING pr_attribution_lines dst
        WHERE src.org_id = $1 AND lower(src.repo_owner) = $4 AND lower(src.repo_name) = $5
          AND dst.org_id = $1 AND lower(dst.repo_owner) = $2 AND lower(dst.repo_name) = $3
          AND dst.number = src.number AND dst.path = src.path
          AND dst.line_hash = src.line_hash AND dst.side = src.side`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `UPDATE pr_attribution_lines SET repo_owner = $2, repo_name = $3
        WHERE org_id = $1 AND lower(repo_owner) = $4 AND lower(repo_name) = $5`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )

    await tx.run(
      `UPDATE pr_attributions dst
          SET version = CASE WHEN dst.computed_at IS NULL AND src.computed_at IS NOT NULL THEN src.version ELSE dst.version END,
              computed_at = COALESCE(dst.computed_at, src.computed_at),
              added_total = CASE WHEN dst.computed_at IS NULL AND src.computed_at IS NOT NULL THEN src.added_total ELSE dst.added_total END,
              added_ai = CASE WHEN dst.computed_at IS NULL AND src.computed_at IS NOT NULL THEN src.added_ai ELSE dst.added_ai END,
              removed_total = CASE WHEN dst.computed_at IS NULL AND src.computed_at IS NOT NULL THEN src.removed_total ELSE dst.removed_total END,
              removed_ai = CASE WHEN dst.computed_at IS NULL AND src.computed_at IS NOT NULL THEN src.removed_ai ELSE dst.removed_ai END,
              degraded = CASE WHEN dst.computed_at IS NULL AND src.computed_at IS NOT NULL THEN src.degraded ELSE dst.degraded END
         FROM pr_attributions src
        WHERE dst.org_id = $1 AND lower(dst.repo_owner) = $2 AND lower(dst.repo_name) = $3
          AND src.org_id = $1 AND lower(src.repo_owner) = $4 AND lower(src.repo_name) = $5
          AND dst.number = src.number`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `DELETE FROM pr_attributions src
        USING pr_attributions dst
        WHERE src.org_id = $1 AND lower(src.repo_owner) = $4 AND lower(src.repo_name) = $5
          AND dst.org_id = $1 AND lower(dst.repo_owner) = $2 AND lower(dst.repo_name) = $3
          AND src.number = dst.number`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )
    await tx.run(
      `UPDATE pr_attributions SET repo_owner = $2, repo_name = $3
        WHERE org_id = $1 AND lower(repo_owner) = $4 AND lower(repo_name) = $5`,
      [orgId, newOwner, newName, oldOwner, oldName],
    )

    // 7. defects (control-plane ledger; guard in case gateway-only schema runs alone)
    const hasDefects = await tx.get<{ ok: boolean }>(`SELECT to_regclass('defects') IS NOT NULL AS ok`)
    if (hasDefects?.ok) {
      await tx.run(
        `UPDATE defects
            SET fix_repo_owner = $2,
                fix_repo_name = $3,
                fix_url = CASE
                  WHEN fix_url IS NOT NULL AND starts_with(lower(fix_url), 'https://github.com/' || $6 || '/pull/')
                  THEN 'https://github.com/' || $7 || '/pull/' || fix_number::text
                  ELSE fix_url
                END
          WHERE org_id = $1 AND lower(fix_repo_owner) = $4 AND lower(fix_repo_name) = $5`,
        [orgId, newOwner, newName, oldOwner, oldName, oldLower, newLower],
      )
      await tx.run(
        `UPDATE defects
            SET origin_repo_owner = $2,
                origin_repo_name = $3,
                origin_url = CASE
                  WHEN origin_url IS NOT NULL AND starts_with(lower(origin_url), 'https://github.com/' || $6 || '/pull/')
                  THEN 'https://github.com/' || $7 || '/pull/' || origin_number::text
                  ELSE origin_url
                END
          WHERE org_id = $1 AND lower(origin_repo_owner) = $4 AND lower(origin_repo_name) = $5`,
        [orgId, newOwner, newName, oldOwner, oldName, oldLower, newLower],
      )
    }

    // 8. sessions, study_sessions, repo_bundles
    await tx.run(`UPDATE sessions SET repo = $3 WHERE org_id = $1 AND lower(repo) = $2`, [orgId, oldLower, newFull])
    await tx.run(`UPDATE study_sessions SET repo = $3 WHERE org_id = $1 AND lower(repo) = $2`, [
      orgId,
      oldLower,
      newFull,
    ])
    await tx.run(`UPDATE repo_bundles SET repo = $3 WHERE org_id = $1 AND lower(repo) = $2`, [orgId, oldLower, newFull])

    // 9. sandbox_recipes & recipe_requests
    const oldMax = await tx.get<{ m: number | null }>(
      `SELECT max(version) AS m FROM sandbox_recipes WHERE org_id = $1 AND lower(repo) = $2`,
      [orgId, oldLower],
    )
    if (oldMax?.m) {
      const hasNew = await tx.get<{ m: number | null }>(
        `SELECT max(version) AS m FROM sandbox_recipes WHERE org_id = $1 AND lower(repo) = $2`,
        [orgId, newLower],
      )
      if (hasNew?.m) {
        // Shift newer versions above old ones via negative numbers to avoid intra-statement PK collisions.
        await tx.run(`UPDATE sandbox_recipes SET version = -version WHERE org_id = $1 AND lower(repo) = $2`, [
          orgId,
          newLower,
        ])
        await tx.run(`UPDATE sandbox_recipes SET version = -version + $3 WHERE org_id = $1 AND lower(repo) = $2`, [
          orgId,
          newLower,
          oldMax.m,
        ])
      }
      await tx.run(`UPDATE sandbox_recipes SET repo = $3 WHERE org_id = $1 AND lower(repo) = $2`, [
        orgId,
        oldLower,
        newFull,
      ])
    }
    await tx.run(
      `UPDATE recipe_requests
          SET repos = (
            SELECT COALESCE(
              jsonb_agg(CASE WHEN lower(elem) = $2 THEN to_jsonb($3::text) ELSE to_jsonb(elem) END),
              '[]'::jsonb
            )
            FROM jsonb_array_elements_text(repos) AS elem
          )
        WHERE org_id = $1
          AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(repos) AS elem WHERE lower(elem) = $2)`,
      [orgId, oldLower, newFull],
    )
  })
}

/**
 * Record the repos an installation reaches (`owner/name`, lowercased), keyed by
 * GitHub's immutable numeric `github_id` when present so a renamed or
 * transferred repository moves its existing rows and poll cursor with it. When
 * the listing is complete, rows for repos it no longer reaches are deleted; a
 * listing cut short deletes nothing, since a repo past the cut is still reached.
 */
export async function saveGithubRepos(
  db: DB,
  orgId: string,
  repos: PollableRepoInput[],
  complete: boolean,
): Promise<void> {
  interface ParsedRepo {
    owner: string
    name: string
    fullName: string
    githubId: number | null
  }
  const parsed: ParsedRepo[] = []
  for (const item of repos) {
    const fullName = typeof item === 'string' ? item : item.fullName
    const githubId = typeof item === 'object' && typeof item.id === 'number' ? item.id : null
    const [owner, name] = fullName.toLowerCase().split('/')
    if (!owner || !name) continue
    parsed.push({ owner, name, fullName, githubId })
  }

  await db.tx(async (tx) => {
    const current = await tx.all<{ repo_owner: string; repo_name: string; github_id: number | null }>(
      `SELECT repo_owner, repo_name, github_id FROM github_repos WHERE org_id = $1`,
      [orgId],
    )
    const byId = new Map<number, { owner: string; name: string }>()
    const bySlug = new Map<string, number | null>()
    for (const row of current) {
      if (row.github_id !== null) byId.set(row.github_id, { owner: row.repo_owner, name: row.repo_name })
      bySlug.set(`${row.repo_owner}/${row.repo_name}`, row.github_id)
    }
    const incomingIds = new Set<number>(parsed.flatMap((r) => (r.githubId !== null ? [r.githubId] : [])))

    // Pending renames: existing github_id now arriving under a different owner/name.
    const pending = parsed.filter((r) => {
      if (r.githubId === null) return false
      const prev = byId.get(r.githubId)
      return prev !== undefined && (prev.owner !== r.owner || prev.name !== r.name)
    })

    // If a target slug is currently held by a *different* github_id that is no longer in the complete listing
    // (for example, an old uninstalled repo whose name was reused), move its rows out of the slug and drop its
    // github_repos entry so two distinct repositories' PR numbers never merge together.
    if (complete) {
      for (const r of pending) {
        const slug = `${r.owner}/${r.name}`
        const occupantId = bySlug.get(slug)
        if (
          occupantId !== undefined &&
          occupantId !== null &&
          occupantId !== r.githubId &&
          !incomingIds.has(occupantId)
        ) {
          const archivedName = `${r.name}__uninstalled_${occupantId}`
          await renameGithubRepo(tx, orgId, slug, `${r.owner}/${archivedName}`)
          await tx.run(`DELETE FROM github_repos WHERE org_id = $1 AND repo_owner = $2 AND repo_name = $3`, [
            orgId,
            r.owner,
            archivedName,
          ])
          bySlug.delete(slug)
          byId.delete(occupantId)
        }
      }
    }

    // Order renames so vacated destinations run before repos moving into them (e.g. A->B, C->A); break cycles via a temp slug.
    const remaining = new Map<number, ParsedRepo>(pending.map((r) => [r.githubId!, r]))
    while (remaining.size > 0) {
      let progressed = false
      for (const [gid, r] of remaining) {
        const targetSlug = `${r.owner}/${r.name}`
        const occupantId = bySlug.get(targetSlug)
        // Safe to move immediately if destination is unoccupied, or has null github_id (same repo's pre-poll link).
        if (occupantId === undefined || occupantId === null || occupantId === gid) {
          const prev = byId.get(gid)!
          await renameGithubRepo(tx, orgId, `${prev.owner}/${prev.name}`, r.fullName)
          bySlug.delete(`${prev.owner}/${prev.name}`)
          bySlug.set(targetSlug, gid)
          byId.set(gid, { owner: r.owner, name: r.name })
          remaining.delete(gid)
          progressed = true
        }
      }
      if (!progressed) {
        // Pure swap cycle (A->B, B->A): move one entry to a temporary slug to break the cycle.
        const [gid, r] = remaining.entries().next().value as [number, ParsedRepo]
        const prev = byId.get(gid)!
        const tmpName = `__tuneloop_rename_${gid}`
        await renameGithubRepo(tx, orgId, `${prev.owner}/${prev.name}`, `${prev.owner}/${tmpName}`)
        bySlug.delete(`${prev.owner}/${prev.name}`)
        bySlug.set(`${prev.owner}/${tmpName}`, gid)
        byId.set(gid, { owner: prev.owner, name: tmpName })
        void r
      }
    }

    const owners = parsed.map((r) => r.owner)
    const names = parsed.map((r) => r.name)
    const ids = parsed.map((r) => r.githubId)

    if (parsed.length > 0) {
      await tx.run(
        `INSERT INTO github_repos (org_id, repo_owner, repo_name, github_id)
         SELECT $1, o, n, gid FROM unnest($2::text[], $3::text[], $4::bigint[]) AS t(o, n, gid)
         ON CONFLICT (org_id, repo_owner, repo_name) DO UPDATE
           SET github_id = COALESCE(EXCLUDED.github_id, github_repos.github_id)`,
        [orgId, owners, names, ids],
      )
    }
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
