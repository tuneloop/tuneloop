/**
 * The GitHub poll (docs/artifacts.md §4), against a fake GitHub: what it reads,
 * how far back, what it writes, and what it leaves alone. The monotone upsert
 * and the ticket choice have their own tests (`pull-requests.test.ts`); what is
 * checked here is the poll's own paging, claiming, details and errors.
 */
import { generateKeyPairSync } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MasterKey } from '@tuneloop/cp-config'
import { saveGithubApp, saveGithubInstallation, type GithubPull } from '@tuneloop/cp-store'
import { githubPullsStatus, type PrCommit } from '@tuneloop/cp-store/pull-requests'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import { pollGithubDue, type GithubPollClient } from './github-poll'

const SILENT = { info() {}, warn() {}, error() {}, debug() {} } as never
const KEY = MasterKey.fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
const ORG = 'org_poll'

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

function pull(number: number, updatedAt: string, over: Partial<GithubPull> = {}): GithubPull {
  return {
    number,
    title: `PR ${number}`,
    state: 'open',
    draft: false,
    authorLogin: 'octo',
    htmlUrl: `https://github.com/Acme/Widgets/pull/${number}`,
    headRef: `feat/${number}`,
    headSha: `head${number}`,
    baseRef: 'main',
    mergeCommitSha: null,
    createdAt: updatedAt,
    updatedAt,
    closedAt: null,
    mergedAt: null,
    ...over,
  }
}

interface FakeRepo {
  fullName: string
  pulls: GithubPull[]
  /** What only `GET /pulls/{n}` adds. */
  sizes?: Record<number, { additions: number; deletions: number; changedFiles: number }>
  commits?: Record<number, PrCommit[]>
}

/** GitHub, as the poll sees it: 100 PRs a page, most recently updated first. */
function fakeGithub(repos: FakeRepo[]) {
  const find = (owner: string, repo: string) => {
    const r = repos.find((x) => x.fullName.toLowerCase() === `${owner}/${repo}`.toLowerCase())
    if (!r) throw new Error(`GitHub has no repo ${owner}/${repo} (404)`)
    return r
  }
  const fake = {
    repos,
    calls: [] as string[],
    tokenRefused: false,
    failing: null as string | null,
    async installationToken() {
      if (fake.tokenRefused) throw new Error('GitHub refused an installation token (401)')
      return 'ghs_fake'
    },
    async repositories(token: string) {
      expect(token).toBe('ghs_fake')
      return {
        repos: fake.repos.map((r) => ({ fullName: r.fullName, private: true, archived: false, defaultBranch: 'main' })),
        total: fake.repos.length,
      }
    },
    async pullsPage(token: string, owner: string, repo: string, page: number) {
      fake.calls.push(`list ${owner}/${repo} ${page}`)
      if (fake.failing === `${owner}/${repo}`)
        throw new Error(`GitHub refused to list the pull requests of ${owner}/${repo} (403)`)
      const sorted = [...find(owner, repo).pulls].sort((a, b) => b.updatedAt!.localeCompare(a.updatedAt!))
      return sorted.slice((page - 1) * 100, page * 100)
    },
    async pull(token: string, owner: string, repo: string, number: number) {
      fake.calls.push(`pull ${owner}/${repo}#${number}`)
      const r = find(owner, repo)
      const p = r.pulls.find((x) => x.number === number)
      return p ? { ...p, ...(r.sizes?.[number] ?? { additions: 0, deletions: 0, changedFiles: 0 }) } : null
    },
    async pullCommitsPage(token: string, owner: string, repo: string, number: number, page: number) {
      fake.calls.push(`commits ${owner}/${repo}#${number} ${page}`)
      return (find(owner, repo).commits?.[number] ?? []).slice((page - 1) * 100, page * 100)
    },
  }
  return fake
}

let t: TestDb

beforeAll(async () => {
  t = await createTestDb()
})
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  for (const table of [
    'org_github',
    'github_polls',
    'github_repos',
    'pull_requests',
    'pr_commits',
    'artifacts',
    'pr_ticket',
    'github_missing_prs',
  ]) {
    await t.db.run(`DELETE FROM ${table}`)
  }
  await saveGithubApp(
    t.db,
    KEY,
    ORG,
    {
      id: 123,
      slug: 'tuneloop-acme',
      client_id: 'Iv23liFake',
      client_secret: 'secret',
      webhook_secret: null,
      pem: privateKey,
      owner: { login: 'Acme', type: 'Organization' },
    },
    'user_1',
  )
  await saveGithubInstallation(t.db, ORG, 123, 9001)
})

