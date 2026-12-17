/**
 * Blame evidence (docs/internal/metrics.md §6): enterprise's defect-blame.test.ts,
 * ported. Landed-diff parsing, the commit→PR rule (stacked PRs), target
 * aggregation and the concentration gate, the authorship (refactor-mask)
 * check, and buildBlameEvidence end to end over a faked GithubApi, the
 * unmask walk past a format commit included. The faked PR read is GraphQL's
 * `mergeCommit` here, where enterprise's was REST's `merge_commit_sha`.
 */
import { describe, expect, it } from 'vitest'
import type { GithubApi } from './github-api'
import {
  aggregateTargets,
  blameableRows,
  buildBlameEvidence,
  concentrationGate,
  isAuthoredByPatch,
  isNoisePath,
  locateLine,
  parseCommitFiles,
  pickAssociatedPr,
  renderAnnotatedDiff,
  resolveLandedRange,
  type BlamedLine,
  type FixCoord,
  type Logger,
} from './defect-blame'

const silentLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

const FIX: FixCoord = { repoOwner: 'acme', repoName: 'widgets', number: 99, mergedAt: '2026-08-01T00:00:00Z' }

function blamed(over: Partial<BlamedLine>): BlamedLine {
  return {
    path: 'src/a.ts',
    oldLine: 1,
    text: 'const x = 1',
    kind: 'removed',
    sha: 'aaa',
    committedDate: '2026-07-01T00:00:00Z',
    messageHeadline: 'feat',
    pr: null,
    ...over,
  }
}

const PR94 = { repoOwner: 'acme', repoName: 'widgets', number: 94, title: 'inner', mergedAt: '2026-07-24T00:00:00Z' }

describe('parseCommitFiles', () => {
  const PATCH = [
    '@@ -10,4 +10,3 @@',
    ' const keep = 1',
    '-const bad = old()',
    '+const good = fixed()',
    ' const tail = 2',
  ].join('\n')

  it('tracks old-side line numbers through removed/context/added rows', () => {
    const { parsed } = parseCommitFiles([{ filename: 'src/a.ts', patch: PATCH }])
    expect(parsed).toHaveLength(1)
    const rows = parsed[0]!.hunks[0]!.rows
    expect(rows).toEqual([
      { marker: ' ', oldLine: 10, text: 'const keep = 1' },
      { marker: '-', oldLine: 11, text: 'const bad = old()' },
      { marker: '+', oldLine: null, text: 'const good = fixed()' },
      { marker: ' ', oldLine: 12, text: 'const tail = 2' },
    ])
  })

  it('keeps the pre-fix path on renames and skips noise/patchless files', () => {
    const { parsed, skipped } = parseCommitFiles([
      { filename: 'src/new.ts', previous_filename: 'src/old.ts', patch: PATCH },
      { filename: 'pnpm-lock.yaml', patch: PATCH },
      { filename: 'src/huge.ts' }, // patch omitted by GitHub: too large
    ])
    expect(parsed.map((f) => f.oldPath)).toEqual(['src/old.ts'])
    expect(skipped.sort()).toEqual(['pnpm-lock.yaml', 'src/huge.ts'])
  })

  it('blameableRows keeps meaningful pre-fix rows only, none for new files', () => {
    const { parsed } = parseCommitFiles([
      { filename: 'src/a.ts', patch: ['@@ -1,3 +1,2 @@', ' const a = 1', '-}', '-const b = 2'].join('\n') },
    ])
    const rows = blameableRows(parsed[0]!, false)
    // '}' is not meaningful; context + the real removed line are.
    expect(rows).toEqual([
      { oldLine: 1, text: 'const a = 1', kind: 'context' },
      { oldLine: 3, text: 'const b = 2', kind: 'removed' },
    ])
    expect(blameableRows(parsed[0]!, true)).toEqual([])
  })

  it('isNoisePath flags lockfiles, generated trees and minified artifacts', () => {
    expect(isNoisePath('pnpm-lock.yaml')).toBe(true)
    expect(isNoisePath('web/dist/app.js')).toBe(true)
    expect(isNoisePath('lib/jquery.min.js')).toBe(true)
    expect(isNoisePath('src/app.ts')).toBe(false)
  })

  it('isNoisePath flags cross-ecosystem generated code (protobuf, dart, c#, go, relay)', () => {
    expect(isNoisePath('api/service.pb.go')).toBe(true)
    expect(isNoisePath('api/service_grpc.pb.go')).toBe(true) // matches .pb.go
    expect(isNoisePath('gen/messages_pb2.py')).toBe(true)
    expect(isNoisePath('gen/messages_pb2_grpc.py')).toBe(true)
    expect(isNoisePath('lib/model.g.dart')).toBe(true)
    expect(isNoisePath('lib/model.freezed.dart')).toBe(true)
    expect(isNoisePath('Forms/MainForm.designer.cs')).toBe(true)
    expect(isNoisePath('pkg/apis/zz_generated.deepcopy.go')).toBe(true)
    expect(isNoisePath('internal/store/queries.gen.go')).toBe(true)
    expect(isNoisePath('src/api/schema.generated.ts')).toBe(true)
    expect(isNoisePath('src/__generated__/Query.ts')).toBe(true)
    // Not generated: ordinary source that merely contains similar tokens.
    expect(isNoisePath('src/generator.ts')).toBe(false)
    expect(isNoisePath('src/gen/handwritten.go')).toBe(false)
    expect(isNoisePath('src/protobuf-utils.ts')).toBe(false)
  })
})

