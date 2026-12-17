/**
 * The repos an import's sessions ran in, sent beside them as git bundles (docs/internal/local-session-import.md, piece 6), so
 * the server can start a study's sessions from the history they had, with no GitHub App.
 *
 * **Which repos.** Each session's working folder's repo, by its common git folder: a main checkout, a sibling
 * worktree and `.claude/worktrees/x` are one repo, and one bundle. A folder removed since (a worktree cleaned up)
 * is found from the nearest folder above it that is still there.
 *
 * **What goes, from the reflogs** (`git log -g --all`, which lists every worktree's HEAD): the window is from the
 * repo's first session's start on. The default branch; every branch a worktree has checked out, HEAD was moved to
 * or from, or that moved, in the window; each one's remote-tracking branch; and every commit a reflog names in the
 * window that none of those reaches (one amended, rebased or reset away), as `refs/tuneloop/kept/<commit>`.
 *
 * **Nothing is written to the developer's repo.** The bundle is cut from a temporary bare repo that borrows its
 * objects (`objects/info/alternates`) and holds the refs above, less the commits the server already has
 * (`POST /api/import/repos`). With nothing new there is no bundle, and the refs alone are sent.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, openAsBlob, realpathSync, statSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { CLIENT_VERSION } from './version'

const run = promisify(execFile)

/** A session's place: its working folder, and when it started (ms; null when its transcript doesn't say). */
/** Where a session was: a folder it worked in, or with `read`, a path its tool calls named (`reads.ts`). */
export interface SessionPlace {
  path: string
  startedAt: number | null
  /** Which session: one that worked in two folders of a repo counts once. */
  session?: string
  /** A path it named, not a folder it worked in: no word is said when it is in no repo. */
  read?: boolean
}

export interface RepoPlan {
  /** The repo's common git folder: what names it on this machine. */
  commonDir: string
  /** Its main checkout's folder name, which names a repo with no remote. */
  folder: string
  remote: string | null
  defaultBranch: string | null
  /** Sessions that worked in it, and those that only named paths in it (its other repos'). */
  sessions: number
  readBy: number
  /** The window's start, in seconds: its first session's start, less an hour. */
  since: number
  branches: string[]
  /** {ref: commit} to send: `refs/heads/*`, `refs/remotes/origin/*`, `refs/tuneloop/kept/*`. */
  refs: Record<string, string>
  shallow: string[]
  /** What the repo's objects take on disk: the most its first bundle can be. */
  onDisk: number
}

export const GONE = 'its folder is gone'
export const NOT_A_REPO = 'not in a git repo'
export const PARTIAL = 'a partial clone (its history isn’t all on this machine)'

/** Sessions the window's start is put before, for clocks and a first message typed a little after the reflog. */
const MARGIN_S = 3600
/** With no start recorded, how far back a session's window reaches: Claude Code keeps 30 days. */
const UNKNOWN_START_S = 30 * 86_400

async function git(args: string[], cwd?: string, input?: string): Promise<string | null> {
  try {
    if (input === undefined) {
      const { stdout } = await run('git', cwd ? ['-C', cwd, ...args] : args, { maxBuffer: 256 * 1024 * 1024 })
      return stdout
    }
    return await piped(['git', ...(cwd ? ['-C', cwd] : []), ...args], input)
  } catch {
    return null
  }
}

/** A command fed `input`, its standard output; rejects with its standard error. */
function piped(argv: string[], input: string): Promise<string> {
  return new Promise((resolveOut, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolveOut(Buffer.concat(out).toString('utf8')) : reject(new Error(Buffer.concat(err).toString())),
    )
    child.stdin.end(input)
  })
}

type Found = { commonDir: string; top: string | null } | { skip: string }

/** The repo a path is in: its common git folder, from the nearest folder at or above it that is still there. */
function repoFinder(): (path: string) => Promise<Found> {
  const known = new Map<string, Promise<Found>>()
  return async (path) => {
    let at = resolve(path)
    const gone = !existsSync(at)
    while (!isFolder(at) && dirname(at) !== at) at = dirname(at)
    if (!known.has(at)) {
      known.set(
        at,
        git(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], at).then((out) => {
          const [commonDir, top] = out?.split('\n') ?? []
          return commonDir ? { commonDir, top: top || null } : { skip: NOT_A_REPO }
        }),
      )
    }
    const found = await known.get(at)!
    if ('skip' in found) return { skip: gone ? GONE : NOT_A_REPO }
    // A path that's gone, under a repo at the home folder or the root (dotfiles): no evidence it was that repo's.
    if (gone && atHome(found.top)) return { skip: GONE }
    return found
  }
}

