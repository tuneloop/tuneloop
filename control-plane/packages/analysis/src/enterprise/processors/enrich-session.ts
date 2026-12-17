/**
 * Enterprise's `enrich-session` (`packages/core/src/processors/enrich-session.ts`),
 * three of its layers ported (docs/internal/artifacts.md §13):
 *
 * - **ticket runs** (AL-118): the model charges each candidate ticket the blocks
 *   that advanced it;
 * - **the owner's backlog pool**: a second, separately framed list the model may
 *   charge, for work no transcript signal named;
 * - **review inference** ("Layer 2"): a PR read inside a review block is linked
 *   `reviewed` and charged those blocks.
 *
 * Enterprise's code and prompt text are kept for these, as close to verbatim as
 * our types allow. What differs, on purpose:
 *
 * - **A block's use case is routing's `task_type`, not the model's.** Enterprise's
 *   call labelled every block (`use_case_runs`); here a block takes the routing
 *   label of the real user turn that opens it, or of the last one before it
 *   (`blockTaskTypes`). A review block is one labelled `coding:review`, by name.
 *   So review inference needs no model call, and runs without one.
 * - **The call asks only for `ticket_runs` and `backlog_runs`.** Enterprise's
 *   session enrichment (title, complexity, autonomy, intent, decisions, success,
 *   features, `pr_runs`) is not ported, nor the digest's steering signal, which
 *   only autonomy read. The system line says what the call is for, and the
 *   "independent run lists" sentence is gone: the two lists left are not
 *   independent (a backlog run loses any block a ticket run holds).
 * - **No call without a ticket to offer**, or without a model.
 * - **A reviewed PR's row is its base row** (`prArtifactBase`); the store fills
 *   it from the GitHub poll's record, as the analysis loop's PR rows are filled.
 *   Enterprise read GitHub here (`enrichPrArtifact`).
 * - **No outcomes** (`pr_reviewed`): there is no outcomes table here.
 */
import { MAX_ANCESTOR_RUNGS } from '@tuneloop/cp-store/jira-ancestors'
import { COMPLETED_STATES, type ParsedIssue, type TicketState } from '@tuneloop/cp-store/jira-issue'
import { blockMembership, blockSpine, deterministicBlocks, type Block } from '../core/blocks'
import type { Event, Session } from '../core/model'
import type { BacklogPool, BacklogTicket, JsonSchema, LlmClient, TicketCandidate, TicketTouch } from '../core/processor'
import { isRealUserEvent, userTurns } from '../core/turns'
import type { ArtifactInput, BlockArtifactInput, SessionArtifactInput } from '../store/types'
import { parsePrRefs, prArtifactBase } from './github-pr'

/** The routing `task_type` value that makes a block a review block (§13). */
export const REVIEW_TASK_TYPE = 'coding:review'

/** A turn's routing labels, by signal name. */
export type Labels = Readonly<Record<string, string>>

export interface EnrichContext {
  session: Session
  /** The session's repo (`sessions.repo`), for the prompt's first line. */
  repo: string | null
  log: { warn(message: string): void }
  /** The organization's analysis model; null when it has none, and no ticket is charged. */
  llm: LlmClient | null
  ticketCandidates: TicketCandidate[]
  backlog: BacklogPool
  /**
   * Each main-thread turn's routing labels, by the id that opened it: the
   * request for a captured turn, the first message's for an imported one (a user
   * message's `requestId` in the document). Null for a turn nobody labelled;
   * absent for a message that opened no turn. Empty without a classifier.
   */
  labels: ReadonlyMap<string, Labels | null>
}

export interface EnrichResult {
  /** A reviewed PR's base row, a charged backlog ticket's row and its ancestors' rows. */
  artifacts: ArtifactInput[]
  sessionArtifacts: SessionArtifactInput[]
  blockArtifacts: BlockArtifactInput[]
  /** The live state of every ticket row a backlog charge minted, for the Jira writer. */
  ticketObservations: ParsedIssue[]
  /** Whether the model was asked. */
  asked: boolean
}

/**
 * Each block's routing `task_type`: the label of the turn its opening message
 * opened. A block that opened no turn of its own is the same turn's work, so it
 * keeps the label before it: one a commit or a PR opened (the partition's other
 * boundaries), and one a message the gateway read as part of the turn going on
 * (typed mid-turn), which is absent from `labels`. A block before any turn has
 * none, as has a turn nobody labelled.
 */
export function blockTaskTypes(
  session: Session,
  blocks: Block[],
  labels: ReadonlyMap<string, Labels | null>,
): Array<string | null> {
  const bySeq = new Map<number, Event>()
  for (const ev of session.events) if (!ev.isSidechain && ev.seq != null) bySeq.set(ev.seq, ev)
  const out: Array<string | null> = []
  let current: string | null = null
  for (const b of blocks) {
    const opener = bySeq.get(b.startSeq)
    if (opener && opener.kind === 'user' && isRealUserEvent(opener) && opener.requestId) {
      if (labels.has(opener.requestId)) current = labels.get(opener.requestId)?.task_type ?? null
    }
    out.push(current)
  }
  return out
}

/**
 * Whether review inference could link anything here: a PR read that the session
 * neither created or merged nor reviewed with `gh pr review`, the reads `run`
 * looks for. Only then are the session's turns worth labelling (§13): labels
 * have no other reader.
 */
