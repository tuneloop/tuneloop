/**
 * Where an imported session started (`git.start`), from what its harness recorded, in the gateway's order
 * (`start_of` in `crates/core/src/session/git.rs`): a record of the checkout, else the working directory alone.
 *
 * - Claude Code records the git status block it sends with the first message as a `session_context` attachment
 *   (`attachment.context.gitStatus`): the same block the gateway reads off the wire, so the same source.
 * - Codex's rollout states its checkout in `session_meta.git`: the commit in full, the branch and the remote.
 *   The gateway reads Codex's turn header instead, which has no branch, so this is a source of its own.
 * - pi and OpenCode record only the working directory.
 */
import type { GitStart } from './document'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Line = any

const HASH = /^[0-9a-f]{7,40}$/

/** `git_status_block`: the branch, HEAD (the newest of its recent commits, short) and the files its status
 * lists. */
export function gitStatusBlock(text: string): Pick<GitStart, 'branch' | 'commit' | 'dirtyFiles'> | null {
  const branch = /^Current branch:[ \t]*(\S+)/m.exec(text)?.[1]
  const commit = /^Recent commits:\n([0-9a-f]{7,40})\b/m.exec(text)?.[1]
  if (!branch && !commit) return null
  // `git status --short`: a status code, then the path; a rename's new name after its arrow.
  const listed = /^Status:\n((?:[^\n]+\n?)*)/m.exec(text)?.[1] ?? ''
  const dirtyFiles = listed.split('\n').flatMap((line) => {
    const trimmed = line.trim()
    const space = trimmed.indexOf(' ')
    if (space < 0) return []
    const code = trimmed.slice(0, space)
    if (code.length < 1 || code.length > 2 || ![...code].every((ch) => 'MADRCU?!T'.includes(ch))) return []
    const path = trimmed.slice(space + 1).trim()
    const arrow = path.lastIndexOf(' -> ')
    return [arrow < 0 ? path : path.slice(arrow + 4)]
  })
  return { ...(branch ? { branch } : {}), ...(commit ? { commit } : {}), dirtyFiles }
}

const atCwd = (cwd: string | undefined): GitStart | undefined =>
  cwd ? { source: 'working_directory', cwd } : undefined

/** A Claude Code session's start: its main thread's first git status block, else its working directory. The
 * folder is the one the block was read in, else the main thread's first; the adapter's `project.cwd` is the last
 * one the transcript names. */
export function claudeCodeStart(
  sessionId: string,
  lines: Iterable<Line>,
  cwd: string | undefined,
): GitStart | undefined {
  let first: string | undefined
  for (const line of lines) {
    if (line?.isSidechain || line?.sessionId !== sessionId) continue
    first ??= typeof line.cwd === 'string' ? line.cwd : undefined
    if (line.type !== 'attachment' || line.attachment?.type !== 'session_context') continue
    const at = typeof line.cwd === 'string' ? line.cwd : (first ?? cwd)
    const text = line.attachment.context?.gitStatus
    const block = typeof text === 'string' ? gitStatusBlock(text) : null
    if (!block) return atCwd(at)
    const { dirtyFiles = [], ...rest } = block
    return {
      source: 'claude_code_git_status',
      ...(at ? { cwd: at } : {}),
      ...rest,
      dirty: dirtyFiles.length > 0,
      ...(dirtyFiles.length ? { dirtyFiles } : {}),
    }
  }
  return atCwd(first ?? cwd)
}

/** A Codex session's start: what its main rollout's `session_meta` says, else its working directory. */
export function codexStart(meta: Line | undefined, cwd: string | undefined): GitStart | undefined {
  const at = typeof meta?.cwd === 'string' ? meta.cwd : cwd
  const git = meta?.git
  if (!git || typeof git !== 'object') return atCwd(at)
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  const commit = str(git.commit_hash)
  const start: GitStart = {
    source: 'codex_session_meta',
    ...(at ? { cwd: at } : {}),
    ...(str(git.repository_url) ? { remote: git.repository_url } : {}),
    ...(str(git.branch) ? { branch: git.branch } : {}),
    ...(commit && HASH.test(commit) ? { commit } : {}),
  }
  return start.remote || start.branch || start.commit ? start : atCwd(at)
}
