/**
 * One upload's files, as the session documents the readers read: parse, merge, conform.
 */
import { readFile } from 'node:fs/promises'
import { rolloutOf, type Rollout } from './codex'
import { conform, type Line, type Lines } from './conform'
import type { Document } from './document'
import { group, parseFiles, type Harness } from './group'

/** Each transcript file's lines, in order, for what the adapter dropped. */
async function filesOf(paths: string[]): Promise<Line[][]> {
  const files: Line[][] = []
  for (const path of paths) {
    if (!path.endsWith('.jsonl')) continue
    const lines: Line[] = []
    for (const raw of (await readFile(path, 'utf8')).split('\n')) {
      if (!raw.trim()) continue
      try {
        lines.push(JSON.parse(raw))
      } catch {
        // the adapter skips a malformed line too
      }
    }
    files.push(lines)
  }
  return files
}

export async function build(harness: Harness, paths: string[]): Promise<Document[]> {
  const files = await filesOf(paths)
  // Claude Code's lines name themselves (`uuid`); a Codex rollout is one thread's, named in its `session_meta`.
  const lines: Lines = new Map()
  for (const line of files.flat()) if (typeof line?.uuid === 'string') lines.set(line.uuid, line)
  const rollouts = files.map(rolloutOf).filter((r): r is Rollout => r !== null)
  return group(await parseFiles(harness, paths)).map((s) => conform(s, lines, rollouts))
}
