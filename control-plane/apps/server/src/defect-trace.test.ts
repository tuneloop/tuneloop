/**
 * The defect trace (docs/internal/metrics.md §6): enterprise's defect-trace.test.ts,
 * the deterministic slice, against a real store with no Jira and no LLM:
 * ticket facts from the artifact row, the fix PR by key, the origin by the
 * blame ladder's gate, and the honest downgrades (untraced, unlinked,
 * retracted) when a link can't be made. Plus this port's: Jira's facts over
 * the stored row, and a fix PR named in the ticket's text.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getDefect, upsertDefect } from '@tuneloop/cp-store/defects'
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import { lineHash, normalizeLine } from '@tuneloop/cp-store/lines'
import { upsertPullRequest } from '@tuneloop/cp-store/pull-requests'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import type { AnalysisModel } from './gateway-model'
import type { Logger } from './defect-blame'
import { planOriginV2, traceDefect, type DefectTraceDeps } from './defect-trace'
import type { GithubApi } from './github-api'

const silentLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
const REPO = { repoOwner: 'acme', repoName: 'widgets' }

let t: TestDb
let orgs = 0

beforeAll(async () => {
  t = await createTestDb()
}, 120_000)

afterAll(async () => {
  await t?.close()
})

/** A fresh organization and the deps that trace in it, with no Jira and no GitHub. */
async function world(over: Partial<DefectTraceDeps> = {}) {
  const orgId = `org_trace_${++orgs}`
  await t.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [orgId])
  const deps: DefectTraceDeps = { db: t.db, orgId, jira: null, github: null, log: silentLog, ...over }
  return {
    deps,
    async ticket(
      key: string,
      o: { status?: string; issuetype?: string; createdAt?: string; completedAt?: string | null } = {},
    ) {
      await t.db.run(
        `INSERT INTO artifacts (org_id, id, kind, ident, source, title, status, created_at, completed_at, details, producer)
         VALUES ($1, $2, 'ticket', $3, 'jira', $4, $5, $6, $7, $8, 'test')`,
        [
          orgId,
          `jira:${key}`,
          key,
          `Bug ${key}`,
          o.status ?? 'done',
          o.createdAt ?? '2026-07-20T00:00:00.000Z',
          o.completedAt === undefined ? '2026-07-25T00:00:00.000Z' : o.completedAt,
          JSON.stringify({ issuetype: o.issuetype ?? 'Bug', priority: 'High' }),
        ],
      )
    },
    async pr(number: number, mergedAt: string, o: Record<string, unknown> = {}) {
      await upsertPullRequest(t.db, orgId, { ...REPO, number, state: 'merged', mergedAt, updatedAt: mergedAt, ...o })
    },
    async line(number: number, side: 'added' | 'removed', hash: string, sessionId: string | null = null) {
      await t.db.run(
        `INSERT INTO pr_attribution_lines (org_id, repo_owner, repo_name, number, path, line_hash, side, session_id)
         VALUES ($1, $2, $3, $4, 'src/a.ts', $5, $6, $7)`,
        [orgId, REPO.repoOwner, REPO.repoName, number, hash, side, sessionId],
      )
    },
    async session(id: string, source: string) {
      await t.db.run(
        `INSERT INTO sessions (org_id, session_id, source, first_request_at, last_request_at, started_at, ended_at,
                               cost_usd, cost_source, content_hash)
         VALUES ($1, $2, $3, '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z',
                 '2026-07-01T00:00:00Z', 0, 'gateway', 'h')`,
        [orgId, id, source],
      )
      await t.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [
        orgId,
        id,
        gzipSync('{}'),
      ])
    },
  }
}

