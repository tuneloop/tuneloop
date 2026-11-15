/**
 * The import's copy of enterprise's parse layer (`packages/import/src/enterprise`), against an enterprise checkout.
 *
 * The rule enterprise keeps with the OSS repo (its `scripts/sync-from-oss.ts`): these files stay byte-identical, so
 * an upstream fix is a copy, not a re-derivation. This reports drift and copies nothing; whether an upstream change
 * applies here is a person's call. Everything ours (the conform step, grouping) sits outside that folder.
 *
 *   pnpm import-drift                      # against ~/projects/tuneloop-enterprise
 *   pnpm import-drift --enterprise <path>  # or TUNELOOP_ENTERPRISE_ROOT
 *   pnpm import-drift --diff               # with the diffs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'

const args = process.argv.slice(2)
const at = args.indexOf('--enterprise')
const root = resolve(
  (at >= 0 ? args[at + 1] : undefined) ??
    process.env.TUNELOOP_ENTERPRISE_ROOT ??
    join(homedir(), 'projects', 'tuneloop-enterprise'),
)
const upstream = join(root, 'packages', 'core', 'src')
const here = resolve(new URL('../packages/import/src/enterprise', import.meta.url).pathname)

if (!existsSync(upstream)) {
  process.stderr.write(
    `enterprise checkout not found at ${root}: pass --enterprise <path> or set TUNELOOP_ENTERPRISE_ROOT\n`,
  )
  process.exit(2)
}

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]))

let drifted = 0
for (const path of files(here)) {
  const rel = relative(here, path)
  const theirs = join(upstream, rel)
  if (!existsSync(theirs)) {
    process.stdout.write(`? ${rel}: gone from enterprise (renamed or removed)\n`)
    drifted++
  } else if (!readFileSync(theirs).equals(readFileSync(path))) {
    process.stdout.write(`M ${rel}\n`)
    if (args.includes('--diff')) {
      try {
        execFileSync('git', ['diff', '--no-index', '--', path, theirs], { stdio: 'inherit' })
      } catch {
        // git diff exits 1 when the files differ
      }
    }
    drifted++
  }
}
process.stdout.write(drifted ? `${drifted} file(s) drifted from ${root}\n` : `in step with ${root}\n`)
process.exit(drifted ? 1 : 0)