describe('pickAssociatedPr (the stacked-PR rule)', () => {
  const NODE94 = {
    number: 94,
    title: 'inner',
    mergedAt: '2026-07-24T00:00:00Z',
    repository: { nameWithOwner: 'acme/widgets' },
  }
  const NODE66 = {
    number: 66,
    title: 'outer',
    mergedAt: '2026-07-26T00:00:00Z',
    repository: { nameWithOwner: 'acme/widgets' },
  }

  it('prefers the EARLIEST-merged associated PR — the innermost of a stack', () => {
    expect(pickAssociatedPr([NODE66, NODE94], FIX)).toMatchObject({ number: 94 })
  })

  it('drops unmerged, cross-repo, post-fix and the fix itself', () => {
    expect(pickAssociatedPr([{ ...NODE94, mergedAt: null }], FIX)).toBeNull()
    expect(pickAssociatedPr([{ ...NODE94, repository: { nameWithOwner: 'other/repo' } }], FIX)).toBeNull()
    expect(pickAssociatedPr([{ ...NODE94, mergedAt: '2026-09-01T00:00:00Z' }], FIX)).toBeNull()
    expect(pickAssociatedPr([{ ...NODE94, number: FIX.number }], FIX)).toBeNull()
  })
})

describe('aggregateTargets + concentrationGate', () => {
  it('groups by PR (or bare commit), counts removed vs context, sorts by votes', () => {
    const lines: BlamedLine[] = [
      blamed({ oldLine: 1, pr: PR94 }),
      blamed({ oldLine: 2, pr: PR94 }),
      blamed({ oldLine: 3, pr: PR94, kind: 'context' }),
      blamed({ oldLine: 4, sha: 'ccc', pr: null }),
    ]
    const targets = aggregateTargets(lines)
    expect(targets).toHaveLength(2)
    expect(targets[0]).toMatchObject({ kind: 'pr', removedLines: 2, contextLines: 1 })
    expect(targets[1]).toMatchObject({ kind: 'commit', sha: 'ccc', removedLines: 1 })
  })

  it('viaRefactor lines never vote', () => {
    const targets = aggregateTargets([blamed({ pr: PR94, viaRefactor: true })])
    expect(targets).toHaveLength(0)
  })

  it('gate fires on concentration (share + min lines), for commits too', () => {
    const mk = (removed: number): ReturnType<typeof aggregateTargets> =>
      aggregateTargets(Array.from({ length: removed }, (_, i) => blamed({ oldLine: i + 1, sha: 'ccc' })))
    expect(concentrationGate(mk(3), 3)).toMatchObject({ kind: 'commit', sha: 'ccc' })
    expect(concentrationGate(mk(2), 2)).toBeNull() // below min lines
    // 3 lines but only half the removed total → below the share bar.
    expect(concentrationGate(mk(3), 6)).toBeNull()
    expect(concentrationGate([], 0)).toBeNull()
  })
})

