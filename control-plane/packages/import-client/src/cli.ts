/**
 * `tuneloop-import`: upload the coding-agent sessions already on this machine to a control plane, once
 * (docs/internal/local-session-import.md). The control plane serves this client, and its Import page shows the command with
 * the server and a token filled in.
 */
import { homedir } from 'node:os'
import { basename, dirname, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { backfill, HARNESSES, type BackfillOptions, type BackfillProgress, type SourceSummary } from './backfill'
import { machineId } from './machine-id'
import { planRepos, sendRepos, type RepoPlan, type RepoResult, type SessionPlace } from './repos'
import { CLIENT_NAME, CLIENT_VERSION } from './version'

const USAGE = `${CLIENT_NAME} ${CLIENT_VERSION}

  Upload the sessions Claude Code, Codex, pi, OpenCode and Antigravity have kept
  on this machine to a Tuneloop control plane, so studies can re-run them, and
  the git history of the repos they ran in or read from, so each session can
  start where it did: the branches in use while they ran, read from this
  machine's clones.

  Usage:
    ${CLIENT_NAME} --server <url> --token <import token> [options]

  Options:
    --harness <list>   all (the default), or some of: ${HARNESSES.join(', ')}
    --since <days>     Only sessions active in the last N days
    --limit <n>        At most N sessions per harness, newest first
    --dir <path>       Only sessions that ran in this folder or under it
                       (repeat it, or separate folders with commas); the
                       other repos those sessions read still go
    --no-repos         Send the sessions alone, none of their repos' history
    --dry-run          List what would be sent, by harness and repo, and send nothing
    --quiet            No progress output
    --version, --help
`

export interface Options extends Omit<BackfillOptions, 'onProgress'> {
  quiet: boolean
}

/** The command line, as backfill options. Throws on a missing server or token, or an unknown harness. */
export function options(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    options: {
      server: { type: 'string' },
      token: { type: 'string' },
      harness: { type: 'string' },
      since: { type: 'string' },
      limit: { type: 'string' },
      concurrency: { type: 'string' },
      dir: { type: 'string', multiple: true },
      'dry-run': { type: 'boolean' },
      'no-repos': { type: 'boolean' },
      quiet: { type: 'boolean' },
    },
    strict: true,
  })
  if (!values.server) throw new Error('--server <url> is required')
  if (!values.token) throw new Error('--token <import token> is required')
  const listed = (values.harness ?? 'all').split(',').map((h) => h.trim())
  const unknown = listed.filter((h) => h !== 'all' && !(HARNESSES as readonly string[]).includes(h))
  if (unknown.length) throw new Error(`unknown harness ${unknown.join(', ')}: one of all, ${HARNESSES.join(', ')}`)
  const dirs = (values.dir ?? [])
    .flatMap((d) => d.split(','))
    .map((d) => d.trim())
    .filter(Boolean)
  return {
    server: values.server.replace(/\/+$/, ''),
    token: values.token,
    sources: listed.includes('all') ? undefined : listed,
    sinceDays: count(values.since),
    limit: count(values.limit),
    concurrency: count(values.concurrency),
    ...(dirs.length ? { dirs } : {}),
    dryRun: values['dry-run'] === true,
    noRepos: values['no-repos'] === true,
    quiet: values.quiet === true,
  }
}

