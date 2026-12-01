/** Enterprise's `packages/core/src/jira/backlog.test.ts`, ported whole. */
import { describe, expect, it } from 'vitest'
import {
  BacklogCache,
  backlogJql,
  bucketStart,
  describeBacklog,
  emptyBacklog,
  fetchBacklog,
  poolFromIssues,
  BACKLOG_BUCKET_MS,
  CREATED_GRACE_DAYS,
  POOL_CAP,
  RESOLVED_GRACE_DAYS,
  withElders,
} from './backlog'
import type { JiraGateway } from '@tuneloop/cp-store/jira-gateway'
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import type { BacklogPool, SessionOwner } from '../core/processor'

const OWNER: SessionOwner = { userId: 'u1', email: 'dev@example.com', name: 'Dev' }

function issue(key: string, over: Partial<ParsedIssue> & { parentKey?: string; issuetype?: string } = {}): ParsedIssue {
  const { parentKey, issuetype, ...rest } = over
  return {
    key,
    state: 'in_progress',
    title: `${key} title`,
    updatedAt: '2026-07-01T00:00:00.000Z',
    details: {
      issue_key: key,
      ...(issuetype ? { issuetype } : { issuetype: 'Task' }),
      ...(parentKey ? { parent_key: parentKey } : {}),
    },
    ...rest,
  }
}

/**
 * A gateway that records the JQL it was asked and replays a canned answer.
 *
 * It records the requested `pageSize` too, and deliberately IGNORES it when
 * answering — the generosity is the trap the truncation test has to close. A stub
 * that returns more rows than were asked for is how `truncated` came to look tested
 * while being unreachable against the real gateway, so the size we ASKED FOR is
 * asserted directly rather than inferred from what came back.
 */
