import { execFile } from 'node:child_process'
import { basename, dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function git(args: string[], cwd?: string): Promise<string | null> {
  try {
    const { stdout } = await run('git', args, { cwd, timeout: 5000 })
    const out = stdout.trim()
    return out || null
  } catch {
    return null
  }
}

export async function gitConfigEmail(cwd?: string): Promise<string | undefined> {
  const args = cwd ? ['-C', cwd, 'config', '--get', 'user.email'] : ['config', '--get', 'user.email']
  return (await git(args)) ?? undefined
}

/**
 * The email a session's uploads are attributed to (the account owner). An
 * explicit `TUNELOOP_EMAIL` env var wins so a developer whose git `user.email`
 * differs from their Tuneloop identity — or who works outside a git repo — can
 * still be attributed; it's the only override that works for a shared
 * marketplace/managed install, where the uploader can't bake a per-user address.
 * Otherwise it falls back to git `user.email`. Distinct from the per-repo
 * `gitAuthorEmail`, which stays git-derived for commit/PR attribution.
 */
export async function accountEmail(): Promise<string | null> {
  const override = process.env.TUNELOOP_EMAIL?.trim()
  if (override) return override
  return (await gitConfigEmail()) ?? null
}

export interface RepoContext {
  remote: string | null
  branch: string | null
  repo: string | null
  toplevel: string | null
  /**
   * Every checkout root of this repo — the main worktree plus every linked one
   * (nested `.claude/worktrees/<slug>/` or a sibling dir). The server strips
   * whichever root contains an edited file, so an agent editing in a worktree
   * other than `toplevel` still attributes; a file under no root (a foreign
   * repo) is dropped. Empty when cwd isn't a checkout.
   */
  worktrees: string[]
}

export async function repoContext(cwd: string | undefined): Promise<RepoContext> {
  if (!cwd) return { remote: null, branch: null, repo: null, toplevel: null, worktrees: [] }
  return {
    remote: await git(['-C', cwd, 'remote', 'get-url', 'origin']),
    branch: await git(['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD']),
    repo: await repoName(cwd),
    toplevel: await git(['-C', cwd, 'rev-parse', '--show-toplevel']),
    worktrees: await worktreeRoots(cwd),
  }
}

/**
 * Every worktree root of the repo `cwd` lives in (absolute). `git worktree list
 * --porcelain` emits one `worktree <path>` line per checkout and returns the
 * same set from any worktree. Empty when cwd isn't a checkout.
 */
export async function worktreeRoots(cwd: string): Promise<string[]> {
  const out = await git(['-C', cwd, 'worktree', 'list', '--porcelain'])
  if (!out) return []
  const roots: string[] = []
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) roots.push(line.slice('worktree '.length).trim())
  }
  return roots
}

export async function repoName(cwd: string): Promise<string | null> {
  const top = await git(['-C', cwd, 'rev-parse', '--show-toplevel'])
  if (!top) return null
  let root = top
  const common = await git(['-C', cwd, 'rev-parse', '--git-common-dir'])
  if (common) {
    const absCommon = resolve(cwd, common)
    if (basename(absCommon) === '.git') root = dirname(absCommon)
  }
  return basename(root) || null
}
