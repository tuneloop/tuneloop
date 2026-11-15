/**
 * One upload's files, as the session documents the readers read: parse, merge, conform.
 */
import { readFile } from 'node:fs/promises'
import { conform, type Lines } from './conform'
import type { Document } from './document'
import { group, parseFiles, type Harness } from './group'

/** Every line of the files that has an id of its own, for what the adapter dropped. */
async function linesOf(paths: string[]): Promise<Lines> {
  const lines: Lines = new Map()
  for (const path of paths) {
    if (!path.endsWith('.jsonl')) continue
    for (const raw of (await readFile(path, 'utf8')).split('\n')) {
      if (!raw.trim()) continue
      try {
        const line = JSON.parse(raw)
        if (typeof line?.uuid === 'string') lines.set(line.uuid, line)
      } catch {
        // the adapter skips a malformed line too
      }
    }
  }
  return lines
}

export async function build(harness: Harness, paths: string[]): Promise<Document[]> {
  const lines = await linesOf(paths)
  return group(await parseFiles(harness, paths)).map((s) => conform(s, lines))
}
