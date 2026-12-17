/**
 * Enterprise's backlog pool (`packages/core/src/jira/backlog.ts`), ported whole
 * (docs/internal/artifacts.md §13). The Jira client, the ancestor climb and `ticketId`
 * are the control plane's ports of enterprise's; `Logger` is the two levels this
 * file writes. Enterprise's comment, as it stands there:
 *
 * The backlog pool: which of a developer's OWN tickets were plausibly live when a
 * session ran.
 *
 * Why this exists. A session gets its requirement as prose, the agent implements
 * it, and the developer moves the ticket in the Jira UI afterwards — no MCP call,
 * no `acli`, and on a backfill no webhook we caught. Nothing in that transcript
 * names a key, so attribution is handed an EMPTY candidate list, and an empty list
 * does not produce a cautious answer: it produces no answer. The cost lands on no
 * ticket. This asks Jira the question the transcript cannot answer, and hands the
 * result to the prompt as a separate, differently-framed list.
 *
 * **The window anchors to when the session RAN, never to now.** This is the whole
 * design, not a refinement. Ask "what is open for this person?" and a reprocessed
 * six-week-old session that implemented a ticket closed five weeks ago is offered
 * every ticket EXCEPT that one — so completed work becomes systematically
 * unattributable while the mechanism appears to function. The question is therefore
 * "open at that time, or resolved within a week after it started".
 *
 * Two things this deliberately does NOT do:
 *   - It does not widen the candidate list. The pool is a separate list with its
 *     own framing (see enrich-session's prompt), because merging the two teaches
 *     the model to read backlog membership as evidence and charge tickets merely
 *     because they are assigned. Missing attribution is better than confident
 *     misattribution — wrong numbers look like real numbers.
 *   - It does not write anything. Minting a row for every fetched ticket would
 *     redefine the ticket table from "tickets our sessions touched" into
 *     "everything in everyone's Jira", and inflate the cost-per-shipped
 *     denominator. Rows are created only for what actually gets charged, by the
 *     processor that judges the charge.
 *
 * Identity is the EMAIL, and the login address is taken to be the Jira address —
 * no mapping table, no account-id lookup. A mismatch yields an empty pool for that
 * person, which is why every empty answer carries a machine-readable `reason`: an
 * empty pool has five indistinguishable causes and silence collapses them into one.
 */
import { climbAncestors, parentKeyOf } from '@tuneloop/cp-store/jira-ancestors'
import type { JiraGateway } from '@tuneloop/cp-store/jira-gateway'
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import { ticketId } from '@tuneloop/cp-store/ticket-keys'
import type { BacklogPool, BacklogSkipReason, BacklogTicket, SessionOwner } from '../core/processor'

/** The two log levels the pool writes. */
export interface Logger {
  debug(message: string): void
  warn(message: string): void
}

/**
 * Most tickets the pool will show. A PRECISION decision before a token one: a long
 * list of plausible options dilutes judgement, and every charge writes a durable
 * ticket row, so a sloppy inference does not merely misattribute cost — it
 * manufactures a ticket record. When the cap truncates, the prompt says so.
 */
export const POOL_CAP = 10

/**
 * How long after a session starts a ticket may have been resolved and still count
 * as that session's plausible work. A week: long enough to cover "implemented
 * Friday, closed Monday", short enough that a ticket closed a month later is not
 * silently offered to a session that cannot have finished it.
 */
export const RESOLVED_GRACE_DAYS = 7

/**
 * How long AFTER a session starts a ticket may have been created and still be
 * offered to it. A day, deliberately not the week above: the two graces answer
 * different questions and only one of them is about human delay.
 *
 * The resolved grace covers a person closing on Monday what they built on Friday —
 * that gap is social, so it is generous. This bound is about the ticket EXISTING
 * while the work happened, which is bounded by how long a session can run. A day is
 * a generous session; it keeps the ticket a developer opened in the Jira UI twenty
 * minutes into the session (the exact workflow this feature was built for), and it
 * excludes one filed a week later that the session cannot possibly have advanced.
 */