/** The repo a folder removed since was in, by the rule above, as its main checkout's folder name: the dry run's
 * label, which a removed worktree would otherwise go without. Null for none. */
export async function repoAbove(path: string): Promise<string | null> {
  const found = await repoFinder()(path)
  if ('skip' in found) return null
  return basename(basename(found.commonDir) === '.git' ? dirname(found.commonDir) : (found.top ?? found.commonDir))
}

/** Whether a repo's top is the home folder or the root: git names it by its real path, so the home folder's too. */
function atHome(top: string | null): boolean {
  if (!top || dirname(top) === top) return true
  const home = homedir()
  return top === home || top === realOr(home)
}

function realOr(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * The repos `places` were in, each with what to send, and how many sessions no repo was read for at all, by why: one
 * that worked in a repo has it, though another of its folders is gone (a sibling worktree removed since) or in none.
 * A path a session only named counts for a repo it didn't work in (`readBy`), and goes unsaid when it is in none, or
 * in a repo at the home folder.
 */
export async function planRepos(
  places: SessionPlace[],
): Promise<{ repos: RepoPlan[]; skipped: Record<string, number> }> {
  const leftOut = new Map<string, Set<string>>()
  const groups = new Map<string, { starts: number[]; ran: Set<string>; read: Set<string> }>()
  const repoOf = repoFinder()
  const now = Date.now() / 1000
  for (const [i, p] of places.entries()) {
    const found = await repoOf(p.path)
    const who = p.session ?? `#${i}`
    if ('skip' in found) {
      if (!p.read) leftOut.set(found.skip, (leftOut.get(found.skip) ?? new Set<string>()).add(who))
      continue
    }
    if (p.read && atHome(found.top)) continue
    const g = groups.get(found.commonDir) ?? { starts: [], ran: new Set<string>(), read: new Set<string>() }
    g.starts.push(p.startedAt === null ? now - UNKNOWN_START_S : p.startedAt / 1000)
    ;(p.read ? g.read : g.ran).add(who)
    groups.set(found.commonDir, g)
  }
  const repos: RepoPlan[] = []
  const inRepo = new Set<string>()
  for (const [commonDir, g] of [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const readBy = [...g.read].filter((s) => !g.ran.has(s)).length
    const plan = await planRepo(commonDir, Math.floor(Math.min(...g.starts)) - MARGIN_S, g.ran.size, readBy)
    if ('skip' in plan) {
      for (const who of g.ran) leftOut.set(plan.skip, (leftOut.get(plan.skip) ?? new Set<string>()).add(who))
    } else {
      repos.push(plan)
      for (const who of g.ran) inRepo.add(who)
    }
  }
  const skipped: Record<string, number> = {}
  for (const [why, sessions] of leftOut) {
    const n = [...sessions].filter((who) => !inRepo.has(who)).length
    if (n) skipped[why] = n
  }
  return { repos, skipped }
}

async function planRepo(
  commonDir: string,
  since: number,
  sessions: number,
  readBy: number,
): Promise<RepoPlan | { skip: string }> {
  const g = (args: string[], input?: string) => git(args, commonDir, input)
  // A partial clone: a promisor remote (`clone --filter` marks one so), or the older extension naming one.
  const promisors = (await g(['config', '--get-regexp', '^remote\\..*\\.promisor$'])) ?? ''
  if (/ true$/m.test(promisors) || (await g(['config', '--get', 'extensions.partialClone']))?.trim()) {
    return { skip: PARTIAL }
  }
  const bare = (await g(['rev-parse', '--is-bare-repository']))?.trim() === 'true'
  const folder = basename(bare ? commonDir.replace(/\.git$/, '') : dirname(commonDir))
  const remote = (await g(['remote', 'get-url', 'origin']))?.trim() || null

  const tips = new Map<string, string>()
  for (const line of (
    await g(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes/origin'])
  )
    ?.split('\n')
    .filter(Boolean) ?? []) {
    const [sha, ref] = line.split(' ')
    if (sha && ref && ref !== 'refs/remotes/origin/HEAD') tips.set(ref, sha)
  }
  const branch = (name: string | undefined) => (name && tips.has(`refs/heads/${name}`) ? name : null)
  const defaultBranch =
    branch((await g(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']))?.trim().replace(/^origin\//, '')) ??
    branch((await g(['config', '--get', 'init.defaultBranch']))?.trim()) ??
    branch('main') ??
    branch('master')

  // The branches in use while the sessions ran.
  const used = new Set<string>(defaultBranch ? [defaultBranch] : [])
  for (const line of (await g(['worktree', 'list', '--porcelain']))?.split('\n') ?? []) {
    if (line.startsWith('branch refs/heads/')) used.add(line.slice('branch refs/heads/'.length))
  }
  const entries = reflog((await g(['log', '-g', '--all', '--date=unix', '--format=%H%x09%gD%x09%gs'])) ?? '')
  for (const e of entries) {
    if (e.at < since) continue
    if (e.ref.startsWith('refs/heads/')) used.add(e.ref.slice('refs/heads/'.length))
    const moved = /^checkout: moving from (\S+) to (\S+)$/.exec(e.subject)
    if (e.head && moved) [moved[1]!, moved[2]!].forEach((b) => used.add(b))
  }
  const branches = [...used].filter((b) => tips.has(`refs/heads/${b}`)).sort()
  const refs: Record<string, string> = {}
  for (const b of branches) {
    refs[`refs/heads/${b}`] = tips.get(`refs/heads/${b}`)!
    const tracking = tips.get(`refs/remotes/origin/${b}`)
    if (tracking) refs[`refs/remotes/origin/${b}`] = tracking
  }

  // The commits the window's reflogs name, HEAD's and the branches sent: each log's entries in the window and the
  // last before it, where it stood when the window opened. Those no ref sent reaches go as kept commits.
  const logs = new Map<string, typeof entries>()
  for (const e of entries) {
    if (e.head || branches.includes(e.ref.slice('refs/heads/'.length))) logs.set(e.ref, [...(logs.get(e.ref) ?? []), e])
  }
  const named = new Set<string>()
  for (const log of logs.values()) {
    const sorted = [...log].sort((a, b) => a.at - b.at)
    const before = sorted.filter((e) => e.at < since).at(-1)
    for (const e of [...(before ? [before] : []), ...sorted.filter((e) => e.at >= since)]) named.add(e.sha)
  }
  for (const sha of await unreached([...named], Object.values(refs), commonDir)) refs[`refs/tuneloop/kept/${sha}`] = sha

  const shallowFile = join(commonDir, 'shallow')
  const shallow = existsSync(shallowFile) ? await readFile(shallowFile, 'utf8').catch(() => '') : ''
  return {
    commonDir,
    folder,
    remote,
    defaultBranch,
    sessions,
    readBy,
    since,
    branches,
    refs,
    shallow: shallow.split(/\s+/).filter((s) => /^[0-9a-f]{40,64}$/.test(s)),
    onDisk: await onDisk(commonDir),
  }
}

interface Entry {
  sha: string
  ref: string
  at: number
  subject: string
  /** A HEAD's log: the main checkout's or a linked worktree's. */
  head: boolean
}

function reflog(out: string): Entry[] {
  const entries: Entry[] = []
  for (const line of out.split('\n')) {
    const [sha, selector, subject = ''] = line.split('\t')
    const m = selector ? /^(.+)@\{(\d+)\}$/.exec(selector) : null
    if (!sha || !m) continue
    const ref = m[1]!
    entries.push({ sha, ref, at: Number(m[2]), subject, head: ref === 'HEAD' || /^worktrees\/[^/]+\/HEAD$/.test(ref) })
  }
  return entries
}

/** Of `commits`, those still here that none of `refs` reaches. */
async function unreached(commits: string[], refs: string[], commonDir: string): Promise<string[]> {
  if (!commits.length) return []
  const held = await git(
    ['cat-file', '--batch-check'],
    commonDir,
    commits.map((c) => `${c}^{commit}`).join('\n') + '\n',
  )
  const present = commits.filter((_, i) => !held?.split('\n')[i]?.endsWith('missing'))
  if (!present.length) return []
  const out = await git(['rev-list', '--stdin'], commonDir, [...present, ...refs.map((r) => `^${r}`)].join('\n') + '\n')
  const listed = new Set(out?.split('\n') ?? [])
  return present.filter((c) => listed.has(c)).sort()
}

/** What `git count-objects` says the repo's objects take, packed and loose. */
async function onDisk(commonDir: string): Promise<number> {
  const out = (await git(['count-objects', '-v'], commonDir)) ?? ''
  const kib = (key: string) => Number(new RegExp(`^${key}: (\\d+)$`, 'm').exec(out)?.[1] ?? 0)
  return (kib('size') + kib('size-pack')) * 1024
}

export interface SendOptions {
  server: string
  token: string
  machineId: string
  fetchImpl?: typeof fetch
  onRepo?: (result: RepoResult) => void
}

export interface RepoResult {
  folder: string
  name: string | null
  status: 'sent' | 'unchanged' | 'failed'
  bytes: number
  error?: string
}

/** Each repo to the server: its tips there asked first, then a bundle of what it lacks (or the refs alone). */
export async function sendRepos(plans: RepoPlan[], o: SendOptions): Promise<RepoResult[]> {
  const doFetch = o.fetchImpl ?? fetch
  const failed = (error: string) =>
    plans.map((p) => ({ folder: p.folder, name: null, status: 'failed' as const, bytes: 0, error }))
  if (!plans.length) return []
  let asked: Response
  try {
    asked = await doFetch(`${o.server}/api/import/repos`, {
      method: 'POST',
      headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId: o.machineId,
        repos: plans.map((p) => ({ remote: p.remote, folder: p.folder })),
      }),
    })
  } catch (err) {
    return failed(`the server could not be reached: ${(err as Error).message}`)
  }
  if (!asked.ok) return failed(await errorOf(asked))
  const named = ((await asked.json()) as { repos: Array<{ name: string | null; tips: string[] }> }).repos

  const results: RepoResult[] = []
  for (const [i, plan] of plans.entries()) {
    const { name, tips } = named[i] ?? { name: null, tips: [] }
    let result: RepoResult
    if (!name) result = { folder: plan.folder, name, status: 'failed', bytes: 0, error: 'the server can’t name it' }
    else {
      try {
        result = { folder: plan.folder, name, ...(await sendRepo(plan, tips, o, doFetch)) }
      } catch (err) {
        result = { folder: plan.folder, name, status: 'failed', bytes: 0, error: (err as Error).message }
      }
    }
    results.push(result)
    o.onRepo?.(result)
  }
  return results
}

async function sendRepo(
  plan: RepoPlan,
  held: string[],
  o: SendOptions,
  doFetch: typeof fetch,
): Promise<Pick<RepoResult, 'status' | 'bytes'>> {
  const tmp = await mkdtemp(join(tmpdir(), 'tuneloop-repo-'))
  try {
    const repo = join(tmp, 'repo.git')
    await run('git', ['init', '-q', '--bare', repo])
    await writeFile(join(repo, 'objects', 'info', 'alternates'), `${join(plan.commonDir, 'objects')}\n`)
    if (plan.shallow.length) await copyFile(join(plan.commonDir, 'shallow'), join(repo, 'shallow'))
    const refs = Object.entries(plan.refs)
    if (refs.length)
      await piped(['git', '-C', repo, 'update-ref', '--stdin'], refs.map(([r, s]) => `create ${r} ${s}\n`).join(''))
    // The server's commits this machine has: a negative git doesn't know stops the bundle.
    const checked = held.length
      ? await piped(
          ['git', '-C', repo, 'cat-file', '--batch-check'],
          held.map((h) => `${h}^{commit}`).join('\n') + '\n',
        )
      : ''
    const have = held.filter((_, i) => !checked.split('\n')[i]?.endsWith('missing'))
    const file = join(tmp, 'repo.bundle')
    let bundled = refs.length > 0
    if (bundled) {
      try {
        await piped(
          ['git', '-C', repo, 'bundle', 'create', '-q', file, '--all', '--stdin'],
          have.map((h) => `^${h}\n`).join(''),
        )
      } catch (err) {
        // With every commit the refs reach already on the server, git refuses an empty bundle: the refs alone go.
        if (!/empty bundle/.test((err as Error).message)) {
          throw new Error(`git could not bundle it: ${(err as Error).message.trim()}`, { cause: err })
        }
        bundled = false
      }
    }
    const form = new FormData()
    form.set(
      'meta',
      JSON.stringify({
        machineId: o.machineId,
        remote: plan.remote,
        folder: plan.folder,
        defaultBranch: plan.defaultBranch,
        refs: plan.refs,
        shallow: plan.shallow,
        clientVersion: CLIENT_VERSION,
        sessions: plan.sessions,
        readBy: plan.readBy,
      }),
    )
    let bytes = 0
    if (bundled) {
      bytes = (await stat(file)).size
      form.set('bundle', await openAsBlob(file), 'repo.bundle')
    }
    const res = await doFetch(`${o.server}/api/import/repos/bundle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${o.token}` },
      body: form,
    })
    if (!res.ok) throw new Error(await errorOf(res))
    return { status: bundled ? 'sent' : 'unchanged', bytes }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

async function errorOf(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try {
    const parsed = JSON.parse(text) as { error?: unknown }
    if (typeof parsed.error === 'string') return parsed.error
  } catch {
    // not JSON
  }
  return `${res.status} ${res.statusText}`.trim()
}