describe('isAuthoredByPatch + locateLine (refactor masking)', () => {
  it('a genuine addition is authored; a move/reformat (removed twin) is not', () => {
    expect(isAuthoredByPatch('@@ -1 +1 @@\n+const x = compute()', 'const x = compute()')).toBe(true)
    expect(
      isAuthoredByPatch('@@ -1,2 +1,2 @@\n-const x  =  compute()\n+const x = compute()', 'const x = compute()'),
    ).toBe(false)
    // Unverifiable (no patch) → blame stands.
    expect(isAuthoredByPatch(null, 'const x = compute()')).toBe(true)
  })

  it('locateLine finds a unique normalized match, refuses ambiguity', () => {
    expect(locateLine('a\n  const x  = 1\nb', 'const x = 1')).toBe(2)
    expect(locateLine('const x = 1\nconst x = 1', 'const x = 1')).toBeNull()
    expect(locateLine('nothing', 'const x = 1')).toBeNull()
  })
})

describe('renderAnnotatedDiff', () => {
  it('annotates pre-fix lines with their PR/commit and renders removed hunks first', () => {
    const { parsed } = parseCommitFiles([
      {
        filename: 'src/ctx.ts',
        patch: ['@@ -1,2 +1,3 @@', ' const a = 1', '+const added = 2', ' const b = 3'].join('\n'),
      },
      { filename: 'src/a.ts', patch: ['@@ -5,2 +5,1 @@', ' const keep = 1', '-const bad = old()'].join('\n') },
    ])
    const evidence = {
      mergeSha: 'M',
      preFixSha: 'P',
      files: parsed,
      lines: [
        blamed({ path: 'src/a.ts', oldLine: 6, text: 'const bad = old()', pr: PR94 }),
        blamed({
          path: 'src/ctx.ts',
          oldLine: 1,
          text: 'const a = 1',
          kind: 'context',
          sha: 'ccc',
          messageHeadline: 'initial import',
          pr: null,
        }),
      ],
      targets: [],
      removedTotal: 1,
      skipped: [],
      unblamedPaths: [],
    }
    const out = renderAnnotatedDiff(evidence, 5000)
    expect(out).toContain('[#94 "inner" 2026-07-24]')
    expect(out).toContain('[commit ccc "initial import" 2026-07-01 — no PR]')
    // The removed-line hunk (src/a.ts) renders before the context-only one.
    expect(out.indexOf('src/a.ts')).toBeLessThan(out.indexOf('src/ctx.ts'))
  })
})

// ---------------------------------------------------------------------------
// buildBlameEvidence end-to-end over a faked GithubApi
// ---------------------------------------------------------------------------

interface FakeRoutes {
  json: Record<string, unknown>
  /** GraphQL's PR read, by number: its merge commit and how many commits it had. */
  pulls?: Record<number, { mergeCommit: string | null; commits?: number }>
  paged?: Record<string, unknown[]>
  raw?: Record<string, string>
  /** key: `${oid}:${path}`. A range's commit may carry `associatedPullRequests`: the PR lookup answers from them. */
  blame?: Record<string, unknown>
}

interface FakeRange {
  commit: { oid: string; associatedPullRequests?: unknown }
}

/** GitHub's GraphQL as the blame reads it: the PR read, a blame with no PRs, and a PR lookup by commit. */
function fakeGithub(r: FakeRoutes): GithubApi & { asked: { blames: string[]; prsFor: string[][] } } {
  const asked = { blames: [] as string[], prsFor: [] as string[][] }
  const prsOf = (oid: string): unknown =>
    Object.values(r.blame ?? {})
      .flatMap((ranges) => ranges as FakeRange[])
      .find((g) => g.commit.oid === oid)?.commit.associatedPullRequests ?? { nodes: [] }
  return {
    asked,
    async json<T>(path: string): Promise<T | null> {
      return (r.json[path] as T) ?? null
    },
    async paged<T>(path: string): Promise<T[]> {
      return (r.paged?.[path] as T[]) ?? []
    },
    async raw(path: string): Promise<string | null> {
      const hit = Object.entries(r.raw ?? {}).find(([k]) => path.startsWith(k))
      return hit ? hit[1] : null
    },
    async graphql<T>(query: string, vars: Record<string, unknown>): Promise<T> {
      if (typeof vars.number === 'number') {
        const pr = r.pulls?.[vars.number]
        return {
          repository: {
            pullRequest: pr
              ? {
                  mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
                  commits: { totalCount: pr.commits ?? 1 },
                }
              : null,
          },
        } as T
      }
      if (typeof vars.path === 'string') {
        // GitHub can't answer a blame that asks for every range's PRs on a large file (AL-317): ask for none.
        expect(query).not.toContain('associatedPullRequests')
        asked.blames.push(`${vars.oid}:${vars.path}`)
        const ranges = (r.blame?.[`${vars.oid}:${vars.path}`] ?? []) as FakeRange[]
        const bare = ranges.map((g) => {
          const { associatedPullRequests: _, ...commit } = g.commit
          return { ...g, commit }
        })
        return { repository: { object: { blame: { ranges: bare } } } } as T
      }
      // The PR lookup: one aliased field per commit, `c0`, `c1`, ….
      const oids = Object.keys(vars)
        .filter((k) => /^c\d+$/.test(k))
        .map((k) => [k, vars[k] as string] as const)
      asked.prsFor.push(oids.map(([, oid]) => oid))
      return {
        repository: Object.fromEntries(oids.map(([k, oid]) => [k, { associatedPullRequests: prsOf(oid) }])),
      } as T
    },
  }
}