export const CREATED_GRACE_DAYS = 1

/**
 * The GRAIN of the window — and of the cache key, which is the point.
 *
 * `BacklogCache` hands one answer to every session in the same bucket. That is only
 * sound if every session in the bucket ASKS THE SAME QUESTION, so the window is
 * built from the bucket the session falls in rather than from its exact start. Two
 * sessions six hours apart on one day therefore produce a byte-identical JQL, and a
 * cache hit is indistinguishable from a cold fetch — the invariant the cache's own
 * doc claims ("disabling this entirely must change only how many questions are
 * asked") is now true by construction instead of by hope.
 *
 * Before this, the key rounded to a day and the query used the exact timestamp: the
 * first session of the day won, and every later one silently inherited a window
 * anchored hours away from its own start. Worse, WHICH window depended on job order,
 * so the same backfill could produce different attributions on a rerun.
 *
 * One constant, used by both, deliberately: two grains that must agree is a bug
 * waiting for someone to tune one of them.
 *
 * A day, for the reason the cache doc gives — on the dogfood set (40 sessions, one
 * owner) it is 19 questions instead of 40, where a week would be 6 but would smear
 * the window far past the grace it is meant to express.
 */
export const BACKLOG_BUCKET_MS = 24 * 60 * 60_000

/** An empty pool, with the reason it is empty. The normal result, not an error. */
export function emptyBacklog(reason: BacklogSkipReason): BacklogPool {
  return { tickets: [], truncated: false, reason }
}

/** A one-line, log-safe description of a pool — used by the worker and the prompt. */
export function describeBacklog(pool: BacklogPool): string {
  if (pool.tickets.length) {
    // Elders counted separately: they are not this person's assignments, and a log
    // line reading "13 ticket(s)" for a 10-cap pool looks like a broken cap.
    const elders = pool.tickets.filter((t) => t.elder).length
    const own = pool.tickets.length - elders
    return `${own} ticket(s)${elders ? ` + ${elders} ancestor(s)` : ''}${pool.truncated ? ' (truncated)' : ''}`
  }
  return `empty (${pool.reason ?? 'unknown'})`
}

