/**
 * One upload's files, parsed and merged into its sessions.
 *
 * Enterprise's path, as `apps/worker/src/analyze.ts` runs it: each file through
 * its harness's adapter, a Codex child's inherited prefix trimmed, sub-agents
 * grouped under their root, and each group merged. Not on the sync surface:
 * `analyze.ts` also holds enterprise's store and processors, so this is a port
 * of its few lines, not a copy of the file. `assignSeq` is left out: `seq` has
 * no reader here, and it lives in `blocks.ts` with the block partition.
 */
import { parseClaudeCode } from './enterprise/adapters/claude-code/parse'
import { parseCodex } from './enterprise/adapters/codex/parse'
import { parsePi } from './enterprise/adapters/pi/parse'
import { mergeSessions, trimInheritedPrefix } from './enterprise/core/merge'
import type { Session } from './enterprise/core/model'

export type Harness = 'claude-code' | 'codex' | 'pi'

const PARSERS: Record<Harness, (path: string) => Promise<Session | Session[] | null>> = {
  'claude-code': parseClaudeCode,
  codex: parseCodex,
  pi: parsePi,
}

/** Each transcript file through its harness's adapter. Sidecars (a subagent's `.meta.json`) sit beside their
 * transcript, where the adapter reads them itself. */
export async function parseFiles(harness: Harness, paths: string[]): Promise<Session[]> {
  const out: Session[] = []
  for (const path of paths) {
    if (!path.endsWith('.jsonl')) continue
    const parsed = await PARSERS[harness](path)
    if (parsed) out.push(...(Array.isArray(parsed) ? parsed : [parsed]))
  }
  return out
}

/** `analyze.ts`'s `rootIdOf`: a sub-agent folds under its root ancestor; a `/fork` is a session of its own. */
function rootIdOf(session: Session, byId: Map<string, Session>): string {
  if (!session.isSubagent) return session.id
  const seen = new Set<string>()
  let cur = session
  while (cur.forkedFromId && !seen.has(cur.id)) {
    seen.add(cur.id)
    const parent = byId.get(`${cur.source}:${cur.forkedFromId}`)
    if (!parent) return `${cur.source}:${cur.forkedFromId}`
    cur = parent
  }
  return cur.id
}

/** The sessions an upload's parsed files make, oldest first. */
export function group(all: Session[]): Session[] {
  const byId = new Map(all.map((s) => [s.id, s]))
  for (const s of all) {
    if (!s.forkedFromId) continue
    const parent = byId.get(`${s.source}:${s.forkedFromId}`)
    if (parent) trimInheritedPrefix(s, parent)
  }
  const groups = new Map<string, Session[]>()
  for (const s of all) {
    const key = rootIdOf(s, byId)
    const g = groups.get(key)
    if (g) g.push(s)
    else groups.set(key, [s])
  }
  return [...groups.values()].map(mergeSessions).sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))
}
