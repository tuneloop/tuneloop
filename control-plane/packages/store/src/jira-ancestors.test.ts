/**
 * The shared upward walk, tested directly. Ported from enterprise's
 * `packages/core/src/jira/ancestors.test.ts`.
 *
 * What lives only here is the walk's own contract: where it terminates, what it
 * costs, and the order it returns rungs in. The interesting cases are the ones no
 * real Jira site produces: a cycle, a chain deeper than any hierarchy, a rung that
 * fails halfway up.
 */
import { describe, expect, it } from 'vitest'
import { climbAncestors, parentKeyOf, MAX_ANCESTOR_RUNGS } from './jira-ancestors'
import { JiraApiError, type JiraGateway } from './jira-gateway'
import type { ParsedIssue } from './jira-issue'

function issue(key: string, parentKey?: string): ParsedIssue {
  return {
    key,
    state: 'open',
    title: `${key} title`,
    updatedAt: '2026-07-01T00:00:00.000Z',
    details: { issue_key: key, ...(parentKey ? { parent_key: parentKey } : {}) },
  }
}

/**
 * A gateway that answers from a key→issue map, recording each rung's request.
 * Modelled on the real endpoint: keys it does not know are simply ABSENT from the
 * answer rather than an error. `fail` throws on the Nth batch (1-based).
 */
function stub(
  known: ParsedIssue[],
  opts: { failOnBatch?: number; status?: number } = {},
): JiraGateway & { batches: string[][] } {
  const byKey = new Map(known.map((i) => [i.key.toUpperCase(), i]))
  const batches: string[][] = []
  return {
    batches,
    issue: async () => null,
    search: async () => [],
    issuesByKeys: async (keys: string[]) => {
      batches.push([...keys])
      if (opts.failOnBatch === batches.length) {
        throw new JiraApiError('nope', opts.status ?? 403)
      }
      const out = new Map<string, ParsedIssue>()
      for (const k of keys) {
        const hit = byKey.get(k.toUpperCase())
        if (hit) out.set(k.toUpperCase(), hit)
      }
      return out
    },
  }
}

/** A chain `AL-<from>` → `AL-<from+1>` → … → `AL-<to>`, the top rung parentless. */
function chain(from: number, to: number): ParsedIssue[] {
  const out: ParsedIssue[] = []
  for (let i = from; i <= to; i++) out.push(issue(`AL-${i}`, i < to ? `AL-${i + 1}` : undefined))
  return out
}

describe('parentKeyOf', () => {
  it('uppercases and trims, because a key is compared as a string everywhere', () => {
    expect(parentKeyOf(issue('AL-9', '  al-106 '))).toBe('AL-106')
  })

  it('drops a self-parent, whatever case it is written in', () => {
    // Malformed data, not a rung: followed, it is a one-node cycle.
    expect(parentKeyOf(issue('AL-106', 'al-106'))).toBeNull()
  })

  it('is null when there is no parent_key, or it is not a string', () => {
    expect(parentKeyOf(issue('AL-9'))).toBeNull()
    expect(parentKeyOf({ ...issue('AL-9'), details: { parent_key: 42 } })).toBeNull()
    expect(parentKeyOf({ ...issue('AL-9'), details: { parent_key: '   ' } })).toBeNull()
  })
})

describe('climbAncestors — where the walk stops', () => {
  it('follows the chain to the top, one batched request per rung', async () => {
    const jira = stub(chain(106, 108))
    const found = await climbAncestors(jira, ['AL-106'])

    expect(jira.batches).toEqual([['AL-106'], ['AL-107'], ['AL-108']])
    expect([...found.keys()]).toEqual(['AL-106', 'AL-107', 'AL-108'])
  })

  it('returns rungs NEAREST FIRST — the order the backlog cap drops from', async () => {
    // Two seeds at different depths, so insertion order cannot be confused with key
    // order: AL-300's chain is longer, and its top rung must still come last.
    const jira = stub([issue('AL-200', 'AL-900'), ...chain(300, 302), issue('AL-900')])
    const found = await climbAncestors(jira, ['AL-200', 'AL-300'])

    expect([...found.keys()]).toEqual(['AL-200', 'AL-300', 'AL-900', 'AL-301', 'AL-302'])
  })

  it('stops at the rung cap and says which keys it never reached', async () => {
    const logs: string[] = []
    const jira = stub(chain(100, 120))
    const found = await climbAncestors(jira, ['AL-100'], {
      log: { debug: (m) => void logs.push(m) },
    })

    expect(jira.batches).toHaveLength(MAX_ANCESTOR_RUNGS)
    expect(found.size).toBe(MAX_ANCESTOR_RUNGS)
    // Diagnosable rather than mysteriously missing its top rungs.
    expect(logs.some((l) => l.includes(`stopped at ${MAX_ANCESTOR_RUNGS} rungs`) && l.includes('AL-105'))).toBe(true)
  })

  it('honours a lower maxRungs, so a caller can climb less far', async () => {
    const jira = stub(chain(100, 120))
    const found = await climbAncestors(jira, ['AL-100'], { maxRungs: 2 })

    expect(jira.batches).toEqual([['AL-100'], ['AL-101']])
    expect([...found.keys()]).toEqual(['AL-100', 'AL-101'])
  })

  it('terminates on a cycle instead of alternating forever', async () => {
    const jira = stub([issue('AL-1', 'AL-2'), issue('AL-2', 'AL-3'), issue('AL-3', 'AL-1')])
    const found = await climbAncestors(jira, ['AL-1'])

    // Each key is asked about ONCE — the `asked` guard, not the rung cap, is what
    // ends this: three rungs, not five.
    expect(jira.batches).toEqual([['AL-1'], ['AL-2'], ['AL-3']])
    expect(found.size).toBe(3)
  })

  it('ends a branch at a rung Jira does not know', async () => {
    // AL-106 exists and names AL-1; AL-1 does not exist. Without the payload there is
    // no next parent_key, so the branch simply ends — and the row that named the
    // missing rung keeps its edge, for whichever later run can resolve it.
    const jira = stub([issue('AL-106', 'AL-1')])
    const found = await climbAncestors(jira, ['AL-106'])

    expect(jira.batches).toEqual([['AL-106'], ['AL-1']])
    expect([...found.keys()]).toEqual(['AL-106'])
  })

  it('asks once for an ancestor two branches share', async () => {
    const jira = stub([issue('AL-10', 'AL-106'), issue('AL-11', 'AL-106'), issue('AL-106')])
    const found = await climbAncestors(jira, ['AL-10', 'AL-11'])

    expect(jira.batches).toEqual([['AL-10', 'AL-11'], ['AL-106']])
    expect(found.size).toBe(3)
  })
})