/**
 * The JQL for one person's plausibly-live tickets at one instant.
 *
 * Exported for its tests: the window semantics ARE the feature, so they are
 * asserted against the query text rather than only through a stubbed gateway.
 *
 * Shape: assigned to this email during the window, and either unresolved OR resolved
 * inside the grace window. Every issuetype is admitted, epics included — an epic is a ticket like any
 * other (design §3b), a developer who owns one is plausibly working it, and the
 * hierarchy the pool draws only makes sense if the parent can be in it.
 *
 * `resolutiondate` (not `updated`) is the closing date, and an unresolved ticket has
 * none — so `resolutiondate IS EMPTY` is the "still open at any time" arm and needs
 * no time comparison of its own: a ticket open TODAY was open then, and one closed
 * after the window is excluded by the upper bound.
 *
 * That arm is why `created` has to be bounded SEPARATELY, as a term that applies to
 * both arms. "Open now" says nothing about when a ticket began, so without it every
 * currently-open ticket qualifies for every session ever run — a ticket filed on 15
 * August is offered to a session from 1 August as plausible work it could have done.
 * The cap does not contain that; it makes it worse, because `ORDER BY updated DESC`
 * puts the newest tickets FIRST, so the ones that did not exist yet are exactly the
 * ones that win the ten slots. (An earlier version of this comment claimed the bound
 * was omitted because Jira might not report a creation date. It always does —
 * `created` is a mandatory system field.)
 *
 * The resolved arm is bounded at BOTH ends, and the lower bound is the load-bearing
 * one. With only `resolutiondate <= start + grace`, every ticket the person has ever
 * closed stays eligible forever — and since the cap keeps the ten most recently
 * UPDATED rows, a long-finished ticket that some later edit touched outranks the one
 * open ticket that is actually live. Measured on the dogfood corpus: for a session
 * that ran 4 Aug, nine of the ten offered tickets were already closed before it
 * began, five of them over a month earlier, and the pool earned no charge on any of
 * 42 sessions. A ticket closed BEFORE a session started cannot be that session's
 * work — whoever did it, they did it earlier — so `>= startedAt` is not a heuristic
 * narrowing but the sentence this window has always claimed to be: open at that
 * time, or resolved within a week AFTER it started.
 *
 * **Assignment is asked with `WAS … DURING`, not `=`.** Plain `assignee =` reads
 * the field as it is at REPROCESS time, which made assignment the one clause still
 * anchored to now: reprocess a July session after its ticket moved to a teammate
 * and the pool omits the very ticket the session worked — the doc's own opening
 * trap, on a different field. Measured live before the change: of the 15 tickets
 * `=` offered a 13-July session, 4 were not held on the day — 3 were handed over
 * the NEXT day (inside the grace below, so still admitted, by design) and 1 only a
 * week later, which anchoring excludes. JQL carries the history itself
 * (`WAS x DURING (a, b)` is true when the field held x
 * at any moment in the interval), so no changelog fetch is needed. The interval is
 * the same span the other bounds delimit — window start to the created bound — so
 * a ticket assigned twenty minutes into the session, or filed-and-assigned the
 * next morning, qualifies exactly as far as `created` admits it, and one handed
 * over weeks later does not. A ticket held all along satisfies DURING trivially.
 * The cost: Jira answers WAS from changelogs, a heavier query — bounded by the
 * cache at one per person per bucket, which is also why the interval must be built
 * from the SAME quantized edges as everything else.
 *
 * The `"<email>"` value is Jira Cloud's email-addressable form. On a site with
 * strict profile privacy it resolves to nothing — which is an empty pool, reported
 * as `empty`, and indistinguishable from "nothing assigned". That is the accepted
 * cost of not maintaining a mapping table; the `reason` at least says we asked.
 *
 * **The bounds are quantized to `BACKLOG_BUCKET_MS`, not to the exact start.** The
 * anchor is the start of the session's bucket and both upper bounds are measured
 * from the bucket's END, which makes the window the UNION of every window the
 * sessions in that bucket would have asked for individually. That is what lets one
 * cached answer serve all of them honestly (see `BACKLOG_BUCKET_MS`).
 *
 * A union is a superset, so the cost is real and bounded: each edge moves by at most
 * one bucket, and it moves OUTWARD. No session loses a ticket its own window would
 * have admitted; a session may be offered a ticket closed earlier the same day, or
 * one closed a day past its grace. That direction is chosen: the failure this whole
 * window exists to prevent is work that cannot be attributed to anything, and a
 * one-day fuzz on a seven-day heuristic is not the thing that causes it. The five-
 * week-stale tickets the floor was added for are excluded exactly as before.
 */
export function backlogJql(
  email: string,
  startedAt: string,
  opts: { graceDays?: number; createdGraceDays?: number; bucketMs?: number } = {},
): string {
  const from = bucketStart(startedAt, opts.bucketMs ?? BACKLOG_BUCKET_MS)
  // Measured from the bucket's end, so the window covers the LAST session in the
  // bucket as generously as the first. Anchoring the upper bounds at `from` instead
  // would quietly shorten the grace of a session that started at 23:30 by a day.
  const bucketEnd = addMs(from, opts.bucketMs ?? BACKLOG_BUCKET_MS)
  const until = addDays(bucketEnd, opts.graceDays ?? RESOLVED_GRACE_DAYS)
  const existedBy = addDays(bucketEnd, opts.createdGraceDays ?? CREATED_GRACE_DAYS)
  return (
    [
      // WAS DURING, so assignment is read as of the window rather than as of the
      // reprocess — see the doc above. Same quantized edges as the other bounds.
      `assignee WAS "${escapeJql(email)}" DURING ("${jqlTimestamp(from)}", "${jqlTimestamp(existedBy)}")`,
      // Outside the parentheses on purpose: this must narrow BOTH arms. Inside them it
      // would only qualify the resolved one and leave `IS EMPTY` unbounded, which is
      // the whole hole being closed.
      `created <= "${jqlTimestamp(existedBy)}"`,
      `(resolutiondate IS EMPTY OR (resolutiondate >= "${jqlTimestamp(from)}"` +
        ` AND resolutiondate <= "${jqlTimestamp(until)}"))`,
    ].join(' AND ') + ' ORDER BY updated DESC'
  )
}