function stubJira(
  answer: ParsedIssue[] | Error,
): JiraGateway & { calls: string[]; pageSizes: Array<number | undefined> } {
  const calls: string[] = []
  const pageSizes: Array<number | undefined> = []
  return {
    calls,
    pageSizes,
    issue: async () => null,
    issuesByKeys: async () => new Map(),
    search: async (jql: string, opts?: { pageSize?: number }) => {
      calls.push(jql)
      pageSizes.push(opts?.pageSize)
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

/**
 * A gateway that answers the ELDER CLIMB from a key→issue map, recording each rung's
 * request. Modelled on the real endpoint: unknown keys are simply absent from the
 * answer rather than an error.
 */
function climbJira(known: ParsedIssue[], searchAnswer: ParsedIssue[] = []): JiraGateway & { batches: string[][] } {
  const byKey = new Map(known.map((i) => [i.key.toUpperCase(), i]))
  const batches: string[][] = []
  return {
    batches,
    issue: async () => null,
    issuesByKeys: async (keys: string[]) => {
      batches.push([...keys])
      const out = new Map<string, ParsedIssue>()
      for (const k of keys) {
        const hit = byKey.get(k.toUpperCase())
        if (hit) out.set(k.toUpperCase(), hit)
      }
      return out
    },
    search: async () => searchAnswer,
  }
}

describe('backlogJql — the window is anchored to when the session ran', () => {
  // The whole point of the feature: the question is "what was live THEN", never
  // "what is open now". If this ever silently became now-relative, a reprocessed
  // old session would be offered every ticket except the one it actually did.
  it('bounds resolution at one week after the session start, in Jira timestamp form', () => {
    const jql = backlogJql(OWNER.email, '2026-07-01T09:30:00.000Z')
    expect(jql).toContain('assignee WAS "dev@example.com"')
    // Quantized to the day bucket the cache keys on, so the ceiling is measured from
    // the END of 1 July: 2 July + 7 days = 9 July, rendered `yyyy/MM/dd HH:mm` —
    // ISO-8601 with a `T` or a zone is rejected by JQL outright.
    expect(jql).toContain('resolutiondate <= "2026/07/09 00:00"')
    expect(jql).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    // Unresolved tickets need no time comparison — open now means open then.
    expect(jql).toContain('resolutiondate IS EMPTY OR')
    // And the resolved arm is bounded BELOW at the anchor — the start of the session's
    // bucket. Without a floor the window has none: every ticket the person ever closed
    // stays eligible, and the cap — ten most recently UPDATED — hands them to the model
    // ahead of the one ticket that was genuinely open. A ticket closed before the
    // session's day began is not that session's work.
    expect(jql).toContain('resolutiondate >= "2026/07/01 00:00"')
    // No issuetype clause at all. It used to carry `issuetype not in (Epic)`, because
    // an epic reached cost through the feature palette and charging one here would
    // have double-counted its children's work. An epic is a ticket now (design §3b),
    // and a developer who owns one is plausibly working it.
    expect(jql).not.toContain('issuetype')
    expect(jql.endsWith('ORDER BY updated DESC')).toBe(true)
  })

  it('moves the boundary with the anchor, not with the clock', () => {
    const march = backlogJql(OWNER.email, '2026-03-02T00:00:00.000Z')
    const july = backlogJql(OWNER.email, '2026-07-02T00:00:00.000Z')
    expect(march).toContain('2026/03/10 00:00')
    expect(july).toContain('2026/07/10 00:00')
    expect(march).not.toEqual(july)
  })

  it('requires the ticket to have EXISTED, so a later-filed one is not offered backwards', () => {
    // The `IS EMPTY` arm says "open now", which says nothing about when a ticket began
    // — so without a `created` bound every currently-open ticket qualifies for every
    // session ever run. The cap makes that worse rather than containing it: the order
    // is `updated DESC`, so the tickets that did not exist yet are the freshest rows
    // and win the ten slots ahead of the one that was genuinely live.
    const jql = backlogJql(OWNER.email, '2026-08-01T10:00:00.000Z')
    // A day past the END of the session's bucket: 1 Aug rounds to 2 Aug, plus the
    // one-day created grace.
    expect(jql).toContain('created <= "2026/08/03 00:00"')

    const bound = Date.parse('2026-08-03T00:00:00.000Z')
    // Opened in the Jira UI twenty minutes in — the workflow this feature exists for.
    expect(Date.parse('2026-08-01T10:20:00.000Z')).toBeLessThan(bound)
    // Filed two weeks later; this session cannot have advanced it.
    expect(Date.parse('2026-08-15T00:00:00.000Z')).toBeGreaterThan(bound)

    // OUTSIDE the resolution parentheses: it has to narrow both arms. Inside them it
    // would qualify only the resolved one and leave `IS EMPTY` as open as before.
    expect(jql).toContain('created <= "2026/08/03 00:00" AND (resolutiondate IS EMPTY OR')
  })

  it('grants the created bound a day, not the resolution grace of a week', () => {
    // The two graces are not the same question. A week covers a person closing on
    // Monday what they built on Friday — human delay after the work. A day bounds how
    // long the work itself could have been running. Both are measured from the bucket's
    // end, so they stay six days apart however the anchor rounds.
    const jql = backlogJql(OWNER.email, '2026-08-01T00:00:00.000Z')
    expect(jql).toContain('created <= "2026/08/03 00:00"')
    expect(jql).toContain('resolutiondate <= "2026/08/09 00:00"')
  })

  it('asks who HELD the ticket then, not who holds it at reprocess time', () => {
    // `assignee =` reads the field as of the reprocess, which made assignment the one
    // clause still anchored to now. Two real failures: a ticket the owner held during
    // the session but handed over since is OMITTED on a backfill (the exact ticket the
    // pool exists to offer), and one assigned to them weeks later is offered backwards.
    // Measured live before the fix: of 15 tickets `=` offered a 13-July session, 4
    // were not held on the day — 3 handed over the next morning (inside the grace, so
    // still admitted, by design) and 1 only a week later, which anchoring excludes.
    // JQL's WAS carries the history itself — no changelog fetch.
    const jql = backlogJql(OWNER.email, '2026-07-01T09:30:00.000Z')
    expect(jql).not.toContain('assignee =')
    // The interval is the same span the other bounds delimit: window start (the
    // bucket's start) to the created bound (bucket end + a day). So an assignment
    // twenty minutes into the session, or a filed-and-assigned-next-morning ticket,
    // qualifies exactly as far as `created` admits it — and DURING is "held at any
    // moment in the interval", so a ticket held all along qualifies trivially.
    expect(jql).toContain('assignee WAS "dev@example.com" DURING ("2026/07/01 00:00", "2026/07/03 00:00")')
  })

  it('escapes a quote in the identity rather than letting it end the literal', () => {
    const jql = backlogJql('we"ird@example.com', '2026-07-01T00:00:00.000Z')
    expect(jql).toContain('assignee WAS "we\\"ird@example.com"')
  })
})

describe('the window is quantized to the same bucket the cache keys on', () => {
  // The bug this closes: the key rounded to a day and the query used the exact start,
  // so two sessions on the same day shared an answer computed for whichever ran FIRST
  // — a window up to a day from the second one's own start, and a different answer if
  // the jobs ran in the other order. A cache may change how MANY questions are asked;
  // it may never change the answer.
  const DAY = 24 * 60 * 60_000
  /** `2026/07/09 00:00` back to a comparable instant. Absent means the bound is gone. */
  const at = (stamp: string | undefined) => {
    if (!stamp) throw new Error('the JQL is missing a bound this test is about')
    return Date.parse(`${stamp.replace(/\//g, '-').replace(' ', 'T')}:00.000Z`)
  }
  const boundsOf = (jql: string) => ({
    created: at(/created <= "([^"]+)"/.exec(jql)?.[1]),
    from: at(/resolutiondate >= "([^"]+)"/.exec(jql)?.[1]),
    until: at(/resolutiondate <= "([^"]+)"/.exec(jql)?.[1]),
  })
  const sameDay = ['2026-07-01T00:00:00.000Z', '2026-07-01T09:30:00.000Z', '2026-07-01T23:59:59.000Z'] as const

  it('asks a byte-identical question for every session in one bucket', () => {
    const asked = new Set(sameDay.map((s) => backlogJql(OWNER.email, s)))
    expect(asked.size).toBe(1)
    // And the key that decides sharing agrees with the question, which is the point:
    // one without the other is how the two drifted apart in the first place.
    const cache = new BacklogCache({ now: () => 1000 })
    expect(new Set(sameDay.map((s) => cache.key({ owner: OWNER, startedAt: s }))).size).toBe(1)
  })

  it('asks a different question for a different bucket, and never shares a key', () => {
    const cache = new BacklogCache({ now: () => 1000 })
    const next = '2026-07-02T00:00:00.000Z'
    expect(backlogJql(OWNER.email, sameDay[2])).not.toEqual(backlogJql(OWNER.email, next))
    expect(cache.key({ owner: OWNER, startedAt: sameDay[2] })).not.toEqual(cache.key({ owner: OWNER, startedAt: next }))
  })

  it('is a SUPERSET, so no session loses a ticket its own window would have admitted', () => {
    // A union, not a compromise. The anchor is the bucket's start and both upper bounds
    // are measured from its end, so the shared window contains the exact window of
    // every session in the bucket — including the 23:59 one, whose grace would
    // otherwise have been a day short.
    for (const startedAt of sameDay) {
      const t = Date.parse(startedAt)
      const b = boundsOf(backlogJql(OWNER.email, startedAt))
      expect(b.from).toBeLessThanOrEqual(t)
      expect(b.until).toBeGreaterThanOrEqual(t + RESOLVED_GRACE_DAYS * DAY)
      expect(b.created).toBeGreaterThanOrEqual(t + CREATED_GRACE_DAYS * DAY)
    }
  })

  it('pays for that with at most one bucket at each edge', () => {
    // The cost of sharing, asserted so it stays small rather than being assumed small.
    // One day of fuzz on a seven-day heuristic; the five-week-stale rows the floor was
    // added for are still excluded.
    for (const startedAt of sameDay) {
      const t = Date.parse(startedAt)
      const b = boundsOf(backlogJql(OWNER.email, startedAt))
      expect(b.from).toBeGreaterThan(t - BACKLOG_BUCKET_MS)
      expect(b.until).toBeLessThanOrEqual(t + RESOLVED_GRACE_DAYS * DAY + BACKLOG_BUCKET_MS)
      expect(b.created).toBeLessThanOrEqual(t + CREATED_GRACE_DAYS * DAY + BACKLOG_BUCKET_MS)
    }
  })

  it('serves a warm cache the same question a cold fetch would have asked', async () => {
    // The invariant end to end (plan D7): run the bucket cold, then warm, and compare
    // what Jira was asked. Cold asks three times; warm asks once — and it is the SAME
    // question, so the two runs cannot disagree about a pool.
    const cold = stubJira([issue('AL-1')])
    for (const startedAt of sameDay) await fetchBacklog(cold, { owner: OWNER, startedAt })
    expect(cold.calls).toHaveLength(3)
    expect(new Set(cold.calls).size).toBe(1)

    const warm = stubJira([issue('AL-1')])
    const cache = new BacklogCache({ now: () => 1000 })
    const pools: BacklogPool[] = []
    for (const startedAt of sameDay) {
      pools.push(await cache.get({ owner: OWNER, startedAt }, () => fetchBacklog(warm, { owner: OWNER, startedAt })))
    }
    expect(warm.calls).toEqual([cold.calls[0]])
    expect(pools.map((p) => p.tickets.map((t) => t.key))).toEqual([['AL-1'], ['AL-1'], ['AL-1']])
  })

  it('leaves an unparseable timestamp alone rather than rounding it into bucket zero', () => {
    // Bucket 0 is 1970: rounding garbage would give every unparseable session one
    // shared key and one shared (nonsense) answer. Callers skip these; this is the
    // backstop that keeps them apart.
    expect(bucketStart('not-a-date')).toBe('not-a-date')
    expect(bucketStart('2026-07-01T09:30:00.000Z')).toBe('2026-07-01T00:00:00.000Z')
  })
})