export function readsAPrToReview(session: Session): boolean {
  const refs = parsePrRefs(session)
  const own = new Set(
    refs.filter((r) => r.kind === 'create' || r.kind === 'merge' || r.kind === 'review').map((r) => r.id),
  )
  return refs.some((r) => r.kind === 'read' && !own.has(r.id))
}

export const enrichSession = {
  name: 'enrich-session',
  version: 1,
  async run(ctx: EnrichContext): Promise<EnrichResult> {
    const { llm, session } = ctx

    const blocks = deterministicBlocks(session)
    const refs = parsePrRefs(session)
    const deterministicPrs = new Set(refs.filter((r) => r.kind === 'create' || r.kind === 'merge').map((r) => r.id))
    const tickets = ctx.ticketCandidates
    // The owner's backlog pool, minus anything already an evidence-backed candidate:
    // one ticket must never appear in both lists, or the model is asked the same
    // question twice with two different framings and can charge it twice under two
    // indexes. The candidate list wins — it has evidence.
    const candidateIds = new Set(tickets.map((t) => t.artifactId))
    const backlog = ctx.backlog.tickets.filter((b) => !candidateIds.has(b.artifactId))

    // Ours: the model is asked only when there is a ticket to offer it, and a block
    // to charge. Without one, the call's every field would be empty.
    let parsed: Record<string, unknown> = {}
    let asked = false
    if (llm && blocks.length > 0 && (tickets.length > 0 || backlog.length > 0)) {
      const { system, user } = buildPrompt(session, ctx.repo, blocks, tickets, { ...ctx.backlog, tickets: backlog })
      const answer = await llm.completeStructured({
        system,
        user,
        schema: outputSchema(tickets.length, backlog.length),
        toolName: TOOL_NAME,
        // Headroom for the structured output and, on a model that thinks, its thinking.
        maxTokens: 16_000,
      })
      parsed = answer.data
      asked = true
      if (Object.keys(parsed).length === 0) ctx.log.warn(`enrich-session: empty LLM output for ${session.id}`)
    }

    const blockArtifacts: BlockArtifactInput[] = []

    // Ticket block attribution (AL-118, design §3b): charge each ticket the blocks
    // the model judged advanced it. Palette-indexed like feature_runs, and for the
    // same reason — a candidate tied to no block is dropped, so "this ticket earned
    // none of this session's cost" is expressible, which is the right answer for a
    // drive-by transition and the one positional fill cannot give.
    //
    // No ARTIFACT rows here: outcomes-ticket owns those (it saw the actual Jira
    // calls and can fetch details). Ticket rows also share blocks with PR rows
    // rather than displacing them, and `prBlockRank` scores a ticket row 0 so it
    // never enters the PR 1-1 reconciliation.
    //
    // SESSION links, though, are emitted for anything charged that isn't linked yet:
    // the candidate list includes ancestors nothing in the session ever named (an
    // epic above a subtask — `linked: false`), and charging one without a link would
    // leave an artifact holding this session's money while its drawer showed no
    // connection to it.
    const chargedUnlinked = new Map<string, number>()
    if (tickets.length > 0 && blocks.length > 0) {
      const ticketAssigned = new Set<number>()
      for (const run of parseRuns(parsed.ticket_runs, 'ticket')) {
        const ticket = tickets[run.idx]
        if (!ticket) continue
        for (let i = Math.max(0, run.from); i <= Math.min(blocks.length - 1, run.to); i++) {
          if (ticketAssigned.has(i)) continue
          ticketAssigned.add(i)
          blockArtifacts.push({
            blockIdx: i,
            artifactId: ticket.artifactId,
            role: 'contributed',
            source: 'derived',
            confidence: 0.5,
          })
          if (!ticket.linked) chargedUnlinked.set(ticket.artifactId, 0.5)
        }
      }
    }

    // Backlog-pool attribution: the same charge, for a ticket no transcript signal
    // named — the session owner's own work, matched to blocks by what the session
    // actually did.
    //
    // This is where this processor crosses the boundary the comment above draws.
    // outcomes-ticket owns artifacts for tickets it SAW; a pool ticket was never in
    // the transcript, so there is nobody else to mint its row. And a row is
    // mandatory, not tidy: `block_artifacts` has no FK on `artifact_id`, so a charge
    // against a nonexistent artifact inserts happily and then vanishes from every
    // cost view's join — the money would silently go nowhere. Hence the rule: a
    // charge writes exactly the charged ticket's row, and nothing else.
    const backlogArtifacts: ArtifactInput[] = []
    const backlogObservations: ParsedIssue[] = []
    if (backlog.length > 0 && blocks.length > 0) {
      // Blocks already charged to an evidence-backed ticket are OFF LIMITS. A
      // possibility must never outbid evidence for the same block: `ticketAssigned`
      // above is per-run only, so without this a backlog run overlapping a candidate
      // run would double-charge the block across two tickets.
      const takenByCandidate = new Set(
        blockArtifacts.filter((b) => b.artifactId.startsWith('jira:')).map((b) => b.blockIdx),
      )
      const charged = new Set<number>()
      const chargedTickets: BacklogTicket[] = []
      // `'ticket'` is the ITEM KEY inside backlog_runs, not the field name — both
      // run lists name their index `ticket` so one parser reads both; the array each
      // index refers to is what differs.
      for (const run of parseRuns(parsed.backlog_runs, 'ticket')) {
        const ticket = backlog[run.idx]
        if (!ticket) continue
        let any = false
        for (let i = Math.max(0, run.from); i <= Math.min(blocks.length - 1, run.to); i++) {
          if (takenByCandidate.has(i) || charged.has(i)) continue
          charged.add(i)
          any = true
          // Confidence 0.4, below the 0.5 an evidence-backed candidate earns: the
          // same judgement made on strictly weaker input deserves a lower number,
          // and every consumer that ranks or filters on confidence should see the
          // difference rather than infer it.
          blockArtifacts.push({
            blockIdx: i,
            artifactId: ticket.artifactId,
            role: 'contributed',
            source: 'derived',
            confidence: 0.4,
          })
        }
        // Only mint a row for a ticket that actually got a block. A run whose every
        // block was already taken charges nothing, so it must not leave a ticket row
        // behind either — that row would be a ticket the DB claims this session
        // worked on with zero cost attached.
        if (any) {
          chargedTickets.push(ticket)
          backlogArtifacts.push(backlogArtifact(ticket))
          // The live status, through the Jira writer, which may move it backwards
          // (a reopen), as the artifact upsert would not.
          backlogObservations.push(ticket.issue)
          // And the session LINK, through the same drain the candidate charges use.
          // A pool ticket is by construction unlinked — the pool has already had every
          // candidate filtered out of it — so this is always a new link, and without it
          // the one artifact this feature creates would be the one artifact in the DB
          // holding a session's cost with nothing tying it to the session.
          chargedUnlinked.set(ticket.artifactId, 0.4)
        }
      }
      // The chain ABOVE what was charged. A charged ticket carries Jira's real
      // `parent_artifact_id`, and that column has no FK: a pointer at a key with no row
      // is not an error, it is an edge every rollup silently drops. The pool already
      // holds those ancestors (`withElders` fetched them), so the rows are real Jira
      // reads rather than stubs. Rows only: no charge, no session link. An ancestor
      // that was ALSO charged is skipped, since its own richer row was pushed above.
      for (const elder of backlogAncestorsOf(chargedTickets, ctx.backlog.tickets, candidateIds)) {
        backlogArtifacts.push(backlogArtifact(elder))
        backlogObservations.push(elder.issue)
      }
    }

    const artifacts: ArtifactInput[] = []
    const sessionArtifacts: SessionArtifactInput[] = []

    // The ticket half of the rule: link what was charged. Only the previously
    // unlinked ones are here (`ticket.linked` was false, or the row came from the
    // backlog pool), so outcomes-ticket's own links are never touched. The
    // confidence carried along is the one on the block charge that justifies the
    // link: 0.5 for an evidence-backed candidate, 0.4 for a backlog possibility.
    for (const [artifactId, confidence] of chargedUnlinked) {
      sessionArtifacts.push({ artifactId, role: 'contributed', source: 'derived', confidence })
    }

    // Per-block use-case: routing's `task_type`, `review` for a review block.
    const useCases = blockTaskTypes(session, blocks, ctx.labels).map((t) =>
      t === REVIEW_TASK_TYPE ? 'review' : (t ?? 'unclassified'),
    )

    // Reviewed-PR linkage (Layer 2, derived): a PR READ inside a `review`-labeled block
    // links this session to it as `reviewed`. Unlike Layer 1's explicit `gh pr review`
    // there's no submission event, so we FORWARD-FILL: a read is where a PR ENTERS the
    // review; the review blocks after it (analysis with no new read) belong to it until
    // the next PR is read, and leading review blocks backfill to the first read. Bounded
    // to review blocks, so it never bleeds into production. Soft signal → confidence
    // 0.6. Excludes self-created PRs and any PR Layer 1 already owns.
    const selfCreated = deterministicPrs
    const explicitReviewed = new Set(refs.filter((r) => r.kind === 'review').map((r) => r.id))
    const toolBlock = blocks.length > 0 ? blockMembership(session, blocks).tool : []
    const seqToBlock: number[] = []
    for (const b of blocks) for (let s = b.startSeq; s <= b.endSeq; s++) seqToBlock[s] = b.idx

    // Each review block's target PR = the one READ earliest in it (1-1 within reviews).
    // A tool read orders by toolIndex; a human-pasted link (toolIndex -1) opens the block
    // via its user turn, so it precedes any tool read (key -1). Tightened gate: the read
    // must land IN a review block. A PR conflicted out of every block it was read in (an
    // earlier read won that block) is dropped entirely below — no link, no cost.
    const target = new Map<number, { pr: string; key: number }>()
    for (const ref of refs) {
      if (ref.kind !== 'read' || selfCreated.has(ref.id) || explicitReviewed.has(ref.id)) continue
      const bi = ref.toolIndex >= 0 ? toolBlock[ref.toolIndex] : ref.atSeq != null ? seqToBlock[ref.atSeq] : undefined
      if (bi == null || useCases[bi] !== 'review') continue
      const key = ref.toolIndex >= 0 ? ref.toolIndex : -1
      const prev = target.get(bi)
      if (!prev || key < prev.key) target.set(bi, { pr: ref.id, key })
    }

    // Forward-fill the review blocks: carry the last read's PR across analysis blocks;
    // leading review blocks (before the first read) backfill to the first target.
    const reviewBlockPr = new Map<number, string>()
    let curReview: string | undefined
    const pendingReview: number[] = []
    for (let bi = 0; bi < blocks.length; bi++) {
      if (useCases[bi] !== 'review') continue
      const hit = target.get(bi)?.pr
      if (hit) {
        curReview = hit
        for (const p of pendingReview) reviewBlockPr.set(p, hit)
        pendingReview.length = 0
        reviewBlockPr.set(bi, hit)
      } else if (curReview) {
        reviewBlockPr.set(bi, curReview)
      } else {
        pendingReview.push(bi) // review block before any read — resolves at the first read
      }
    }

    // Only PRs that actually won a review block get linked — a PR conflicted out of every
    // block it was read in earns no link at all (its cost stays with the block's winner).
    for (const id of new Set(reviewBlockPr.values())) {
      const ref = refs.find((r) => r.id === id)! // any ref carrying this identity
      artifacts.push(prArtifactBase(ref))
      sessionArtifacts.push({ artifactId: id, role: 'reviewed', source: 'derived', confidence: 0.6 })
    }
    for (const [bi, id] of reviewBlockPr) {
      blockArtifacts.push({ blockIdx: bi, artifactId: id, role: 'reviewed', source: 'derived', confidence: 0.6 })
    }

    return {
      // Backlog rows LAST, as enterprise wrote them: a stronger path's row for the
      // same ticket is never overwritten by the pool's view of it.
      artifacts: [...artifacts, ...backlogArtifacts],
      sessionArtifacts,
      blockArtifacts,
      ticketObservations: backlogObservations,
      asked,
    }
  },
}