/** Inputs the pool needs. Grouped so the cache and the fetch agree on the key. */
export interface BacklogRequest {
  owner: SessionOwner
  /**
   * The session's start time, ISO-8601. The window anchor — rounded DOWN to a
   * bucket by everything that consumes it, so that the cache key and the question
   * are derived from the same value (see `BACKLOG_BUCKET_MS`).
   */
  startedAt: string
}

/**
 * Ask Jira the time-anchored question, then climb to the top of the hierarchy above
 * the answers. Two requests in the common case (no caching here — that is
 * `BacklogCache`'s job, deliberately layered so disabling it changes only the number
 * of questions asked).
 *
 * Never throws: a 403 from a service account that cannot see the project, or a
 * network fault, comes back as an empty pool with reason `error`. Analysis is not
 * failed over missing context — the session simply gets today's behaviour. The climb
 * is weaker still: it cannot fail the pool at all, only fail to widen it.
 */
export async function fetchBacklog(
  jira: JiraGateway,
  req: BacklogRequest,
  opts?: { log?: Logger; cap?: number; graceDays?: number; bucketMs?: number },
): Promise<BacklogPool> {
  const cap = opts?.cap ?? POOL_CAP
  // Both defaulted inside `backlogJql`. A caller that overrides the grain here MUST
  // give `BacklogCache` the same one, or the key stops describing the question.
  const jql = backlogJql(req.owner.email, req.startedAt, {
    graceDays: opts?.graceDays,
    bucketMs: opts?.bucketMs,
  })
  let issues: ParsedIssue[]
  try {
    // maxPages 1: `ORDER BY updated DESC` puts the tickets the cap keeps on the
    // first page by construction, so paging further would spend requests to fetch
    // rows this function is about to drop. It also bounds a pathological backlog —
    // one question per person-bucket can never walk a whole site.
    //
    // ONE ROW PAST THE CAP, and that row is the point. `poolFromIssues` decides
    // truncation by comparing what arrived against what it kept, so asking for
    // exactly `cap` made `truncated` unreachable in production: 10 kept out of 10
    // received is not a truncation. The flag was true only under a stub that ignored
    // the page size, so the prompt's promise to say when the list was cut looked
    // tested and fired nowhere. The extra row is never shown — it exists to be
    // counted, so "there were more" is a fact we asked for rather than inferred.
    issues = await jira.search(jql, { pageSize: Math.max(cap, 1) + 1, maxPages: 1 })
  } catch (err) {
    opts?.log?.warn(`backlog pool for ${req.owner.email}: ${(err as Error).message}`)
    return emptyBacklog('error')
  }
  return await withElders(jira, poolFromIssues(issues, cap), { log: opts?.log, cap })
}

/**
 * Add the ANCESTORS of the pool's tickets — the rungs above them, whoever they are
 * assigned to.
 *
 * Why the pool needs them at all. The pool exists for the session whose transcript
 * names nothing, and a person's assignments are almost always LEAVES: three subtasks
 * of one story. Offered only those three, attribution has to pick one or split the
 * work by guesswork, and it can never say "this was the story's work" — which is
 * exactly the case the candidate list's own ancestor walk was built for ("work
 * spanning three siblings of one epic is that epic's"). The two paths answered the
 * same question opposite ways, decided by nothing more than which discovery route
 * happened to fire.
 *
 * They are pulled in REGARDLESS OF ASSIGNEE, for the same reason: a tech lead owns
 * the epic and three engineers do the work. Assignment is not ownership of the work,
 * and metric scoping is by session owner rather than by ticket assignee, so a
 * stranger's epic cannot reach anyone's numbers by this route.
 *
 * Bounded three ways. `climbAncestors` caps the rungs and guards cycles. Here the
 * COUNT is capped too — an elder is a chargeable option like any other, and the
 * precision argument behind `POOL_CAP` (a long list of plausible options dilutes
 * judgement) applies to them as well. When that bites, the HIGHEST rungs go first:
 * the nearest parent is the most useful one, and dropping a top rung can only detach
 * another top rung, never orphan a leaf.
 *
 * A failure widens nothing and breaks nothing — the pool comes back as it went in.
 */