describe('the window boundaries, through the gateway', () => {
  // Asserted as the plan states them: a ticket closed inside the grace window is
  // in, one closed outside it is out. Jira applies the JQL, so the stub answers
  // what a correct site would answer and we check the QUESTION is the right one.
  it('asks a question that admits a 6-day-after close and excludes a 10-day-after one', async () => {
    // The grace is a week, measured from the end of the session's day-bucket — so the
    // real ceiling is between +7d and +8d depending on where in the day the session
    // started, and a close ten days later is outside it either way.
    const jql = backlogJql(OWNER.email, '2026-07-01T00:00:00.000Z')
    const inWindow = Date.parse('2026-07-07T00:00:00.000Z') // +6d
    const outOfWindow = Date.parse('2026-07-11T00:00:00.000Z') // +10d
    const bound = Date.parse('2026-07-09T00:00:00.000Z')
    expect(jql).toContain('2026/07/09 00:00')
    expect(inWindow).toBeLessThan(bound)
    expect(outOfWindow).toBeGreaterThan(bound)
  })

  it('excludes a ticket closed BEFORE the session started, however recently edited', () => {
    // The other end of the same window, and the one that was missing. A ticket closed
    // five weeks before the session cannot be its work; left eligible it still wins a
    // cap slot, because the cap orders by `updated` and any later comment or bulk edit
    // refreshes that. Both bounds sit on `resolutiondate` for exactly that reason —
    // `updated` says when the row was last touched, not when the work ended.
    const jql = backlogJql(OWNER.email, '2026-08-04T05:35:00.000Z')
    // The floor is the start of the session's DAY, not its exact minute — the price of
    // one shared question per bucket. It costs a ticket closed earlier the same
    // morning, and nothing else: the five-week-stale rows this floor was added for are
    // excluded exactly as before.
    const floor = Date.parse('2026-08-04T00:00:00.000Z')
    const closedLongBefore = Date.parse('2026-06-26T12:08:00.000Z') // AL-52, live corpus
    const closedInside = Date.parse('2026-08-06T00:00:00.000Z') // day after, still in grace

    expect(jql).toContain('resolutiondate >= "2026/08/04 00:00"')
    expect(closedLongBefore).toBeLessThan(floor)
    expect(closedInside).toBeGreaterThan(floor)
    // Both bounds live inside ONE parenthesised arm, so `IS EMPTY` is not accidentally
    // ANDed with a time comparison it can never satisfy — that would empty the pool of
    // every open ticket, the opposite failure and a silent one.
    expect(jql).toContain(
      '(resolutiondate IS EMPTY OR (resolutiondate >= "2026/08/04 00:00" AND resolutiondate <= "2026/08/12 00:00"))',
    )
  })

  it('returns what the site answered, capped and ordered', async () => {
    const jira = stubJira([issue('AL-2'), issue('AL-1', { updatedAt: '2026-06-01T00:00:00.000Z' })])
    const pool = await fetchBacklog(jira, { owner: OWNER, startedAt: '2026-07-01T00:00:00.000Z' })
    expect(pool.tickets.map((t) => t.key)).toEqual(['AL-2', 'AL-1'])
    expect(pool.reason).toBeNull()
    expect(pool.truncated).toBe(false)
    expect(jira.calls).toHaveLength(1)
  })

  it('asks for one row past the cap, so truncation is a fact and not a guess', async () => {
    // The bug this pins: asking for exactly `cap` made `truncated` unreachable through
    // the real gateway. `poolFromIssues` decides truncation by comparing received
    // against kept, and 10 out of 10 is not a truncation — so the prompt's promise to
    // say when the list was cut could only ever fire under a stub that over-answered.
    const many = Array.from({ length: POOL_CAP + 1 }, (_, n) =>
      issue(`AL-${n + 1}`, { updatedAt: `2026-07-${String(n + 1).padStart(2, '0')}T00:00:00.000Z` }),
    )
    const jira = stubJira(many)
    const pool = await fetchBacklog(jira, { owner: OWNER, startedAt: '2026-07-01T00:00:00.000Z' })

    // The ask, asserted at the source: one past the cap.
    expect(jira.pageSizes).toEqual([POOL_CAP + 1])
    // The extra row is counted, never shown.
    expect(pool.tickets).toHaveLength(POOL_CAP)
    expect(pool.truncated).toBe(true)
  })

  it('does not claim truncation when the site answered with room to spare', async () => {
    // The other side of the same fact: an eleventh row was ASKED for and did not come
    // back, so the list is complete and saying otherwise would push the model to force
    // a match into a subset it wrongly believes is partial.
    const jira = stubJira([issue('AL-1'), issue('AL-2', { updatedAt: '2026-06-01T00:00:00.000Z' })])
    const pool = await fetchBacklog(jira, { owner: OWNER, startedAt: '2026-07-01T00:00:00.000Z' })
    expect(jira.pageSizes).toEqual([POOL_CAP + 1])
    expect(pool.truncated).toBe(false)
  })

  it('reports an unmatched identity as empty, not as an error', async () => {
    // A site with strict profile privacy resolves the email to nobody. That is a
    // legitimate empty answer and must be reported as `empty` — the accepted cost
    // of using the login address as the Jira identity with no mapping table.
    const pool = await fetchBacklog(stubJira([]), { owner: OWNER, startedAt: '2026-07-01T00:00:00.000Z' })
    expect(pool.tickets).toEqual([])
    expect(pool.reason).toBe('empty')
  })

  it('turns a 403 into an empty pool with reason `error`, never a thrown analysis', async () => {
    const warnings: string[] = []
    const log = { debug() {}, info() {}, warn: (m: string) => warnings.push(m), error() {} }
    const pool = await fetchBacklog(
      stubJira(new Error('jira 403: forbidden')),
      { owner: OWNER, startedAt: '2026-07-01T00:00:00.000Z' },
      { log },
    )
    expect(pool.reason).toBe('error')
    expect(pool.tickets).toEqual([])
    // `error` and `empty` must stay distinguishable: one means the question failed,
    // the other means it was answered with nothing.
    expect(pool.reason).not.toBe('empty')
    expect(warnings.join()).toContain('403')
  })
})