function buildPrompt(
  session: Session,
  repo: string | null,
  blocks: Block[],
  tickets: TicketCandidate[],
  backlog: BacklogPool,
): { system: string; user: string } {
  const system =
    'You analyze a single AI coding session and attribute its work to Jira tickets. ' +
    `Report your analysis by calling the ${TOOL_NAME} tool; its parameters define every field and its allowed values.`

  const repoLabel = repo ?? '(no repo)'

  const user = [
    `Summary of an AI coding session. This session's repo is "${repoLabel}".`,
    '',
    digest(session),
    '',
    `Blocks — the session split into ${blocks.length} contiguous slice(s); boundaries are FIXED:`,
    blockSpine(session, blocks),
    '',
    ...buildTicketPromptSection(tickets),
    ...buildBacklogPromptSection(backlog, tickets),
    `Fill the ${TOOL_NAME} tool. Field shapes and allowed values are defined by the tool schema; the guidance below`,
    'explains how to choose each value.',
    ...(tickets.length
      ? [
          'Rules for ticket_runs (which blocks advanced which Jira ticket):',
          // The framing is the whole point of this section: without it the model reads a
          // transition as ownership and charges the ticket for whatever surrounded it.
          "- A ticket transition is ADMINISTRATIVE — it does not imply the surrounding blocks did that ticket's work.",
          '  Attribute blocks to a ticket only where the work in those blocks advanced it. A session may transition a',
          '  ticket while spending all its blocks on unrelated work; attribute NOTHING in that case.',
          '- A ticket key in the branch name or a commit message ("sighted") is EVIDENCE that this session may be that',
          "  ticket's work — weigh it against what the blocks actually do. It is not itself a charge.",
          '- SPARSE: emit a run only for blocks whose work genuinely advanced the ticket. Runs must not overlap.',
          // Without this the model has no way to see that charging a block to both a child and
          // its parent counts one piece of work twice — the indentation is only useful paired
          // with the rule that reads it.
          '- Charge the MOST SPECIFIC ticket. Where the list is nested, work that advanced a child belongs to that',
          "  child alone; a parent earns runs only for blocks that advanced it and are not any listed child's work.",
          // "no deterministic evidence", not "never touched": the marker records what the
          // PARSERS found, and they see keys in branches, commits and tool calls — not
          // whether the work in front of the model is this epic's.
          '- A ticket marked "context only" has no deterministic evidence of being touched by this session.',
          '  Prefer its children. Charge it only for blocks whose work spans several of its children with no one',
          '  child owning them — never as a shortcut for work a listed child clearly did.',
          '- A ticket marked "hand-linked" was attached to this session by a person. Treat that as strong evidence this',
          "  session is that ticket's work, even if the transcript never names the key, and give it at least one run",
          '  unless the blocks plainly contradict it.',
          // Status was PRINTED on every row and referenced by no rule, so what to do with a
          // closed or abandoned ticket was left to inference — and every `wont_do` ticket in
          // the corpus came out with zero cost. Work that was done and then dropped still
          // cost money; a ticket closed long before the session is the case that needs the
          // caution, not the case the model was avoiding.
          "- The bracketed status ([open]/[in_progress]/[done]/[wont_do]) is the ticket's state NOW, not a statement",
          '  about whether this session did its work. Abandoned work still cost money: charge a [wont_do] ticket for',
          '  blocks that genuinely worked on it, even though it shipped nothing. A [done] ticket is chargeable on the',
          '  same terms — but if it was already closed before this session began, the work here is more likely a',
          '  follow-up, a revert, or an unrelated neighbour, so require the blocks to show that work plainly.',
          '- "ticket" is the 0-based index printed on each line above — indentation does NOT renumber anything.',
          '- A ticket with no run is charged nothing, which is the CORRECT answer whenever the session merely touched it',
          '  administratively. Do not invent a run to give every ticket coverage.',
          '- For a ticket marked "(details unavailable)" judge from the transcript alone; if you cannot establish that',
          "  this session did that ticket's work, attribute nothing.",
        ]
      : []),
  ].join('\n')

  return { system, user }
}