const FIX_PATCH = [
  '@@ -1,4 +1,2 @@',
  ' const keep = 1',
  '-const bad1 = old()',
  '-const bad2 = old()',
  '-const bad3 = old()',
  '+const good = fixed()',
].join('\n')

describe('resolveLandedRange', () => {
  it('uses the first parent and full merge-commit patch for a merge commit', async () => {
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'M', commits: 2 } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }, { sha: 'H' }],
          files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
        },
      },
    })

    await expect(resolveLandedRange({ github, log: silentLog }, FIX)).resolves.toEqual({
      preFixSha: 'P',
      postFixSha: 'M',
      files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
    })
  })

  it('uses the sole parent and commit patch for a squash or one-commit rebase', async () => {
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'S', commits: 3 } },
      json: {
        '/repos/acme/widgets/commits/S': {
          sha: 'S',
          parents: [{ sha: 'P' }],
          files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
        },
      },
    })

    await expect(resolveLandedRange({ github, log: silentLog }, FIX)).resolves.toEqual({
      preFixSha: 'P',
      postFixSha: 'S',
      files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
    })
  })

  it('walks every landed commit of a multi-commit rebase and returns its aggregate diff', async () => {
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'E2', commits: 2 } },
      json: {
        '/repos/acme/widgets/commits/E2': {
          sha: 'E2',
          parents: [{ sha: 'D2' }],
          files: [{ filename: 'src/last.ts', patch: '@@ -1 +1 @@\n-old\n+new' }],
        },
        '/repos/acme/widgets/commits/D2': { sha: 'D2', parents: [{ sha: 'P' }], files: [] },
        '/repos/acme/widgets/compare/P...E2?per_page=100': {
          status: 'ahead',
          total_commits: 2,
          files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
        },
      },
      paged: {
        '/repos/acme/widgets/commits/D2/pulls?per_page=100': [{ number: 99 }],
        '/repos/acme/widgets/commits/P/pulls?per_page=100': [{ number: 94 }],
      },
    })

    await expect(resolveLandedRange({ github, log: silentLog }, FIX)).resolves.toEqual({
      preFixSha: 'P',
      postFixSha: 'E2',
      files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
    })
  })

  it('fails closed when a rebase boundary or aggregate comparison cannot be proven', async () => {
    const routes: FakeRoutes = {
      pulls: { 99: { mergeCommit: 'E2', commits: 1 } },
      json: {
        '/repos/acme/widgets/commits/E2': { sha: 'E2', parents: [{ sha: 'D2' }], files: [] },
      },
      paged: {
        '/repos/acme/widgets/commits/D2/pulls?per_page=100': [{ number: 99 }],
      },
    }
    const noBoundary = fakeGithub(routes)
    await expect(resolveLandedRange({ github: noBoundary, log: silentLog }, FIX)).resolves.toBeNull()

    routes.pulls![99] = { mergeCommit: 'E2', commits: 2 }
    routes.json['/repos/acme/widgets/commits/D2'] = { sha: 'D2', parents: [{ sha: 'P' }], files: [] }
    routes.json['/repos/acme/widgets/compare/P...E2?per_page=100'] = { status: 'ahead', total_commits: 1, files: [] }
    routes.paged!['/repos/acme/widgets/commits/P/pulls?per_page=100'] = []
    const badCompare = fakeGithub(routes)
    await expect(resolveLandedRange({ github: badCompare, log: silentLog }, FIX)).resolves.toBeNull()
  })
})

function assoc(nodes: unknown[]): unknown {
  return { nodes }
}

