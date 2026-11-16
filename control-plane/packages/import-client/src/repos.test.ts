import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { planRepos, sendRepos, type RepoPlan } from './repos'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'import-repos-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const DAY = 86_400
const T0 = 1_790_000_000 // seconds

/** git at a time of our choosing: commits and reflog entries both take the committer's date. */
function git(dir: string, args: string[], at = T0): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_AUTHOR_DATE: `@${at} +0000`,
      GIT_COMMITTER_DATE: `@${at} +0000`,
    },
  }).trim()
}

function commit(dir: string, file: string, at: number): string {
  writeFileSync(join(dir, file), `${file} at ${at}\n`)
  git(dir, ['add', file], at)
  git(dir, ['commit', '-q', '-m', file], at)
  return git(dir, ['rev-parse', 'HEAD'])
}

/**
 * A developer's clone: `main` pushed to origin, `old` untouched for a month, `feature` worked on during the
 * session and its first commit amended away.
 */
function clone() {
  const dev = join(root, 'router')
  mkdirSync(dev)
  git(dev, ['init', '-q', '-b', 'main'], T0 - 40 * DAY)
  const base = commit(dev, 'a.rs', T0 - 40 * DAY)
  git(dev, ['branch', 'old'], T0 - 40 * DAY)
  git(dev, ['remote', 'add', 'origin', 'git@github.com:acme/router.git'], T0 - 40 * DAY)
  git(dev, ['update-ref', 'refs/remotes/origin/main', base], T0 - 40 * DAY)
  git(dev, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], T0 - 40 * DAY)
  git(dev, ['checkout', '-q', '-b', 'feature'], T0)
  const amended = commit(dev, 'b.rs', T0 + 100)
  git(dev, ['commit', '-q', '--amend', '-m', 'b again'], T0 + 200)
  const feature = git(dev, ['rev-parse', 'HEAD'])
  return { dev, base, amended, feature }
}

describe('which repos an import sends', () => {
  it('is each session’s repo once, with the branches in use while its sessions ran', async () => {
    const { dev, base, amended, feature } = clone()
    const { repos } = await planRepos([
      { path: dev, startedAt: (T0 + 50) * 1000 },
      { path: join(dev, 'sub'), startedAt: (T0 + 60) * 1000 }, // a folder below the checkout: the same repo
    ])
    expect(repos).toHaveLength(1)
    const [r] = repos as [RepoPlan]
    expect(r).toMatchObject({ folder: 'router', remote: 'git@github.com:acme/router.git', defaultBranch: 'main' })
    expect(r.sessions).toBe(2)
    expect(r.branches).toEqual(['feature', 'main'])
    expect(r.refs).toEqual({
      'refs/heads/feature': feature,
      'refs/heads/main': base,
      'refs/remotes/origin/main': base,
      [`refs/tuneloop/kept/${amended}`]: amended,
    })
  })

  it('finds a removed worktree’s repo from the folder it was made in', async () => {
    const { dev } = clone()
    const gone = join(dev, '.claude', 'worktrees', 'fix-it')
    mkdirSync(join(dev, '.claude', 'worktrees'), { recursive: true })
    const { repos } = await planRepos([{ path: gone, startedAt: (T0 + 50) * 1000 }])
    expect(repos.map((r) => r.folder)).toEqual(['router'])
  })

  it('takes the repos a session only read, counted apart from the ones it ran in', async () => {
    const { dev } = clone()
    const lib = join(root, 'lib')
    mkdirSync(lib)
    git(lib, ['init', '-q', '-b', 'main'], T0 - DAY)
    commit(lib, 'l.rs', T0 - DAY)
    const plain = join(root, 'plain')
    mkdirSync(plain)
    const at = (T0 + 50) * 1000
    const { repos, skipped } = await planRepos([
      { path: dev, startedAt: at, session: 's1' },
      { path: join(dev, 'a.rs'), startedAt: at, session: 's1', read: true }, // its own repo: nothing more
      { path: join(lib, 'l.rs'), startedAt: at, session: 's1', read: true },
      { path: join(lib, 'gone', 'since.rs'), startedAt: at, session: 's2', read: true },
      { path: join(plain, 'x.txt'), startedAt: at, session: 's1', read: true }, // in no repo: no word of it
    ])
    expect(repos.map((r) => [r.folder, r.sessions, r.readBy])).toEqual([
      ['lib', 0, 2],
      ['router', 1, 0],
    ])
    expect(repos[0]!.refs).toEqual({ 'refs/heads/main': git(lib, ['rev-parse', 'HEAD']) })
    expect(skipped).toEqual({})
  })

  it('takes no repo at the home folder for a read', async () => {
    const saved = process.env.HOME
    process.env.HOME = root // a dotfiles repo: whatever lies under it is no evidence of a repo
    try {
      git(root, ['init', '-q', '-b', 'main'], T0)
      mkdirSync(join(root, 'notes'))
      const { repos } = await planRepos([{ path: join(root, 'notes', 'a.md'), startedAt: null, read: true }])
      expect(repos).toEqual([])
    } finally {
      process.env.HOME = saved
    }
  })

  it('leaves out, and counts, what it can’t send', async () => {
    const { dev } = clone()
    const scratch = join(root, 'scratch')
    mkdirSync(scratch)
    const partial = join(root, 'partial')
    git(dev, ['config', 'uploadpack.allowFilter', 'true'])
    git(root, ['clone', '-q', '--no-local', '--filter=blob:none', `file://${dev}`, partial])
    const { repos, skipped } = await planRepos([
      { path: scratch, startedAt: null },
      { path: join(root, 'nowhere', 'at-all'), startedAt: null },
      { path: partial, startedAt: null },
    ])
    expect(repos).toEqual([])
    expect(skipped).toEqual({
      'not in a git repo': 1,
      'its folder is gone': 1,
      'a partial clone (its history isn’t all on this machine)': 1,
    })
  })
})