describe('poolFromIssues — cap and order', () => {
  it('keeps the 10 most recently updated and flags the truncation', () => {
    // 12 tickets, deliberately shuffled: the cap only means "the 10 most recent"
    // if the ordering is ours rather than whatever order the site returned.
    const issues = [3, 12, 7, 1, 10, 5, 11, 2, 9, 4, 8, 6].map((n) =>
      issue(`AL-${n}`, { updatedAt: `2026-07-${String(n).padStart(2, '0')}T00:00:00.000Z` }),
    )
    const pool = poolFromIssues(issues)
    expect(pool.tickets).toHaveLength(POOL_CAP)
    expect(pool.truncated).toBe(true)
    expect(pool.tickets.map((t) => t.key)).toEqual([
      'AL-12',
      'AL-11',
      'AL-10',
      'AL-9',
      'AL-8',
      'AL-7',
      'AL-6',
      'AL-5',
      'AL-4',
      'AL-3',
    ])
    // The two oldest are the ones dropped.
    expect(pool.tickets.map((t) => t.key)).not.toContain('AL-1')
    expect(pool.tickets.map((t) => t.key)).not.toContain('AL-2')
  })

  it('keeps epic-level issues, whatever the site calls them', () => {
    // This used to drop them, twice over — once in the JQL and once here, since a site
    // can name the level "Initiative" or "Theme" and the JQL's literal `Epic` would let
    // that through. Both filters are gone: an epic is a ticket (design §3b), competing
    // for the cap on recency like anything else, and the issuetype rides along so the
    // prompt can still show what level each row is.
    const issues = [
      issue('AL-1', { updatedAt: '2026-07-02T00:00:00.000Z' }),
      issue('AL-100', { issuetype: 'Initiative', updatedAt: '2026-07-01T00:00:00.000Z' }),
    ]
    const pool = poolFromIssues(issues)
    expect(pool.tickets.map((t) => t.key)).toEqual(['AL-1', 'AL-100'])
    expect(pool.tickets.map((t) => t.issuetype)).toEqual(['Task', 'Initiative'])
  })

  it('carries the artifact id, status, issuetype and raw issue a charge needs', () => {
    const pool = poolFromIssues([issue('al-118', { state: 'done', issuetype: 'Story' })])
    expect(pool.tickets[0]).toMatchObject({
      artifactId: 'jira:AL-118',
      key: 'AL-118',
      status: 'done',
      issuetype: 'Story',
    })
    // The raw issue rides along so a charge can write the AUTHORITATIVE status
    // observation, not just a transcript-tier row.
    expect(pool.tickets[0]?.issue.key).toBe('al-118')
  })

  it('is empty with reason `empty` when Jira answered with nothing', () => {
    // `empty` means the question was asked and came back with no rows — the one reason
    // that is distinct from every other, all of which mean we never got to ask.
    const pool = poolFromIssues([])
    expect(pool.tickets).toEqual([])
    expect(pool.reason).toBe('empty')
  })
})

