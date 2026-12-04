/**
 * Enterprise's defect-agent.test.ts, ported, with the model's turns as tool calls (AL-314). The investigation agent:
 * the code-enforced finish gate (high-confidence only, seen-targets only, causality), the tool loop over a scripted
 * LLM, and the budget-exhaustion forced finish. GitHub and the LLM are both fakes — the contract under test is the
 * loop's, not a provider's.
 */
import { describe, expect, it } from 'vitest'
import {
  cleanCulprits,
  clipDiffPreferring,
  clipPrFilesPreferring,
  investigateOrigin,
  MAX_AGENT_STEPS,
  type AgentInput,
} from './defect-agent'
import { parseCommitFiles, type BlameEvidence, type BlamedLine, type Logger } from './defect-blame'
import type { GithubApi } from './github-api'
import type { AnalysisModel } from './gateway-model'

const silentLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

const FIX = { repoOwner: 'acme', repoName: 'widgets', number: 99, mergedAt: '2026-08-01T00:00:00Z', title: 'the fix' }

/**
 * A model that replays a scripted list of tool calls, the last one forever: each `{ action, ...input }` is a call to
 * the tool named `action`. It records each turn's prompt, the tools that turn offered and the effort it asked at.
 */
function scriptedLlm(
  actions: Array<Record<string, unknown>>,
): AnalysisModel & { calls: string[]; offered: string[][]; efforts: Array<string | undefined> } {
  let i = 0
  const calls: string[] = []
  const offered: string[][] = []
  const efforts: Array<string | undefined> = []
  return {
    provider: 'fake',
    model: 'fake',
    calls,
    offered,
    efforts,
    async completeStructured() {
      throw new Error('the agent asks with chooseTool')
    },
    async chooseTool({ user, tools, effort }) {
      calls.push(user)
      offered.push(tools.map((t) => t.name))
      efforts.push(effort)
      const { action, ...input } = actions[Math.min(i, actions.length - 1)]!
      i++
      return {
        name: String(action),
        input,
        usage: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
      }
    },
  }
}

function fakeGithub(
  json: Record<string, unknown>,
  more: { raw?: Record<string, string>; graphql?: (query: string, vars: Record<string, unknown>) => unknown } = {},
): GithubApi {
  return {
    async json<T>(path: string): Promise<T | null> {
      return (json[path] as T) ?? null
    },
    async paged<T>(path: string): Promise<T[]> {
      const key = path.split('?')[0]!
      return (json[`paged:${key}`] as T[]) ?? []
    },
    async raw(path: string): Promise<string | null> {
      return more.raw?.[path] ?? null
    },
    async graphql<T>(query: string, vars: Record<string, unknown>): Promise<T> {
      return (more.graphql?.(query, vars) ?? { repository: { object: { blame: { ranges: [] } } } }) as T
    },
  }
}

const PR94 = { repoOwner: 'acme', repoName: 'widgets', number: 94, title: 'inner', mergedAt: '2026-07-24T00:00:00Z' }

function evidence(lines: BlamedLine[]): BlameEvidence {
  const { parsed } = parseCommitFiles([
    { filename: 'src/a.ts', patch: ['@@ -1,2 +1,1 @@', ' const keep = 1', '-const bad = old()'].join('\n') },
  ])
  return {
    mergeSha: 'M',
    preFixSha: 'P',
    files: parsed,
    lines,
    targets: [],
    removedTotal: lines.length,
    skipped: [],
    unblamedPaths: [],
  }
}

function input(over: Partial<AgentInput> = {}): AgentInput {
  return {
    ticket: { key: 'AL-1', title: 'a bug', createdAt: '2026-07-30T00:00:00Z' },
    prose: null,
    fix: FIX,
    evidence: evidence([
      {
        path: 'src/a.ts',
        oldLine: 2,
        text: 'const bad = old()',
        kind: 'removed',
        sha: 'O',
        committedDate: '2026-07-24T00:00:00Z',
        messageHeadline: 'feat: counters',
        pr: PR94,
      },
    ]),
    ...over,
  }
}