export async function withElders(
  jira: JiraGateway,
  pool: BacklogPool,
  opts?: { log?: Logger; cap?: number },
): Promise<BacklogPool> {
  if (!pool.tickets.length) return pool
  const have = new Set(pool.tickets.map((t) => t.artifactId))
  const seeds = new Set<string>()
  for (const t of pool.tickets) {
    const key = parentKeyOf(t.issue)
    if (key && !have.has(ticketId(key))) seeds.add(key)
  }
  if (!seeds.size) return pool

  const found = await climbAncestors(jira, seeds, {
    log: opts?.log,
    label: `backlog elder climb`,
    stop: (key) => have.has(ticketId(key)),
  })
  if (!found.size) return pool

  // Rung order — nearest first (see climbAncestors). The slice therefore drops from
  // the top of the hierarchy down.
  const cap = opts?.cap ?? POOL_CAP
  const kept = [...found.values()].slice(0, Math.max(cap, 0))
  if (kept.length < found.size) {
    opts?.log?.debug(`backlog elder climb: showing ${kept.length}/${found.size} ancestors (cap ${cap})`)
  }
  return { ...pool, tickets: [...pool.tickets, ...kept.map((issue) => elderTicket(issue))] }
}

/** One climbed ancestor as a pool entry. Same shape, `elder: true`, no cap position. */
function elderTicket(issue: ParsedIssue): BacklogTicket {
  const up = parentKeyOf(issue)
  return {
    artifactId: ticketId(issue.key),
    key: issue.key.toUpperCase(),
    title: issue.title ?? null,
    status: issue.state ?? null,
    issuetype: typeof issue.details.issuetype === 'string' ? issue.details.issuetype : null,
    // Its own rung upward, so a chain of elders links all the way to the top.
    parentArtifactId: up ? ticketId(up) : null,
    updatedAt: issue.updatedAt ?? null,
    elder: true,
    issue,
  }
}

/**
 * Turn Jira's answer into the pool: order by recency, cap, and record each ticket's
 * real parent edge.
 *
 * Split from the fetch so the rules are testable without a gateway. The ELDERS are
 * added afterwards (`withElders`), which is why this no longer restricts the parent
 * edge to pool members: the edge is Jira's fact, the climb usually supplies the row
 * it points at, and the RENDER draws only edges inside the final list anyway.
 *
 * There is no issuetype filter. Epics used to be dropped here AND in the JQL: an
 * epic was stored on the feature palette, so charging one through this list would
 * have double-counted work its children were already charged for. Both palettes are
 * one list now (design §3b), `ticketAssigned` makes the choice exclusive, and the
 * developer whose backlog this is may well own an epic and be working it directly —
 * so an epic is admitted like anything else and competes for the cap on recency.
 */