function count(v: string | undefined): number | undefined {
  const n = v === undefined ? NaN : Number.parseInt(v, 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** A dry run's preview: what would go, by harness and repo, and what wouldn't, with why; then the repos, unless
 * `--no-repos`; and last, that nothing was sent. */
export function preview(
  planned: BackfillProgress[],
  summaries: SourceSummary[],
  repos: { repos: RepoPlan[]; skipped: Record<string, number> } | null = null,
): string {
  const lines: string[] = ['', 'Would upload:']
  const groups = new Map<string, { sessions: number; bytes: number }>()
  for (const e of planned) {
    const where =
      e.repo ?? (e.folderGone ? '(its folder is gone)' : e.cwd ? '(not in a git repo)' : '(no folder recorded)')
    const key = `${e.source}\t${where}`
    const g = groups.get(key) ?? { sessions: 0, bytes: 0 }
    g.sessions++
    g.bytes += e.bytes ?? 0
    groups.set(key, g)
  }
  if (!groups.size) lines.push('  nothing')
  for (const [key, g] of [...groups.entries()].sort()) {
    const [source, repo] = key.split('\t')
    lines.push(`  ${source!.padEnd(12)} ${repo!.padEnd(32)} ${String(g.sessions).padStart(4)} sessions  ${mb(g.bytes)}`)
  }
  const skipped = summaries.flatMap((s) =>
    Object.entries(s.skipped).map(([why, n]) => `  ${s.source.padEnd(12)} ${n} ${why}`),
  )
  if (skipped.length) lines.push('', 'Left out:', ...skipped)
  const failed = summaries.filter((s) => s.failed > 0 && s.found === 0)
  for (const s of failed) lines.push('', `  ${s.source}: could not be read`)
  const reposPart = repos ? previewRepos(repos.repos, repos.skipped) : ''
  return lines.join('\n') + '\n' + reposPart + '\nNothing was sent. Run the same command without --dry-run to upload.\n'
}

/** Where a repo is on this machine, as a developer would write it: its main checkout, or a bare repo's folder. */
function whereIs(r: RepoPlan): string {
  const path = basename(r.commonDir) === '.git' ? dirname(r.commonDir) : r.commonDir
  const home = homedir()
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path
}

/** How a repo's sessions used it: worked in it, or only named paths in it. */
function used(r: RepoPlan): string {
  const plural = (n: number) => `${n} session${n === 1 ? '' : 's'}`
  if (!r.sessions) return `read by ${plural(r.readBy)}`
  return r.readBy ? `${plural(r.sessions)}, read by ${r.readBy} more` : plural(r.sessions)
}

/** A dry run's repos: each one, where it is, with what of its history would go, and the sessions no repo was read
 * for. */
export function previewRepos(repos: RepoPlan[], skipped: Record<string, number>): string {
  const lines = ['', 'Repos, sent beside their sessions so studies can start each from its history:']
  if (!repos.length) lines.push('  none')
  for (const r of repos) {
    const kept = Object.keys(r.refs).filter((ref) => ref.startsWith('refs/tuneloop/kept/')).length
    const what = [
      `${r.branches.length} branch${r.branches.length === 1 ? '' : 'es'} (${r.branches.join(', ')})`,
      ...(kept ? [`${kept} commit${kept === 1 ? '' : 's'} no branch reaches`] : []),
      ...(r.shallow.length ? ['shallow'] : []),
    ]
    lines.push(
      `  ${r.folder.padEnd(24)} ${(r.remote ?? '(no remote)').padEnd(44)} ${used(r)}`,
      `  ${''.padEnd(24)} ${whereIs(r)}`,
      `  ${''.padEnd(24)} ${what.join('; ')}; up to ${mb(r.onDisk)} the first time`,
    )
  }
  const left = Object.entries(skipped).map(([why, n]) => `  ${n} session${n === 1 ? '' : 's'}: ${why}`)
  if (left.length) lines.push('', 'No repo read for:', ...left)
  return lines.join('\n') + '\n'
}

function reportRepos(results: RepoResult[], skipped: Record<string, number>): string {
  if (!results.length && !Object.keys(skipped).length) return ''
  const sent = results.filter((r) => r.status === 'sent')
  const parts = [
    `${sent.length} sent (${mb(sent.reduce((n, r) => n + r.bytes, 0))})`,
    `${results.filter((r) => r.status === 'unchanged').length} already there`,
    ...Object.entries(skipped).map(([why, n]) => `${n} session${n === 1 ? '' : 's'} with no repo: ${why}`),
  ]
  const lines = ['', `  ${'repos'.padEnd(12)} ${parts.join(', ')}`]
  for (const r of results.filter((r) => r.status === 'failed')) {
    lines.push(`  ${''.padEnd(12)} FAILED ${r.folder}: ${r.error}`)
  }
  return lines.join('\n') + '\n'
}

/** Where each session ran, from the backfill's progress: the repos to send. */
function placesOf(events: BackfillProgress[]): SessionPlace[] {
  return events
    .filter((e) => e.status === 'planned' || e.status === 'uploaded' || e.status === 'deduped')
    .flatMap((e) => {
      const at = { startedAt: e.startedAt ?? null, session: `${e.source}:${e.label}` }
      return [
        ...(e.cwds ?? []).map((path) => ({ path, ...at })),
        ...(e.reads ?? []).map((path) => ({ path, ...at, read: true })),
      ]
    })
}

function report(summaries: SourceSummary[]): string {
  if (summaries.length === 0) return 'No sessions found on this machine.\n'
  const lines: string[] = ['']
  let bytes = 0
  for (const s of summaries) {
    bytes += s.bytesUploaded
    const skipped = Object.entries(s.skipped).map(([why, n]) => `${n} ${why}`)
    const parts = [`${s.uploaded} uploaded`, `${s.deduped} already there`, ...(s.failed ? [`${s.failed} FAILED`] : [])]
    lines.push(`  ${s.source.padEnd(12)} ${[...parts, ...skipped].join(', ')}`)
  }
  if (bytes > 0) lines.push(`  ${''.padEnd(12)} ${mb(bytes)} sent`)
  lines.push('', '  The control plane reads them in the background; they appear on its Sessions tab.')
  return lines.join('\n') + '\n'
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE)
    return 0
  }
  if (argv.includes('--version')) {
    process.stdout.write(`${CLIENT_VERSION}\n`)
    return 0
  }
  let o: Options
  try {
    o = options(argv)
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}`)
    return 1
  }
  const { quiet, ...opts } = o
  const planned: BackfillProgress[] = []
  const placed: BackfillProgress[] = []
  const tty = process.stdout.isTTY && !quiet
  const summaries = await backfill({
    ...opts,
    onProgress: (e) => {
      if (e.status === 'planned') planned.push(e)
      placed.push(e)
      if (quiet || (opts.dryRun && e.status === 'planned')) return
      const name = e.label.split('/').pop() ?? e.label
      const line = `  ${e.source} ${e.index + 1}/${e.total} ${e.status.padEnd(8)} ${name}${e.error ? ` — ${e.error}` : ''}`
      if (tty && !e.error) process.stdout.write(`\r\x1b[2K${line.slice(0, 100)}`)
      else process.stdout.write(`${line}\n`)
    },
  })
  if (tty) process.stdout.write('\r\x1b[2K')
  const repos = opts.noRepos ? null : await planRepos(placesOf(placed))
  if (opts.dryRun) {
    if (!quiet) process.stdout.write(preview(planned, summaries, repos))
    return 0
  }
  if (!quiet) process.stdout.write(report(summaries))
  let failedRepos = false
  if (repos) {
    const results = await sendRepos(repos.repos, {
      server: opts.server,
      token: opts.token,
      machineId: machineId(),
      onRepo: (r) => {
        if (!quiet && tty) process.stdout.write(`\r\x1b[2K  repos ${r.status.padEnd(9)} ${r.folder}`.slice(0, 100))
      },
    })
    if (tty) process.stdout.write('\r\x1b[2K')
    if (!quiet) process.stdout.write(reportRepos(results, repos.skipped))
    failedRepos = results.some((r) => r.status === 'failed')
  }
  return summaries.some((s) => s.failed > 0) || failedRepos ? 1 : 0
}