const TOOL_NAME = 'record_analysis'

/**
 * The structured-output contract: the single source of truth for the SHAPE of
 * the output (field names, types), exposed as the tool's input schema; the prompt
 * carries only the guidance. The parsers below still normalize defensively, so
 * this is a strong hint, not a guarantee.
 */
function outputSchema(nTickets = 0, nBacklog = 0): JsonSchema {
  const required: string[] = []
  const properties: Record<string, unknown> = {}
  if (nTickets > 0) {
    // Required so the model must answer the question, but [] is a valid answer —
    // "no block advanced any of these tickets" is a real finding, not a miss.
    required.push('ticket_runs')
    properties.ticket_runs = {
      type: 'array',
      description:
        'Sparse: which block ranges advanced which ticket. [] when the session only touched tickets administratively.',
      items: {
        type: 'object',
        properties: {
          from: { type: 'integer', description: 'First block index in the run.' },
          to: { type: 'integer', description: 'Last block index in the run.' },
          ticket: { type: 'integer', description: '0-based index into the tickets list.' },
        },
      },
    }
  }
  if (nBacklog > 0) {
    // Required, like ticket_runs, so the question is answered rather than skipped —
    // and [] is the expected answer. The description repeats the bar deliberately:
    // the prompt states it once in prose, and the schema is the last thing the model
    // reads before emitting, so it is the cheapest place to restate "unmistakable".
    required.push('backlog_runs')
    properties.backlog_runs = {
      type: 'array',
      description:
        "Sparse: which block ranges did work that unmistakably belongs to one of the owner's other open tickets. " +
        '[] unless the files, feature area, and problem all match — [] is the normal answer.',
      items: {
        type: 'object',
        properties: {
          from: { type: 'integer', description: 'First block index in the run.' },
          to: { type: 'integer', description: 'Last block index in the run.' },
          // Named `ticket` like the other field so `parseRuns` reads both with one
          // rule; the ARRAY it indexes is what differs, and the prompt says which.
          ticket: { type: 'integer', description: "0-based index into the owner's other-open-tickets list." },
        },
      },
    }
  }
  return { type: 'object', additionalProperties: false, required, properties }
}