describe("poolFromIssues — the parent edge is Jira's, not the pool's", () => {
  it('draws the parent edge between two pool members', () => {
    const pool = poolFromIssues([
      issue('AL-10', { updatedAt: '2026-07-10T00:00:00.000Z' }),
      issue('AL-11', { parentKey: 'AL-10', updatedAt: '2026-07-09T00:00:00.000Z' }),
    ])
    const byKey = new Map(pool.tickets.map((t) => [t.key, t]))
    expect(byKey.get('AL-11')?.parentArtifactId).toBe('jira:AL-10')
    expect(byKey.get('AL-10')?.parentArtifactId).toBeNull()
  })

  it('DOES draw an epic parent, now that the epic can be in the pool', () => {
    // The reversal. The epic used to be filtered out and its child re-rooted; both are
    // in the pool now (design §3b), so the edge is drawable and gets drawn — which is
    // the whole reason the JQL filter had to go too. The nesting rule itself is
    // unchanged: it asks only whether the parent is a member.
    const pool = poolFromIssues([
      issue('AL-100', { issuetype: 'Epic', updatedAt: '2026-07-10T00:00:00.000Z' }),
      issue('AL-11', { parentKey: 'AL-100', updatedAt: '2026-07-09T00:00:00.000Z' }),
    ])
    const byKey = new Map(pool.tickets.map((t) => [t.key, t]))
    expect(pool.tickets).toHaveLength(2)
    expect(byKey.get('AL-11')?.parentArtifactId).toBe('jira:AL-100')
    expect(byKey.get('AL-100')?.parentArtifactId).toBeNull()
  })

  it("KEEPS a parent edge pointing outside the pool — another person's epic", () => {
    // The reversal that mattered. This used to be nulled out, on the argument that a
    // stranger's ticket must not appear near this session's cost. What it actually did
    // was delete the hierarchy: a subtask charged through this pool reached the store
    // with no parent at all, so it held its own top-level bar and its own root tile
    // beside the epic it lives inside. `withElders` now fetches the row this points at,
    // and nesting moves no money — it only stops the epic's subtree total from
    // understating what is genuinely inside it.
    const pool = poolFromIssues([issue('AL-11', { parentKey: 'AL-900' })])
    expect(pool.tickets[0]?.parentArtifactId).toBe('jira:AL-900')
  })

  it('keeps a parent edge the cap truncated away — the RENDER decides what indents', () => {
    // The edge is Jira's fact and is recorded either way; what must not happen is
    // INDENTING under a row that is not shown, which is `orderBacklogTree`'s job (it
    // draws only edges inside the final list). Recording it here is what lets a charge
    // write the true pointer even when the parent never made the prompt.
    const parent = issue('AL-1', { updatedAt: '2026-06-01T00:00:00.000Z' })
    const children = Array.from({ length: 3 }, (_, i) =>
      issue(`AL-${10 + i}`, { parentKey: 'AL-1', updatedAt: `2026-07-1${i}T00:00:00.000Z` }),
    )
    const pool = poolFromIssues([parent, ...children], 2)
    expect(pool.tickets.map((t) => t.key)).toEqual(['AL-12', 'AL-11'])
    expect(pool.tickets.every((t) => t.parentArtifactId === 'jira:AL-1')).toBe(true)
    expect(pool.truncated).toBe(true)
  })

  it('marks every own assignment as not an elder', () => {
    const pool = poolFromIssues([issue('AL-11'), issue('AL-12')])
    expect(pool.tickets.every((t) => t.elder === false)).toBe(true)
  })

  it('never points a ticket at itself', () => {
    const pool = poolFromIssues([issue('AL-5', { parentKey: 'AL-5' })])
    expect(pool.tickets[0]?.parentArtifactId).toBeNull()
  })
})

