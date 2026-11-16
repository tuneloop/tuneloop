/**
 * The session bundle: every file belonging to one logical session, uploaded and
 * analyzed as a single unit.
 *
 * A Claude Code session is not one file. The parent transcript sits at
 * `<id>.jsonl`, and each subagent it spawns writes its own transcript under
 * `<id>/subagents/agent-*.jsonl` — none of which appears in the parent. Treating
 * a file as the unit gets both halves wrong: the hook uploads only the parent
 * and silently loses every subagent's spend, while a directory walk uploads each
 * file separately and they overwrite each other, since ingest rebuilds a
 * session's rows wholesale and the last writer wins.
 *
 * Bundling makes the unit match reality. It also makes deduplication mean the
 * right thing: the hash covers every file, so changing any one of them
 * re-analyzes the session, and changing none is a no-op.
 */

export const BUNDLE_VERSION = 1

export interface BundleFile {
  /** Path relative to the session root, e.g. `subagents/agent-abc.jsonl`. */
  name: string
  content: string
}

export interface SessionBundle {
  bundleVersion: number
  /** The harness's own session id — what the job is keyed on. */
  sessionKey: string | null
  /** The primary transcript's name within `files`. */
  primary: string
  files: BundleFile[]
}

export type BundleResult = { ok: true; bundle: SessionBundle } | { ok: false; error: string }

/**
 * Order files deterministically: the primary transcript first, then the rest by
 * name. The content hash is taken over this order, so two clients that
 * discovered the same files in a different order still produce the same hash —
 * without which dedupe would be luck.
 */
export function orderFiles(files: BundleFile[], primary: string): BundleFile[] {
  const rest = files.filter((f) => f.name !== primary).sort((a, b) => a.name.localeCompare(b.name))
  const head = files.filter((f) => f.name === primary)
  return [...head, ...rest]
}

export function encodeBundle(bundle: SessionBundle): string {
  return JSON.stringify({ ...bundle, files: orderFiles(bundle.files, bundle.primary) })
}

export function parseBundle(raw: string): BundleResult {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (err) {
    return { ok: false, error: `not valid JSON: ${(err as Error).message}` }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'expected a JSON object' }
  const b = value as Partial<SessionBundle>
  if (typeof b.bundleVersion !== 'number' || b.bundleVersion > BUNDLE_VERSION) {
    return {
      ok: false,
      error: `unsupported bundle version ${String(b.bundleVersion)} — this server understands up to ${BUNDLE_VERSION}`,
    }
  }
  if (!Array.isArray(b.files) || b.files.length === 0) return { ok: false, error: 'bundle has no files' }
  for (const [i, f] of b.files.entries()) {
    if (!f || typeof f !== 'object') return { ok: false, error: `files[${i}] is not an object` }
    if (typeof f.name !== 'string' || !f.name) return { ok: false, error: `files[${i}] has no name` }
    if (typeof f.content !== 'string') return { ok: false, error: `files[${i}] has no content` }
    // Names become paths under a temp directory server-side; refuse anything
    // that could climb out of it.
    if (f.name.includes('..') || f.name.startsWith('/')) return { ok: false, error: `files[${i}] has an unsafe name` }
  }
  if (typeof b.primary !== 'string' || !b.files.some((f) => f.name === b.primary)) {
    return { ok: false, error: 'primary is missing from files' }
  }
  return {
    ok: true,
    bundle: {
      bundleVersion: b.bundleVersion,
      sessionKey: typeof b.sessionKey === 'string' ? b.sessionKey : null,
      primary: b.primary,
      files: b.files as BundleFile[],
    },
  }
}