/**
 * The tickets this session touched, for cost attribution (design §3b).
 *
 * Every candidate is listed, including ones whose title/status could not be
 * fetched — labelled "(details unavailable)" rather than omitted, because
 * omitting guarantees zero attribution and a session whose branch is
 * `AL-777-checkout` and whose every block is checkout work is attributable with
 * no title at all. What the model gets is the ticket LIST WITH DETAILS, not a map
 * of which block each Jira call landed in: it already receives the whole session
 * (digest + block spine) and can see those calls itself.
 */
function buildTicketPromptSection(tickets: TicketCandidate[]): string[] {
  if (!tickets.length) return []
  const nested = tickets.some((t) => t.parentArtifactId && tickets.some((p) => p.artifactId === t.parentArtifactId))
  const lines = [
    'Jira tickets in scope for this session (for ticket_runs; "how" is how the session touched it):',
    ...(nested ? ['(indentation = parent → child; a nested ticket is part of the one above it)'] : []),
  ]
  for (const { t, depth } of orderTicketTree(tickets)) {
    const detail = t.title ? `"${t.title}"${t.status ? ` [${t.status}]` : ''}` : '(details unavailable)'
    const type = t.issuetype ? ` (${t.issuetype})` : ''
    lines.push(
      `- (index ${ticketIndex(tickets, t)}) ${'  '.repeat(depth)}${t.key}${type} ${detail} — how: ${describeTouches(t.touches)}`,
    )
  }
  lines.push('')
  return lines
}

/**
 * The "how" clause. Every value is a raw enum name except the two that are not
 * transcript signals — `ancestor` and `hand_linked` — where the enum name alone
 * would read as a touch that never happened, and the model's rules key off the
 * phrasing rather than the identifier.
 */
function describeTouches(touches: TicketTouch[]): string {
  return touches
    .map((t) =>
      t === 'ancestor'
        ? 'context only (parent of a ticket below)'
        : t === 'hand_linked'
          ? 'hand-linked by a person'
          : t,
    )
    .join(', ')
}

/**
 * The SECOND ticket list: what the session owner had open around the time this
 * session ran, which no signal in the transcript names.
 *
 * The framing is the entire feature. These two lists cannot be merged — a merged
 * list teaches the model that being on the list is itself evidence, and it starts
 * charging tickets merely because they are assigned. So this section states what the
 * list is (assignments, not evidence), what it demands (a match visible in the work
 * itself), and what the right answer usually is (nothing). Wrong attribution is
 * worse than none: a missing charge shows up as unattributed cost, which reads as
 * missing, while a wrong one reads as a real number and is acted on.
 *
 * Indexes restart at 0 here, because `backlog_runs` and `ticket_runs` are separate
 * fields over separate arrays. Two lists each numbered from 0 is exactly the kind of
 * thing a model conflates, so the header says which field cites which list — and
 * only when both lists are actually present, since a warning about a list that isn't
 * there is just noise.
 *
 * ONE TREE PER SECTION, and no ticket printed twice. The two lists can share an
 * ancestor — a pool subtask and a sighted story can hang off the same epic — and the
 * epic is printed in whichever list it belongs to, never both: the candidate list wins
 * (see the filter in `run`), because printing a sighting-derived ancestor under a header
 * that says "these are your assignments" contradicts the framing the whole feature rests
 * on, and because two lists with separate index spaces make a duplicated row the highest
 * misindexing hazard there is. What the reader loses is the JOIN between the trees, so
 * the branch that runs into the other list says where it continues — see `listedUnder`.
 */