/**
 * A fix removing `a` lines from src/a.ts, all #42's (commit O), and `b` from src/b.ts, all #43's (commit Q), each
 * file's removals after one context line.
 */
function twoFiles(n: { a: number; b: number }): ReturnType<typeof fakeGithub> {
  const names = (file: string, count: number) => Array.from({ length: count }, (_, i) => `${file}${i + 1}`)
  const fixPatch = (file: string, count: number) =>
    [
      `@@ -1,${count + 1} +1,2 @@`,
      ' const keep = 1',
      ...names(file, count).map((x) => `-const ${x} = old()`),
      '+const good = fixed()',
    ].join('\n')
  const authored = (file: string, count: number) =>
    `@@ -1,0 +2,${count} @@\n` +
    names(file, count)
      .map((x) => `+const ${x} = old()`)
      .join('\n')
  const owner = (oid: string, number: number, count: number) => [
    {
      startingLine: 1,
      endingLine: count + 1,
      commit: {
        oid,
        committedDate: '2026-07-20T00:00:00Z',
        messageHeadline: oid,
        associatedPullRequests: assoc([
          { number, title: 'feat', mergedAt: '2026-07-20T00:00:00Z', repository: { nameWithOwner: 'acme/widgets' } },
        ]),
      },
    },
  ]
  return fakeGithub({
    pulls: { 99: { mergeCommit: 'M' } },
    json: {
      '/repos/acme/widgets/commits/M': {
        sha: 'M',
        parents: [{ sha: 'P' }],
        commit: { message: 'fix' },
        files: [
          { filename: 'src/a.ts', patch: fixPatch('a', n.a) },
          { filename: 'src/b.ts', patch: fixPatch('b', n.b) },
        ],
      },
      '/repos/acme/widgets/commits/O': {
        sha: 'O',
        parents: [{ sha: 'G' }],
        files: [{ filename: 'src/a.ts', patch: authored('a', n.a) }],
      },
      '/repos/acme/widgets/commits/Q': {
        sha: 'Q',
        parents: [{ sha: 'G' }],
        files: [{ filename: 'src/b.ts', patch: authored('b', n.b) }],
      },
    },
    blame: { 'P:src/a.ts': owner('O', 42, n.a), 'P:src/b.ts': owner('Q', 43, n.b) },
  })
}

/** GitHub fails to blame `path`, as it does the largest files (AL-317). */
function failBlameOf(github: GithubApi, path: string): void {
  const answered = github.graphql.bind(github)
  github.graphql = async <T>(q: string, vars: Record<string, unknown>): Promise<T> => {
    if (vars.path === path) throw new Error('GitHub GraphQL: 502')
    return answered<T>(q, vars)
  }
}