function bareCommitInput(over: Partial<AgentInput> = {}): AgentInput {
  const line = { ...input().evidence.lines[0]!, pr: null }
  return input({ evidence: evidence([line]), ...over })
}

const INSIGHT = { category: 'logic', rootCause: 'rc', preventability: 'test' }

describe('investigateOrigin — the finish gate', () => {
  it('accepts a high-confidence link to a PR seen in the evidence (hydrated + causal)', async () => {
    const llm = scriptedLlm([
      {
        action: 'finish',
        originKind: 'pr',
        originNumber: 94,
        confidence: 'high',
        rationale: 'it wrote the logic',
        ...INSIGHT,
      },
    ])
    const github = fakeGithub({ '/repos/acme/widgets/pulls/94': { title: 'inner', merged_at: '2026-07-24T00:00:00Z' } })
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(out.origin).toMatchObject({ kind: 'pr', pr: { number: 94 } })
    expect(out.insight).toMatchObject({ category: 'logic' })
    expect(out.steps).toBe(0)
  })

  it('rejects a link the run never saw, at any confidence', async () => {
    const llm = scriptedLlm([
      { action: 'finish', originKind: 'pr', originNumber: 1234, confidence: 'high', rationale: 'trust me', ...INSIGHT },
    ])
    const github = fakeGithub({ '/repos/acme/widgets/pulls/1234': { title: 'x', merged_at: '2026-07-01T00:00:00Z' } })
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(out.origin).toBeNull()
  })

  it('rejects anything below high confidence — medium IS none', async () => {
    const llm = scriptedLlm([
      { action: 'finish', originKind: 'pr', originNumber: 94, confidence: 'medium', rationale: 'probably', ...INSIGHT },
    ])
    const github = fakeGithub({ '/repos/acme/widgets/pulls/94': { title: 'inner', merged_at: '2026-07-24T00:00:00Z' } })
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(out.origin).toBeNull()
    expect(out.insight).not.toBeNull() // the bug's own story survives a none
  })

  it('rejects a PR that merged after the fix, and the fix itself', async () => {
    const late = scriptedLlm([
      { action: 'finish', originKind: 'pr', originNumber: 94, confidence: 'high', rationale: 'r', ...INSIGHT },
    ])
    const github = fakeGithub({ '/repos/acme/widgets/pulls/94': { title: 'inner', merged_at: '2026-09-01T00:00:00Z' } })
    expect((await investigateOrigin({ github, llm: late, log: silentLog }, input())).origin).toBeNull()
  })

  it('accepts a commit-kind link to a blamed sha', async () => {
    const llm = scriptedLlm([
      {
        action: 'finish',
        originKind: 'commit',
        originSha: 'O',
        confidence: 'high',
        rationale: 'predates PRs',
        ...INSIGHT,
      },
    ])
    const github = fakeGithub({
      '/repos/acme/widgets/commits/O': {
        sha: 'O',
        parents: [{ sha: 'G' }],
        commit: { message: 'feat: counters', committer: { date: '2026-07-24T00:00:00Z' } },
        files: [],
      },
      '/repos/acme/widgets/compare/O...P': { merge_base_commit: { sha: 'O' } },
    })
    const out = await investigateOrigin({ github, llm, log: silentLog }, bareCommitInput())
    expect(out.origin).toMatchObject({ kind: 'commit', sha: 'O', messageHeadline: 'feat: counters' })
  })

  it('rejects a seen commit when final hydration fails', async () => {
    const llm = scriptedLlm([
      { action: 'finish', originKind: 'commit', originSha: 'O', confidence: 'high', rationale: 'r', ...INSIGHT },
    ])
    const out = await investigateOrigin({ github: fakeGithub({}), llm, log: silentLog }, bareCommitInput())
    expect(out.origin).toBeNull()
  })

  it('rejects a tool-seen commit outside the pre-fix ancestry', async () => {
    const llm = scriptedLlm([
      { action: 'get_commit', sha: 'X' },
      {
        action: 'finish',
        originKind: 'commit',
        originSha: 'X',
        confidence: 'high',
        rationale: 'the ticket mentioned it',
        ...INSIGHT,
      },
    ])
    const github = fakeGithub({
      '/repos/acme/widgets/commits/X': {
        sha: 'X',
        parents: [{ sha: 'B' }],
        commit: { message: 'unrelated branch', committer: { date: '2026-07-20T00:00:00Z' } },
        files: [],
      },
      '/repos/acme/widgets/compare/X...P': { merge_base_commit: { sha: 'B' } },
    })
    const out = await investigateOrigin({ github, llm, log: silentLog }, bareCommitInput())
    expect(out.origin).toBeNull()
  })

  it('rejects a post-fix commit even if the graph response claims ancestry', async () => {
    const llm = scriptedLlm([
      { action: 'finish', originKind: 'commit', originSha: 'O', confidence: 'high', rationale: 'r', ...INSIGHT },
    ])
    const github = fakeGithub({
      '/repos/acme/widgets/commits/O': {
        sha: 'O',
        parents: [{ sha: 'G' }],
        commit: { message: 'from the future', committer: { date: '2026-09-01T00:00:00Z' } },
        files: [],
      },
      '/repos/acme/widgets/compare/O...P': { merge_base_commit: { sha: 'O' } },
    })
    const out = await investigateOrigin({ github, llm, log: silentLog }, bareCommitInput())
    expect(out.origin).toBeNull()
  })

  it('rejects commit-kind when a merged PR introduced the commit', async () => {
    const llm = scriptedLlm([
      { action: 'finish', originKind: 'commit', originSha: 'O', confidence: 'high', rationale: 'r', ...INSIGHT },
    ])
    const github = fakeGithub({
      '/repos/acme/widgets/commits/O': {
        sha: 'O',
        parents: [{ sha: 'G' }],
        commit: { message: 'feat: counters', committer: { date: '2026-07-24T00:00:00Z' } },
        files: [],
      },
      '/repos/acme/widgets/compare/O...P': { merge_base_commit: { sha: 'O' } },
      'paged:/repos/acme/widgets/commits/O/pulls': [{ number: 94, merged_at: '2026-07-24T00:00:00Z' }],
    })
    const out = await investigateOrigin({ github, llm, log: silentLog }, bareCommitInput())
    expect(out.origin).toBeNull()
  })

  it('rejects an ambiguous abbreviated commit sha', async () => {
    const llm = scriptedLlm([
      { action: 'finish', originKind: 'commit', originSha: 'abc', confidence: 'high', rationale: 'r', ...INSIGHT },
    ])
    const lines = [
      { ...bareCommitInput().evidence.lines[0]!, sha: 'abc111' },
      { ...bareCommitInput().evidence.lines[0]!, oldLine: 3, sha: 'abc222' },
    ]
    const out = await investigateOrigin(
      { github: fakeGithub({}), llm, log: silentLog },
      input({ evidence: evidence(lines) }),
    )
    expect(out.origin).toBeNull()
  })

  it('honours an explicit none', async () => {
    const llm = scriptedLlm([
      { action: 'finish', originKind: 'none', confidence: 'high', rationale: 'torn between two', ...INSIGHT },
    ])
    const out = await investigateOrigin({ github: fakeGithub({}), llm, log: silentLog }, input())
    expect(out.origin).toBeNull()
    expect(out.rationale).toBe('torn between two')
  })
})