function buildBacklogPromptSection(backlog: BacklogPool | undefined, candidates: TicketCandidate[]): string[] {
  if (!backlog?.tickets.length) return []
  const nCandidates = candidates.length
  const nested = backlog.tickets.some(
    (t) => t.parentArtifactId && backlog.tickets.some((p) => p.artifactId === t.parentArtifactId),
  )
  const rows = orderBacklogTree(backlog.tickets)
  const elders = backlog.tickets.some((t) => t.elder)
  const lines = [
    "The session owner's OTHER open Jira tickets, which nothing in this transcript mentions.",
    'These are ASSIGNMENTS, not evidence. Being on this list is not a reason to charge a ticket.',
    nCandidates > 0
      ? 'Indexed SEPARATELY from the list above: cite these in backlog_runs, never in ticket_runs.'
      : 'Cite these in backlog_runs.',
    ...(nested ? ['(indentation = parent → child; a nested ticket is part of the one above it)'] : []),
    // Only when one is actually shown: an unexplained "(parent)" is worse than none, and
    // a rule about a marker that never appears is noise the model still has to read.
    ...(elders
      ? ['(a ticket marked "(parent)" is NOT assigned to the owner — it is listed because an assignment below it is)']
      : []),
  ]
  for (const { t, depth } of rows) {
    const detail = t.title ? `"${t.title}"${t.status ? ` [${t.status}]` : ''}` : '(no title)'
    const type = t.issuetype ? ` (${t.issuetype})` : ''
    const elder = t.elder ? ' (parent)' : ''
    // Only a ROOT of this tree can continue into the other list: anything indented has
    // its parent right above it. And because every ancestor of a candidate is itself a
    // candidate, the branch crosses over exactly once — there is no
    // candidate → gap → candidate sandwich to print twice.
    const cont = depth === 0 ? listedUnder(t, backlog.tickets, candidates) : ''
    lines.push(`- (index ${backlog.tickets.indexOf(t)}) ${'  '.repeat(depth)}${t.key}${type}${elder} ${detail}${cont}`)
  }
  if (backlog.truncated) {
    // Say so, so the model does not reason as if it saw the whole backlog and force
    // a match into the subset it happens to have.
    lines.push('(only the most recently updated are shown; the owner has more)')
  }
  lines.push(
    'Assign blocks in backlog_runs ONLY when the work in those blocks is unmistakably this ticket:',
    "the files, the feature area, and the described problem all match the ticket's summary.",
    'Do NOT match on a shared component, a plausible-sounding title, or the same repo alone.',
    // The same leaf preference the candidate list carries, in the same words, because it
    // is the same rule: charging a parent for work one child did counts that work at the
    // wrong level, and the parents are here for the one case a child cannot own the work.
    ...(nested || elders
      ? [
          'Charge the MOST SPECIFIC ticket. Work that advanced a child belongs to that child alone; a',
          'parent earns runs only for blocks whose work spans several of its children with no one child',
          'owning them — never as a shortcut for work a listed child clearly did.',
        ]
      : []),
    // Phrased as what to KEEP, not as a prohibition. The code enforces this anyway
    // (a backlog run loses any block a candidate already holds), so the line is not
    // the guarantee — it is here to stop the model spending a run on blocks that
    // will be clipped, and to point it at the blocks where an unnamed ticket's work
    // can actually be. A "must not overlap" framing invites the safe out — emit
    // nothing on seeing a conflict — which loses the non-overlapping remainder the
    // code would have kept.
    // Which list is the PRIMARY evidence base, stated per case rather than left for the
    // model to infer from two headers. With candidates present the answer is easy and was
    // already implied; with NONE, the older text said only "prefer nothing", so a session
    // whose every Jira signal is an assignment read as a session with no Jira context at
    // all. Saying "this is the only route" does not lower the bar — the paragraph above
    // still sets it — it stops the model treating an empty answer as pre-approved.
    ...(nCandidates > 0
      ? [
          "The list above is this session's PRIMARY evidence: attribute there first, and consider",
          'this list only for the blocks that remain. Blocks you assign in ticket_runs are already',
          'accounted for. Where a block could plausibly belong to either list, ticket_runs wins.',
        ]
      : [
          'Nothing in this transcript names a Jira ticket, so this list is the only Jira context',
          "there is — a genuine match here is the only way this session's work reaches a ticket.",
          'That does not lower the bar above; judge each ticket on the work itself.',
        ]),
    'An empty backlog_runs is a VALID answer, and leaving cost unattributed is acceptable. Do',
    'not force blocks onto these tickets to fill the field — attribute only what the evidence',
    'in the work itself supports.',
    '',
  )
  return lines
}

/**
 * Where a pool branch continues in the OTHER list: `— part of AL-106, listed above`, or
 * '' when it continues nowhere the model can see.
 *
 * Climbs `parentArtifactId` to the first ancestor that is a CANDIDATE. A pointer at a
 * key in neither list (the elder climb hit its cap, or Jira would not answer) yields
 * '': saying "part of AL-1" when AL-1 is nowhere in the prompt invents a ticket the
 * model cannot cite. Names only the NEAREST listed ancestor.
 */