describe('buildBlameEvidence', () => {
  it('blames the landed diff at the pre-fix SHA and resolves the innermost PR', async () => {
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'M' } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }],
          commit: { message: 'fix' },
          files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
        },
        // Authorship check: O genuinely added the bad lines (no removed twins).
        '/repos/acme/widgets/commits/O': {
          sha: 'O',
          parents: [{ sha: 'G' }],
          commit: { message: 'feat: counters' },
          files: [
            {
              filename: 'src/a.ts',
              patch: '@@ -0,0 +1,4 @@\n+const keep = 1\n+const bad1 = old()\n+const bad2 = old()\n+const bad3 = old()',
            },
          ],
        },
      },
      blame: {
        'P:src/a.ts': [
          {
            startingLine: 1,
            endingLine: 4,
            commit: {
              oid: 'O',
              committedDate: '2026-07-24T00:00:00Z',
              messageHeadline: 'feat: counters',
              // The stacked pair: the commit is reachable from #94 AND #66.
              associatedPullRequests: assoc([
                {
                  number: 66,
                  title: 'outer',
                  mergedAt: '2026-07-26T00:00:00Z',
                  repository: { nameWithOwner: 'acme/widgets' },
                },
                {
                  number: 94,
                  title: 'inner',
                  mergedAt: '2026-07-24T00:00:00Z',
                  repository: { nameWithOwner: 'acme/widgets' },
                },
              ]),
            },
          },
        ],
      },
    })
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    expect(evidence.preFixSha).toBe('P')
    expect(evidence.removedTotal).toBe(3)
    expect(evidence.targets[0]).toMatchObject({ kind: 'pr', removedLines: 3 })
    expect(evidence.targets[0]!.pr).toMatchObject({ number: 94 }) // innermost, not #66
    expect(concentrationGate(evidence.targets, evidence.removedTotal)).not.toBeNull()
  })

  it('asks for the PRs of only the commits that own the lines the fix touched', async () => {
    // A large file: the fix's four lines sit in one range of many.
    const pr = (n: number) => ({
      number: n,
      title: `#${n}`,
      mergedAt: '2026-07-01T00:00:00Z',
      repository: { nameWithOwner: 'acme/widgets' },
    })
    const range = (oid: string, startingLine: number, endingLine: number, prs: unknown[]) => ({
      startingLine,
      endingLine,
      commit: { oid, committedDate: '2026-07-01T00:00:00Z', messageHeadline: oid, associatedPullRequests: assoc(prs) },
    })
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'M' } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }],
          commit: { message: 'fix' },
          files: [{ filename: 'src/a.ts', patch: FIX_PATCH.replace('@@ -1,4', '@@ -101,4') }],
        },
        '/repos/acme/widgets/commits/O': {
          sha: 'O',
          parents: [{ sha: 'G' }],
          files: [
            {
              filename: 'src/a.ts',
              patch: '@@ -0,0 +1,3 @@\n+const bad1 = old()\n+const bad2 = old()\n+const bad3 = old()',
            },
          ],
        },
      },
      blame: {
        'P:src/a.ts': [
          range('A', 1, 50, [pr(1)]),
          range('B', 51, 100, [pr(2)]),
          range('K', 101, 101, [pr(3)]),
          range('O', 102, 104, [pr(4)]),
          range('C', 105, 900, [pr(5)]),
        ],
      },
    })
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    expect(github.asked.blames).toEqual(['P:src/a.ts'])
    expect(github.asked.prsFor).toEqual([['K', 'O']])
    expect(evidence.targets[0]).toMatchObject({ kind: 'pr', removedLines: 3 })
    expect(evidence.targets[0]!.pr).toMatchObject({ number: 4 })
  })

  it('walks blame past a format commit to the true author (unmask)', async () => {
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'M' } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }],
          commit: { message: 'fix' },
          files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
        },
        // F reformatted the lines: every add has a removed twin → masked.
        '/repos/acme/widgets/commits/F': {
          sha: 'F',
          parents: [{ sha: 'G' }],
          commit: { message: 'chore: format' },
          files: [
            {
              filename: 'src/a.ts',
              patch:
                '@@ -1,4 +1,4 @@\n-const bad1  =  old()\n-const bad2  =  old()\n-const bad3  =  old()\n+const bad1 = old()\n+const bad2 = old()\n+const bad3 = old()',
            },
          ],
        },
        // O (before F) genuinely authored them.
        '/repos/acme/widgets/commits/O': {
          sha: 'O',
          parents: [],
          commit: { message: 'feat: counters' },
          files: [
            {
              filename: 'src/a.ts',
              patch: '@@ -0,0 +1,3 @@\n+const bad1 = old()\n+const bad2 = old()\n+const bad3 = old()',
            },
          ],
        },
      },
      raw: {
        // The file at F's parent G: the same lines, differently spaced.
        '/repos/acme/widgets/contents/src/a.ts?ref=G':
          'const keep = 1\nconst bad1  =  old()\nconst bad2  =  old()\nconst bad3  =  old()',
      },
      blame: {
        'P:src/a.ts': [
          {
            startingLine: 1,
            endingLine: 4,
            commit: {
              oid: 'F',
              committedDate: '2026-07-28T00:00:00Z',
              messageHeadline: 'chore: format',
              associatedPullRequests: assoc([]),
            },
          },
        ],
        'G:src/a.ts': [
          {
            startingLine: 1,
            endingLine: 4,
            commit: {
              oid: 'O',
              committedDate: '2026-07-24T00:00:00Z',
              messageHeadline: 'feat: counters',
              associatedPullRequests: assoc([
                {
                  number: 94,
                  title: 'inner',
                  mergedAt: '2026-07-24T00:00:00Z',
                  repository: { nameWithOwner: 'acme/widgets' },
                },
              ]),
            },
          },
        ],
      },
    })
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    // The format commit F never becomes the origin; the walk lands on #94.
    expect(evidence.targets[0]).toMatchObject({ kind: 'pr' })
    expect(evidence.targets[0]!.pr).toMatchObject({ number: 94 })
    expect(evidence.targets[0]!.removedLines).toBe(3)
  })

  it('checks the runner-up when the top was a reformat it could not see past', async () => {
    const reformat = (names: string[]) =>
      '@@ -1,1 +1,1 @@\n' +
      names.map((n) => `-const ${n}  =  old()`).join('\n') +
      '\n' +
      names.map((n) => `+const ${n} = old()`).join('\n')
    const at = (oid: string, startingLine: number, endingLine: number) => ({
      startingLine,
      endingLine,
      commit: {
        oid,
        committedDate: '2026-07-28T00:00:00Z',
        messageHeadline: 'chore: format',
        associatedPullRequests: assoc([]),
      },
    })
    const fixPatch = [
      '@@ -1,8 +1,2 @@',
      ' const keep = 1',
      ...['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3'].map((n) => `-const ${n} = old()`),
      '+const good = fixed()',
    ].join('\n')
    // Two formatting commits, F1 on top; neither's lines can be found at its parent.
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'M' } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }],
          commit: { message: 'fix' },
          files: [{ filename: 'src/a.ts', patch: fixPatch }],
        },
        '/repos/acme/widgets/commits/F1': {
          sha: 'F1',
          parents: [{ sha: 'G1' }],
          commit: { message: 'chore: format' },
          files: [{ filename: 'src/a.ts', patch: reformat(['a1', 'a2', 'a3', 'a4']) }],
        },
        '/repos/acme/widgets/commits/F2': {
          sha: 'F2',
          parents: [{ sha: 'G2' }],
          commit: { message: 'chore: format' },
          files: [{ filename: 'src/a.ts', patch: reformat(['b1', 'b2', 'b3']) }],
        },
      },
      blame: { 'P:src/a.ts': [at('F1', 1, 5), at('F2', 6, 8)] },
    })
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    expect(concentrationGate(evidence.targets, evidence.removedTotal)).toBeNull()
  })

  it('checks where the last allowed hop lands, rather than taking it as the author', async () => {
    // A reformat whose blame at its parent lands on itself again: every hop spent, still masked.
    const masked = {
      startingLine: 1,
      endingLine: 4,
      commit: {
        oid: 'F',
        committedDate: '2026-07-28T00:00:00Z',
        messageHeadline: 'chore: format',
        associatedPullRequests: assoc([]),
      },
    }
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'M' } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }],
          commit: { message: 'fix' },
          files: [{ filename: 'src/a.ts', patch: FIX_PATCH }],
        },
        '/repos/acme/widgets/commits/F': {
          sha: 'F',
          parents: [{ sha: 'G' }],
          commit: { message: 'chore: format' },
          files: [
            {
              filename: 'src/a.ts',
              patch:
                '@@ -1,3 +1,3 @@\n-const bad1  =  old()\n-const bad2  =  old()\n-const bad3  =  old()\n+const bad1 = old()\n+const bad2 = old()\n+const bad3 = old()',
            },
          ],
        },
      },
      raw: {
        '/repos/acme/widgets/contents/src/a.ts?ref=G':
          'const keep = 1\nconst bad1 = old()\nconst bad2 = old()\nconst bad3 = old()',
      },
      blame: { 'P:src/a.ts': [masked], 'G:src/a.ts': [masked] },
    })
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    expect(concentrationGate(evidence.targets, evidence.removedTotal)).toBeNull()
  })

  it('counts lines it could not see past in the share, so three known lines of ten do not decide', async () => {
    const as = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']
    const bs = ['b1', 'b2', 'b3']
    const fixPatch = [
      '@@ -1,11 +1,2 @@',
      ' const keep = 1',
      ...[...as, ...bs].map((n) => `-const ${n} = old()`),
      '+const good = fixed()',
    ].join('\n')
    const range = (oid: string, startingLine: number, endingLine: number, prs: unknown[]) => ({
      startingLine,
      endingLine,
      commit: { oid, committedDate: '2026-07-20T00:00:00Z', messageHeadline: oid, associatedPullRequests: assoc(prs) },
    })
    const PR42 = {
      number: 42,
      title: 'feat',
      mergedAt: '2026-07-20T00:00:00Z',
      repository: { nameWithOwner: 'acme/widgets' },
    }
    // F reformatted seven of the lines, and its parent can't be read; O, in #42, wrote the other three.
    const github = fakeGithub({
      pulls: { 99: { mergeCommit: 'M' } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }],
          commit: { message: 'fix' },
          files: [{ filename: 'src/a.ts', patch: fixPatch }],
        },
        '/repos/acme/widgets/commits/F': {
          sha: 'F',
          parents: [{ sha: 'G' }],
          commit: { message: 'chore: format' },
          files: [
            {
              filename: 'src/a.ts',
              patch:
                '@@ -1,7 +1,7 @@\n' +
                as.map((n) => `-const ${n}  =  old()`).join('\n') +
                '\n' +
                as.map((n) => `+const ${n} = old()`).join('\n'),
            },
          ],
        },
        '/repos/acme/widgets/commits/O': {
          sha: 'O',
          parents: [{ sha: 'H' }],
          commit: { message: 'feat' },
          files: [
            { filename: 'src/a.ts', patch: '@@ -8,0 +9,3 @@\n' + bs.map((n) => `+const ${n} = old()`).join('\n') },
          ],
        },
      },
      blame: { 'P:src/a.ts': [range('F', 1, 8, []), range('O', 9, 11, [PR42])] },
    })
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    expect(evidence.targets[0]!.pr).toMatchObject({ number: 42 })
    expect(evidence.removedTotal).toBe(10)
    expect(concentrationGate(evidence.targets, evidence.removedTotal)).toBeNull()
  })

  it('fails when GitHub blames none of the files, so the trace tries again', async () => {
    const refusing: GithubApi = {
      json: async () => null,
      paged: async () => [],
      raw: async () => null,
      graphql: async () => {
        throw new Error('GitHub GraphQL: 502')
      },
    }
    await expect(buildBlameEvidence({ github: refusing, log: silentLog }, FIX)).rejects.toThrow('502')

    // Both files' blames fail: nothing answered, which is not "nothing to blame".
    const github = twoFiles({ a: 3, b: 3 })
    failBlameOf(github, 'src/a.ts')
    failBlameOf(github, 'src/b.ts')
    await expect(buildBlameEvidence({ github, log: silentLog }, FIX)).rejects.toThrow('502')
  })

  it("leaves out a file GitHub can't blame, its removed lines counted for no one", async () => {
    // Two files changed; b.ts's blame fails. a.ts alone would clear the gate (3 of 3), but b.ts's three removed
    // lines could belong to anyone: 3 of 6 doesn't.
    const github = twoFiles({ a: 3, b: 3 })
    failBlameOf(github, 'src/b.ts')
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    expect(evidence.unblamedPaths).toEqual(['src/b.ts'])
    expect(evidence.skipped).toContain('src/b.ts')
    expect(evidence.lines.every((l) => l.path === 'src/a.ts')).toBe(true)
    expect(evidence.removedTotal).toBe(6)
    expect(evidence.targets[0]).toMatchObject({ kind: 'pr', removedLines: 3 })
    expect(concentrationGate(evidence.targets, evidence.removedTotal)).toBeNull()
  })

  it('still decides when the files that answered hold the share whoever wrote the missing lines', async () => {
    // 8 of a.ts's removed lines are #42's; b.ts's 2 can't be blamed. 8 of 10 clears the gate however b.ts blames.
    const github = twoFiles({ a: 8, b: 2 })
    failBlameOf(github, 'src/b.ts')
    const evidence = (await buildBlameEvidence({ github, log: silentLog }, FIX))!
    expect(evidence.unblamedPaths).toEqual(['src/b.ts'])
    expect(evidence.removedTotal).toBe(10)
    expect(concentrationGate(evidence.targets, evidence.removedTotal)?.pr).toMatchObject({ number: 42 })
  })

  it('degrades to null when GitHub names no merge commit, or nothing is blameable', async () => {
    const noMerge = fakeGithub({ json: {}, pulls: { 99: { mergeCommit: null } } })
    expect(await buildBlameEvidence({ github: noMerge, log: silentLog }, FIX)).toBeNull()

    const lockfileOnly = fakeGithub({
      pulls: { 99: { mergeCommit: 'M' } },
      json: {
        '/repos/acme/widgets/commits/M': {
          sha: 'M',
          parents: [{ sha: 'P' }],
          commit: { message: 'fix' },
          files: [{ filename: 'pnpm-lock.yaml', patch: FIX_PATCH }],
        },
      },
    })
    expect(await buildBlameEvidence({ github: lockfileOnly, log: silentLog }, FIX)).toBeNull()
  })
})
