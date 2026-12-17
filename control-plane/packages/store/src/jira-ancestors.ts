/**
 * Walk a Jira hierarchy UPWARD, one batched request per rung (docs/internal/artifacts.md
 * §7). Ported from enterprise's `packages/core/src/jira/ancestors.ts`.
 *
 * The Jira poll climbs from every ticket it read, so a subtask's story and its
 * epic get rows of their own: fetching only the direct parent writes the epic's
 * key onto the story as a pointer but never fetches the epic, and the Tickets
 * view's subtree cost stops dead there.
 *
 * What must not be duplicated is the termination: a rung cap and a cycle
 * guard, because a `parent_key` chain has no fixed depth and malformed data has
 * no natural end at all.
 */
import { JiraApiError, type JiraGateway } from './jira-gateway'
import type { ParsedIssue } from './jira-issue'

/**
 * How many rungs above the seed the climb will fetch: a termination bound. 5
 * covers every real hierarchy with room to spare; when it bites, the climb logs
 * the keys it did not reach.
 */
export const MAX_ANCESTOR_RUNGS = 5

/** The one log line the climb writes. */
export interface ClimbLog {
  debug(message: string): void
}

export interface ClimbOptions {
  /** Keys the caller already holds fresh; checked for every rung, so the climb never pays for one. */
  stop?: (key: string) => boolean
  /** Narrow one rung's keys before they are asked about: the 404 cache. */
  askable?: (keys: string[]) => Promise<string[]>
  /** Every issue the climb learned, as it learns it. */
  onIssue?: (issue: ParsedIssue) => void
  log?: ClimbLog
  /** Prefix for the debug lines. */
  label?: string
  maxRungs?: number
}

/** The parent key an issue names, uppercased, or null, with the self-parent guard. */
export function parentKeyOf(issue: ParsedIssue): string | null {
  const raw = typeof issue.details.parent_key === 'string' ? issue.details.parent_key : null
  if (!raw) return null
  const key = raw.trim().toUpperCase()
  // A self-parent is a malformed payload, not a rung.
  return key && key !== issue.key.trim().toUpperCase() ? key : null
}

/**
 * Fetch `seeds` and then everything above them.
 *
 * Never throws and never drops a ticket. A rung Jira will not answer for ends
 * that branch: without the payload there is no next `parent_key` to follow. A
 * miss is not recorded as missing either: only a definitive 404 justifies that,
 * and a batch can't tell absent from invisible.
 *
 * @returns every ancestor Jira answered for at any rung, keyed by UPPERCASE key,
 *   nearest rungs first (breadth-first, in a Map's insertion order).
 */
export async function climbAncestors(
  jira: JiraGateway,
  seeds: Iterable<string>,
  opts: ClimbOptions = {},
): Promise<Map<string, ParsedIssue>> {
  const { stop, askable, onIssue, log, maxRungs = MAX_ANCESTOR_RUNGS } = opts
  const label = opts.label ?? 'jira ancestor climb'
  const out = new Map<string, ParsedIssue>()

  /** Every key any rung has already put in a frontier: the cycle guard. */
  const asked = new Set<string>()
  const enqueue = (frontier: Set<string>, key: string | null) => {
    if (!key) return
    if (asked.has(key)) return
    if (stop?.(key)) return
    frontier.add(key)
  }

  let frontier = new Set<string>()
  for (const s of seeds) enqueue(frontier, s.trim().toUpperCase())

  for (let rung = 0; rung < maxRungs && frontier.size > 0; rung++) {
    for (const k of frontier) asked.add(k)
    const keys = askable ? await askable([...frontier]) : [...frontier]
    if (keys.length === 0) break

    let found: Map<string, ParsedIssue>
    try {
      found = await jira.issuesByKeys(keys)
    } catch (err) {
      // Stop the WHOLE climb, not just this rung: the next rung's keys are only
      // knowable from this rung's payloads, which we did not get.
      const status = err instanceof JiraApiError ? err.status : 'error'
      log?.debug(`${label} (rung ${rung + 1}, ${keys.length} keys): ${status} — stopping`)
      break
    }

    const next = new Set<string>()
    for (const [key, issue] of found) {
      out.set(key, issue)
      onIssue?.(issue)
      enqueue(next, parentKeyOf(issue))
    }
    const missed = keys.length - found.size
    if (missed > 0) log?.debug(`${label} (rung ${rung + 1}): ${missed}/${keys.length} key(s) not returned`)
    frontier = next
  }

  if (frontier.size > 0) {
    log?.debug(`${label}: stopped at ${maxRungs} rungs, ${frontier.size} key(s) unfetched: ${[...frontier].join(', ')}`)
  }
  return out
}