function listedUnder(t: BacklogTicket, pool: BacklogTicket[], candidates: TicketCandidate[]): string {
  const candidateById = new Map(candidates.map((c) => [c.artifactId, c]))
  const poolById = new Map(pool.map((p) => [p.artifactId, p]))
  let up = t.parentArtifactId
  for (let rung = 0; rung < MAX_ANCESTOR_RUNGS && up; rung++) {
    const hit = candidateById.get(up)
    if (hit) return ` — part of ${hit.key}, listed above`
    const next = poolById.get(up)
    if (!next || next.artifactId === t.artifactId) return ''
    up = next.parentArtifactId
  }
  return ''
}

/**
 * Depth-first order + indent depth for the pool. Edges are Jira's, so the
 * restriction to rows PRESENT in the list is enforced here: a parent outside the
 * list does not exist as far as this render is concerned, and its child becomes a
 * root — which is what keeps indentation from implying a ticket the model cannot
 * cite. Same shape as `orderTicketTree` and separate from it on purpose: the two
 * lists are different types carrying different meanings.
 */
function orderBacklogTree(tickets: BacklogTicket[]): Array<{ t: BacklogTicket; depth: number }> {
  const present = new Map(tickets.map((t) => [t.artifactId, t]))
  const childrenOf = new Map<string, BacklogTicket[]>()
  for (const t of tickets) {
    const key = t.parentArtifactId && present.has(t.parentArtifactId) ? t.parentArtifactId : ''
    const arr = childrenOf.get(key) ?? []
    arr.push(t)
    childrenOf.set(key, arr)
  }
  const out: Array<{ t: BacklogTicket; depth: number }> = []
  const seen = new Set<string>()
  const walk = (t: BacklogTicket, depth: number) => {
    if (seen.has(t.artifactId)) return // a parent cycle would otherwise recurse forever
    seen.add(t.artifactId)
    out.push({ t, depth })
    for (const c of childrenOf.get(t.artifactId) ?? []) walk(c, depth + 1)
  }
  for (const root of childrenOf.get('') ?? []) walk(root, 0)
  for (const t of tickets) if (!seen.has(t.artifactId)) walk(t, 0) // whatever a cycle stranded
  return out
}

/**
 * The artifact row a backlog charge mints — the charged ticket, and nothing else.
 *
 * Written HERE because outcomes-ticket only knows tickets the transcript named, and
 * a pool ticket by definition was not one. The row is what makes the charge real:
 * `block_artifacts` has no FK on `artifact_id`, so a charge with no row inserts fine
 * and then disappears from every cost view's join. The parent pointer is Jira's own
 * edge; the ancestor rows are minted alongside (`backlogAncestorsOf`).
 */
function backlogArtifact(t: BacklogTicket): ArtifactInput {
  const details = t.issue.details
  const art: ArtifactInput = {
    id: t.artifactId,
    kind: 'ticket',
    ident: t.key,
    source: 'jira',
    json: details,
  }
  if (t.title) art.title = t.title
  if (t.status) art.status = t.status
  if (typeof details.assignee_display_name === 'string') art.owner = details.assignee_display_name
  if (typeof details.story_points === 'number') {
    art.complexity = details.story_points
    art.complexityBasis = 'story_points'
  }
  if (t.issue.createdAt) art.createdAt = t.issue.createdAt
  // Jira's own resolutiondate. A pool ticket CAN be closed — the window admits
  // anything resolved within a week after the session started, which is exactly the
  // "implemented Friday, closed Monday" case the feature is for.
  if (t.status && COMPLETED_STATES.has(t.status as TicketState) && t.issue.resolvedAt) {
    art.completedAt = t.issue.resolvedAt
  }
  if (t.parentArtifactId) art.parentArtifactId = t.parentArtifactId
  return art
}

/**
 * The ancestors of the tickets a backlog charge just paid — the rows that make those
 * charges' parent pointers resolve.
 *
 * Walks up `parentArtifactId` through the pool itself, which is where the ancestors
 * are. Rows only — an ancestor charged nothing and gets no session link. Two stops
 * besides "no row for that key": a ticket that was CHARGED here (its own, richer row
 * was already pushed), and a ticket that is an evidence-backed CANDIDATE (its row
 * exists already). `MAX_ANCESTOR_RUNGS` bounds the walk and `seen` guards a cycle.
 */
function backlogAncestorsOf(
  charged: BacklogTicket[],
  pool: BacklogTicket[],
  candidateIds: Set<string>,
): BacklogTicket[] {
  if (!charged.length) return []
  const byId = new Map(pool.map((t) => [t.artifactId, t]))
  const chargedIds = new Set(charged.map((t) => t.artifactId))
  const out: BacklogTicket[] = []
  const seen = new Set<string>()
  for (const start of charged) {
    let up = start.parentArtifactId
    for (let rung = 0; rung < MAX_ANCESTOR_RUNGS && up; rung++) {
      if (chargedIds.has(up) || candidateIds.has(up) || seen.has(up)) break
      const elder = byId.get(up)
      if (!elder) break
      seen.add(up)
      out.push(elder)
      up = elder.parentArtifactId
    }
  }
  return out
}

/** The 0-based index a ticket_run must cite. Position in the ARRAY, never in the tree. */
function ticketIndex(tickets: TicketCandidate[], t: TicketCandidate): number {
  return tickets.indexOf(t)
}

