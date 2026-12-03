/**
 * A changed line's identity: enterprise's `normalizeLine`, `meaningful`,
 * `lineHash` and `isGeneratedFile` (packages/core/src/attribution/authored-lines.ts).
 * The mining service's `lines.py` is the same port, and it writes the ledger
 * (`pr_attribution_lines`), so a line hashed here meets the ledger's rows.
 * Change one, change both.
 */
import { createHash } from 'node:crypto'

/** Machine-generated files nobody authors. */
export const GENERATED_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
])

/** Machine-generated code across ecosystems, by path: near-universal generator suffixes and folders only. */
const GENERATED_PATTERNS: RegExp[] = [
  /\.pb\.(go|cc|h|dart|swift|rb)$/, // protobuf
  /\.pb\.gw\.go$/, // grpc-gateway
  /_pb2(_grpc)?\.py$/, // protobuf (python)
  /_pb\.(js|ts)$/, // protobuf (js/ts)
  /\.(g|freezed|gr|config)\.dart$/, // dart build_runner
  /\.(designer\.cs|g\.cs|g\.i\.cs)$/i, // c# designer / xaml
  /(^|\/)zz_generated\.[^/]*\.go$/, // kubernetes-style codegen
  /(_gen|_generated)\.(go|ts|tsx|js)$/,
  /\.(gen|generated)\.(go|ts|tsx|js)$/,
  /(^|\/)__generated__\//, // relay / graphql-codegen
]

/** A lockfile, or a path generated code is written to. */
export function isGeneratedFile(path: string): boolean {
  const base = path.split('/').pop() ?? path
  if (GENERATED_FILES.has(base)) return true
  return GENERATED_PATTERNS.some((re) => re.test(path))
}

/**
 * Whitespace collapsed and trimmed; '' for a line that means nothing on its
 * own (blank, bracket or punctuation only, a trivial closer).
 */
export function normalizeLine(l: string): string {
  const n = l.replace(/\s+/g, ' ').trim()
  if (n === '' || /^[{}()[\];,<>]+$/.test(n) || n === '=>' || n === '});') return ''
  return n
}

/** The lines, normalized, without those that mean nothing on their own. */
export function meaningful(lines: string[]): string[] {
  const out: string[] = []
  for (const l of lines) {
    const n = normalizeLine(l)
    if (n) out.push(n)
  }
  return out
}

/** A normalized line's identity: sha256, hex, cut to 128 bits. */
export function lineHash(normalized: string): string {
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32)
}