const poll = (github: GithubPollClient) => pollGithubDue(t.db, KEY, github, SILENT)
/** Make every organization due again, as the interval passing would. */
const later = () => t.db.run(`UPDATE github_polls SET claimed_at = now() - interval '1 hour'`)
const count = async (sql: string) => Number((await t.db.get<{ n: number }>(sql))!.n)

describe('the PR list', () => {
  it('reads back 30 days on the first pass, then only back to where it got to', async () => {
    // 150 PRs, one every six hours: the newest an hour old, the 121st past 30 days.
    const github = fakeGithub([
      { fullName: 'Acme/Widgets', pulls: Array.from({ length: 150 }, (_, i) => pull(i + 1, hoursAgo(i * 6 + 1))) },
    ])
    expect(await poll(github)).toEqual([ORG])
    expect(github.calls.filter((c) => c.startsWith('list'))).toEqual(['list acme/widgets 1', 'list acme/widgets 2'])
    expect(await count(`SELECT count(*) AS n FROM pull_requests`)).toBe(120)
    const repo = await t.db.get<{ repo_owner: string; repo_name: string; cursor: Date; polled_at: Date | null }>(
      `SELECT repo_owner, repo_name, cursor, polled_at FROM github_repos`,
    )
    expect(repo).toMatchObject({ repo_owner: 'acme', repo_name: 'widgets' })
    expect(new Date(repo!.cursor).toISOString()).toBe(github.repos[0]!.pulls[0]!.updatedAt)
    expect(repo!.polled_at).not.toBeNull()

    github.calls.length = 0
    github.repos[0]!.pulls.push(pull(151, hoursAgo(0)))
    await later()
    await poll(github)
    expect(github.calls.filter((c) => c.startsWith('list'))).toEqual(['list acme/widgets 1'])
    expect(await count(`SELECT count(*) AS n FROM pull_requests`)).toBe(121)
  })

  // Past the page limit the older PRs in the window are not read, which Settings says rather than hide.
  it('says when the page limit left older pull requests unread', async () => {
    const github = fakeGithub([
      { fullName: 'Acme/Widgets', pulls: Array.from({ length: 150 }, (_, i) => pull(i + 1, hoursAgo(i + 1))) },
    ])
    await pollGithubDue(t.db, KEY, github, SILENT, { maxPages: 1 })
    const repo = await t.db.get<{ error: string | null; cursor: Date | null }>(
      `SELECT error, cursor FROM github_repos WHERE repo_name = 'widgets'`,
    )
    expect(repo!.cursor).not.toBeNull()
    expect(repo!.error).toMatch(/older/)
  })

  it('records merged and closed as GitHub says them', async () => {
    const github = fakeGithub([
      {
        fullName: 'Acme/Widgets',
        pulls: [
          pull(1, hoursAgo(1), { state: 'closed', mergedAt: hoursAgo(1), closedAt: hoursAgo(1) }),
          pull(2, hoursAgo(2), { state: 'closed', closedAt: hoursAgo(2) }),
          pull(3, hoursAgo(3)),
        ],
      },
    ])
    await poll(github)
    const states = await t.db.all<{ number: number; state: string }>(
      `SELECT number, state FROM pull_requests ORDER BY number`,
    )
    expect(states).toEqual([
      { number: 1, state: 'merged' },
      { number: 2, state: 'closed' },
      { number: 3, state: 'open' },
    ])
  })

  it('is not due again within the interval', async () => {
    const github = fakeGithub([{ fullName: 'Acme/Widgets', pulls: [pull(1, hoursAgo(1))] }])
    expect(await poll(github)).toEqual([ORG])
    expect(await poll(github)).toEqual([])
  })

  it('polls nobody without an installed App', async () => {
    await saveGithubInstallation(t.db, ORG, 123, null)
    expect(await poll(fakeGithub([]))).toEqual([])
  })

  it('forgets a repo the installation no longer reaches', async () => {
    const github = fakeGithub([
      { fullName: 'Acme/Widgets', pulls: [] },
      { fullName: 'Acme/Gadgets', pulls: [] },
    ])
    await poll(github)
    github.repos.pop()
    await later()
    await poll(github)
    expect(await t.db.all(`SELECT repo_owner, repo_name FROM github_repos`)).toEqual([
      { repo_owner: 'acme', repo_name: 'widgets' },
    ])
  })

  it('keeps a repo’s error and goes on to the next, then clears it once it reads', async () => {
    const github = fakeGithub([
      { fullName: 'Acme/Gadgets', pulls: [pull(1, hoursAgo(1))] },
      { fullName: 'Acme/Widgets', pulls: [pull(2, hoursAgo(1))] },
    ])
    github.failing = 'acme/gadgets'
    await poll(github)
    expect(await t.db.all(`SELECT repo_name, cursor IS NULL AS unread, error FROM github_repos ORDER BY 1`)).toEqual([
      { repo_name: 'gadgets', unread: true, error: 'GitHub refused to list the pull requests of acme/gadgets (403)' },
      { repo_name: 'widgets', unread: false, error: null },
    ])
    expect((await githubPullsStatus(t.db, ORG)).error).toBe(
      'GitHub refused to list the pull requests of acme/gadgets (403)',
    )

    github.failing = null
    await later()
    await poll(github)
    expect(await githubPullsStatus(t.db, ORG)).toMatchObject({ error: null })
  })

  it('keeps the organization’s error when GitHub refuses its token', async () => {
    const github = fakeGithub([{ fullName: 'Acme/Widgets', pulls: [] }])
    github.tokenRefused = true
    await poll(github)
    expect(await githubPullsStatus(t.db, ORG)).toEqual({
      polledAt: null,
      error: 'GitHub refused an installation token (401)',
    })
  })
})