/**
 * Depth-first order + indent depth for the candidate list (AL-126).
 *
 * Only edges INSIDE the candidate set are drawn: a parent that isn't itself a
 * candidate doesn't exist as far as this render is concerned, and its child becomes
 * a root. That means indentation can never imply a chargeable ticket that isn't in
 * the list. Nesting is presentation only. Every line still prints its array index,
 * so the order here cannot change what `ticket: N` in the model's output refers to.
 */
function orderTicketTree(tickets: TicketCandidate[]): Array<{ t: TicketCandidate; depth: number }> {
  const present = new Map(tickets.map((t) => [t.artifactId, t]))
  const childrenOf = new Map<string, TicketCandidate[]>()
  for (const t of tickets) {
    const key = t.parentArtifactId && present.has(t.parentArtifactId) ? t.parentArtifactId : ''
    const arr = childrenOf.get(key) ?? []
    arr.push(t)
    childrenOf.set(key, arr)
  }
  const out: Array<{ t: TicketCandidate; depth: number }> = []
  const seen = new Set<string>()
  const walk = (t: TicketCandidate, depth: number) => {
    if (seen.has(t.artifactId)) return // a parent cycle would otherwise recurse forever
    seen.add(t.artifactId)
    out.push({ t, depth })
    for (const c of childrenOf.get(t.artifactId) ?? []) walk(c, depth + 1)
  }
  for (const root of childrenOf.get('') ?? []) walk(root, 0)
  for (const t of tickets) if (!seen.has(t.artifactId)) walk(t, 0) // whatever a cycle stranded
  return out
}

/**
 * The session as the prompt summarizes it. Enterprise's `digest`, less its
 * steering-signal paragraph, which only the autonomy judgement read.
 */
function digest(s: Session): string {
  const turns = userTurns(s)
  const files = unique(s.toolCalls.filter((t) => t.action === 'file_write').flatMap((t) => t.target.paths ?? [])).slice(
    0,
    40,
  )
  const cmds = s.toolCalls
    .filter((t) => t.action === 'shell' && t.target.command)
    .map((t) => (t.target.command as string).replace(/\s+/g, ' ').slice(0, 120))
    .slice(0, 20)
  const tail = assistantTail(s).slice(-1200)

  // Activity profile: breadth of work — reads/searches/web/subagents reveal
  // exploration & diagnosis that file-writes alone hide (a heavy investigation can
  // write almost nothing).
  const nAction = (a: string) => s.toolCalls.filter((t) => t.action === a).length
  const distinctPaths = (a: string) =>
    unique(s.toolCalls.filter((t) => t.action === a).flatMap((t) => t.target.paths ?? [])).length
  const activity = [
    `${distinctPaths('file_write')} written`,
    `${distinctPaths('file_read')} read`,
    `${nAction('search')} search`,
    `${nAction('web')} web`,
    `${nAction('task_spawn')} subagent`,
    `${nAction('mcp_call')} mcp`,
    `${nAction('shell')} shell`,
  ].join(', ')

  return [
    `Models: ${s.models.join(', ') || 'unknown'}`,
    `User turns: ${turns.length} | Tool calls: ${s.toolCalls.length}`,
    `Activity profile (distinct files for read/write, else call counts — gauges scope & exploration): ${activity}`,
    '',
    'User messages (the human side, in order — read these for intent, steering, and reactions):',
    userSpine(turns),
    '',
    `Files written (${files.length}):`,
    files.map((f) => `- ${f}`).join('\n') || '(none)',
    '',
    'Shell commands (sample):',
    cmds.map((c) => `- ${c}`).join('\n') || '(none)',
    '',
    'Final assistant message (tail):',
    tail || '(none)',
  ].join('\n')
}

/** Keep every turn within budget; for very long sessions keep the opening + most recent and elide the middle. */
function userSpine(turns: string[], perMsg = 800, totalBudget = 6000): string {
  if (turns.length === 0) return '(none)'
  const labeled = turns.map((t, i) => `[${i + 1}] ${t.length > perMsg ? t.slice(0, perMsg) + ' …' : t}`)
  if (labeled.length <= 8 || labeled.join('\n').length <= totalBudget) return labeled.join('\n')
  const head = labeled.slice(0, 3)
  const tail = labeled.slice(-5)
  return [...head, `… (${labeled.length - head.length - tail.length} middle message(s) omitted) …`, ...tail].join('\n')
}

function assistantTail(s: Session): string {
  const parts: string[] = []
  for (const ev of s.events) {
    if (ev.kind !== 'assistant') continue
    for (const b of ev.blocks) if (b.type === 'text' && b.text.trim()) parts.push(b.text)
  }
  return parts.join('\n')
}

// ---- parsing / sanitizing ---------------------------------------------------

function intOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null
}

/** Normalize runs into clamped {from,to,idx} entries (caller resolves the list index). */
function parseRuns(v: unknown, key: string): Array<{ from: number; to: number; idx: number }> {
  if (!Array.isArray(v)) return []
  const out: Array<{ from: number; to: number; idx: number }> = []
  for (const r of v as Array<Record<string, unknown> | null>) {
    const from = intOf(r?.from)
    const to = intOf(r?.to)
    const idx = intOf(r?.[key])
    if (from == null || to == null || idx == null) continue
    out.push({ from: Math.min(from, to), to: Math.max(from, to), idx })
  }
  return out
}

function unique<T>(arr: T[]): T[] {
  return [...new Set(arr)]
}
