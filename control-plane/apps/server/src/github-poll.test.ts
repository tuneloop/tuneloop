/**
 * The GitHub poll (docs/internal/artifacts.md §4), against a fake GitHub: what it reads,
 * how far back, what it writes, and what it leaves alone. The monotone upsert
 * and the ticket choice have their own tests (`pull-requests.test.ts`); what is
 * checked here is the poll's own paging, claiming, details and errors.
 */
import { generateKeyPairSync } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MasterKey } from '@tuneloop/cp-config'
import { saveGithubApp, saveGithubInstallation, type GithubPull } from '@tuneloop/cp-store'
import { githubPullsStatus, renameGithubRepo, type PrCommit } from '@tuneloop/cp-store/pull-requests'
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
    baseSha: null,
    createdAt: updatedAt,
    updatedAt,
    closedAt: null,
    mergedAt: null,
    ...over,
  }
}

interface FakeRepo {
  id?: number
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
        repos: fake.repos.map((r) => ({
          ...(typeof r.id === 'number' ? { id: r.id } : {}),
          fullName: r.fullName,
          private: true,
          archived: false,
          defaultBranch: 'main',
        })),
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
    'session_artifacts',
    'block_artifacts',
    'pr_ticket',
    'github_missing_prs',
    'pr_attributions',
    'pr_attribution_lines',
    'session_reference_lines',
    'defects',
    'sessions',
    'study_sessions',
    'repo_bundles',
    'sandbox_recipes',
    'recipe_requests',
  ]) {
    await t.db.run(`DELETE FROM ${table}`)
  }
  await t.db.run(`INSERT INTO organizations (id, slug, name) VALUES ($1, 'acme', 'Acme') ON CONFLICT DO NOTHING`, [ORG])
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

  // Before the poll recorded a PR's base commit, every merged PR was recorded without it, and content match needs
  // it: such a PR's details are read again, once, though the list's cursor is long past it.
  it('reads again a merged PR recorded without its base commit, until it has one', async () => {
    const merged = hoursAgo(48)
    const github = fakeGithub([
      {
        fullName: 'Acme/Widgets',
        pulls: [pull(9, merged, { state: 'closed', mergedAt: merged, closedAt: merged, baseSha: 'b'.repeat(40) })],
      },
    ])
    await poll(github)
    await t.db.run(`UPDATE pull_requests SET base_sha = NULL WHERE number = 9`)
    await t.db.run(`UPDATE github_repos SET cursor = now()`)
    github.calls.length = 0
    await later()
    await poll(github)
    expect(github.calls.filter((c) => c.startsWith('pull '))).toEqual(['pull acme/widgets#9'])
    expect(await t.db.get(`SELECT base_sha FROM pull_requests WHERE number = 9`)).toEqual({
      base_sha: 'b'.repeat(40),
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

describe('repository renames (keyed by GitHub numeric repository id)', () => {
  it('moves cursor, PRs, artifacts, links, attributions, defects, sessions and recipes across a rename', async () => {
    const mergedAt = hoursAgo(12)
    const github = fakeGithub([
      {
        id: 77001,
        fullName: 'Tuneloop/tuneloop-router',
        pulls: [
          pull(42, mergedAt, {
            title: 'AL-10: ship router',
            state: 'closed',
            mergedAt,
            closedAt: mergedAt,
            htmlUrl: 'https://github.com/tuneloop/tuneloop-router/pull/42',
          }),
        ],
        sizes: { 42: { additions: 50, deletions: 10, changedFiles: 2 } },
        commits: {
          42: [
            {
              sha: 'c42',
              message: 'AL-10: ship router',
              authorEmail: 'dev@tuneloop.io',
              authorLogin: 'dev',
              committerEmail: 'dev@tuneloop.io',
              committerLogin: 'dev',
              authoredAt: mergedAt,
            },
          ],
        },
      },
    ])

    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, repo, ident, external_id, producer)
       VALUES ($1, 'pr:tuneloop/tuneloop-router:42', 'pr', 'tuneloop/tuneloop-router', '42',
               'https://github.com/tuneloop/tuneloop-router/pull/42', 'outcomes-git')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
       VALUES ($1, 'sess_1', 'pr:tuneloop/tuneloop-router:42', 'created', 'explicit', 'outcomes-git')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer)
       VALUES ($1, 'sess_1', 0, 'pr:tuneloop/tuneloop-router:42', 'created', 'explicit', 'outcomes-git')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO pr_attributions (org_id, repo_owner, repo_name, number, version, computed_at, added_total, added_ai)
       VALUES ($1, 'tuneloop', 'tuneloop-router', 42, 1, now(), 50, 40)`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO pr_attribution_lines (org_id, repo_owner, repo_name, number, path, line_hash, side, session_id)
       VALUES ($1, 'tuneloop', 'tuneloop-router', 42, 'src/main.rs', 'lh1', 'added', 'sess_1')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO session_reference_lines (org_id, session_id, repo_owner, repo_name, path, side, line_hash, nth)
       VALUES ($1, 'sess_1', 'tuneloop', 'tuneloop-router', 'src/main.rs', 'added', 'lh1', 0)`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO defects (org_id, ticket_key, status, fix_repo_owner, fix_repo_name, fix_number, fix_url,
                            origin_repo_owner, origin_repo_name, origin_number, origin_url)
       VALUES ($1, 'AL-99', 'linked', 'tuneloop', 'tuneloop-router', 42,
               'https://github.com/tuneloop/tuneloop-router/pull/42',
               'tuneloop', 'tuneloop-router', 40,
               'https://github.com/tuneloop/tuneloop-router/pull/40')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO sessions (org_id, session_id, source, first_request_at, last_request_at, repo)
       VALUES ($1, 'sess_1', 'claude-code', now(), now(), 'tuneloop/tuneloop-router')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO sandbox_recipes (org_id, repo, version, dockerfile, install, read_at, written_by, provider, base_image, status)
       VALUES ($1, 'tuneloop/tuneloop-router', 1, 'ARG BASE\\nFROM \${BASE}', 'cargo fetch', 'abc', 'agent', 'modal', 'base:1', 'ready')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO recipe_requests (org_id, reason, repos)
       VALUES ($1, 'study', '["tuneloop/tuneloop-router", "other/repo"]'::jsonb)`,
      [ORG],
    )

    await poll(github)

    // Rename on GitHub: same repository id 77001, new full_name `Tuneloop/tuneloop`, plus an historical >30d PR #5.
    await t.db.run(
      `INSERT INTO pull_requests (org_id, repo_owner, repo_name, number, artifact_id, title, state, merged_at, updated_at)
       VALUES ($1, 'tuneloop', 'tuneloop-router', 5, 'pr:tuneloop/tuneloop-router:5', 'Ancient PR', 'merged', $2, $2)`,
      [ORG, hoursAgo(24 * 120)],
    )
    github.calls.length = 0
    github.repos[0]!.fullName = 'Tuneloop/tuneloop'
    await later()
    await poll(github)

    // Kept the cursor (only 1 list page read, no full re-backfill), and updated github_repos in place.
    expect(github.calls.filter((c) => c.startsWith('list'))).toEqual(['list tuneloop/tuneloop 1'])
    expect(await t.db.all(`SELECT repo_owner, repo_name, github_id FROM github_repos`)).toEqual([
      { repo_owner: 'tuneloop', repo_name: 'tuneloop', github_id: 77001 },
    ])

    // Both recent PR #42 and >30d historical PR #5 moved to tuneloop/tuneloop.
    expect(
      await t.db.all(`SELECT repo_owner, repo_name, number, artifact_id FROM pull_requests ORDER BY number`),
    ).toEqual([
      { repo_owner: 'tuneloop', repo_name: 'tuneloop', number: 5, artifact_id: 'pr:tuneloop/tuneloop:5' },
      { repo_owner: 'tuneloop', repo_name: 'tuneloop', number: 42, artifact_id: 'pr:tuneloop/tuneloop:42' },
    ])
    expect(await t.db.get(`SELECT repo, external_id FROM artifacts WHERE id = 'pr:tuneloop/tuneloop:42'`)).toEqual({
      repo: 'tuneloop/tuneloop',
      external_id: 'https://github.com/tuneloop/tuneloop/pull/42',
    })
    expect(await t.db.get(`SELECT artifact_id FROM session_artifacts WHERE session_id = 'sess_1'`)).toEqual({
      artifact_id: 'pr:tuneloop/tuneloop:42',
    })
    expect(await t.db.get(`SELECT artifact_id FROM block_artifacts WHERE session_id = 'sess_1'`)).toEqual({
      artifact_id: 'pr:tuneloop/tuneloop:42',
    })
    expect(await t.db.get(`SELECT pr_id FROM pr_ticket WHERE ticket_id = 'jira:AL-10'`)).toEqual({
      pr_id: 'pr:tuneloop/tuneloop:42',
    })
    expect(await t.db.get(`SELECT repo_name, added_ai FROM pr_attributions WHERE number = 42`)).toEqual({
      repo_name: 'tuneloop',
      added_ai: 40,
    })
    expect(await t.db.get(`SELECT repo_name FROM pr_attribution_lines WHERE number = 42`)).toEqual({
      repo_name: 'tuneloop',
    })
    expect(await t.db.get(`SELECT repo_name FROM session_reference_lines WHERE session_id = 'sess_1'`)).toEqual({
      repo_name: 'tuneloop',
    })
    expect(
      await t.db.get(
        `SELECT fix_repo_name, fix_url, origin_repo_name, origin_url FROM defects WHERE ticket_key = 'AL-99'`,
      ),
    ).toEqual({
      fix_repo_name: 'tuneloop',
      fix_url: 'https://github.com/tuneloop/tuneloop/pull/42',
      origin_repo_name: 'tuneloop',
      origin_url: 'https://github.com/tuneloop/tuneloop/pull/40',
    })
    expect(await t.db.get(`SELECT repo FROM sessions WHERE session_id = 'sess_1'`)).toEqual({
      repo: 'Tuneloop/tuneloop',
    })
    expect(await t.db.get(`SELECT repo FROM sandbox_recipes WHERE version = 1`)).toEqual({
      repo: 'Tuneloop/tuneloop',
    })
    expect(await t.db.get(`SELECT repos FROM recipe_requests`)).toEqual({
      repos: ['Tuneloop/tuneloop', 'other/repo'],
    })
  })

  it('orders a double-rename (A -> A-legacy and A-router -> A) without mixing the two repos', async () => {
    const github = fakeGithub([
      { id: 111, fullName: 'tuneloop/tuneloop', pulls: [pull(1, hoursAgo(2), { title: 'Old CLI PR' })] },
      { id: 222, fullName: 'tuneloop/tuneloop-router', pulls: [pull(1, hoursAgo(1), { title: 'Gateway PR' })] },
    ])
    await poll(github)

    // Rename 111 -> tuneloop-session-analyzer and 222 -> tuneloop in the same poll interval.
    github.repos[0]!.fullName = 'tuneloop/tuneloop-session-analyzer'
    github.repos[1]!.fullName = 'tuneloop/tuneloop'
    await later()
    await poll(github)

    expect(await t.db.all(`SELECT repo_name, github_id FROM github_repos ORDER BY repo_name`)).toEqual([
      { repo_name: 'tuneloop', github_id: 222 },
      { repo_name: 'tuneloop-session-analyzer', github_id: 111 },
    ])
    expect(await t.db.all(`SELECT repo_name, number, title FROM pull_requests ORDER BY repo_name`)).toEqual([
      { repo_name: 'tuneloop', number: 1, title: 'Gateway PR' },
      { repo_name: 'tuneloop-session-analyzer', number: 1, title: 'Old CLI PR' },
    ])
  })

  it('reconciles overlapping rows cleanly when renameGithubRepo runs after a post-rename poll', async () => {
    // Simulate a rename that happened before github_id existed: both old and new rows exist for PR #10.
    await t.db.run(
      `INSERT INTO github_repos (org_id, repo_owner, repo_name, cursor, github_id)
       VALUES ($1, 'tuneloop', 'tuneloop', now(), 77001)`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO pull_requests (org_id, repo_owner, repo_name, number, artifact_id, title, state, merged_at)
       VALUES ($1, 'tuneloop', 'tuneloop-router', 10, 'pr:tuneloop/tuneloop-router:10', 'PR 10', 'merged', now()),
              ($1, 'tuneloop', 'tuneloop', 10, 'pr:tuneloop/tuneloop:10', 'PR 10', 'merged', now()),
              ($1, 'tuneloop', 'tuneloop-router', 3, 'pr:tuneloop/tuneloop-router:3', 'Old PR 3', 'merged', now() - interval '60 days')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, repo, ident, status, producer)
       VALUES ($1, 'pr:tuneloop/tuneloop-router:10', 'pr', 'tuneloop/tuneloop-router', '10', 'merged', 'outcomes-git'),
              ($1, 'pr:tuneloop/tuneloop:10', 'pr', 'tuneloop/tuneloop', '10', 'merged', 'outcomes-git')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
       VALUES ($1, 's_old', 'pr:tuneloop/tuneloop-router:10', 'created', 'explicit', 'outcomes-git'),
              ($1, 's_old', 'pr:tuneloop/tuneloop:10', 'created', 'explicit', 'outcomes-git'),
              ($1, 's_only_old', 'pr:tuneloop/tuneloop-router:10', 'reviewed', 'explicit', 'outcomes-git')`,
      [ORG],
    )

    await renameGithubRepo(t.db, ORG, 'tuneloop/tuneloop-router', 'tuneloop/tuneloop')

    expect(await t.db.all(`SELECT repo_name, number FROM pull_requests ORDER BY number`)).toEqual([
      { repo_name: 'tuneloop', number: 3 },
      { repo_name: 'tuneloop', number: 10 },
    ])
    expect(await t.db.all(`SELECT id FROM artifacts ORDER BY id`)).toEqual([{ id: 'pr:tuneloop/tuneloop:10' }])
    expect(
      await t.db.all(`SELECT session_id, artifact_id, role FROM session_artifacts ORDER BY session_id, role`),
    ).toEqual([
      { session_id: 's_old', artifact_id: 'pr:tuneloop/tuneloop:10', role: 'created' },
      { session_id: 's_only_old', artifact_id: 'pr:tuneloop/tuneloop:10', role: 'reviewed' },
    ])
  })
})
