/**
 * The documents a session's files make, as JSON on stdout: `tsx build-cli.ts <harness> <file>...`. For checking
 * the import against what the gateway built from the same session (the diff, docs/internal/local-session-import.md).
 */
import { build } from './build'
import type { Harness } from './group'

const [harness, ...paths] = process.argv.slice(2)
if (!harness || !paths.length) {
  process.stderr.write('usage: build-cli.ts <claude-code|codex|pi> <file>...\n')
  process.exit(2)
}
process.stdout.write(JSON.stringify(await build(harness as Harness, paths)) + '\n')
