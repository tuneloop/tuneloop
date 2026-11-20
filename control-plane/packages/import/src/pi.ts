/**
 * A pi session, as the readers read it.
 *
 * pi keeps a conversation as a tree of entries (`id`, `parentId`) in one file. Enterprise's adapter walks a
 * root-to-leaf path and makes an event of each message on it, in order, but keeps no entry's id. The path is walked
 * again here with the adapter's own tree code, so each event finds the entry it came from: what the developer sent
 * is named by its entry (`<session>:<entry>`), and a reply the provider refused is left out.
 *
 * pi writes its own text as entries of other kinds (a model change, a compaction, an extension's message), so every
 * user message on the path is one the developer sent, a skill they invoked (`/skill:`) included.
 */
import type { Line } from './conform'
import type { Document, Event } from './document'
import type * as E from './enterprise/core/model'
import { event, toolCall } from './event'
import {
  findBranchPaths,
  findCanonicalLeaf,
  findLeaves,
  walkToLeaf,
  type TreeEntry,
} from './enterprise/adapters/pi/tree'
import { cameBack, markOpeners } from './openers'

/** The roles the adapter's `walkPath` makes an event of: one each, in path order. */
const EVENTS = new Set(['user', 'assistant', 'bashExecution'])

/** The entries the session was read from, as `parsePi` chose them: one path, or one branch's when the file has more
 * than one leaf (the latest is the session itself; each other is `<session>~<leaf>`). */
function pathOf(s: E.Session, entries: TreeEntry[]): TreeEntry[] {
  const leaves = findLeaves(entries)
  if (leaves.length <= 1) {
    const leaf = findCanonicalLeaf(entries)
    return leaf ? walkToLeaf(entries, leaf) : []
  }
  const branches = findBranchPaths(entries, leaves)
  const leaf = s.sessionId.split('~')[1]
  return (leaf === undefined ? branches[0] : branches.find((b) => b.leafId === leaf))?.path ?? []
}

/** `file` is the session's transcript, header first, as `parsePi` read it. */
export function pi(s: E.Session, file: Line[]): Pick<Document, 'events' | 'toolCalls'> {
  const header = file[0]
  const sources = pathOf(s, file.slice(1)).filter((e) => e.type === 'message' && EVENTS.has((e as Line).message?.role))
  // An earlier branch's session keeps only its own work (`trimInheritedPrefix`): the end of its path.
  const from = sources.length - s.events.length
  if (from < 0) throw new Error(`pi session ${s.sessionId}: ${s.events.length} events from ${sources.length} messages`)
  const events: Event[] = []
  s.events.forEach((e, i) => {
    const out = event(e)
    if (out.kind === 'assistant' && !cameBack(out)) return
    if (out.kind === 'user') out.uuid = `${header.id}:${sources[from + i]!.id}`
    events.push(out)
  })
  markOpeners(events, false, () => true)
  return { events, toolCalls: s.toolCalls.map(toolCall) }
}