export function poolFromIssues(issues: ParsedIssue[], cap = POOL_CAP): BacklogPool {
  const tickets = issues.slice()
  // Recency order, most-recently-updated first. Jira already sorts this way, but a
  // stubbed gateway or a future paging change must not silently reorder what the
  // cap keeps — the cap only means "the 10 most recent" if the sort is ours.
  tickets.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  const kept = tickets.slice(0, Math.max(cap, 0))
  const out: BacklogTicket[] = kept.map((issue) => {
    const parentKey = parentKeyOf(issue)
    return {
      artifactId: ticketId(issue.key),
      key: issue.key.toUpperCase(),
      title: issue.title ?? null,
      status: issue.state ?? null,
      issuetype: typeof issue.details.issuetype === 'string' ? issue.details.issuetype : null,
      // JIRA'S REAL EDGE, whoever the parent belongs to. This used to be drawn only
      // between two pool members, which meant a ticket charged through this pool
      // reached the store with NO parent — an orphan in every rollup, holding its own
      // top-level bar and its own root tile beside the epic it lives inside. Whether
      // a subtask nested came down to whether some branch name happened to mention
      // its key. The old rule was argued as "another person's ticket must not appear
      // near this session's cost", but a rollup is a union over descendants: nesting a
      // subtask under its epic moves no money, it only stops the epic's subtree total
      // from understating what is genuinely inside it. `withElders` fetches the row
      // this points at, and `orderBacklogTree` still refuses to INDENT under anything
      // absent from the final list.
      parentArtifactId: parentKey ? ticketId(parentKey) : null,
      updatedAt: issue.updatedAt ?? null,
      elder: false,
      issue,
    }
  })
  return {
    tickets: out,
    truncated: tickets.length > kept.length,
    // `empty` means we asked and Jira had nothing — distinct from every other
    // reason, all of which mean we never got to ask.
    reason: out.length ? null : 'empty',
  }
}

/**
 * A short-lived, in-memory cache of pool answers, keyed on person + time bucket.
 *
 * **What it is for.** A live session uploads one transcript and files one job:
 * one Jira question, used immediately, never needed again. Caching does nothing
 * for that path. A BACKFILL files one job per stored transcript — forty in a row —
 * and that is the only difference. Without a cache that is forty questions where a
 * handful would do.
 *
 * **Why the key includes a time bucket.** Keying on person alone would hand a July
 * answer to a March session and quietly recreate the very trap the time-anchored
 * window exists to avoid. Rounding the session's start down to a bucket means
 * sessions from the same bucket share an answer and sessions from different buckets
 * never do. (On the dogfood set — 40 sessions, one owner — a day grain is 19
 * questions instead of 40; a week grain is 6.)
 *
 * **The bucket is the WINDOW's grain too, and that is what makes this sound.** A key
 * coarser than the question is a correctness bug, not a cache policy: two sessions
 * at 00:30 and 23:30 would share a key while wanting windows a day apart, so the
 * first one to run would decide the second one's answer and a rerun in a different
 * order would attribute differently. Both now go through `bucketStart`, so sessions
 * that share a key ask a byte-identical question and the shared answer is the answer
 * either would have got alone. Override `bucketMs` here and you must pass the same
 * value to `fetchBacklog`, or the key stops describing the question.
 *
 * **Why the lifetime is a duration and not a "run".** Nothing in the worker
 * delimits a run: it is a long-lived process consuming a queue forever, and a job
 * is ONE transcript. "For the duration of one processing run" therefore means
 * either one job (caching nothing) or until restart (an answer handed out for
 * weeks). A short expiry is enough, because the pressure is a burst — an entry only
 * has to outlive it — and anything longer starts answering "what was open then"
 * from a stale picture, which is the same class of error as the backfill trap, just
 * slower to notice.
 *
 * **It is an optimization, never a mechanism.** Jobs run concurrently (two at a
 * time by default), so two can miss the same bucket at once; the in-flight promise
 * is shared so the second waits on the first rather than starting its own question,
 * but that is a saving, not a guarantee. And each worker keeps its own cache, so
 * the question count multiplies by the number of workers. Nothing may depend on a
 * warm cache: disabling this entirely must change only how many questions are
 * asked.
 */
export class BacklogCache {
  private entries = new Map<string, { at: number; pool: Promise<BacklogPool> }>()

  constructor(
    private opts: {
      /** How long an entry may be served, ms. Minutes, not hours. */
      ttlMs?: number
      /**
       * Bucket grain, ms. `BACKLOG_BUCKET_MS` by default — the SAME constant the
       * window is quantized to. Overriding it here alone makes the key coarser or
       * finer than the question it stands for; pass the same value to `fetchBacklog`.
       */
      bucketMs?: number
      /** Injected clock, so expiry is testable without waiting. */
      now?: () => number
    } = {},
  ) {}

