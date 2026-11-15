/**
 * One upload's files, as the session documents the readers read: parse, merge, conform.
 */
import { conform } from './conform'
import type { Document } from './document'
import { group, parseFiles, type Harness } from './group'

export async function build(harness: Harness, paths: string[]): Promise<Document[]> {
  return group(await parseFiles(harness, paths)).map(conform)
}