describe('traceDefect', () => {
  it('records untraced (never a guessed origin) when there is no GitHub client', async () => {
    const w = await world()
    await w.ticket('AL-166')
    await w.pr(2, '2026-07-01T00:00:00.000Z', { title: 'feat: counters' })
    await w.pr(9, '2026-07-24T00:00:00.000Z', { headRef: 'fix/AL-166-double-count', title: 'fix the counter' })
    // Even with perfect ledger evidence, no blame means no origin.
    for (const h of ['h1', 'h2', 'h3']) {
      await w.line(2, 'added', h)
      await w.line(9, 'removed', h)
    }
    expect(await traceDefect(w.deps, { key: 'AL-166' })).toBe('untraced')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-166')).toMatchObject({
      status: 'untraced',
      originResolver: 'no-blame',
      fixNumber: 9,
      originNumber: null,
      originSource: null,
      originCandidates: [],
      timeToFixDays: 4, // the fix chain is still recorded
    })
  })

  it('a Bug with no resolvable fix PR is recorded as unlinked, not dropped', async () => {
    const w = await world()
    await w.ticket('AL-3')
    expect(await traceDefect(w.deps, { key: 'AL-3' })).toBe('unlinked')
    expect((await getDefect(t.db, w.deps.orgId, 'AL-3'))!.status).toBe('unlinked')
  })

  it('retracts the defect row when the ticket reopens', async () => {
    const w = await world()
    await w.ticket('AL-4', { status: 'in_progress', completedAt: null })
    await upsertDefect(t.db, w.deps.orgId, {
      ticketKey: 'AL-4',
      ticketTitle: null,
      ticketPriority: null,
      ticketCreatedAt: null,
      ticketClosedAt: null,
      status: 'unlinked',
      fixRepoOwner: null,
      fixRepoName: null,
      fixNumber: null,
      fixTitle: null,
      fixUrl: null,
      fixMergedAt: null,
      fixSessionId: null,
      fixUserId: null,
      originRepoOwner: null,
      originRepoName: null,
      originNumber: null,
      originTitle: null,
      originUrl: null,
      originMergedAt: null,
      originSessionId: null,
      originUserId: null,
      originSource: null,
      originResolver: null,
      originKind: null,
      originCommitSha: null,
      originCommitDate: null,
      originCommitMsg: null,
      originHarness: null,
      aiIntroduced: false,
      tracedLines: 0,
      originCandidates: [],
      latentDays: null,
      timeToFixDays: null,
      llmVerdict: null,
      llmInsight: null,
      llmModel: null,
      unblamedPaths: [],
      llmFailed: false,
    })
    expect(await traceDefect(w.deps, { key: 'AL-4' })).toBe('not_done')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-4')).toBeUndefined()
  })

  it('ignores non-bug issuetypes and unknown tickets', async () => {
    const w = await world()
    await w.ticket('AL-5', { issuetype: 'Story' })
    expect(await traceDefect(w.deps, { key: 'AL-5' })).toBe('not_a_bug')
    expect(await traceDefect(w.deps, { key: 'AL-999' })).toBe('unknown_ticket')
  })

  it('fails when Jira does, so the queue tries again, rather than reading the ticket as unknown', async () => {
    const w = await world({
      jira: {
        issue: async () => {
          throw new Error('Jira: 429')
        },
      },
    })
    await expect(traceDefect(w.deps, { key: 'AL-9' })).rejects.toThrow('429')
  })

  it('skips an unchanged replay without re-tracing', async () => {
    const w = await world()
    await w.ticket('AL-6')
    await w.pr(9, '2026-07-24T00:00:00.000Z', { title: 'AL-6: fix' })
    expect(await traceDefect(w.deps, { key: 'AL-6' })).toBe('untraced')
    expect(await traceDefect(w.deps, { key: 'AL-6' })).toBe('unchanged')
    expect(await traceDefect(w.deps, { key: 'AL-6', force: true })).toBe('untraced')
  })

  it("takes Jira's facts over the stored row, so a bug no session named is traced too", async () => {
    const issue: ParsedIssue = {
      key: 'AL-7',
      state: 'done',
      title: 'Totals off by one',
      createdAt: '2026-07-20T00:00:00.000Z',
      resolvedAt: '2026-07-26T00:00:00.000Z',
      details: { issuetype: 'Bug', priority: 'Medium' },
    }
    const w = await world({ jira: { issue: async (k) => (k === 'AL-7' ? issue : null) } })
    await w.pr(11, '2026-07-25T00:00:00.000Z', { headRef: 'al-7-totals' })
    expect(await traceDefect(w.deps, { key: 'al-7' })).toBe('untraced')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-7')).toMatchObject({
      ticketTitle: 'Totals off by one',
      ticketPriority: 'Medium',
      ticketClosedAt: '2026-07-26T00:00:00.000Z',
      fixNumber: 11,
    })
  })

  it("takes a fix PR the ticket's text names, but not one it says caused the bug", async () => {
    const issue: ParsedIssue = {
      key: 'AL-8',
      state: 'done',
      createdAt: '2026-07-20T00:00:00.000Z',
      resolvedAt: '2026-07-26T00:00:00.000Z',
      details: { issuetype: 'Bug' },
    }
    const w = await world({
      jira: {
        issue: async () => issue,
        issueText: async () => ({
          description: 'Introduced by widgets#3. Fixed in https://github.com/acme/widgets/pull/12',
          comments: [],
        }),
      },
    })
    await w.pr(3, '2026-07-01T00:00:00.000Z')
    await w.pr(12, '2026-07-25T00:00:00.000Z', { title: 'tidy totals' })
    expect(await traceDefect(w.deps, { key: 'AL-8' })).toBe('untraced')
    expect((await getDefect(t.db, w.deps.orgId, 'AL-8'))!.fixNumber).toBe(12)
  })

  it("ranks a PR carrying the key above one the ticket's text names", async () => {
    const issue: ParsedIssue = {
      key: 'AL-12',
      state: 'done',
      createdAt: '2026-07-20T00:00:00.000Z',
      resolvedAt: '2026-07-27T00:00:00.000Z',
      details: { issuetype: 'Bug' },
    }
    const w = await world({
      jira: {
        issue: async () => issue,
        issueText: async () => ({ description: 'Follow-up in widgets#30', comments: [] }),
      },
    })
    await w.pr(20, '2026-07-24T00:00:00.000Z', { title: 'AL-12: fix the totals' })
    await w.pr(30, '2026-07-26T00:00:00.000Z', { title: 'tidy up' })
    expect(await traceDefect(w.deps, { key: 'AL-12' })).toBe('untraced')
    expect((await getDefect(t.db, w.deps.orgId, 'AL-12'))!.fixNumber).toBe(20)
  })

  // AL-316: tuneloop-router's AL-264 took a test update merged 15 days after the close as its fix.
  it('takes the fix merged by the close over follow-ups naming the ticket after it', async () => {
    const w = await world()
    await w.ticket('AL-14') // closed 2026-07-25T00:00Z
    await w.pr(22, '2026-07-24T23:59:00.000Z', { headRef: 'al-14-totals', title: 'AL-14: fix the totals' })
    await w.pr(23, '2026-07-25T00:10:00.000Z', { title: 'AL-14: lint' })
    await w.pr(24, '2026-08-09T00:00:00.000Z', { title: 'Update replay tests for AL-14' })
    expect(await traceDefect(w.deps, { key: 'AL-14' })).toBe('untraced')
    expect((await getDefect(t.db, w.deps.orgId, 'AL-14'))!.fixNumber).toBe(22)
  })

  it('takes a fix merged moments after the ticket closed', async () => {
    const w = await world()
    await w.ticket('AL-15') // closed 2026-07-25T00:00Z
    await w.pr(25, '2026-07-25T00:00:30.000Z', { title: 'AL-15: fix the totals' })
    expect(await traceDefect(w.deps, { key: 'AL-15' })).toBe('untraced')
    expect((await getDefect(t.db, w.deps.orgId, 'AL-15'))!.fixNumber).toBe(25)
  })

  it('leaves a bug unlinked when its only PR merged well after the close', async () => {
    const w = await world()
    await w.ticket('AL-16') // closed 2026-07-25T00:00Z
    await w.pr(26, '2026-07-26T00:00:00.000Z', { title: 'Update replay tests for AL-16' })
    expect(await traceDefect(w.deps, { key: 'AL-16' })).toBe('unlinked')
  })

  it('reads past a number too big to be a PR in the ticket text', async () => {
    const w = await world({
      jira: {
        issue: async () => ({
          key: 'AL-13',
          state: 'done',
          createdAt: '2026-07-20T00:00:00.000Z',
          resolvedAt: '2026-07-27T00:00:00.000Z',
          details: { issuetype: 'Bug' },
        }),
        issueText: async () => ({
          description: 'Seen on deploy#202607251200 and github.com/acme/widgets/pull/99999999999',
          comments: [],
        }),
      },
    })
    await w.pr(21, '2026-07-24T00:00:00.000Z', { title: 'AL-13: fix' })
    expect(await traceDefect(w.deps, { key: 'AL-13' })).toBe('untraced')
    expect((await getDefect(t.db, w.deps.orgId, 'AL-13'))!.fixNumber).toBe(21)
  })

  // ---- the blame ladder (the deterministic slice: the gate, no LLM) ----------

  const FIX_PATCH = [
    '@@ -1,4 +1,2 @@',
    ' const keep = 1',
    '-const bad1 = old()',
    '-const bad2 = old()',
    '-const bad3 = old()',
    '+const good = fixed()',
  ].join('\n')

  /** GitHub faked for the blame path: PR → merge commit → blame ranges; `patch` is the fix's. */
  function blameGithub(assocNodes: unknown[], patch = FIX_PATCH): GithubApi {
    const json: Record<string, unknown> = {
      '/repos/acme/widgets/commits/M': {
        sha: 'M',
        parents: [{ sha: 'P' }],
        commit: { message: 'fix' },
        files: [{ filename: 'src/a.ts', patch }],
      },
      // What the agent's finish reads back about the PR it names.
      '/repos/acme/widgets/pulls/2': { title: 'feat: counters', merged_at: '2026-07-01T00:00:00Z' },
      '/repos/acme/widgets/commits/O': {
        sha: 'O',
        parents: [],
        commit: { message: 'feat: counters', committer: { date: '2026-07-01T00:00:00Z' } },
        files: [
          {
            filename: 'src/a.ts',
            patch: '@@ -0,0 +1,4 @@\n+const keep = 1\n+const bad1 = old()\n+const bad2 = old()\n+const bad3 = old()',
          },
        ],
      },
    }
    return {
      async json<T>(path: string): Promise<T | null> {
        return (json[path] as T) ?? null
      },
      async paged<T>(): Promise<T[]> {
        return []
      },
      async raw(path: string): Promise<string | null> {
        // The file before the fix, for the culprit block.
        if (path.includes('/contents/src/a.ts')) {
          return 'const keep = 1\nconst bad1 = old()\nconst bad2 = old()\nconst bad3 = old()'
        }
        return null
      },
      async graphql<T>(_q: string, vars: Record<string, unknown>): Promise<T> {
        if (typeof vars.number === 'number') {
          return { repository: { pullRequest: { mergeCommit: { oid: 'M' }, commits: { totalCount: 1 } } } } as T
        }
        // The PR lookup, for the one blamed commit O.
        if (vars.c0 === 'O') return { repository: { c0: { associatedPullRequests: { nodes: assocNodes } } } } as T
        // Any file blames to O, lines 1–4.
        return {
          repository: {
            object: {
              blame: {
                ranges: [
                  {
                    startingLine: 1,
                    endingLine: 4,
                    commit: { oid: 'O', committedDate: '2026-07-01T00:00:00Z', messageHeadline: 'feat: counters' },
                  },
                ],
              },
            },
          },
        } as T
      },
    }
  }

  /** The fix also changed src/b.ts, the same way as src/a.ts. */
  function withSecondFile(github: GithubApi): GithubApi {
    const json = github.json.bind(github)
    github.json = async <T>(path: string): Promise<T | null> => {
      if (path !== '/repos/acme/widgets/commits/M') return json<T>(path)
      const merge = (await json<{ files: Array<{ filename: string; patch: string }> }>(path))!
      return { ...merge, files: [...merge.files, { ...merge.files[0]!, filename: 'src/b.ts' }] } as T
    }
    return github
  }

  /** GitHub fails to blame `paths` (every file, when none are named), as it does its largest files (AL-317). */
  function failBlame(github: GithubApi, ...paths: string[]): GithubApi {
    const answered = github.graphql.bind(github)
    github.graphql = async <T>(q: string, vars: Record<string, unknown>): Promise<T> => {
      if (typeof vars.path === 'string' && (!paths.length || paths.includes(vars.path))) {
        throw new Error('GitHub GraphQL: The operation was aborted due to timeout')
      }
      return answered<T>(q, vars)
    }
    return github
  }

  it('blame ladder: a gated PR origin links as traced, sessions joined on its OWN net-added rows', async () => {
    const w = await world()
    await w.session('agent1', 'claude-code')
    await w.ticket('AL-166')
    await w.pr(2, '2026-07-01T00:00:00.000Z', { title: 'feat: counters' })
    await w.pr(6, '2026-07-03T00:00:00.000Z', { title: 'outer carrier' })
    await w.pr(9, '2026-07-24T00:00:00.000Z', { headRef: 'fix/AL-166-double-count', title: 'fix the counter' })
    // The stacked double-record: the inner #2 (with a session) and the later
    // outer carrier #6 (sessionless) both hold the removed hashes. The blame
    // path must read #2's own rows.
    for (const text of ['const bad1 = old()', 'const bad2 = old()', 'const bad3 = old()']) {
      const h = lineHash(normalizeLine(text))
      await w.line(2, 'added', h, 'agent1')
      await w.line(6, 'added', h, null)
      await w.line(9, 'removed', h)
    }
    w.deps.github = blameGithub([
      {
        number: 6,
        title: 'outer carrier',
        mergedAt: '2026-07-03T00:00:00Z',
        repository: { nameWithOwner: 'acme/widgets' },
      },
      {
        number: 2,
        title: 'feat: counters',
        mergedAt: '2026-07-01T00:00:00Z',
        repository: { nameWithOwner: 'acme/widgets' },
      },
    ])

    expect(await traceDefect(w.deps, { key: 'AL-166' })).toBe('linked')
    const row = (await getDefect(t.db, w.deps.orgId, 'AL-166'))!
    expect(row).toMatchObject({
      status: 'linked',
      originNumber: 2,
      originSource: 'traced',
      originResolver: 'gate',
      originKind: 'pr',
      originCommitSha: 'O',
      originHarness: 'claude-code',
      originSessionId: 'agent1',
      aiIntroduced: true,
      tracedLines: 3,
      latentDays: 19,
      // Blame alone: not a failed model step, so the sweep re-traces it once the switch is on.
      llmModel: null,
      llmFailed: false,
    })
    // Only the selected origin is kept.
    expect(row.originCandidates).toHaveLength(1)
    expect(row.originCandidates[0]).toMatchObject({ number: 2, lines: 3 })
    expect(row.originCandidates[0]!.introducedLines).toHaveLength(3)
    // With no LLM, the culprit block comes from the traced lines: the code
    // before the fix, the origin's removed lines marked.
    const block = row.originCandidates[0]!.culpritBlocks![0]!
    expect(block).toMatchObject({ path: 'src/a.ts', startLine: 1, endLine: 4 })
    expect(block.lines.filter((l) => l.traced).map((l) => l.no)).toEqual([2, 3, 4])
    expect(block.lines[1]!.text).toBe('const bad1 = old()')
    // The stored fix diff is the display render, without blame annotations.
    expect(row.originCandidates[0]!.contextDiff).not.toContain('[commit')
  })

  it('blame ladder: a no-PR origin links to the COMMIT itself', async () => {
    const w = await world()
    await w.ticket('AL-167')
    await w.pr(9, '2026-07-24T00:00:00.000Z', { headRef: 'fix/AL-167-cache', title: 'fix pricing' })
    w.deps.github = blameGithub([]) // the blamed commit belongs to no PR

    expect(await traceDefect(w.deps, { key: 'AL-167' })).toBe('linked')
    const row = (await getDefect(t.db, w.deps.orgId, 'AL-167'))!
    expect(row).toMatchObject({
      status: 'linked',
      originKind: 'commit',
      originNumber: null,
      originCommitSha: 'O',
      originCommitMsg: 'feat: counters',
      originCommitDate: '2026-07-01T00:00:00.000Z',
      originSource: 'traced',
      aiIntroduced: false,
      latentDays: 19, // from the commit's date
    })
    expect(row.originUrl).toContain('/commit/O')
    expect(row.originCandidates).toHaveLength(1)
    expect(row.originCandidates[0]).toMatchObject({ number: 0, sha: 'O', lines: 3 })
  })

  it('blame ladder: an unblameable fix is untraced, with no fallback attribution', async () => {
    const w = await world()
    await w.session('agent2', 'codex')
    await w.ticket('AL-168')
    await w.pr(2, '2026-07-01T00:00:00.000Z')
    await w.pr(9, '2026-07-24T00:00:00.000Z', { headRef: 'fix/AL-168-x' })
    for (const h of ['h1', 'h2', 'h3']) {
      await w.line(2, 'added', h, 'agent2')
      await w.line(9, 'removed', h)
    }
    // GitHub names no merge commit: blame is the only witness the trace accepts.
    w.deps.github = {
      json: async () => null,
      paged: async () => [],
      raw: async () => null,
      graphql: async <T>() => ({ repository: { pullRequest: { mergeCommit: null } } }) as T,
    }
    expect(await traceDefect(w.deps, { key: 'AL-168' })).toBe('untraced')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-168')).toMatchObject({
      status: 'untraced',
      fixNumber: 9,
      originNumber: null,
      originCandidates: [],
    })
  })

  // ---- GitHub failing the blame (AL-317) ---------------------------------------

  it('GitHub blaming none of the files fails the trace, recorded as blame-failed rather than nothing to blame', async () => {
    const w = await gatedWorld('AL-180')
    w.deps.github = failBlame(blameGithub(ASSOC_2))
    await expect(traceDefect(w.deps, { key: 'AL-180' })).rejects.toThrow('timeout')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-180')).toMatchObject({
      status: 'untraced',
      originResolver: 'blame-failed',
      fixNumber: 9,
      originNumber: null,
    })
  })

  it('a blame GitHub fails keeps the link already blamed for the same fix', async () => {
    const w = await gatedWorld('AL-181')
    w.deps.github = blameGithub(ASSOC_2)
    expect(await traceDefect(w.deps, { key: 'AL-181' })).toBe('linked')
    const linked = await getDefect(t.db, w.deps.orgId, 'AL-181')

    w.deps.github = failBlame(blameGithub(ASSOC_2))
    await expect(traceDefect(w.deps, { key: 'AL-181', force: true })).rejects.toThrow('timeout')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-181')).toEqual(linked)
  })

  it("a new fix whose blame GitHub fails doesn't keep the old fix's link", async () => {
    const w = await gatedWorld('AL-182')
    w.deps.github = blameGithub(ASSOC_2)
    expect(await traceDefect(w.deps, { key: 'AL-182' })).toBe('linked')

    // A later PR carrying the key is now the fix; GitHub fails its blame.
    await w.pr(10, '2026-07-24T12:00:00.000Z', { headRef: 'fix/AL-182-again', title: 'fix the counter again' })
    w.deps.github = failBlame(blameGithub(ASSOC_2))
    await expect(traceDefect(w.deps, { key: 'AL-182', force: true })).rejects.toThrow('timeout')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-182')).toMatchObject({
      status: 'untraced',
      originResolver: 'blame-failed',
      fixNumber: 10,
      originNumber: null,
    })
  })

  it("leaves out a file GitHub won't blame, its removed lines counted for no one, and records it", async () => {
    const w = await gatedWorld('AL-183')
    // a.ts alone would clear the gate (3 of 3); with b.ts's three unknown, 3 of 6 doesn't.
    w.deps.github = failBlame(withSecondFile(blameGithub(ASSOC_2)), 'src/b.ts')
    expect(await traceDefect(w.deps, { key: 'AL-183' })).toBe('untraced')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-183')).toMatchObject({
      status: 'untraced',
      originResolver: 'none',
      fixNumber: 9,
      unblamedPaths: ['src/b.ts'],
    })

    // Once GitHub answers, the row is complete again.
    w.deps.github = withSecondFile(blameGithub(ASSOC_2))
    expect(await traceDefect(w.deps, { key: 'AL-183', force: true })).toBe('linked')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-183')).toMatchObject({ tracedLines: 6, unblamedPaths: [] })
  })

  it('a row blamed from every file is not replaced by one GitHub blamed only in part', async () => {
    const w = await gatedWorld('AL-184')
    w.deps.github = withSecondFile(blameGithub(ASSOC_2))
    expect(await traceDefect(w.deps, { key: 'AL-184' })).toBe('linked')
    const complete = await getDefect(t.db, w.deps.orgId, 'AL-184')
    expect(complete).toMatchObject({ originNumber: 2, tracedLines: 6, unblamedPaths: [] })

    w.deps.github = failBlame(withSecondFile(blameGithub(ASSOC_2)), 'src/b.ts')
    await expect(traceDefect(w.deps, { key: 'AL-184', force: true })).rejects.toThrow('src/b.ts')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-184')).toEqual(complete)
  })

  /**
   * A model answering each call with the next of `answers`; an Error is thrown. The veto's call records its tool's
   * name; an agent turn records "agent" and calls the tool its answer's `action` names.
   */
  function scriptedModel(
    answers: Array<Record<string, unknown> | Error>,
  ): AnalysisModel & { asked: string[]; prompts: string[] } {
    const asked: string[] = []
    const prompts: string[] = []
    const usage = { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
    const next = () => {
      const answer = answers.shift()
      if (!answer) throw new Error('no more answers')
      if (answer instanceof Error) throw answer
      return answer
    }
    return {
      provider: 'gateway',
      model: 'anthropic/claude-sonnet-5-5',
      asked,
      prompts,
      async completeStructured({ toolName, user }) {
        asked.push(toolName)
        prompts.push(user)
        return { data: next(), usage }
      },
      async chooseTool({ user }) {
        asked.push('agent')
        prompts.push(user)
        const { action, ...input } = next()
        return { name: String(action), input, usage }
      },
    }
  }

  const ASSOC_2 = [
    {
      number: 2,
      title: 'feat: counters',
      mergedAt: '2026-07-01T00:00:00Z',
      repository: { nameWithOwner: 'acme/widgets' },
    },
  ]
  const INSIGHT = { category: 'logic', rootCause: 'old() double counts', preventability: 'a unit test on totals' }

  /** A ticket, its fix #9 and the origin #2, which a session wrote. */
  async function gatedWorld(key: string) {
    const w = await world()
    await w.session('agent1', 'claude-code')
    await w.ticket(key)
    await w.pr(2, '2026-07-01T00:00:00.000Z', { title: 'feat: counters' })
    await w.pr(9, '2026-07-24T00:00:00.000Z', { headRef: `fix/${key}-counter`, title: 'fix the counter' })
    for (const text of ['const bad1 = old()', 'const bad2 = old()', 'const bad3 = old()']) {
      await w.line(2, 'added', lineHash(normalizeLine(text)), 'agent1')
    }
    return w
  }

  it('the model confirms a gated origin, and its insight and pinpoint are kept', async () => {
    const w = await gatedWorld('AL-170')
    const model = scriptedModel([
      {
        verdict: 'confirms',
        rationale: '#2 wrote the double count',
        culpritLines: [{ path: 'src/a.ts', startLine: 2, endLine: 3, why: 'counts twice' }],
        ...INSIGHT,
      },
    ])
    w.deps.github = blameGithub(ASSOC_2)
    w.deps.llm = model
    expect(await traceDefect(w.deps, { key: 'AL-170' })).toBe('linked')
    expect(model.asked).toEqual(['origin_verdict'])
    const row = (await getDefect(t.db, w.deps.orgId, 'AL-170'))!
    expect(row).toMatchObject({
      originNumber: 2,
      originSource: 'traced',
      originResolver: 'gate',
      llmVerdict: { verdict: 'confirms', origin: null, rationale: '#2 wrote the double count' },
      llmInsight: INSIGHT,
      llmModel: 'anthropic/claude-sonnet-5-5',
      llmFailed: false,
    })
    // The model's pinpoint, not the blocks derived from the traced lines.
    expect(row.originCandidates[0]!.culpritBlocks).toEqual([
      expect.objectContaining({ path: 'src/a.ts', startLine: 2, endLine: 3, why: 'counts twice' }),
    ])
  })

  it('a disputed gate goes to the agent, and its high-confidence pick links as inferred', async () => {
    const w = await gatedWorld('AL-171')
    const model = scriptedModel([
      { verdict: 'disputes', rationale: 'only moved', ...INSIGHT },
      {
        action: 'finish',
        originKind: 'pr',
        originNumber: 2,
        confidence: 'high',
        rationale: '#2 introduced old()',
        ...INSIGHT,
      },
    ])
    w.deps.github = blameGithub(ASSOC_2)
    w.deps.llm = model
    expect(await traceDefect(w.deps, { key: 'AL-171' })).toBe('linked')
    expect(model.asked).toEqual(['origin_verdict', 'agent'])
    expect(await getDefect(t.db, w.deps.orgId, 'AL-171')).toMatchObject({
      status: 'linked',
      originNumber: 2,
      originSource: 'inferred',
      originResolver: 'agent',
      originSessionId: 'agent1',
      llmVerdict: { verdict: 'picked', origin: { repoOwner: 'acme', repoName: 'widgets', number: 2 } },
      llmInsight: INSIGHT,
    })
  })

  it('a fix that only adds lines goes straight to the agent; short of high confidence it stays untraced', async () => {
    const ADD_ONLY = [
      '@@ -1,3 +1,4 @@',
      ' const keep = 1',
      ' const bad1 = old()',
      '+if (!bad1) return',
      ' const bad2 = old()',
    ].join('\n')
    const w = await gatedWorld('AL-172')
    const unsure = scriptedModel([
      { action: 'finish', originKind: 'pr', originNumber: 2, confidence: 'medium', rationale: 'maybe #2', ...INSIGHT },
    ])
    w.deps.github = blameGithub(ASSOC_2, ADD_ONLY)
    w.deps.llm = unsure
    expect(await traceDefect(w.deps, { key: 'AL-172' })).toBe('untraced')
    expect(unsure.asked).toEqual(['agent'])
    expect(await getDefect(t.db, w.deps.orgId, 'AL-172')).toMatchObject({
      status: 'untraced',
      originResolver: 'none',
      llmVerdict: { verdict: 'none', origin: null, rationale: 'maybe #2' },
      llmInsight: INSIGHT,
      llmModel: 'anthropic/claude-sonnet-5-5',
    })

    w.deps.llm = scriptedModel([
      { action: 'finish', originKind: 'pr', originNumber: 2, confidence: 'high', rationale: '#2 built it', ...INSIGHT },
    ])
    expect(await traceDefect(w.deps, { key: 'AL-172', force: true })).toBe('linked')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-172')).toMatchObject({ originNumber: 2, originSource: 'inferred' })
  })

  it("a model that fails leaves the gate's answer, marked failed so the sweep asks it again", async () => {
    const w = await gatedWorld('AL-173')
    w.deps.github = blameGithub(ASSOC_2)
    w.deps.llm = scriptedModel([new Error('the gateway answered 503')])
    expect(await traceDefect(w.deps, { key: 'AL-173' })).toBe('linked')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-173')).toMatchObject({
      originNumber: 2,
      originResolver: 'gate',
      llmVerdict: null,
      llmInsight: null,
      llmModel: null,
      llmFailed: true,
    })
  })
  it('a veto with no verdict, or a dispute whose agent failed, is marked failed as a failed call is', async () => {
    const w = await gatedWorld('AL-174')
    w.deps.github = blameGithub(ASSOC_2)
    // A reply cut short: no verdict, so the gate stands as for a failed call.
    w.deps.llm = scriptedModel([{ rationale: 'cut sh' }])
    expect(await traceDefect(w.deps, { key: 'AL-174' })).toBe('linked')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-174')).toMatchObject({
      originResolver: 'gate',
      llmModel: null,
      llmFailed: true,
    })

    // The veto disputes and the agent that should have looked further fails.
    w.deps.llm = scriptedModel([{ verdict: 'disputes', rationale: 'only moved', ...INSIGHT }, new Error('503')])
    expect(await traceDefect(w.deps, { key: 'AL-174', force: true })).toBe('untraced')
    expect(await getDefect(t.db, w.deps.orgId, 'AL-174')).toMatchObject({
      originResolver: 'none',
      llmModel: null,
      llmFailed: true,
    })
  })

  it("a commit origin's veto still runs when GitHub fails to read the commit for its dossier", async () => {
    const w = await world()
    await w.ticket('AL-175')
    await w.pr(9, '2026-07-24T00:00:00.000Z', { headRef: 'fix/AL-175-cache', title: 'fix pricing' })
    const gh = blameGithub([]) // the blamed commit O belongs to no PR
    let reads = 0
    w.deps.github = {
      ...gh,
      // Blame reads O first; the dossier's read of it fails.
      async json<T>(path: string): Promise<T | null> {
        if (path === '/repos/acme/widgets/commits/O' && ++reads > 1) throw new Error('GitHub: 502')
        return gh.json<T>(path)
      },
    }
    const model = scriptedModel([{ verdict: 'confirms', rationale: 'O wrote it', ...INSIGHT }])
    w.deps.llm = model
    expect(await traceDefect(w.deps, { key: 'AL-175' })).toBe('linked')
    expect(model.asked).toEqual(['origin_verdict'])
    expect(await getDefect(t.db, w.deps.orgId, 'AL-175')).toMatchObject({
      originKind: 'commit',
      llmModel: 'anthropic/claude-sonnet-5-5',
    })
  })

  // AL-319: when the presumptive origin PR's diff exceeds GitHub's 20,000-line limit (406), the veto still gets its
  // per-file patches, with the fix's files first.
  it("a PR origin's veto falls back to /files patches when GitHub refuses the whole diff with 406", async () => {
    const w = await gatedWorld('AL-176')
    const gh = blameGithub(ASSOC_2)
    w.deps.github = {
      ...gh,
      async json<T>(path: string): Promise<T | null> {
        if (path === '/repos/acme/widgets/pulls/2') {
          return { title: 'feat: counters', body: 'Adds counter math', merged_at: '2026-07-01T00:00:00Z' } as T
        }
        return gh.json<T>(path)
      },
      async paged<T>(path: string): Promise<T[]> {
        if (path.startsWith('/repos/acme/widgets/pulls/2/commits')) {
          return [{ commit: { message: 'feat: counters' } }] as T[]
        }
        if (path.startsWith('/repos/acme/widgets/pulls/2/files')) {
          return [
            { filename: 'other.ts', status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+const z = 0' },
            {
              filename: 'src/a.ts',
              status: 'added',
              additions: 4,
              deletions: 0,
              patch: '@@ -0,0 +1,4 @@\n+const keep = 1\n+const bad1 = old()\n+const bad2 = old()\n+const bad3 = old()',
            },
          ] as T[]
        }
        return []
      },
      async raw(path: string, accept: string): Promise<string | null> {
        if (path === '/repos/acme/widgets/pulls/2') {
          throw new Error('GitHub /repos/acme/widgets/pulls/2: 406')
        }
        return gh.raw(path, accept)
      },
    }
    const model = scriptedModel([{ verdict: 'confirms', rationale: '#2 wrote old()', ...INSIGHT }])
    w.deps.llm = model
    expect(await traceDefect(w.deps, { key: 'AL-176' })).toBe('linked')
    expect(model.asked).toEqual(['origin_verdict'])
    const prompt = model.prompts[0]!
    expect(prompt).toContain('Adds counter math')
    expect(prompt).toContain('- feat: counters')
    expect(prompt).toContain('too large to read whole')
    expect(prompt).toContain('+const bad1 = old()')
    expect(prompt.indexOf('diff --git a/src/a.ts b/src/a.ts')).toBeLessThan(
      prompt.indexOf('diff --git a/other.ts b/other.ts'),
    )
  })
})

describe('planOriginV2 (blame ladder: gate + veto + agent)', () => {
  it('keeps the gated origin when the veto confirms or never ran', () => {
    expect(planOriginV2(true, false, false)).toBe('gated')
    expect(planOriginV2(true, false, true)).toBe('gated')
  })

  it('a dispute (or no gate) hands the verdict to the agent', () => {
    expect(planOriginV2(true, true, true)).toBe('agent')
    expect(planOriginV2(false, false, true)).toBe('agent')
  })

  it('no gate and no agent link is an honest none', () => {
    expect(planOriginV2(false, false, false)).toBe('none')
    expect(planOriginV2(true, true, false)).toBe('none')
  })
})