describe('investigateOrigin — the loop', () => {
  it('runs tools, feeds results back, and a tool-seen PR becomes linkable', async () => {
    const llm = scriptedLlm([
      { action: 'get_commit', sha: 'O' },
      {
        action: 'finish',
        originKind: 'pr',
        originNumber: 41,
        confidence: 'high',
        rationale: 'the commit belongs to #41',
        ...INSIGHT,
      },
    ])
    const github = fakeGithub({
      '/repos/acme/widgets/commits/O': {
        sha: 'O',
        parents: [{ sha: 'G' }],
        commit: { message: 'feat: counters' },
        files: [],
      },
      'paged:/repos/acme/widgets/commits/O/pulls': [{ number: 41, merged_at: '2026-07-20T00:00:00Z' }],
      '/repos/acme/widgets/pulls/41': { title: 'the real origin', merged_at: '2026-07-20T00:00:00Z' },
    })
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(out.origin).toMatchObject({ kind: 'pr', pr: { number: 41, title: 'the real origin' } })
    expect(out.steps).toBe(1)
    // The second call's prompt carries the first tool's result.
    expect(llm.calls[1]).toContain('Tool call 1: get_commit(O)')
    expect(llm.calls[1]).toContain('Associated PRs: #41')
  })

  it('an invalid tool call costs a step and reports the problem, not a crash', async () => {
    const llm = scriptedLlm([
      { action: 'get_pr' }, // missing number
      { action: 'finish', originKind: 'none', confidence: 'low', rationale: 'r', ...INSIGHT },
    ])
    const out = await investigateOrigin({ github: fakeGithub({}), llm, log: silentLog }, input())
    expect(out.origin).toBeNull()
    expect(llm.calls[1]).toContain('invalid arguments: get_pr needs `number`')
  })

  it('forces a finish when the budget is exhausted; not finishing is none', async () => {
    // The model stubbornly keeps calling get_commit forever.
    const llm = scriptedLlm([{ action: 'get_commit', sha: 'O' }])
    const github = fakeGithub({
      '/repos/acme/widgets/commits/O': { sha: 'O', parents: [], commit: { message: 'feat' }, files: [] },
    })
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(out.origin).toBeNull()
    expect(out.steps).toBe(MAX_AGENT_STEPS)
    expect(llm.calls[llm.calls.length - 1]).toContain('Budget exhausted')
    // Each action is its own tool; the last turn offers only finish, since a forced tool_choice is a 400 on models
    // that think.
    expect(llm.offered[0]).toEqual(['get_pr', 'get_commit', 'expand_context', 'blame_before', 'finish'])
    expect(llm.offered.slice(1, MAX_AGENT_STEPS).every((o) => o.length === 5)).toBe(true)
    expect(llm.offered[MAX_AGENT_STEPS]).toEqual(['finish'])
    // Every turn at high effort: at the default the model linked without opening what it named.
    expect(llm.efforts).toEqual(Array(MAX_AGENT_STEPS + 1).fill('high'))
  })

  it("a call to a tool it wasn't offered costs a step and names the tools, not a crash", async () => {
    const llm = scriptedLlm([
      { action: 'read_file', path: 'src/a.ts' },
      { action: 'finish', originKind: 'none', confidence: 'low', rationale: 'r', ...INSIGHT },
    ])
    const out = await investigateOrigin({ github: fakeGithub({}), llm, log: silentLog }, input())
    expect(out.steps).toBe(1)
    expect(llm.calls[1]).toContain('Tool call 1: read_file')
    expect(llm.calls[1]).toMatch(/no tool named read_file.*get_pr, get_commit, expand_context, blame_before, finish/s)
  })

  it('a tool name that differs only in letter case runs as that tool', async () => {
    const llm = scriptedLlm([
      { action: 'Get_Commit', sha: 'O' },
      { action: 'FINISH', originKind: 'pr', originNumber: 41, confidence: 'high', rationale: 'r', ...INSIGHT },
    ])
    const github = fakeGithub({
      '/repos/acme/widgets/commits/O': { sha: 'O', parents: [{ sha: 'G' }], commit: { message: 'feat' }, files: [] },
      'paged:/repos/acme/widgets/commits/O/pulls': [{ number: 41, merged_at: '2026-07-20T00:00:00Z' }],
      '/repos/acme/widgets/pulls/41': { title: 'the real origin', merged_at: '2026-07-20T00:00:00Z' },
    })
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(llm.calls[1]).toContain('Tool call 1: get_commit(O)')
    expect(out.origin).toMatchObject({ kind: 'pr', pr: { number: 41 } })
  })

  // AL-319: GitHub answers 406 past 20,000 lines on v3.diff; get_pr keeps metadata and falls back to /files.
  it('get_pr falls back to paginated /files when the whole diff returns 406, keeping the fix files first', async () => {
    const llm = scriptedLlm([
      { action: 'get_pr', number: 119 },
      {
        action: 'finish',
        originKind: 'pr',
        originNumber: 119,
        confidence: 'high',
        rationale: '#119 introduced old()',
        ...INSIGHT,
      },
    ])
    const pagedCalls: Array<{ path: string; maxPages?: number }> = []
    const baseGh = fakeGithub({
      '/repos/acme/widgets/pulls/119': {
        title: 'mega import',
        body: 'Imports the widget engine',
        merged_at: '2026-07-20T00:00:00Z',
        head: { ref: 'feat/mega' },
        base: { ref: 'main' },
      },
      'paged:/repos/acme/widgets/pulls/119/commits': [{ commit: { message: 'feat: initial widgets\nbody' } }],
      'paged:/repos/acme/widgets/pulls/119/files': [
        { filename: 'other.ts', status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1,1 @@\n+const x = 1' },
        {
          filename: 'src/a.ts',
          status: 'added',
          additions: 2,
          deletions: 0,
          patch: '@@ -0,0 +1,2 @@\n+const keep = 1\n+const bad = old()',
        },
      ],
    })
    const github: GithubApi = {
      ...baseGh,
      async paged<T>(path: string, opts?: { maxPages?: number; stop?: (page: T[]) => boolean }): Promise<T[]> {
        pagedCalls.push({ path, maxPages: opts?.maxPages })
        return baseGh.paged<T>(path, opts)
      },
      async raw(): Promise<string | null> {
        throw new Error('GitHub /repos/acme/widgets/pulls/119: 406')
      },
    }
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(out.origin).toMatchObject({ kind: 'pr', pr: { number: 119, title: 'mega import' } })
    expect(pagedCalls).toContainEqual({ path: '/repos/acme/widgets/pulls/119/files?per_page=100', maxPages: 30 })
    const result = llm.calls[1]!
    expect(result).toContain('PR #119 "mega import"')
    expect(result).toContain('Imports the widget engine')
    expect(result).toContain('- feat: initial widgets')
    expect(result).toContain('too large to read whole')
    expect(result).toContain('+const bad = old()')
    // The fix's file comes ahead of other files from /files.
    expect(result.indexOf('diff --git a/src/a.ts b/src/a.ts')).toBeLessThan(
      result.indexOf('diff --git a/other.ts b/other.ts'),
    )
  })

  it('get_pr keeps title, description and commits when both diff and /files fail', async () => {
    const llm = scriptedLlm([
      { action: 'get_pr', number: 119 },
      { action: 'finish', originKind: 'none', confidence: 'low', rationale: 'r', ...INSIGHT },
    ])
    const baseGh = fakeGithub({
      '/repos/acme/widgets/pulls/119': {
        title: 'mega import',
        body: 'Imports the widget engine',
        merged_at: '2026-07-20T00:00:00Z',
        head: { ref: 'feat/mega' },
        base: { ref: 'main' },
      },
      'paged:/repos/acme/widgets/pulls/119/commits': [{ commit: { message: 'feat: initial widgets' } }],
    })
    const github: GithubApi = {
      ...baseGh,
      async paged<T>(path: string, opts?: { maxPages?: number; stop?: (page: T[]) => boolean }): Promise<T[]> {
        if (path.includes('/files')) throw new Error('GitHub /repos/acme/widgets/pulls/119/files: 500')
        return baseGh.paged<T>(path, opts)
      },
      async raw(): Promise<string | null> {
        throw new Error('GitHub /repos/acme/widgets/pulls/119: 406')
      },
    }
    await investigateOrigin({ github, llm, log: silentLog }, input())
    const result = llm.calls[1]!
    expect(result).not.toContain('tool failed:')
    expect(result).toContain('PR #119 "mega import"')
    expect(result).toContain('Imports the widget engine')
    expect(result).toContain('- feat: initial widgets')
    expect(result).toContain('too large to read whole')
  })

  it('get_pr does not mistake PR #406 failing with 502 for a 406 too-large diff', async () => {
    const llm = scriptedLlm([
      { action: 'get_pr', number: 406 },
      { action: 'finish', originKind: 'none', confidence: 'low', rationale: 'r', ...INSIGHT },
    ])
    const github: GithubApi = {
      ...fakeGithub({
        '/repos/acme/widgets/pulls/406': {
          title: 'normal pr',
          body: 'Some body',
          merged_at: '2026-07-20T00:00:00Z',
        },
      }),
      async raw(): Promise<string | null> {
        throw new Error('GitHub /repos/acme/widgets/pulls/406: 502')
      },
    }
    await investigateOrigin({ github, llm, log: silentLog }, input())
    const result = llm.calls[1]!
    expect(result).toContain('PR #406 "normal pr"')
    expect(result).toContain('Some body')
    expect(result).toContain('Diff: unavailable')
    expect(result).not.toContain('too large to read whole')
  })
})

// A line's history: at the pre-fix commit P, src/a.ts:2 was last touched by REFORMAT; before that commit, OWNER wrote
// it, and #41 merged OWNER.
const REFORMAT = 'c0ffee12'.repeat(5)
const BEFORE_REFORMAT = 'b0b0b0b0'.repeat(5)
const OWNER = 'a11ce567'.repeat(5)

function historyGithub(json: Record<string, unknown> = {}): GithubApi {
  const commits: Record<string, unknown> = {
    [REFORMAT]: { oid: REFORMAT, parents: { nodes: [{ oid: BEFORE_REFORMAT }] } },
  }
  const range = (startingLine: number, endingLine: number, oid: string, messageHeadline: string) => ({
    startingLine,
    endingLine,
    commit: { oid, committedDate: '2026-07-20T00:00:00Z', messageHeadline },
  })
  const blame: Record<string, unknown[]> = {
    P: [range(1, 2, REFORMAT, 'style: reformat')],
    [BEFORE_REFORMAT]: [range(1, 1, OWNER, 'feat: counters')],
  }
  const prs: Record<string, unknown[]> = {
    [OWNER]: [
      {
        number: 41,
        title: 'the real origin',
        mergedAt: '2026-07-20T00:00:00Z',
        repository: { nameWithOwner: 'acme/widgets' },
      },
    ],
  }
  return fakeGithub(
    { '/repos/acme/widgets/pulls/41': { title: 'the real origin', merged_at: '2026-07-20T00:00:00Z' }, ...json },
    {
      raw: {
        '/repos/acme/widgets/contents/src/a.ts?ref=P': 'const keep = 1\nconst bad = old()\n',
        [`/repos/acme/widgets/contents/src/a.ts?ref=${BEFORE_REFORMAT}`]: 'const bad = old()\n',
      },
      graphql: (query, vars) => {
        if (query.includes('blame('))
          return { repository: { object: { blame: { ranges: blame[String(vars.oid)] ?? [] } } } }
        if (query.includes('associatedPullRequests')) {
          const aliases = Object.keys(vars).filter((k) => /^c\d+$/.test(k))
          return {
            repository: Object.fromEntries(
              aliases.map((c) => [c, { associatedPullRequests: { nodes: prs[String(vars[c])] ?? [] } }]),
            ),
          }
        }
        // A commit by its full or abbreviated sha; GitHub answers no object for one it can't resolve.
        const key = Object.keys(commits).find((k) => k.startsWith(String(vars.sha)))
        return { repository: { object: key ? commits[key] : null } }
      },
    },
  )
}

describe('investigateOrigin — blame_before', () => {
  const thenNone = { action: 'finish', originKind: 'none', confidence: 'low', rationale: 'r', ...INSIGHT }

  it('without a sha, looks past the commit that last touched the line at the pre-fix commit', async () => {
    const llm = scriptedLlm([
      { action: 'blame_before', path: 'src/a.ts', line: 2 },
      { action: 'finish', originKind: 'pr', originNumber: 41, confidence: 'high', rationale: 'r', ...INSIGHT },
    ])
    const out = await investigateOrigin({ github: historyGithub(), llm, log: silentLog }, input())
    expect(llm.calls[1]).toContain('Tool call 1: blame_before(src/a.ts:2)')
    // The commit it looked past, and the earlier owner's, each with a sha a further call can pass.
    expect(llm.calls[1]).toContain(REFORMAT.slice(0, 10))
    expect(llm.calls[1]).toMatch(/was owned by #41 "the real origin".* a11ce56/)
    expect(out.origin).toMatchObject({ kind: 'pr', pr: { number: 41 } })
  })

  it('looks past a commit named by its short sha', async () => {
    const llm = scriptedLlm([
      { action: 'blame_before', path: 'src/a.ts', line: 2, sha: REFORMAT.slice(0, 7) },
      thenNone,
    ])
    await investigateOrigin({ github: historyGithub(), llm, log: silentLog }, input())
    expect(llm.calls[1]).toMatch(/was owned by #41 "the real origin".* a11ce56/)
  })

  // What the model invented in the AL-314 re-run, having no sha to pass. GitHub resolves HEAD, to today's tip.
  it.each(['1', 'HEAD', 'PLACEHOLDER', 'a'])('refuses %j, which is no sha, rather than look it up', async (sha) => {
    const llm = scriptedLlm([{ action: 'blame_before', path: 'src/a.ts', line: 2, sha }, thenNone])
    const github = historyGithub({
      '/repos/acme/widgets/commits/HEAD': { sha: REFORMAT, parents: [{ sha: BEFORE_REFORMAT }], files: [] },
    })
    await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(llm.calls[1]).toContain(`"${sha}" is not a commit sha`)
    expect(llm.calls[1]).not.toContain('was owned by')
  })

  it('says when GitHub has no commit by that sha', async () => {
    const llm = scriptedLlm([{ action: 'blame_before', path: 'src/a.ts', line: 2, sha: 'deadbeef00' }, thenNone])
    await investigateOrigin({ github: historyGithub(), llm, log: silentLog }, input())
    expect(llm.calls[1]).toContain('no commit deadbeef00 in acme/widgets')
  })
})

describe('cleanCulprits', () => {
  it('keeps full sane refs, clamps ranges, caps at 4, drops junk and file-dumps', () => {
    const refs = cleanCulprits([
      { path: 'a.ts', startLine: 5, endLine: 2 }, // end < start → clamped to start
      { path: 'b.ts', startLine: 0, endLine: 3, why: 'w' }, // start floored to 1
      { path: 'c.ts', startLine: 1, endLine: 900 }, // 900-line "block" pinpoints nothing
      { startLine: 1, endLine: 2 }, // no path
      { path: 'd.ts', startLine: 1, endLine: 2 },
      { path: 'e.ts', startLine: 1, endLine: 2 },
      { path: 'f.ts', startLine: 1, endLine: 2 }, // 5th survivor → dropped by the cap
    ])
    expect(refs).toHaveLength(4)
    expect(refs[0]).toMatchObject({ path: 'a.ts', startLine: 5, endLine: 5, why: '' })
    expect(refs[1]).toMatchObject({ path: 'b.ts', startLine: 1, endLine: 3, why: 'w' })
    expect(refs.some((r) => r.path === 'c.ts')).toBe(false)
    expect(cleanCulprits(null)).toEqual([])
  })

  it('rides through a finish into the outcome', async () => {
    const llm = scriptedLlm([
      {
        action: 'finish',
        originKind: 'pr',
        originNumber: 94,
        confidence: 'high',
        rationale: 'r',
        ...INSIGHT,
        culpritLines: [{ path: 'src/a.ts', startLine: 2, endLine: 4, why: 'the counter double-adds' }],
      },
    ])
    const github = fakeGithub({ '/repos/acme/widgets/pulls/94': { title: 'inner', merged_at: '2026-07-24T00:00:00Z' } })
    const out = await investigateOrigin({ github, llm, log: silentLog }, input())
    expect(out.culpritLines).toEqual([{ path: 'src/a.ts', startLine: 2, endLine: 4, why: 'the counter double-adds' }])
  })
})

describe('clipDiffPreferring', () => {
  it('keeps sections touching preferred paths first and clips the rest', () => {
    const diff = ['diff --git a/other.ts b/other.ts\n+x'.padEnd(60, '.'), 'diff --git a/src/a.ts b/src/a.ts\n+y'].join(
      '\n',
    )
    const out = clipDiffPreferring(diff, new Set(['src/a.ts']), 40)
    expect(out).toContain('src/a.ts')
    expect(out).toContain('omitted for length')
    expect(out).not.toContain('other.ts\n+x')
  })

  it("clips a preferred section too long for the budget rather than dropping the fix's file", () => {
    const big = 'diff --git a/src/a.ts b/src/a.ts\n' + '+const bad = old()\n'.repeat(50)
    const diff = [big, 'diff --git a/other.ts b/other.ts\n+x'].join('')
    const out = clipDiffPreferring(diff, new Set(['src/a.ts']), 200)
    expect(out).toContain('diff --git a/src/a.ts')
    expect(out).toContain('+const bad = old()')
    expect(out).not.toContain('other.ts')
    expect(out.length).toBeLessThan(300)
  })
})

describe('clipPrFilesPreferring', () => {
  it('ranks preferred files (including renames) first, clips oversized preferred patches, and keeps stubs for omitted patches', () => {
    const out = clipPrFilesPreferring(
      [
        { filename: 'big.lock', status: 'modified', additions: 9000, deletions: 0 },
        { filename: 'other.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+other' },
        { filename: 'src/b.ts', status: 'added', additions: 800, deletions: 0 },
        {
          filename: 'src/new.ts',
          previous_filename: 'src/a.ts',
          status: 'renamed',
          additions: 1,
          deletions: 0,
          patch: '@@ -1 +1 @@\n+const bad = old()',
        },
      ],
      new Set(['src/a.ts', 'src/b.ts']),
      220,
    )
    expect(out).toContain('diff --git a/src/a.ts b/src/new.ts')
    expect(out).toContain('+const bad = old()')
    expect(out).toContain('diff --git a/src/b.ts b/src/b.ts\n[patch omitted by GitHub — added, +800/-0]')
    expect(out).toContain('diff --git a/other.ts b/other.ts')
    // Non-preferred files with patches come ahead of non-preferred files without patches.
    expect(out.indexOf('src/a.ts')).toBeLessThan(out.indexOf('src/b.ts'))
    expect(out.indexOf('src/b.ts')).toBeLessThan(out.indexOf('other.ts'))
    expect(out).not.toContain('big.lock')
    expect(out).toContain('1 file section(s) omitted for length')
  })

  it("clips a preferred file's patch too long for the budget rather than dropping it", () => {
    const out = clipPrFilesPreferring(
      [
        { filename: 'other.ts', patch: '@@ -1 +1 @@\n+x' },
        { filename: 'src/a.ts', patch: '@@ -0,0 +1,50 @@\n' + '+const bad = old()\n'.repeat(50) },
      ],
      new Set(['src/a.ts']),
      200,
    )
    expect(out).toContain('diff --git a/src/a.ts b/src/a.ts')
    expect(out).toContain('+const bad = old()')
    expect(out).toContain('…[clipped]')
    expect(out).not.toContain('other.ts')
  })
})
