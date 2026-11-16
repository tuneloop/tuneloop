/**
 * `tuneloop-import`: upload the coding-agent sessions already on this machine to a control plane, once
 * (docs/local-session-import.md). The control plane serves this client, and its Import page shows the command with
 * the server and a token filled in.
 */
import { parseArgs } from 'node:util'
import { backfill, HARNESSES, type BackfillOptions, type BackfillProgress, type SourceSummary } from './backfill'
import { CLIENT_NAME, CLIENT_VERSION } from './version'

const USAGE = `${CLIENT_NAME} ${CLIENT_VERSION}

  Upload the sessions Claude Code, Codex, pi and OpenCode have kept on this
  machine to a Tuneloop control plane, so studies can re-run them.

  Usage:
    ${CLIENT_NAME} --server <url> --token <import token> [options]

  Options:
    --harness <list>   all (the default), or some of: ${HARNESSES.join(', ')}
    --since <days>     Only sessions active in the last N days
    --limit <n>        At most N sessions per harness, newest first
    --dir <path>       Only sessions that ran in this folder or under it
                       (repeat it, or separate folders with commas)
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
    quiet: values.quiet === true,
  }
}

function count(v: string | undefined): number | undefined {
  const n = v === undefined ? NaN : Number.parseInt(v, 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** A dry run's preview: what would go, by harness and repo, and what wouldn't, with why. */
export function preview(planned: BackfillProgress[], summaries: SourceSummary[]): string {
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
  lines.push('', 'Nothing was sent. Run the same command without --dry-run to upload.')
  return lines.join('\n') + '\n'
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
  const tty = process.stdout.isTTY && !quiet
  const summaries = await backfill({
    ...opts,
    onProgress: (e) => {
      if (e.status === 'planned') planned.push(e)
      if (quiet || (opts.dryRun && e.status === 'planned')) return
      const name = e.label.split('/').pop() ?? e.label
      const line = `  ${e.source} ${e.index + 1}/${e.total} ${e.status.padEnd(8)} ${name}${e.error ? ` — ${e.error}` : ''}`
      if (tty && !e.error) process.stdout.write(`\r\x1b[2K${line.slice(0, 100)}`)
      else process.stdout.write(`${line}\n`)
    },
  })
  if (tty) process.stdout.write('\r\x1b[2K')
  if (!quiet) process.stdout.write(opts.dryRun ? preview(planned, summaries) : report(summaries))
  return summaries.some((s) => s.failed > 0) ? 1 : 0
}