describe("withElders — the rungs above a person's assignments", () => {
  it('climbs to the top of the hierarchy, whoever the ancestors belong to', async () => {
    // The case the pool exists for: a person owns a SUBTASK and nothing else. Offered
    // only that, attribution can never say "this was the story's work" — which is the
    // very answer the candidate list's own ancestor walk was built to allow.
    const jira = climbJira([
      issue('AL-112', { parentKey: 'AL-106', issuetype: 'Story' }),
      issue('AL-106', { issuetype: 'Epic' }),
    ])
    const pool = await withElders(
      jira,
      poolFromIssues([issue('AL-149', { parentKey: 'AL-112', issuetype: 'Sub-task' })]),
    )
    expect(pool.tickets.map((t) => t.key)).toEqual(['AL-149', 'AL-112', 'AL-106'])
    // One request per rung, not one per key.
    expect(jira.batches).toEqual([['AL-112'], ['AL-106']])
    const byKey = new Map(pool.tickets.map((t) => [t.key, t]))
    expect(byKey.get('AL-112')).toMatchObject({ elder: true, issuetype: 'Story', parentArtifactId: 'jira:AL-106' })
    // The top rung is a real row with its own details — not a bare stub — and roots.
    expect(byKey.get('AL-106')).toMatchObject({
      elder: true,
      issuetype: 'Epic',
      parentArtifactId: null,
      title: 'AL-106 title',
    })
    // The pool is not "truncated": that flag means the CAP dropped assignments.
    expect(pool.truncated).toBe(false)
  })

  it('asks once for an ancestor two assignments share', async () => {
    const jira = climbJira([issue('AL-112', { issuetype: 'Story' })])
    const pool = await withElders(
      jira,
      poolFromIssues([
        issue('AL-149', { parentKey: 'AL-112', updatedAt: '2026-07-09T00:00:00.000Z' }),
        issue('AL-150', { parentKey: 'AL-112', updatedAt: '2026-07-08T00:00:00.000Z' }),
      ]),
    )
    expect(jira.batches).toEqual([['AL-112']])
    expect(pool.tickets.filter((t) => t.key === 'AL-112')).toHaveLength(1)
  })

  it('never re-fetches a parent already in the pool', async () => {
    const jira = climbJira([issue('AL-10')])
    const pool = await withElders(
      jira,
      poolFromIssues([
        issue('AL-10', { updatedAt: '2026-07-10T00:00:00.000Z' }),
        issue('AL-11', { parentKey: 'AL-10', updatedAt: '2026-07-09T00:00:00.000Z' }),
      ]),
    )
    expect(jira.batches).toEqual([])
    expect(pool.tickets).toHaveLength(2)
    expect(pool.tickets.every((t) => t.elder === false)).toBe(true)
  })

  it('drops the HIGHEST rungs when there are more elders than the cap', async () => {
    // Truncation must never orphan a leaf. Rung order means the slice cuts from the top
    // of the hierarchy down: dropping a top rung can detach another top rung, but the
    // assignments and their nearest parents always survive.
    const jira = climbJira([
      issue('AL-20', { parentKey: 'AL-21' }),
      issue('AL-21', { parentKey: 'AL-22' }),
      issue('AL-22'),
    ])
    const pool = await withElders(jira, poolFromIssues([issue('AL-19', { parentKey: 'AL-20' })]), { cap: 2 })
    expect(pool.tickets.map((t) => t.key)).toEqual(['AL-19', 'AL-20', 'AL-21'])
  })

  it('survives a Jira failure with the pool it was handed', async () => {
    // A climb can only ever WIDEN the pool. If it fails, the session gets the pool it
    // would have had before elders existed — analysis is never failed over context.
    const jira: JiraGateway = {
      issue: async () => null,
      issuesByKeys: async () => {
        throw new Error('boom')
      },
      search: async () => [],
    }
    const pool = await withElders(jira, poolFromIssues([issue('AL-11', { parentKey: 'AL-900' })]))
    expect(pool.tickets.map((t) => t.key)).toEqual(['AL-11'])
    // The edge stays recorded even with no row to point at: the store has no FK, so a
    // dangling pointer costs one unresolved rollup edge, and the next session that sees
    // AL-900 mints it.
    expect(pool.tickets[0]?.parentArtifactId).toBe('jira:AL-900')
  })

  it('asks nothing when every parent is already known, or there are none', async () => {
    const jira = climbJira([])
    expect((await withElders(jira, poolFromIssues([]))).tickets).toEqual([])
    await withElders(jira, poolFromIssues([issue('AL-11')]))
    expect(jira.batches).toEqual([])
  })

  it('counts elders apart from assignments in the log line', () => {
    const pool: BacklogPool = {
      tickets: [
        ...poolFromIssues([issue('AL-11', { parentKey: 'AL-12' })]).tickets,
        ...poolFromIssues([issue('AL-12')]).tickets.map((t) => ({ ...t, elder: true })),
      ],
      truncated: false,
      reason: null,
    }
    expect(describeBacklog(pool)).toBe('1 ticket(s) + 1 ancestor(s)')
  })
})