describe('a PR’s details', () => {
  const commit = (sha: string, message: string, at: string): PrCommit => ({
    sha,
    message,
    authorEmail: 'Dev@Acme.io',
    authorLogin: 'dev',
    committerEmail: 'noreply@github.com',
    committerLogin: 'web-flow',
    authoredAt: at,
  })

  async function linked(id: string) {
    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, repo, ident, producer)
       VALUES ($1, $2, 'pr', 'acme/widgets', split_part($2, ':', 3), 'outcomes-git')`,
      [ORG, id],
    )
  }

  // Before the poll asked for 2022-11-28, every merged PR was recorded without its merge commit, which content match
  // needs: such a PR's details are read again, once, though the list's cursor is long past it.
  it('reads again a merged PR recorded without its merge commit, until it has one', async () => {
    const merged = hoursAgo(48)
    const github = fakeGithub([
      {
        fullName: 'Acme/Widgets',
        pulls: [
          pull(9, merged, { state: 'closed', mergedAt: merged, closedAt: merged, mergeCommitSha: 'm'.repeat(40) }),
        ],
      },
    ])
    await poll(github)
    await t.db.run(`UPDATE pull_requests SET merge_commit_sha = NULL WHERE number = 9`)
    await t.db.run(`UPDATE github_repos SET cursor = now()`)
    github.calls.length = 0
    await later()
    await poll(github)
    expect(github.calls.filter((c) => c.startsWith('pull '))).toEqual(['pull acme/widgets#9'])
    expect(await t.db.get(`SELECT merge_commit_sha FROM pull_requests WHERE number = 9`)).toEqual({
      merge_commit_sha: 'm'.repeat(40),
    })
    github.calls.length = 0
    await later()
    await poll(github)
    expect(github.calls.filter((c) => c.startsWith('pull '))).toEqual([])
  })

  it('reads a linked PR’s size and commits once, and again when it changes', async () => {
    const github = fakeGithub([
      {
        fullName: 'Acme/Widgets',
        pulls: [pull(1, hoursAgo(5), { title: 'Fix the retry' }), pull(2, hoursAgo(6))],
        sizes: { 1: { additions: 30, deletions: 12, changedFiles: 3 } },
        commits: {
          1: [
            commit('a1', 'AL-2: start', hoursAgo(9)),
            commit('a2', 'AL-3 then', hoursAgo(8)),
            commit('a3', 'AL-3 more', hoursAgo(7)),
          ],
        },
      },
    ])
    await linked('pr:acme/widgets:1')
    await poll(github)
    // Only the linked PR: #2 is neither linked nor merged.
    expect(github.calls.filter((c) => !c.startsWith('list'))).toEqual([
      'pull acme/widgets#1',
      'commits acme/widgets#1 1',
    ])
    expect(
      await t.db.get(`SELECT additions, deletions, changed_files, head_sha FROM pull_requests WHERE number = 1`),
    ).toEqual({ additions: 30, deletions: 12, changed_files: 3, head_sha: 'head1' })
    expect(await t.db.all(`SELECT sha, author_email FROM pr_commits ORDER BY sha`)).toEqual([
      { sha: 'a1', author_email: 'dev@acme.io' },
      { sha: 'a2', author_email: 'dev@acme.io' },
      { sha: 'a3', author_email: 'dev@acme.io' },
    ])
    // The artifact row, kept current from the record.
    expect(
      await t.db.get(
        `SELECT status, title, owner, complexity, complexity_basis, external_id FROM artifacts WHERE id = 'pr:acme/widgets:1'`,
      ),
    ).toEqual({
      status: 'open',
      title: 'Fix the retry',
      owner: 'octo',
      complexity: 42,
      complexity_basis: 'diff_size',
      external_id: 'https://github.com/Acme/Widgets/pull/1',
    })
    // Its ticket: no key in the title or branch, so the one its commits name most.
    expect(await t.db.all(`SELECT pr_id, ticket_id, source FROM pr_ticket`)).toEqual([
      { pr_id: 'pr:acme/widgets:1', ticket_id: 'jira:AL-3', source: 'commits' },
    ])

    // Unchanged: not read again.
    github.calls.length = 0
    await later()
    await poll(github)
    expect(github.calls.filter((c) => !c.startsWith('list'))).toEqual([])

    // Retitled and merged: read again, its ticket follows the title, and the
    // artifact reads merged.
    const pr1 = github.repos[0]!.pulls[0]!
    Object.assign(pr1, {
      title: 'AL-7: fix the retry',
      state: 'closed',
      mergedAt: hoursAgo(0),
      closedAt: hoursAgo(0),
      updatedAt: hoursAgo(0),
    })
    await later()
    await poll(github)
    expect(github.calls.filter((c) => !c.startsWith('list'))).toEqual([
      'pull acme/widgets#1',
      'commits acme/widgets#1 1',
    ])
    expect(await t.db.all(`SELECT ticket_id, source FROM pr_ticket`)).toEqual([
      { ticket_id: 'jira:AL-7', source: 'title' },
    ])
    expect(
      await t.db.get(`SELECT status, completed_at IS NOT NULL AS done FROM artifacts WHERE id = 'pr:acme/widgets:1'`),
    ).toEqual({
      status: 'merged',
      done: true,
    })
  })

  it('reads every PR merged in the last 30 days, linked or not', async () => {
    const github = fakeGithub([
      {
        fullName: 'Acme/Widgets',
        pulls: [
          pull(1, hoursAgo(1), { state: 'closed', mergedAt: hoursAgo(1), closedAt: hoursAgo(1) }),
          pull(2, hoursAgo(2)),
        ],
      },
    ])
    await poll(github)
    expect(github.calls.filter((c) => !c.startsWith('list'))).toEqual([
      'pull acme/widgets#1',
      'commits acme/widgets#1 1',
    ])
    // A merged PR no session linked is not an artifact, and the poll makes none.
    expect(await count(`SELECT count(*) AS n FROM artifacts WHERE kind = 'pr'`)).toBe(0)
  })

  it('reads a linked PR from before the first window by its number', async () => {
    const github = fakeGithub([{ fullName: 'Acme/Widgets', pulls: [pull(9, hoursAgo(24 * 90), { title: 'Old one' })] }])
    await linked('pr:acme/widgets:9')
    await poll(github)
    expect(github.calls).toContain('pull acme/widgets#9')
    expect(
      await t.db.get(
        `SELECT title, details_at IS NOT NULL AS read, commits_read_at > now() - interval '1 minute' AS commits_read
           FROM pull_requests WHERE number = 9`,
      ),
    ).toEqual({ title: 'Old one', read: true, commits_read: true })
    expect(await t.db.get(`SELECT title FROM artifacts WHERE id = 'pr:acme/widgets:9'`)).toEqual({ title: 'Old one' })
  })

  // A PR id a session named that GitHub has no PR for (a mis-read number, a deleted PR) would otherwise be asked about
  // every pass, ahead of real PRs, and enough of them would take every details read.
  it('asks about a linked PR GitHub has no record of once, not every pass', async () => {
    const github = fakeGithub([{ fullName: 'Acme/Widgets', pulls: [] }])
    await linked('pr:acme/widgets:404')
    await poll(github)
    expect(github.calls).toContain('pull acme/widgets#404')
    github.calls.length = 0
    await later()
    await poll(github)
    expect(github.calls.filter((c) => c.startsWith('pull '))).toEqual([])
  })

  it('leaves a linked PR in a repo the installation doesn’t reach alone', async () => {
    const github = fakeGithub([{ fullName: 'Acme/Widgets', pulls: [] }])
    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, ident, producer) VALUES ($1, 'pr:someone/else:4', 'pr', '4', 'outcomes-git')`,
      [ORG],
    )
    await poll(github)
    expect(github.calls.filter((c) => !c.startsWith('list'))).toEqual([])
  })
})
