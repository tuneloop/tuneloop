/**
 * An upload into the session documents it makes.
 *
 * The client's wire is plugin-setup's: a session bundle (enterprise's `adapters/bundle.ts`: every file of one
 * session, named by its path under the primary transcript's folder) tagged with a format. The adapters read files by
 * path, so a bundle is written out to a folder of its own first, in the layout it came from, as enterprise's
 * `analyze.ts` does: a Claude Code subagent's transcript still finds its `.meta.json` beside it.
 *
 * OpenCode's bundles (`opencode-raw`) are one session's database rows each. A subagent's rows go into its parent's
 * document, so those are built together from several uploads (`buildOpencode`).
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildAntigravity } from './antigravity'
import { build } from './build'
import type { Document } from './document'
import { parseBundle, type SessionBundle } from './enterprise/adapters/bundle'
import type { Harness } from './group'
import type { OpencodeUpload } from './opencode'

export { buildOpencode } from './build'
export { parseBundle, type SessionBundle }

/**
 * The import's version: what the parse loop compares each stored upload against. Bump it with any change to what a
 * transcript becomes, and every upload is parsed again.
 */
export const IMPORT_VERSION = 4 // 2: `git.start` from the transcript; 3: priced at the gateway's table; 4: repo/branch/cwd on the row and Antigravity transcripts

/** The formats an upload may name, and the harness each one is. */
export const FORMATS = {
  'claude-code-jsonl': 'claude-code',
  'codex-jsonl': 'codex',
  'pi-jsonl': 'pi',
  'opencode-raw': 'opencode',
  'antigravity-jsonl': 'antigravity',
} as const

export type Format = keyof typeof FORMATS
export type FileFormat = Exclude<Format, 'opencode-raw'>

export function isFormat(format: string): format is Format {
  return Object.hasOwn(FORMATS, format)
}

/** The documents a transcript bundle makes: usually one; a pi file with branches makes one per branch. */
export async function documentsOf(format: FileFormat, bundle: SessionBundle): Promise<Document[]> {
  if (format === 'antigravity-jsonl') return buildAntigravity(bundle)
  const dir = await mkdtemp(join(tmpdir(), 'cp-import-'))
  try {
    const paths: string[] = []
    for (const file of bundle.files) {
      const path = join(dir, file.name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, file.content, 'utf8')
      paths.push(path)
    }
    return await build(FORMATS[format] as Harness, paths)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** An `opencode-raw` bundle's rows, or null when it holds none. */
export function opencodeRowsOf(bundle: SessionBundle): OpencodeUpload | null {
  const file = bundle.files.find((f) => f.name === bundle.primary)
  if (!file) return null
  let value: unknown
  try {
    value = JSON.parse(file.content)
  } catch {
    return null
  }
  const v = value as Partial<OpencodeUpload> | null
  if (!v || typeof v !== 'object' || !v.session || typeof v.session.id !== 'string') return null
  if (!Array.isArray(v.messages) || !Array.isArray(v.parts)) return null
  return { session: v.session, messages: v.messages, parts: v.parts }
}