describe('sending a repo', () => {
  /** A server that keeps what it is sent and answers tips as a mirror that took it would. */
  function server(held: string[] = []) {
    const sent: Array<{ meta: Record<string, unknown>; bundle: Buffer | null }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/import/repos')) {
        const body = JSON.parse(String(init.body))
        return Response.json({
          repos: body.repos.map((r: { remote: string; folder: string }) => ({ ...r, name: 'acme/router', tips: held })),
        })
      }
      const form = init.body as FormData
      const file = form.get('bundle') as Blob | null
      sent.push({
        meta: JSON.parse(String(form.get('meta'))),
        bundle: file ? Buffer.from(await file.arrayBuffer()) : null,
      })
      return Response.json({ ok: true, id: `rb_${sent.length}` }, { status: 202 })
    }) as unknown as typeof fetch
    return { sent, fetchImpl }
  }

  const opts = (fetchImpl: typeof fetch) => ({ server: 'http://cp', token: 't', machineId: 'ab'.repeat(16), fetchImpl })

  it('sends the whole history once, and the developer’s repo is left as it was', async () => {
    const { dev, amended } = clone()
    const before = git(dev, ['for-each-ref'])
    const { repos } = await planRepos([{ path: dev, startedAt: (T0 + 50) * 1000 }])
    const { sent, fetchImpl } = server()
    const results = await sendRepos(repos, opts(fetchImpl))

    expect(results).toMatchObject([{ folder: 'router', status: 'sent' }])
    expect(sent[0]!.meta).toMatchObject({
      remote: 'git@github.com:acme/router.git',
      folder: 'router',
      machineId: 'ab'.repeat(16),
    })
    const at = join(root, 'got.bundle')
    writeFileSync(at, sent[0]!.bundle!)
    const mirror = join(root, 'mirror.git')
    git(root, ['init', '-q', '--bare', mirror])
    git(mirror, ['fetch', '-q', at, '+refs/*:refs/*'])
    expect(git(mirror, ['cat-file', '-t', amended])).toBe('commit')
    expect(git(dev, ['for-each-ref'])).toBe(before)
  })

  it('sends only what the server lacks, and its refs alone when that is nothing', async () => {
    const { dev, base, feature, amended } = clone()
    const { repos } = await planRepos([{ path: dev, startedAt: (T0 + 50) * 1000 }])
    const unknown = 'f'.repeat(40) // another machine's commit, which this one has never had
    const some = server([base, unknown])
    await sendRepos(repos, opts(some.fetchImpl))
    const full = server()
    await sendRepos(repos, opts(full.fetchImpl))
    expect(some.sent[0]!.bundle!.length).toBeLessThan(full.sent[0]!.bundle!.length)

    const all = server([base, feature, amended])
    await sendRepos(repos, opts(all.fetchImpl))
    expect(all.sent[0]).toMatchObject({ bundle: null, meta: { refs: repos[0]!.refs } })
  })

  it('says so, and sends nothing, when the server takes no repos', async () => {
    const { dev } = clone()
    const { repos } = await planRepos([{ path: dev, startedAt: null }])
    const refusing = (async () =>
      Response.json({ error: 'this control plane has no blob store' }, { status: 503 })) as unknown as typeof fetch
    const results = await sendRepos(repos, opts(refusing))
    expect(results).toEqual([
      expect.objectContaining({ folder: 'router', status: 'failed', error: 'this control plane has no blob store' }),
    ])
  })
})