describe('climbAncestors — failure keeps what it already learned', () => {
  it('a failed FIRST rung returns nothing and throws nothing', async () => {
    const jira = stub(chain(106, 108), { failOnBatch: 1 })
    const found = await climbAncestors(jira, ['AL-106'])

    expect(found.size).toBe(0)
  })

  it('a failure HALFWAY up keeps the rungs below it', async () => {
    // The whole climb stops, not just the failed rung: the next rung's keys are only
    // knowable from the payloads this rung did not return. What was already fetched
    // stands.
    const logs: string[] = []
    const jira = stub(chain(106, 110), { failOnBatch: 3, status: 429 })
    const found = await climbAncestors(jira, ['AL-106'], {
      log: { debug: (m) => void logs.push(m) },
      label: 'test climb',
    })

    expect([...found.keys()]).toEqual(['AL-106', 'AL-107'])
    expect(jira.batches).toEqual([['AL-106'], ['AL-107'], ['AL-108']])
    expect(logs.some((l) => l.startsWith('test climb') && l.includes('429'))).toBe(true)
  })
})

describe('climbAncestors — what the caller can veto', () => {
  it('never asks about a key the caller already holds, at any rung', async () => {
    // `stop` is consulted for every rung, not just the seeds: AL-107 is a row the
    // caller fetched as a child (or has in its pool), so the climb neither pays for
    // it nor follows past it — the caller's own row carries that edge.
    const jira = stub(chain(106, 110))
    const found = await climbAncestors(jira, ['AL-106'], { stop: (key) => key === 'AL-107' })

    expect(jira.batches).toEqual([['AL-106']])
    expect([...found.keys()]).toEqual(['AL-106'])
  })

  it('costs nothing when every seed is already held', async () => {
    const jira = stub(chain(106, 108))
    const found = await climbAncestors(jira, ['AL-106'], { stop: () => true })

    expect(jira.batches).toEqual([])
    expect(found.size).toBe(0)
  })

  it('narrows each rung through askable — the negative cache', async () => {
    // AL-107 got a definitive 404 on some earlier run, so it is not asked about again
    // and its branch ends there. AL-900, seeded alongside it, is unaffected.
    const asked: string[][] = []
    const jira = stub([issue('AL-106', 'AL-107'), issue('AL-107', 'AL-108'), issue('AL-900')])
    const found = await climbAncestors(jira, ['AL-106', 'AL-900'], {
      askable: async (keys) => {
        asked.push([...keys])
        return keys.filter((k) => k !== 'AL-107')
      },
    })

    expect(asked).toEqual([['AL-106', 'AL-900'], ['AL-107']])
    expect(jira.batches).toEqual([['AL-106', 'AL-900']])
    expect([...found.keys()]).toEqual(['AL-106', 'AL-900'])
  })

  it('stops without a request when askable empties a rung', async () => {
    const jira = stub(chain(106, 108))
    const found = await climbAncestors(jira, ['AL-106'], { askable: async () => [] })

    expect(jira.batches).toEqual([])
    expect(found.size).toBe(0)
  })

  it('reports every issue it learns through onIssue, in rung order', async () => {
    // This is how a rung's live state reaches the authoritative tier — an epic
    // somebody closed in the Jira UI lands as done at any depth, not just rung one.
    const seen: string[] = []
    const jira = stub(chain(106, 108))
    await climbAncestors(jira, ['AL-106'], { onIssue: (i) => seen.push(i.key) })

    expect(seen).toEqual(['AL-106', 'AL-107', 'AL-108'])
  })

  it('uppercases and trims its seeds, so a caller cannot ask twice for one key', async () => {
    const jira = stub([issue('AL-106')])
    const found = await climbAncestors(jira, [' al-106 ', 'AL-106'])

    expect(jira.batches).toEqual([['AL-106']])
    expect([...found.keys()]).toEqual(['AL-106'])
  })
})