  private get ttlMs() {
    return this.opts.ttlMs ?? 5 * 60_000
  }
  private get bucketMs() {
    return this.opts.bucketMs ?? BACKLOG_BUCKET_MS
  }
  private now() {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  /**
   * The cache key: this person, and which bucket the session's start falls in.
   * Exported behaviour rather than an implementation detail — the tests assert
   * bucket SHARING and bucket SEPARATION through it.
   *
   * The bucket component is literally the window's anchor, from the same
   * `bucketStart` the JQL is built with. Two requests share a key exactly when they
   * produce the same query; an unparseable timestamp comes back unchanged and so
   * gets a key of its own rather than colliding with every other unparseable one.
   */
  key(req: BacklogRequest): string {
    const bucket = bucketStart(req.startedAt, this.bucketMs)
    return `${req.owner.email.toLowerCase()}\u0000${bucket}`
  }

  /**
   * Serve `req` from cache, or run `fetch` and remember it.
   *
   * The PROMISE is stored, not the resolved value, which is what makes two
   * concurrent misses share one question. A rejected fetch is evicted so the next
   * caller retries — `fetchBacklog` already turns failures into an empty pool, so
   * this only matters for a caller that lets one through.
   */
  async get(req: BacklogRequest, fetch: () => Promise<BacklogPool>): Promise<BacklogPool> {
    const k = this.key(req)
    const hit = this.entries.get(k)
    if (hit && this.now() - hit.at < this.ttlMs) return await hit.pool
    const pool = fetch()
    this.entries.set(k, { at: this.now(), pool })
    try {
      return await pool
    } catch (err) {
      // Only evict OUR entry: a later writer may already have replaced it.
      if (this.entries.get(k)?.pool === pool) this.entries.delete(k)
      throw err
    }
  }

  /** Drop everything. For tests and for a caller that wants the no-cache behaviour. */
  clear(): void {
    this.entries.clear()
  }
}

/**
 * The start of the bucket `iso` falls in, ISO-8601 — the one place the grain is
 * applied. Both the window and the cache key go through here, which is what keeps
 * "sessions that share an answer" and "sessions that ask the same question" the
 * same set of sessions.
 *
 * An unparseable timestamp comes back unchanged, on purpose: it must not collapse
 * into bucket 0 alongside every other unparseable one (the cache would then serve
 * one garbage answer to all of them). Callers are supposed to skip such a session —
 * there is no window to anchor — so this is the backstop, and the resulting JQL is
 * nonsense that Jira rejects rather than a plausible answer to the wrong question.
 */
export function bucketStart(iso: string, bucketMs = BACKLOG_BUCKET_MS): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return iso
  return new Date(Math.floor(t / bucketMs) * bucketMs).toISOString()
}

/** ISO-8601 `ms` after `iso`. Returns the input unchanged if it will not parse. */
function addMs(iso: string, ms: number): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return iso
  return new Date(t + ms).toISOString()
}

/** ISO-8601 `days` after `iso`. Returns the input unchanged if it will not parse. */
function addDays(iso: string, days: number): string {
  return addMs(iso, days * 24 * 60 * 60_000)
}

/**
 * Jira's JQL timestamp literal: `yyyy/MM/dd HH:mm`. It accepts no ISO-8601 with a
 * `T` or a zone, and silently rejects the whole query if given one — so the
 * conversion is not cosmetic. Rendered from the UTC parts, matching the store's
 * ISO-8601-in-UTC convention; a site whose JQL is interpreted in a local timezone
 * can be off by hours at the window edge, which the week-long grace absorbs.
 */
function jqlTimestamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

/**
 * Quote-escape a value going into a JQL string literal. An email cannot normally
 * contain a quote or a backslash, but this is user-supplied text reaching a query
 * language: an unescaped `"` would end the literal and change what the query MEANS
 * (a JQL syntax error at best), so it is escaped at the boundary rather than
 * trusted for its shape.
 */
function escapeJql(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}