describe('BacklogCache — one question per person and time bucket', () => {
  const req = (startedAt: string, email = OWNER.email) => ({ owner: { ...OWNER, email }, startedAt })

  it('shares one answer across sessions in the same bucket', async () => {
    // The backfill case: forty jobs for one person over a handful of days should
    // ask a handful of questions, not forty.
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    const fetch = async () => {
      asked++
      return poolFromIssues([issue('AL-1')])
    }
    await cache.get(req('2026-07-01T01:00:00.000Z'), fetch)
    await cache.get(req('2026-07-01T23:00:00.000Z'), fetch)
    expect(asked).toBe(1)
  })

  it('asks again for a different bucket, so a July answer never serves a March session', async () => {
    // Keying on person alone would recreate the very trap the time-anchored window
    // exists to avoid.
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    const fetch = async () => {
      asked++
      return emptyBacklog('empty')
    }
    await cache.get(req('2026-03-02T00:00:00.000Z'), fetch)
    await cache.get(req('2026-07-02T00:00:00.000Z'), fetch)
    expect(asked).toBe(2)
  })

  it('asks again for a different person in the same bucket', async () => {
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    const fetch = async () => {
      asked++
      return emptyBacklog('empty')
    }
    await cache.get(req('2026-07-01T00:00:00.000Z', 'a@example.com'), fetch)
    await cache.get(req('2026-07-01T00:00:00.000Z', 'b@example.com'), fetch)
    expect(asked).toBe(2)
  })

  it('treats the identity case-insensitively', async () => {
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    const fetch = async () => {
      asked++
      return emptyBacklog('empty')
    }
    await cache.get(req('2026-07-01T00:00:00.000Z', 'Dev@Example.com'), fetch)
    await cache.get(req('2026-07-01T00:00:00.000Z', 'dev@example.com'), fetch)
    expect(asked).toBe(1)
  })

  it('expires, so a long-lived worker never serves a week-old picture', async () => {
    // The lifetime is a duration, not "a run": the worker is a forever process and
    // a job is one transcript, so "until restart" would hand out stale answers for
    // weeks — the same class of error as the backfill trap, just slower to notice.
    let now = 0
    const cache = new BacklogCache({ ttlMs: 60_000, now: () => now })
    let asked = 0
    const fetch = async () => {
      asked++
      return emptyBacklog('empty')
    }
    await cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    now = 59_000
    await cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    expect(asked).toBe(1)
    now = 61_000
    await cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    expect(asked).toBe(2)
  })

  it('collapses two concurrent misses into one question', async () => {
    // Jobs run concurrently (two at a time by default), so two can miss the same
    // bucket at once. Storing the PROMISE makes the second wait on the first.
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((r) => {
      release = r
    })
    const fetch = async () => {
      asked++
      await gate
      return poolFromIssues([issue('AL-1')])
    }
    const a = cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    const b = cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    release!()
    const [ra, rb] = await Promise.all([a, b])
    expect(asked).toBe(1)
    expect(ra).toBe(rb)
  })

  it('evicts a rejected fetch so the next caller retries', async () => {
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    const fetch = async () => {
      asked++
      if (asked === 1) throw new Error('boom')
      return poolFromIssues([issue('AL-1')])
    }
    await expect(cache.get(req('2026-07-01T00:00:00.000Z'), fetch)).rejects.toThrow('boom')
    const pool = await cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    expect(asked).toBe(2)
    expect(pool.tickets).toHaveLength(1)
  })

  it('does not collide two unparseable timestamps into one bucket', async () => {
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    const fetch = async () => {
      asked++
      return emptyBacklog('empty')
    }
    await cache.get(req('not-a-date'), fetch)
    await cache.get(req('also-not-a-date'), fetch)
    expect(asked).toBe(2)
  })

  it('clear() drops everything', async () => {
    const cache = new BacklogCache({ now: () => 1000 })
    let asked = 0
    const fetch = async () => {
      asked++
      return emptyBacklog('empty')
    }
    await cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    cache.clear()
    await cache.get(req('2026-07-01T00:00:00.000Z'), fetch)
    expect(asked).toBe(2)
  })
})

describe('describeBacklog', () => {
  it('names the reason for every empty pool', () => {
    expect(describeBacklog(emptyBacklog('no_resolver'))).toBe('empty (no_resolver)')
    expect(describeBacklog(emptyBacklog('no_owner'))).toBe('empty (no_owner)')
    expect(describeBacklog(emptyBacklog('error'))).toBe('empty (error)')
  })

  it('says when the cap truncated', () => {
    const pool = poolFromIssues([issue('AL-1'), issue('AL-2')], 1)
    expect(describeBacklog(pool)).toBe('1 ticket(s) (truncated)')
  })
})
