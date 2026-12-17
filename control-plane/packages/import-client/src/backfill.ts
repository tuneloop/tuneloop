/**
 * The sessions already on this machine, uploaded once (docs/internal/local-session-import.md, piece 1).
 *
 * plugin-setup's backfill (`tuneloop-plugin-setup` 0.2.0, `src/backfill.ts`), taken for the one-time import, with
 * what an import needs on top: every harness by default, Claude Code's `CLAUDE_CONFIG_DIR`, the folders filter
 * (`--dir`, enterprise's `cwdAllowed`), OpenCode cut by `--since` and `--limit` like the others, Codex's guardian
 * threads left out, and a dry run that names each session's folder and repo for the preview.
 */
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { collectAntigravityBundles } from './antigravity'
import { cwdFromContent, cwdsFromContent, groupIntoSessions, sessionFiles, startOfContent } from './bundle'
import { codexSessionsRoot, groupCodexSessions } from './codex'
import { repoName } from './git'
import { collectOpencodeBundles, type OpencodeSession } from './opencode'
import { readsOf } from './reads'
import { repoAbove } from './repos'
import { upload, uploadBundle, type UploadResult } from './upload'
import { walkFiles } from './walk'

export const HARNESSES = ['claude-code', 'codex', 'pi', 'opencode', 'antigravity'] as const
export type Harness = (typeof HARNESSES)[number]

interface FileSource {
  id: Harness
  root: string
  ext: string
  format: string
}

/** One logical session's files: the primary transcript plus any flat siblings. */
interface SessionPlan {
  primary: string
  extras: string[]
  /** The session's stable id, so the server converges resumes/re-uploads onto
   * the newest bundle. Null when the harness has no in-content id. */
  sessionKey: string | null
  cwd?: string | null
  /** Every folder it worked in, and when it began (ms): the repos sent beside it (`repos.ts`). */
  cwds?: string[]
  startedAt?: number | null
  /** The paths its tool calls named (`reads.ts`): the other repos it used. */
  reads?: string[]
  /** A Codex thread found and never sent: a guardian's, or one never used. */
  guardian?: boolean
  unused?: boolean
}

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR`, as Claude Code itself reads it, else `~/.claude`. */
export function claudeConfigDir(): string {
  return resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'))
}

function fileSources(): FileSource[] {
  const home = homedir()
  return [
    { id: 'claude-code', root: join(claudeConfigDir(), 'projects'), ext: '.jsonl', format: 'claude-code-jsonl' },
    // Codex honors CODEX_HOME, so backfill must resolve the same root Codex does.
    { id: 'codex', root: codexSessionsRoot(), ext: '.jsonl', format: 'codex-jsonl' },
    { id: 'pi', root: join(home, '.pi', 'agent', 'sessions'), ext: '.jsonl', format: 'pi-jsonl' },
  ]
}

export interface BackfillOptions {
  server: string
  token: string
  sources?: string[]
  sinceDays?: number
  limit?: number
  concurrency?: number
  dryRun?: boolean
  /** Only sessions whose working folder is one of these or under one (`--dir`). */
  dirs?: string[]
  /** Sessions alone: no repo is read for them (`--no-repos`). */
  noRepos?: boolean
  onProgress?: (event: BackfillProgress) => void
}

export interface BackfillProgress {
  source: string
  index: number
  total: number
  label: string
  status: 'uploaded' | 'deduped' | 'failed' | 'planned'
  bytes?: number
  error?: string
  /** A dry run's: the session's working folder, and the repo it is in (its main checkout's folder name), and
   * whether the folder is gone (a removed worktree, say), when its repo is the one above it that is still there. */
  cwd?: string
  repo?: string | null
  folderGone?: boolean
  /** The session's folders and start, for the repos sent beside it; on every session planned, sent or already there. */
  cwds?: string[]
  startedAt?: number | null
  /** The paths its tool calls named: the other repos it used. */
  reads?: string[]
}

export interface SourceSummary {
  source: string
  found: number
  uploaded: number
  deduped: number
  failed: number
  bytesUploaded: number
  /** Sessions found and not sent, by why. */
  skipped: Record<string, number>
}

const OUTSIDE = 'outside --dir'
const GUARDIAN = 'guardian review'
const UNUSED = 'never used'

export async function backfill(opts: BackfillOptions): Promise<SourceSummary[]> {
  const wanted = (id: string) => !opts.sources?.length || opts.sources.includes(id)
  const summaries: SourceSummary[] = []

  for (const source of fileSources()) {
    if (!wanted(source.id)) continue
    const found = await walkFiles(source.root, source.ext)
    const skipped: Record<string, number> = {}

    // Fold every transcript into the logical session it belongs to, so one
    // upload is one session. How that is determined differs by harness: Claude
    // Code and Pi co-locate a session's files, Codex relates them by ids in the
    // content. Either way `--limit` then counts sessions, never truncating one.
    const plans: SessionPlan[] =
      source.id === 'codex'
        ? (await groupCodexSessions(found)).map((g) => ({
            primary: g.primary,
            extras: g.extras,
            sessionKey: g.sessionKey,
            guardian: g.guardian,
            unused: g.unused,
          }))
        : groupIntoSessions(found).map((primary) => ({ primary, extras: [], sessionKey: null }))

    let ordered = await orderByAge(plans, opts.sinceDays)
    // A guardian thread reviews another thread's commands: the gateway takes its calls as side calls, never a
    // session's work, and plugin-setup folds only subagents into their root.
    const guardians = ordered.filter((p) => p.guardian).length
    if (guardians) skipped[GUARDIAN] = guardians
    const unused = ordered.filter((p) => p.unused).length
    if (unused) skipped[UNUSED] = unused
    ordered = ordered.filter((p) => !p.guardian && !p.unused)
    if (opts.dirs?.length || opts.dryRun || !opts.noRepos) {
      // The folders a session ran in are in its transcript, so the filter, the preview and its repos read them.
      for (const plan of ordered) {
        const content = await readFile(plan.primary, 'utf8').catch(() => '')
        plan.cwd = cwdFromContent(content)
        plan.cwds = cwdsFromContent(content)
        plan.startedAt = startOfContent(content)
      }
    }
    if (opts.dirs?.length) {
      const kept = ordered.filter((p) => cwdAllowed(p.cwd, opts.dirs!))
      if (ordered.length > kept.length) skipped[OUTSIDE] = ordered.length - kept.length
      ordered = kept
    }
    const selected = opts.limit ? ordered.slice(0, opts.limit) : ordered
    if (!opts.noRepos) {
      // Its subagents' files and a Codex session's sub-agent threads too: a path any of them named.
      for (const plan of selected) {
        const files = [plan.primary, ...(await sessionFiles(plan.primary)), ...plan.extras]
        plan.reads = readsOf(source.format, await Promise.all(files.map((f) => readFile(f, 'utf8').catch(() => ''))))
      }
    }
    if (selected.length === 0 && !Object.keys(skipped).length) continue
    summaries.push({ ...(await uploadFiles(opts, source.id, source.format, selected)), skipped })
  }

  if (wanted('opencode')) {
    const summary = await uploadOpencode(opts)
    if (summary) summaries.push(summary)
  }

  if (wanted('antigravity')) {
    const summary = await uploadAntigravity(opts)
    if (summary) summaries.push(summary)
  }

  return summaries
}

/** enterprise's `cwdAllowed`: whether `cwd` is one of `dirs` or under one; `~` is the home folder. */
export function cwdAllowed(cwd: string | null | undefined, dirs: string[]): boolean {
  if (!dirs.length) return true
  if (!cwd) return false
  const target = resolve(expandHome(cwd))
  return dirs.some((dir) => {
    const root = resolve(expandHome(dir))
    return target === root || target.startsWith(root + sep)
  })
}

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

type Where = Pick<BackfillProgress, 'cwd' | 'repo' | 'folderGone'>

/** A dry run's folder facts for each session: its repo, asked of git once per folder; for a folder that is gone,
 * the repo the repos sent find it in (`repoAbove`), so a removed worktree's sessions are listed under their repo. */
function reposOf(): (cwd: string | null | undefined) => Promise<Where> {
  const known = new Map<string, Promise<Where>>()
  return (cwd) => {
    if (!cwd) return Promise.resolve({ repo: null })
    if (!known.has(cwd))
      known.set(
        cwd,
        existsSync(cwd)
          ? repoName(cwd).then((repo) => ({ cwd, repo }))
          : repoAbove(cwd).then((repo) => ({ cwd, repo, folderGone: true })),
      )
    return known.get(cwd)!
  }
}

async function uploadFiles(
  opts: BackfillOptions,
  source: string,
  format: string,
  files: SessionPlan[],
): Promise<Omit<SourceSummary, 'skipped'>> {
  const summary = { source, found: files.length, uploaded: 0, deduped: 0, failed: 0, bytesUploaded: 0 }
  const repo = reposOf()

  let next = 0
  const workers = Array.from({ length: Math.max(1, opts.concurrency ?? 3) }, async () => {
    for (;;) {
      const index = next++
      if (index >= files.length) return
      const plan = files[index]!
      const path = plan.primary
      const placed = { cwds: plan.cwds ?? [], startedAt: plan.startedAt ?? null, reads: plan.reads ?? [] }
      const emit = (status: BackfillProgress['status'], extra?: Partial<BackfillProgress>) =>
        opts.onProgress?.({ source, index, total: files.length, label: path, status, ...placed, ...extra })

      if (opts.dryRun) {
        const info = await stat(path).catch(() => null)
        emit('planned', { bytes: info?.size ?? 0, ...(await repo(plan.cwd)) })
        continue
      }

      let result: UploadResult | null = null
      let error: string | undefined
      try {
        result = await upload({
          server: opts.server,
          token: opts.token,
          path,
          extras: plan.extras,
          sessionKey: plan.sessionKey,
          format,
          ...(plan.cwd ? { cwd: plan.cwd } : {}),
        })
      } catch (err) {
        error = (err as Error).message
      }

      if (!result) {
        summary.failed++
        emit('failed', { error })
        continue
      }
      if (result.deduped) summary.deduped++
      else {
        summary.uploaded++
        summary.bytesUploaded += result.gzipBytes
      }
      emit(result.deduped ? 'deduped' : 'uploaded', { bytes: result.bytes })
    }
  })

  await Promise.all(workers)
  return summary
}

/** OpenCode's sessions, a root and its subagents together: newest family first, cut by `--since` (on the family's
 * newest update), the folder filter (on the root's) and `--limit` (in families). A subagent uploaded without its
 * root would wait on the server for a root that never comes. */
export function opencodeFamilies(
  sessions: OpencodeSession[],
  o: { sinceDays?: number; limit?: number; dirs?: string[] },
): { kept: OpencodeSession[]; outside: number } {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const rootOf = (s: OpencodeSession): OpencodeSession => {
    const seen = new Set<string>()
    let cur = s
    while (cur.parentId && !seen.has(cur.id)) {
      seen.add(cur.id)
      const parent = byId.get(cur.parentId)
      if (!parent) break
      cur = parent
    }
    return cur
  }
  const families = new Map<string, OpencodeSession[]>()
  for (const s of sessions) {
    const root = rootOf(s)
    families.set(root.id, [...(families.get(root.id) ?? []), s])
  }
  const cutoff = o.sinceDays ? Date.now() - o.sinceDays * 86_400_000 : null
  const newest = (f: OpencodeSession[]) => Math.max(...f.map((s) => s.updated))
  let outside = 0
  const fams = [...families.entries()]
    .filter(([, f]) => !cutoff || newest(f) >= cutoff)
    .filter(([id, f]) => {
      const ok = cwdAllowed(byId.get(id)!.directory || null, o.dirs ?? [])
      if (!ok) outside += f.length
      return ok
    })
    .map(
      ([id, f]) => [id, f.sort((a, b) => Number(b.id === id) - Number(a.id === id) || a.created - b.created)] as const,
    )
    .sort(([, a], [, b]) => newest(b) - newest(a))
  return { kept: (o.limit ? fams.slice(0, o.limit) : fams).flatMap(([, f]) => f), outside }
}

async function uploadOpencode(opts: BackfillOptions): Promise<SourceSummary | null> {
  let collected
  try {
    collected = await collectOpencodeBundles()
  } catch (err) {
    const error = (err as Error).message
    opts.onProgress?.({ source: 'opencode', index: 0, total: 1, label: 'opencode.db', status: 'failed', error })
    return { source: 'opencode', found: 0, uploaded: 0, deduped: 0, failed: 1, bytesUploaded: 0, skipped: {} }
  }
  if (!collected) return null

  const { kept, outside } = opencodeFamilies(
    collected.bundles.map((b) => b.session),
    opts,
  )
  const order = new Map(kept.map((s, i) => [s.id, i]))
  const bundles = collected.bundles
    .filter((b) => order.has(b.session.id))
    .sort((a, b) => order.get(a.session.id)! - order.get(b.session.id)!)
  const count = bundles.length
  const summary: SourceSummary = {
    source: 'opencode',
    found: count,
    uploaded: 0,
    deduped: 0,
    failed: 0,
    bytesUploaded: 0,
    skipped: outside ? { [OUTSIDE]: outside } : {},
  }
  if (count === 0) return summary
  const repo = reposOf()

  let next = 0
  const workers = Array.from({ length: Math.max(1, opts.concurrency ?? 3) }, async () => {
    for (;;) {
      const index = next++
      if (index >= bundles.length) return
      const { bundle, session } = bundles[index]!
      const placed = {
        cwds: session.directory ? [session.directory] : [],
        startedAt: session.created || null,
        reads: opts.noRepos
          ? []
          : readsOf(
              'opencode-raw',
              bundle.files.map((f) => f.content),
            ),
      }
      const emit = (status: BackfillProgress['status'], extra?: Partial<BackfillProgress>) =>
        opts.onProgress?.({ source: 'opencode', index, total: count, label: session.id, status, ...placed, ...extra })

      if (opts.dryRun) {
        const bytes = bundle.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0)
        emit('planned', { bytes, ...(await repo(session.directory || null)) })
        continue
      }

      try {
        const result = await uploadBundle({
          server: opts.server,
          token: opts.token,
          bundle,
          format: 'opencode-raw',
          sourcePath: collected.dbPath,
        })
        if (result.deduped) summary.deduped++
        else {
          summary.uploaded++
          summary.bytesUploaded += result.gzipBytes
        }
        emit(result.deduped ? 'deduped' : 'uploaded', { bytes: result.bytes })
      } catch (err) {
        summary.failed++
        emit('failed', { error: (err as Error).message })
      }
    }
  })

  await Promise.all(workers)
  return summary
}

async function uploadAntigravity(opts: BackfillOptions): Promise<SourceSummary | null> {
  let families
  try {
    families = await collectAntigravityBundles()
  } catch (err) {
    const error = (err as Error).message
    opts.onProgress?.({ source: 'antigravity', index: 0, total: 1, label: 'antigravity', status: 'failed', error })
    return { source: 'antigravity', found: 0, uploaded: 0, deduped: 0, failed: 1, bytesUploaded: 0, skipped: {} }
  }
  if (!families.length) return null

  const skipped: Record<string, number> = {}
  const cutoff = opts.sinceDays ? Date.now() - opts.sinceDays * 86_400_000 : null
  let ordered = cutoff ? families.filter((f) => f.updatedAt >= cutoff) : families
  const unused = ordered.filter((f) => f.unused).length
  if (unused) skipped[UNUSED] = unused
  ordered = ordered.filter((f) => !f.unused)

  if (opts.dirs?.length) {
    const kept = ordered.filter((f) => cwdAllowed(f.cwd, opts.dirs!))
    if (ordered.length > kept.length) skipped[OUTSIDE] = ordered.length - kept.length
    ordered = kept
  }

  const selected = opts.limit ? ordered.slice(0, opts.limit) : ordered
  const count = selected.length
  const summary: SourceSummary = {
    source: 'antigravity',
    found: count,
    uploaded: 0,
    deduped: 0,
    failed: 0,
    bytesUploaded: 0,
    skipped,
  }
  if (count === 0) return Object.keys(skipped).length ? summary : null

  const repo = reposOf()
  let next = 0
  const workers = Array.from({ length: Math.max(1, opts.concurrency ?? 3) }, async () => {
    for (;;) {
      const index = next++
      if (index >= selected.length) return
      const fam = selected[index]!
      const placed = {
        cwds: fam.cwds,
        startedAt: fam.startedAt,
        reads: opts.noRepos
          ? []
          : readsOf(
              'antigravity-jsonl',
              fam.bundle.files.filter((f) => f.name.endsWith('.jsonl')).map((f) => f.content),
            ),
      }
      const emit = (status: BackfillProgress['status'], extra?: Partial<BackfillProgress>) =>
        opts.onProgress?.({ source: 'antigravity', index, total: count, label: fam.id, status, ...placed, ...extra })

      if (opts.dryRun) {
        const bytes = fam.bundle.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0)
        emit('planned', { bytes, ...(await repo(fam.cwd)) })
        continue
      }

      try {
        const result = await uploadBundle({
          server: opts.server,
          token: opts.token,
          bundle: fam.bundle,
          format: 'antigravity-jsonl',
          sourcePath: fam.primaryPath,
          ...(fam.cwd ? { cwd: fam.cwd } : {}),
        })
        if (result.deduped) summary.deduped++
        else {
          summary.uploaded++
          summary.bytesUploaded += result.gzipBytes
        }
        emit(result.deduped ? 'deduped' : 'uploaded', { bytes: result.bytes })
      } catch (err) {
        summary.failed++
        emit('failed', { error: (err as Error).message })
      }
    }
  })

  await Promise.all(workers)
  return summary
}

async function orderByAge(plans: SessionPlan[], sinceDays?: number): Promise<SessionPlan[]> {
  const cutoff = sinceDays ? Date.now() - sinceDays * 86_400_000 : null
  const stamped: Array<{ plan: SessionPlan; mtime: number }> = []
  for (const plan of plans) {
    try {
      const info = await stat(plan.primary)
      if (cutoff && info.mtimeMs < cutoff) continue
      stamped.push({ plan, mtime: info.mtimeMs })
    } catch {
      // Raced with deletion — skip.
    }
  }
  stamped.sort((a, b) => b.mtime - a.mtime)
  return stamped.map((s) => s.plan)
}
