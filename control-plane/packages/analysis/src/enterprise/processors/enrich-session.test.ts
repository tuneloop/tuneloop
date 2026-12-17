/**
 * Enterprise's `packages/core/src/processors/enrich-session.test.ts`, ported for
 * the layers kept (docs/internal/artifacts.md §13). Its cases and assertions stand; what
 * changed with the port:
 *
 * - Review blocks come from routing labels (`labels`), not the model's
 *   `use_case_runs`, so the review cases label each user turn instead of stubbing
 *   the model, and run without one.
 * - A reviewed PR's row is its base row (no GitHub read here), and there are no
 *   outcomes to assert.
 * - The feature, `pr_runs`, independent-lists and version cases are gone with what
 *   they tested.
 *
 * The cases under "ours" are for what the port adds.
 */
import { describe, expect, it } from 'vitest'
import type { ParsedIssue, TicketState } from '@tuneloop/cp-store/jira-issue'
import { assignSeq } from '../core/blocks'
import { emptyUsage } from '../core/model'
import type { CanonicalAction, Event, Session, ToolCall } from '../core/model'
import type { BacklogPool, LlmClient, TicketCandidate } from '../core/processor'
import { emptyBacklog, poolFromIssues } from '../jira/backlog'
import { blockTaskTypes, enrichSession, readsAPrToReview, type EnrichContext, type Labels } from './enrich-session'
import { deterministicBlocks } from '../core/blocks'

const blank = { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }

function sessionOf(events: Event[], toolCalls: ToolCall[]): Session {
  const s: Session = {
    id: 'claude-code:s',
    sessionId: 's',
    source: 'claude-code',
    provider: 'anthropic',
    models: ['claude-haiku-4-5'],
    tokens: blank,
    events,
    toolCalls,
  }
  assignSeq(s)
  return s
}

// A session: one leading user turn, then one assistant message per shell command
// (each command is a tool_use whose result feeds parsePrRefs / block detection).
function buildSession(commands: Array<{ command: string; raw?: string }>): Session {
  const events: Event[] = [
    { kind: 'user', text: 'take a look at this', blocks: [], isSidechain: false, requestId: 'r0' },
  ]
  const toolCalls: ToolCall[] = []
  commands.forEach((c, i) => {
    const id = `t${i}`
    events.push({
      kind: 'assistant',
      blocks: [{ type: 'tool_use', id, name: 'Bash', input: { command: c.command } }],
      usage: emptyUsage(),
      isSidechain: false,
    })
    toolCalls.push({
      id,
      name: 'Bash',
      action: 'shell' as CanonicalAction,
      input: { command: c.command },
      target: { command: c.command },
      result: { ok: true, isError: false, raw: c.raw },
      isSidechain: false,
    })
  })
  return sessionOf(events, toolCalls)
}

// Interleave user turns with commands — a real user turn opens a new block. The
// n-th user turn is opened by request `r<n>`.
function buildMixedSession(steps: Array<{ user: string } | { command: string; raw?: string }>): Session {
  const events: Event[] = []
  const toolCalls: ToolCall[] = []
  let cmd = 0
  let turn = 0
  steps.forEach((step) => {
    if ('user' in step) {
      events.push({ kind: 'user', text: step.user, blocks: [], isSidechain: false, requestId: `r${turn++}` })
      return
    }
    const id = `t${cmd++}`
    events.push({
      kind: 'assistant',
      blocks: [{ type: 'tool_use', id, name: 'Bash', input: { command: step.command } }],
      usage: emptyUsage(),
      isSidechain: false,
    })
    toolCalls.push({
      id,
      name: 'Bash',
      action: 'shell' as CanonicalAction,
      input: { command: step.command },
      target: { command: step.command },
      result: { ok: true, isError: false, raw: step.raw },
      isSidechain: false,
    })
  })
  return sessionOf(events, toolCalls)
}

/** Each user turn's `task_type`, in order (`r0`, `r1`, …). */
const taskTypes = (...types: string[]): Map<string, Labels> =>
  new Map(types.map((t, i) => [`r${i}`, { task_type: t, complexity: 'routine' }]))

/** Every user turn of `session` labelled a review. */
const reviewing = (session: Session): Map<string, Labels> =>
  new Map(
    session.events
      .filter((e) => e.kind === 'user' && e.requestId)
      .map((e) => [(e as { requestId: string }).requestId, { task_type: 'coding:review' }]),
  )

const noopLog = { warn() {} }

function ctx(
  session: Session,
  llm: LlmClient | null,
  tickets: TicketCandidate[] = [],
  backlog: BacklogPool = emptyBacklog('no_resolver'),
  labels: Map<string, Labels> = new Map(),
): EnrichContext {
  return { session, repo: 'o/r', log: noopLog, llm, ticketCandidates: tickets, backlog, labels }
}

describe('enrich-session reviewed-PR linkage', () => {
  it('links a PR read inside a review block as reviewed', async () => {
    const session = buildSession([{ command: 'gh pr diff 21 --repo o/r' }])
    const res = await enrichSession.run(ctx(session, null, [], undefined, reviewing(session)))

    expect(res.sessionArtifacts).toContainEqual(
      expect.objectContaining({ artifactId: 'pr:o/r:21', role: 'reviewed', source: 'derived' }),
    )
    // The PR's base row; the store fills it from the GitHub poll's record.
    expect(res.artifacts).toContainEqual(expect.objectContaining({ id: 'pr:o/r:21', kind: 'pr', repo: 'o/r' }))
    // Block-level link so review cost attributes to the review block, not whole session.
    expect(res.blockArtifacts).toContainEqual(
      expect.objectContaining({ blockIdx: 0, artifactId: 'pr:o/r:21', role: 'reviewed' }),
    )
  })

  it('does NOT mark a self-created PR as reviewed, even when it later views it', async () => {
    const session = buildSession([
      { command: 'gh pr create --fill', raw: 'https://github.com/o/r/pull/21' },
      { command: 'gh pr view 21 --repo o/r' },
    ])
    const res = await enrichSession.run(ctx(session, null, [], undefined, reviewing(session)))

    const reviewed = res.sessionArtifacts.filter((s) => s.role === 'reviewed')
    expect(reviewed).toEqual([])
  })

  it('does NOT link a PR that was only read in a non-review block', async () => {
    // Same read, but routing labels the work `implement`, not `review`.
    const session = buildSession([{ command: 'gh pr diff 21 --repo o/r' }])
    const res = await enrichSession.run(ctx(session, null, [], undefined, taskTypes('coding:implement')))
    expect(res.sessionArtifacts.some((s) => s.role === 'reviewed')).toBe(false)
  })

  it('defers to Layer 1: a PR both read and explicitly reviewed gets no derived link', async () => {
    // The explicit `gh pr review` is owned by outcomes-git (Layer 1), so enrich must
    // NOT also derive-link the same PR — even though it was read in a review block.
    const session = buildSession([
      { command: 'gh pr diff 21 --repo o/r' },
      { command: 'gh pr review 21 --repo o/r --approve' },
    ])
    const res = await enrichSession.run(ctx(session, null, [], undefined, reviewing(session)))
    expect(res.sessionArtifacts.some((s) => s.role === 'reviewed')).toBe(false)
  })

  // --- forward-fill over review blocks (aligns Layer 2 with Layer 1) ---

  const reviewedBlocks = (res: Awaited<ReturnType<typeof enrichSession.run>>) =>
    new Map(res.blockArtifacts.filter((b) => b.role === 'reviewed').map((b) => [b.blockIdx, b.artifactId]))

  it('forward-fills: analysis blocks after a read attribute to the reviewed PR', async () => {
    const session = buildMixedSession([
      { user: 'review PR 21' },
      { command: 'gh pr diff 21 --repo o/r' }, // block 0: read 21
      { user: 'what about error handling' },
      { command: 'cat src/err.ts' }, // block 1: analysis, no read
      { user: 'and the tests' },
      { command: 'cat src/err.test.ts' }, // block 2: analysis, no read
    ])
    const res = await enrichSession.run(
      ctx(session, null, [], undefined, taskTypes('coding:review', 'coding:review', 'coding:review')),
    )
    expect(res.sessionArtifacts).toContainEqual(
      expect.objectContaining({ artifactId: 'pr:o/r:21', role: 'reviewed', source: 'derived' }),
    )
    const byBlock = reviewedBlocks(res)
    expect(byBlock.get(0)).toBe('pr:o/r:21')
    expect(byBlock.get(1)).toBe('pr:o/r:21') // analysis carries the review forward
    expect(byBlock.get(2)).toBe('pr:o/r:21')
  })

  it('forward-fill segments two PRs reviewed in sequence', async () => {
    const session = buildMixedSession([
      { user: 'review 21 and 30' },
      { command: 'gh pr diff 21 --repo o/r' }, // block 0: read 21
      { user: 'thoughts on 21' },
      { command: 'cat notes.md' }, // block 1: analysis → 21
      { user: 'now 30' },
      { command: 'gh pr diff 30 --repo o/r' }, // block 2: read 30
      { user: 'and 30 tests' },
      { command: 'cat t.md' }, // block 3: analysis → 30
    ])
    const res = await enrichSession.run(ctx(session, null, [], undefined, reviewing(session)))
    const byBlock = reviewedBlocks(res)
    expect(byBlock.get(0)).toBe('pr:o/r:21')
    expect(byBlock.get(1)).toBe('pr:o/r:21')
    expect(byBlock.get(2)).toBe('pr:o/r:30')
    expect(byBlock.get(3)).toBe('pr:o/r:30')
    for (const id of ['pr:o/r:21', 'pr:o/r:30']) {
      expect(res.sessionArtifacts).toContainEqual(expect.objectContaining({ artifactId: id, role: 'reviewed' }))
    }
  })

  it('two PRs read in one review block: earliest wins, the conflict loser is dropped entirely', async () => {
    const session = buildSession([{ command: 'gh pr diff 21 --repo o/r' }, { command: 'gh pr diff 30 --repo o/r' }]) // one block, both reads inside it
    const res = await enrichSession.run(ctx(session, null, [], undefined, reviewing(session)))
    // #21 (read first) wins block 0 and gets the link
    expect(res.sessionArtifacts).toContainEqual(expect.objectContaining({ artifactId: 'pr:o/r:21', role: 'reviewed' }))
    expect(res.blockArtifacts.filter((b) => b.role === 'reviewed')).toEqual([
      expect.objectContaining({ blockIdx: 0, artifactId: 'pr:o/r:21' }),
    ])
    // #30 lost the only block it was read in → no link at all: session or block
    expect(res.sessionArtifacts.some((s) => s.artifactId === 'pr:o/r:30')).toBe(false)
    expect(res.blockArtifacts.some((b) => b.artifactId === 'pr:o/r:30')).toBe(false)
  })

  it('a human-pasted PR link in a review block is attributed (tightened gate)', async () => {
    const session = buildMixedSession([
      { user: 'please review https://github.com/o/r/pull/42' },
      { command: 'cat src/foo.ts' }, // analysis in the same block
    ])
    const res = await enrichSession.run(ctx(session, null, [], undefined, reviewing(session)))
    expect(res.sessionArtifacts).toContainEqual(
      expect.objectContaining({ artifactId: 'pr:o/r:42', role: 'reviewed', source: 'derived' }),
    )
    expect(reviewedBlocks(res).get(0)).toBe('pr:o/r:42')
  })

  it('tightened gate: a link pasted in a NON-review block is not linked, even if the session has a review block', async () => {
    const session = buildMixedSession([
      { user: 'implement the change from https://github.com/o/r/pull/42' }, // block 0
      { command: 'cat src/foo.ts' },
      { user: 'now review PR 99' },
      { command: 'gh pr diff 99 --repo o/r' }, // block 1
    ])
    const res = await enrichSession.run(
      ctx(session, null, [], undefined, taskTypes('coding:implement', 'coding:review')),
    )
    // #42 was pasted in an 'implement' block → NOT linked (the old loose gate would have linked it)
    expect(res.sessionArtifacts.some((s) => s.artifactId === 'pr:o/r:42')).toBe(false)
    // #99 was read in the review block → linked
    expect(res.sessionArtifacts).toContainEqual(expect.objectContaining({ artifactId: 'pr:o/r:99', role: 'reviewed' }))
  })
})

// --- AL-118: LLM ticket cost attribution (ticket_runs) ------------------------

/**
 * An LLM stub that records the prompt it was handed and replies with fixed
 * ticket_runs. Capturing the prompt is how the prompt-shape assertions read the
 * rendered ticket list without exporting buildPrompt.
 */
function ticketLlm(runs: Array<{ from: number; to: number; ticket: number }>) {
  const seen: { system?: string; user?: string; schema?: unknown; calls: number } = { calls: 0 }
  const llm: LlmClient = {
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    async completeStructured(req) {
      seen.calls++
      seen.system = req.system
      seen.user = req.user
      seen.schema = req.schema
      return { data: { ticket_runs: runs }, usage: emptyUsage() }
    },
  }
  return { llm, seen }
}

const ticket = (over: Partial<TicketCandidate> & { key: string }): TicketCandidate => ({
  artifactId: `jira:${over.key}`,
  title: null,
  status: null,
  touches: ['sighted'],
  ...over,
})

const ticketBlocks = (res: Awaited<ReturnType<typeof enrichSession.run>>, id: string) =>
  res.blockArtifacts
    .filter((b) => b.artifactId === id)
    .map((b) => b.blockIdx)
    .sort((a, b) => a - b)

describe('enrich-session ticket attribution (AL-118)', () => {
  const threeBlocks = () =>
    buildMixedSession([
      { user: 'work AL-500' },
      { command: 'cat a.ts' },
      { user: 'now the tests' },
      { command: 'cat b.ts' },
      { user: 'and ship it' },
      { command: 'git commit -m "AL-500: done"' },
    ])

  it('turns ticket_runs into block artifacts (derived, contributed)', async () => {
    const tickets = [ticket({ key: 'AL-500', title: 'Real work', status: 'in_progress', touches: ['transitioned'] })]
    const { llm } = ticketLlm([{ from: 0, to: 1, ticket: 0 }])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, tickets))

    expect(ticketBlocks(res, 'jira:AL-500')).toEqual([0, 1])
    expect(res.blockArtifacts).toContainEqual(
      expect.objectContaining({
        blockIdx: 0,
        artifactId: 'jira:AL-500',
        role: 'contributed',
        source: 'derived',
        confidence: 0.5,
      }),
    )
    // No ARTIFACT row: outcomes-ticket owns those, it saw the Jira calls.
    expect(res.artifacts.some((a) => a.id === 'jira:AL-500')).toBe(false)
    // The session LINK is emitted, because this candidate arrived unlinked. A charged
    // artifact with no link would hold this session's money while its drawer showed no
    // connection to it — reachable now that the candidate list includes ancestors the
    // session never named.
    expect(res.sessionArtifacts).toContainEqual(
      expect.objectContaining({ artifactId: 'jira:AL-500', role: 'contributed', source: 'derived', confidence: 0.5 }),
    )
  })

  it("leaves an ALREADY-linked ticket's link alone, so a richer role is not overwritten", async () => {
    // outcomes-ticket links what it saw and sets `linked` on the candidate.
    // Re-emitting `contributed` here would demote that.
    const tickets = [
      ticket({ key: 'AL-500', title: 'Real work', status: 'in_progress', touches: ['transitioned'], linked: true }),
    ]
    const { llm } = ticketLlm([{ from: 0, to: 1, ticket: 0 }])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, tickets))

    expect(ticketBlocks(res, 'jira:AL-500')).toEqual([0, 1]) // still charged
    expect(res.sessionArtifacts.some((s) => s.artifactId === 'jira:AL-500')).toBe(false)
  })

  it('does not link a ticket it charged NOTHING — a link claims work happened', async () => {
    const tickets = [
      ticket({ key: 'AL-500', title: 'Feature A', touches: ['sighted'] }),
      ticket({ key: 'AL-106', title: 'The epic', touches: ['ancestor'] }),
    ]
    const { llm } = ticketLlm([{ from: 0, to: 2, ticket: 0 }])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, tickets))

    expect(ticketBlocks(res, 'jira:AL-106')).toEqual([])
    expect(res.sessionArtifacts.some((s) => s.artifactId === 'jira:AL-106')).toBe(false)
  })

  // The DONE WHEN: a session that works feature A and drive-by-transitions an
  // unrelated ticket charges that ticket zero blocks. Positional fill cannot
  // express this; the empty ticket_runs the model returns here can.
  it('the drive-by case: a ticket with no run is charged nothing', async () => {
    const tickets = [
      ticket({ key: 'AL-500', title: 'Feature A', status: 'in_progress', touches: ['sighted'] }),
      ticket({ key: 'PROJ-9', title: 'Last week, unrelated', status: 'done', touches: ['transitioned'] }),
    ]
    const { llm } = ticketLlm([{ from: 0, to: 2, ticket: 0 }])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, tickets))

    expect(ticketBlocks(res, 'jira:AL-500')).toEqual([0, 1, 2])
    expect(ticketBlocks(res, 'jira:PROJ-9')).toEqual([])
  })

  it('clamps runs to the block count and drops out-of-palette indexes', async () => {
    const tickets = [ticket({ key: 'AL-500', title: 'Real work', status: 'open' })]
    const { llm } = ticketLlm([
      { from: -4, to: 99, ticket: 0 }, // clamps to 0..2
      { from: 0, to: 2, ticket: 7 }, // no such ticket → dropped
    ])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    expect(ticketBlocks(res, 'jira:AL-500')).toEqual([0, 1, 2])
    expect(res.blockArtifacts.filter((b) => b.artifactId.startsWith('jira:')).length).toBe(3)
  })

  it('overlapping ticket runs: the first claim wins, one ticket row per block', async () => {
    const tickets = [ticket({ key: 'AL-500', title: 'First' }), ticket({ key: 'AL-501', title: 'Second' })]
    const { llm } = ticketLlm([
      { from: 0, to: 1, ticket: 0 },
      { from: 1, to: 2, ticket: 1 }, // block 1 already taken by AL-500
    ])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    expect(ticketBlocks(res, 'jira:AL-500')).toEqual([0, 1])
    expect(ticketBlocks(res, 'jira:AL-501')).toEqual([2])
  })

  it('prompt shape: tickets rendered with title/status/how, unavailable ones labelled', async () => {
    const tickets = [
      ticket({ key: 'AL-500', title: 'Ticket block boundaries', status: 'in_progress', touches: ['transitioned'] }),
      ticket({ key: 'AL-777', touches: ['sighted'] }), // 403 or no connector
    ]
    const { llm, seen } = ticketLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    const user = seen.user!

    expect(user).toContain('(index 0) AL-500 "Ticket block boundaries" [in_progress] — how: transitioned')
    expect(user).toContain('(index 1) AL-777 (details unavailable) — how: sighted')
    // The framing that stops a transition being read as ownership, and the
    // instruction covering the unavailable ticket.
    expect(user).toContain('A ticket transition is ADMINISTRATIVE')
    expect(user).toContain('attribute NOTHING in that case')
    expect(user).toContain('judge from the transcript alone')
    const schema = seen.schema as { required: string[]; properties: Record<string, unknown> }
    expect(schema.required).toContain('ticket_runs')
  })

  // AL-126. The list used to be flat, so a session holding a story AND its subtasks
  // gave the model no way to know the rows were related — and no way to see that
  // charging one block to both counts the work twice.
  it('prompt shape: a parent and child in the same session render as a tree, indices unchanged', async () => {
    const tickets = [
      ticket({ key: 'AL-108', title: 'Phase 2', status: 'in_progress', touches: ['referenced'], issuetype: 'Story' }),
      ticket({
        key: 'AL-117',
        title: 'Boundaries',
        status: 'done',
        touches: ['transitioned'],
        issuetype: 'Subtask',
        parentArtifactId: 'jira:AL-108',
      }),
      // Parent not in this list. The child must still appear, as a root — a dropped
      // candidate is a ticket charged nothing.
      ticket({
        key: 'AL-500',
        title: 'Under an epic',
        status: 'open',
        touches: ['created'],
        parentArtifactId: 'jira:AL-106',
      }),
    ]
    const { llm, seen } = ticketLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    const user = seen.user!

    expect(user).toContain('(indentation = parent → child')
    expect(user).toContain('- (index 0) AL-108 (Story) "Phase 2" [in_progress] — how: referenced')
    expect(user).toContain('- (index 1)   AL-117 (Subtask) "Boundaries" [done] — how: transitioned') // indented
    expect(user).toContain('- (index 2) AL-500 "Under an epic" [open] — how: created') // parent absent → root
    expect(user).toContain('Charge the MOST SPECIFIC ticket')
    // The child is rendered second because it is nested under index 0, not because
    // its index changed: `ticket: 1` must still mean AL-117 either way.
    expect(user.indexOf('AL-117')).toBeGreaterThan(user.indexOf('AL-108'))
  })

  it('prompt shape: an unsighted parent reads as context only, and its children are preferred', async () => {
    const tickets = [
      ticket({ key: 'AL-67', title: 'Improvement insights', touches: ['ancestor'], issuetype: 'Epic' }),
      ticket({
        key: 'AL-71',
        title: 'Environment reader',
        touches: ['sighted'],
        issuetype: 'Task',
        parentArtifactId: 'jira:AL-67',
      }),
    ]
    const { llm, seen } = ticketLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    const user = seen.user!

    expect(user).toContain('AL-67 (Epic) "Improvement insights" — how: context only (parent of a ticket below)')
    expect(user).toContain('Runs must not overlap')
    // The parent's own rules: prefer the child, no shortcut.
    expect(user).toContain('Prefer its children')
    expect(user).toContain('never as a shortcut for work a listed child clearly did')
  })

  // Two rows the prompt used to describe wrongly or not at all.
  it('prompt shape: "context only" claims no evidence, not that nothing happened', async () => {
    const tickets = [
      ticket({ key: 'AL-106', title: 'Jira artifacts', touches: ['ancestor'], issuetype: 'Epic' }),
      ticket({ key: 'AL-109', title: 'PR linking', touches: ['transitioned'], parentArtifactId: 'jira:AL-106' }),
    ]
    const { llm, seen } = ticketLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    const user = seen.user!

    // The marker records what the PARSERS found. Asserting the session never touched the
    // ticket asks the model to disbelieve the blocks in front of it, and an epic really
    // can be the thing a session worked on without any parser seeing its key.
    expect(user).toContain('has no deterministic evidence of being touched by this session')
    expect(user).not.toContain('was never touched by this session')
    expect(user).not.toContain('it is listed because a ticket below it')
  })

  it('prompt shape: status is governed by a rule, so abandoned work is chargeable', async () => {
    const tickets = [
      ticket({ key: 'AL-109', title: 'PR linking', status: 'wont_do', touches: ['transitioned'] }),
      ticket({ key: 'AL-107', title: 'Discovery', status: 'done', touches: ['sighted'] }),
    ]
    const { llm, seen } = ticketLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    const user = seen.user!

    // Status was printed on every row and referenced by nothing, and every wont_do ticket
    // in the corpus came out at $0. Work that was done and then dropped still cost money.
    expect(user).toContain('AL-109 "PR linking" [wont_do]')
    expect(user).toContain("is the ticket's state NOW")
    expect(user).toContain('Abandoned work still cost money')
    expect(user).toContain('charge a [wont_do] ticket for')
    // A ticket closed before the session ran is the case that needs caution — the rule
    // asks for plainer evidence there rather than excluding it.
    expect(user).toContain('already closed before this session began')
  })

  // A cycle is only reachable through bad data, but it reaches this renderer via a
  // plain SELECT, and an infinite walk would hang the worker rather than fail.
  it('prompt shape: a parent cycle still lists every ticket exactly once', async () => {
    const tickets = [
      ticket({ key: 'AL-1', title: 'A', parentArtifactId: 'jira:AL-2' }),
      ticket({ key: 'AL-2', title: 'B', parentArtifactId: 'jira:AL-1' }),
    ]
    const { llm, seen } = ticketLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, tickets))
    const user = seen.user!
    expect(user.match(/\(index 0\) /g)).toHaveLength(1)
    expect(user.match(/\(index 1\) /g)).toHaveLength(1)
  })
})

// --- the backlog-context pool (docs/plans/backlog-ticket-context.md) ----------------------

/**
 * An LLM stub for the pool path: records the prompt and replies with fixed
 * `backlog_runs` (and optional `ticket_runs`, for the two-list interaction).
 */
function backlogLlm(
  backlogRuns: Array<{ from: number; to: number; ticket: number }>,
  ticketRuns: Array<{ from: number; to: number; ticket: number }> = [],
) {
  const seen: { user?: string; schema?: unknown } = {}
  const llm: LlmClient = {
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    async completeStructured(req) {
      seen.user = req.user
      seen.schema = req.schema
      return { data: { ticket_runs: ticketRuns, backlog_runs: backlogRuns }, usage: emptyUsage() }
    },
  }
  return { llm, seen }
}

/**
 * A pool built the way `poolFromIssues` builds one, so the shapes cannot drift.
 * `elder: true` marks a row the climb pulled in (`withElders`) rather than an
 * assignment of the owner's — applied after the build, since the flag is that
 * function's, not this one's.
 */
function pool(
  issues: Array<{
    key: string
    title?: string
    status?: TicketState
    issuetype?: string
    parentKey?: string
    storyPoints?: number
    assignee?: string
    createdAt?: string
    resolvedAt?: string
    elder?: boolean
  }>,
  over: Partial<BacklogPool> = {},
): BacklogPool {
  const built = poolFromIssues(
    issues.map((i): ParsedIssue => ({
      key: i.key,
      state: i.status ?? 'in_progress',
      title: i.title ?? `${i.key} title`,
      updatedAt: '2026-07-01T00:00:00.000Z',
      ...(i.createdAt ? { createdAt: i.createdAt } : {}),
      ...(i.resolvedAt ? { resolvedAt: i.resolvedAt } : {}),
      details: {
        issue_key: i.key,
        issuetype: i.issuetype ?? 'Task',
        ...(i.parentKey ? { parent_key: i.parentKey } : {}),
        ...(i.storyPoints != null ? { story_points: i.storyPoints } : {}),
        ...(i.assignee ? { assignee_display_name: i.assignee } : {}),
      },
    })),
  )
  const elders = new Set(issues.filter((i) => i.elder).map((i) => i.key.toUpperCase()))
  return {
    ...built,
    tickets: built.tickets.map((t) => (elders.has(t.key) ? { ...t, elder: true } : t)),
    ...over,
  }
}

describe('enrich-session backlog-pool attribution', () => {
  const threeBlocks = () =>
    buildMixedSession([
      { user: 'fix the treemap' },
      { command: 'cat treemap.ts' },
      { user: 'now the tests' },
      { command: 'cat treemap.test.ts' },
      { user: 'and ship it' },
      { command: 'git commit -m "fix treemap"' },
    ])

  it('charges a pool ticket AND mints its artifact row — the row is what makes the charge real', async () => {
    // `block_artifacts` has no FK on artifact_id: a charge with no row inserts
    // happily and then vanishes from every cost view's join. Nobody else can mint
    // this row (outcomes-ticket only knows tickets the transcript named), so this
    // processor must.
    const { llm } = backlogLlm([{ from: 0, to: 1, ticket: 0 }])
    const res = await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([{ key: 'AL-900', title: 'Treemap sizing', status: 'in_progress', issuetype: 'Story' }]),
      ),
    )

    expect(ticketBlocks(res, 'jira:AL-900')).toEqual([0, 1])
    expect(res.blockArtifacts).toContainEqual(
      // Confidence BELOW the 0.5 an evidence-backed candidate earns: the same
      // judgement on strictly weaker input.
      expect.objectContaining({
        blockIdx: 0,
        artifactId: 'jira:AL-900',
        role: 'contributed',
        source: 'derived',
        confidence: 0.4,
      }),
    )
    expect(res.artifacts).toContainEqual(
      expect.objectContaining({
        id: 'jira:AL-900',
        kind: 'ticket',
        ident: 'AL-900',
        source: 'jira',
        title: 'Treemap sizing',
        status: 'in_progress',
      }),
    )
  })

  it('routes status through the Jira writer as well, so a reopen can move backwards', async () => {
    const { llm } = backlogLlm([{ from: 0, to: 0, ticket: 0 }])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, [], pool([{ key: 'AL-900', status: 'in_progress' }])))
    expect(res.ticketObservations.map((o) => o.key)).toEqual(['AL-900'])
    expect(res.ticketObservations[0]?.state).toBe('in_progress')
  })

  it('keeps the parent pointer even when no row for the parent is in reach', async () => {
    // Nesting moves no money (a rollup is a union over descendants), so the edge is
    // Jira's fact and is written. AL-106 is not in the pool here — the elder climb
    // could not reach it — so no row is minted from the pool; the observation carries
    // `parent_key`.
    const { llm } = backlogLlm([{ from: 0, to: 0, ticket: 0 }])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, [], pool([{ key: 'AL-900', parentKey: 'AL-106' }])))
    const ids = res.artifacts.map((a) => a.id)
    expect(ids).toEqual(['jira:AL-900'])
    expect(res.artifacts.find((a) => a.id === 'jira:AL-900')?.parentArtifactId).toBe('jira:AL-106')
    const obs = res.ticketObservations[0]
    expect(obs?.key).toBe('AL-900')
    expect(obs?.details.parent_key).toBe('AL-106')
  })

  it('mints a row for every rung above a charged ticket, so the pointer resolves', async () => {
    // `parent_artifact_id` has no FK: a pointer at a key with no row is not an error, it
    // is an edge every rollup silently drops. The pool already holds the ancestors
    // (`withElders` fetched them), so the rows are real Jira reads — and they are ROWS
    // only: no charge, no session link.
    const { llm } = backlogLlm([{ from: 0, to: 0, ticket: 2 }])
    const res = await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([
          { key: 'AL-106', issuetype: 'Epic' },
          { key: 'AL-900', issuetype: 'Story', parentKey: 'AL-106' },
          { key: 'AL-901', issuetype: 'Subtask', parentKey: 'AL-900' },
        ]),
      ),
    )
    const byId = new Map(res.artifacts.map((a) => [a.id, a]))
    expect([...byId.keys()]).toEqual(['jira:AL-901', 'jira:AL-900', 'jira:AL-106'])
    expect(byId.get('jira:AL-901')?.parentArtifactId).toBe('jira:AL-900')
    expect(byId.get('jira:AL-900')?.parentArtifactId).toBe('jira:AL-106')
    expect(byId.get('jira:AL-106')?.parentArtifactId).toBeUndefined()
    // The charge and the LINK stay on the leaf. An ancestor is an idle $0 ticket whose
    // subtree total is now right.
    expect(ticketBlocks(res, 'jira:AL-901')).toEqual([0])
    expect(res.blockArtifacts.filter((b) => b.artifactId.startsWith('jira:')).map((b) => b.artifactId)).toEqual([
      'jira:AL-901',
    ])
    expect(res.sessionArtifacts.map((s) => s.artifactId)).toEqual(['jira:AL-901'])
    // Every minted row also gets its live status through the Jira writer.
    expect(res.ticketObservations.map((o) => o.key)).toEqual(['AL-901', 'AL-900', 'AL-106'])
  })

  it('walks no further than the pool reaches, and never twice through a shared ancestor', async () => {
    const { llm } = backlogLlm([
      { from: 0, to: 0, ticket: 1 },
      { from: 1, to: 1, ticket: 2 },
    ])
    const res = await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([
          { key: 'AL-900', issuetype: 'Story', parentKey: 'AL-106' }, // AL-106 absent: not in the pool
          { key: 'AL-901', issuetype: 'Subtask', parentKey: 'AL-900' },
          { key: 'AL-902', issuetype: 'Subtask', parentKey: 'AL-900' },
        ]),
      ),
    )
    // Two charged siblings, ONE row for the story they share, and nothing above it.
    expect(res.artifacts.map((a) => a.id)).toEqual(['jira:AL-901', 'jira:AL-902', 'jira:AL-900'])
  })

  it('does not re-mint an ancestor that was itself charged', async () => {
    // Its own row is richer (it is the charge's own `backlogArtifact`), and two rows for
    // one id in one result would have the later, poorer one win the upsert's last word.
    const { llm } = backlogLlm([
      { from: 0, to: 0, ticket: 1 },
      { from: 1, to: 2, ticket: 0 },
    ])
    const res = await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([
          { key: 'AL-900', issuetype: 'Story' },
          { key: 'AL-901', issuetype: 'Subtask', parentKey: 'AL-900' },
        ]),
      ),
    )
    expect(res.artifacts.map((a) => a.id)).toEqual(['jira:AL-901', 'jira:AL-900'])
    expect(res.sessionArtifacts.map((s) => s.artifactId).sort()).toEqual(['jira:AL-900', 'jira:AL-901'])
  })

  it('an empty backlog_runs is the normal answer: nothing charged, no rows minted', async () => {
    // The whole point of the framing. A pool ticket that earned nothing must leave no
    // trace at all — a row with no cost would be a ticket the DB claims this session
    // worked on.
    const { llm } = backlogLlm([])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, [], pool([{ key: 'AL-900' }, { key: 'AL-901' }])))
    expect(res.blockArtifacts.some((b) => b.artifactId.startsWith('jira:'))).toBe(false)
    expect(res.artifacts.some((a) => a.id.startsWith('jira:'))).toBe(false)
    expect(res.ticketObservations).toEqual([])
  })

  it('mints no row for a run whose every block was already taken', async () => {
    // The charge is what justifies the row. A run that loses every block to an
    // evidence-backed ticket charges nothing, so it must not leave a ticket row.
    const candidates = [ticket({ key: 'AL-500', title: 'Evidence', touches: ['transitioned'] })]
    const { llm } = backlogLlm(
      [{ from: 0, to: 0, ticket: 0 }], // block 0, already claimed below
      [{ from: 0, to: 0, ticket: 0 }],
    )
    const res = await enrichSession.run(ctx(threeBlocks(), llm, candidates, pool([{ key: 'AL-900' }])))
    expect(ticketBlocks(res, 'jira:AL-500')).toEqual([0])
    expect(ticketBlocks(res, 'jira:AL-900')).toEqual([])
    expect(res.artifacts.some((a) => a.id === 'jira:AL-900')).toBe(false)
    expect(res.ticketObservations).toEqual([])
  })

  it('evidence outbids possibility for the same block', async () => {
    // A pool ticket must never take a block an evidence-backed candidate already
    // holds, or one block's cost is charged to two tickets.
    const candidates = [ticket({ key: 'AL-500', title: 'Evidence', touches: ['transitioned'] })]
    const { llm } = backlogLlm([{ from: 0, to: 2, ticket: 0 }], [{ from: 0, to: 1, ticket: 0 }])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, candidates, pool([{ key: 'AL-900' }])))
    expect(ticketBlocks(res, 'jira:AL-500')).toEqual([0, 1])
    expect(ticketBlocks(res, 'jira:AL-900')).toEqual([2])
  })

  it('drops a pool ticket that is already an evidence-backed candidate', async () => {
    // One ticket must never appear in both lists: the model would be asked the same
    // question twice under two indexes and could charge it twice.
    const candidates = [ticket({ key: 'AL-500', title: 'Both lists', touches: ['sighted'] })]
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, candidates, pool([{ key: 'AL-500' }, { key: 'AL-900' }])))
    const user = seen.user!
    const backlogSection = user.slice(user.indexOf("The session owner's OTHER open"))
    expect(backlogSection).toContain('AL-900')
    expect(backlogSection).not.toContain('AL-500')
  })

  it('clamps runs and drops out-of-pool indexes', async () => {
    const { llm } = backlogLlm([
      { from: -3, to: 99, ticket: 0 }, // clamps to 0..2
      { from: 0, to: 2, ticket: 9 }, // no such pool ticket
    ])
    const res = await enrichSession.run(ctx(threeBlocks(), llm, [], pool([{ key: 'AL-900' }])))
    expect(ticketBlocks(res, 'jira:AL-900')).toEqual([0, 1, 2])
    expect(res.blockArtifacts.filter((b) => b.artifactId.startsWith('jira:')).length).toBe(3)
  })

  it('carries story points, assignee, created and resolved dates onto the minted row', async () => {
    const { llm } = backlogLlm([{ from: 0, to: 0, ticket: 0 }])
    const res = await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([
          {
            key: 'AL-900',
            status: 'done',
            storyPoints: 5,
            assignee: 'Dev Eloper',
            createdAt: '2026-06-01T00:00:00.000Z',
            resolvedAt: '2026-07-02T00:00:00.000Z',
          },
        ]),
      ),
    )
    expect(res.artifacts).toContainEqual(
      expect.objectContaining({
        id: 'jira:AL-900',
        complexity: 5,
        complexityBasis: 'story_points',
        owner: 'Dev Eloper',
        createdAt: '2026-06-01T00:00:00.000Z',
        // A pool ticket CAN be closed: the window admits anything resolved within a
        // week after the session started — the "implemented Friday, closed Monday" case.
        completedAt: '2026-07-02T00:00:00.000Z',
        status: 'done',
      }),
    )
  })

  it('prompt shape: the pool is framed as assignments, not evidence', async () => {
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([{ key: 'AL-900', title: 'Treemap sizing', status: 'open', issuetype: 'Story' }]),
      ),
    )
    const user = seen.user!
    expect(user).toContain("The session owner's OTHER open Jira tickets")
    expect(user).toContain('These are ASSIGNMENTS, not evidence')
    expect(user).toContain('(index 0) AL-900 (Story) "Treemap sizing" [open]')
    // What must survive is the demand for evidence, not the hint that nothing is expected.
    expect(user).toContain('An empty backlog_runs is a VALID answer')
    expect(user).toContain('attribute only what the evidence')
    expect(user).not.toContain('most common answer')
    expect(user).toContain('Do NOT match on a shared component')
    const schema = seen.schema as { required: string[]; properties: Record<string, unknown> }
    expect(schema.required).toContain('backlog_runs')
  })

  it('prompt shape: says which field cites which list only when both lists exist', async () => {
    // Two lists each numbered from 0 is exactly what a model conflates; a warning
    // about a list that is not there is just noise.
    const both = backlogLlm([])
    await enrichSession.run(
      ctx(threeBlocks(), both.llm, [ticket({ key: 'AL-500', title: 'Evidence' })], pool([{ key: 'AL-900' }])),
    )
    expect(both.seen.user).toContain('Indexed SEPARATELY from the list above')

    const alone = backlogLlm([])
    await enrichSession.run(ctx(threeBlocks(), alone.llm, [], pool([{ key: 'AL-900' }])))
    expect(alone.seen.user).not.toContain('Indexed SEPARATELY')
    expect(alone.seen.user).toContain('Cite these in backlog_runs')
  })

  it('prompt shape: states the candidate tiebreak, and only when a candidate list exists', async () => {
    const both = backlogLlm([])
    await enrichSession.run(
      ctx(threeBlocks(), both.llm, [ticket({ key: 'AL-500', title: 'Evidence' })], pool([{ key: 'AL-900' }])),
    )
    const user = both.seen.user!
    expect(user).toContain("The list above is this session's PRIMARY evidence")
    expect(user).toContain('Blocks you assign in ticket_runs are already')
    expect(user).toContain('only for the blocks that remain')
    expect(user).toContain('ticket_runs wins')
    // Not a prohibition: the model is never told to withhold a run.
    expect(user).not.toContain('must not overlap the')

    const alone = backlogLlm([])
    await enrichSession.run(ctx(threeBlocks(), alone.llm, [], pool([{ key: 'AL-900' }])))
    expect(alone.seen.user).not.toContain('already accounted for')
    // With no candidates the pool is not the SECOND-choice list, it is the only one.
    expect(alone.seen.user).toContain('this list is the only Jira context')
    expect(alone.seen.user).toContain('That does not lower the bar above')
    expect(alone.seen.user).not.toContain('PRIMARY evidence')
  })

  it('prompt shape: nests a parent and child that are both in the pool', async () => {
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([
          { key: 'AL-900', title: 'Story', issuetype: 'Story' },
          { key: 'AL-901', title: 'Child', issuetype: 'Subtask', parentKey: 'AL-900' },
        ]),
      ),
    )
    const user = seen.user!
    expect(user).toContain('(index 0) AL-900 (Story) "Story"')
    expect(user).toContain('(index 1)   AL-901 (Subtask) "Child"')
    expect(user).toContain('indentation = parent → child')
  })

  it("prompt shape: marks an elder as not the owner's, and explains the marker once", async () => {
    // A lead owns the epic and three engineers do the work. Without the marker the
    // model reads the epic as an assignment.
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([
          { key: 'AL-106', title: 'Epic', issuetype: 'Epic', elder: true },
          { key: 'AL-900', title: 'Mine', issuetype: 'Subtask', parentKey: 'AL-106' },
        ]),
      ),
    )
    const user = seen.user!
    expect(user).toContain('(index 0) AL-106 (Epic) (parent) "Epic"')
    expect(user).toContain('(index 1)   AL-900 (Subtask) "Mine"')
    expect(user).toContain('a ticket marked "(parent)" is NOT assigned to the owner')

    // Absent when there is no elder to explain.
    const flat = backlogLlm([])
    await enrichSession.run(ctx(threeBlocks(), flat.llm, [], pool([{ key: 'AL-900' }])))
    expect(flat.seen.user).not.toContain('(parent)')
  })

  it('prompt shape: carries the leaf preference wherever a hierarchy is shown', async () => {
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [],
        pool([
          { key: 'AL-900', issuetype: 'Story' },
          { key: 'AL-901', issuetype: 'Subtask', parentKey: 'AL-900' },
        ]),
      ),
    )
    expect(seen.user).toContain('Charge the MOST SPECIFIC ticket')
    expect(seen.user).toContain('never as a shortcut for work a listed child clearly did')

    // A flat list has no parent to prefer a child over.
    const flat = backlogLlm([])
    await enrichSession.run(ctx(threeBlocks(), flat.llm, [], pool([{ key: 'AL-900' }, { key: 'AL-901' }])))
    expect(flat.seen.user).not.toContain('Charge the MOST SPECIFIC ticket')
  })

  it('prompt shape: one tree per section, and the branch that crosses over says where', async () => {
    // AL-106 is in BOTH answers and printed exactly once, in the candidate list, which
    // wins. The pool root that continues up there names it.
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [ticket({ key: 'AL-106', title: 'Epic', issuetype: 'Epic' })],
        pool([
          { key: 'AL-106', title: 'Epic', issuetype: 'Epic', elder: true },
          { key: 'AL-900', title: 'Mine', issuetype: 'Subtask', parentKey: 'AL-106' },
        ]),
      ),
    )
    const user = seen.user!
    expect(user).toContain('(index 0) AL-106 (Epic) "Epic" — how:')
    expect(user).toContain('(index 0) AL-900 (Subtask) "Mine" [in_progress] — part of AL-106, listed above')
    expect(user.match(/AL-106 \(Epic\)/g)).toHaveLength(1)
  })

  it('prompt shape: no cross-reference to a ticket that is in neither list', async () => {
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [ticket({ key: 'AL-500', title: 'Evidence' })],
        pool([{ key: 'AL-900', title: 'Mine', parentKey: 'AL-1' }]),
      ),
    )
    expect(seen.user).toContain('(index 0) AL-900 (Task) "Mine" [in_progress]')
    expect(seen.user).not.toContain('listed above')
  })

  it('prompt shape: the cross-reference lands on ONE line, the topmost of the branch', async () => {
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(
      ctx(
        threeBlocks(),
        llm,
        [ticket({ key: 'AL-106', title: 'Epic', issuetype: 'Epic' })],
        pool([
          { key: 'AL-900', title: 'Story', issuetype: 'Story', parentKey: 'AL-106' },
          { key: 'AL-901', title: 'Child', issuetype: 'Subtask', parentKey: 'AL-900' },
        ]),
      ),
    )
    const user = seen.user!
    expect(user.match(/listed above/g)).toHaveLength(1)
    expect(user).toContain('(index 0) AL-900 (Story) "Story" [in_progress] — part of AL-106, listed above')
    expect(user).toContain('(index 1)   AL-901 (Subtask) "Child" [in_progress]')
  })

  it('prompt shape: says when the cap truncated, so the model does not force a match', async () => {
    const { llm, seen } = backlogLlm([])
    await enrichSession.run(ctx(threeBlocks(), llm, [], pool([{ key: 'AL-900' }], { truncated: true })))
    expect(seen.user).toContain('the owner has more')
  })
})

// --- ours ----------------------------------------------------------------------

describe('enrich-session: what the port adds', () => {
  it('asks the model nothing when there is no ticket to offer, or no model', async () => {
    const session = buildMixedSession([{ user: 'work AL-500' }, { command: 'cat a.ts' }])
    const none = ticketLlm([{ from: 0, to: 0, ticket: 0 }])
    const res = await enrichSession.run(ctx(session, none.llm, [], emptyBacklog('empty')))
    expect(none.seen.calls).toBe(0)
    expect(res.asked).toBe(false)

    // A candidate, but no analysis model: nothing charged, and nothing thrown.
    const noModel = await enrichSession.run(ctx(session, null, [ticket({ key: 'AL-500' })]))
    expect(noModel.asked).toBe(false)
    expect(noModel.blockArtifacts).toEqual([])
  })

  it('the prompt asks for ticket runs only, and its schema has nothing else', async () => {
    const { llm, seen } = ticketLlm([])
    await enrichSession.run(
      ctx(buildMixedSession([{ user: 'work AL-500' }, { command: 'cat a.ts' }]), llm, [ticket({ key: 'AL-500' })]),
    )
    const schema = seen.schema as { required: string[]; properties: Record<string, unknown> }
    expect(schema.required).toEqual(['ticket_runs'])
    expect(Object.keys(schema.properties)).toEqual(['ticket_runs'])
    expect(seen.system).toContain('attribute its work to Jira tickets')
    expect(seen.user).not.toContain('use_case')
    expect(seen.user).not.toContain('Steering signal')
    expect(seen.user).toContain('This session\'s repo is "o/r"')
  })

  it("a block opened by a commit takes its turn's label; a turn nobody labelled has none", () => {
    // Block 0 is the turn up to its commit; block 1 is the same turn's work after it.
    // Block 2 is a second turn with no label.
    const session = buildMixedSession([
      { user: 'review PR 21' },
      { command: 'git commit -m "notes"' },
      { command: 'gh pr diff 21 --repo o/r' },
      { user: 'thanks, now something else' },
      { command: 'cat x.ts' },
    ])
    const blocks = deterministicBlocks(session)
    expect(blocks.map((b) => b.boundaryKind)).toEqual(['commit', 'user_turn', 'session_end'])
    expect(
      blockTaskTypes(
        session,
        blocks,
        new Map([
          ['r0', { task_type: 'coding:review' }],
          ['r1', null],
        ]),
      ),
    ).toEqual(['coding:review', 'coding:review', null])
  })

  it('a message that opened no turn (typed mid-turn) is the work of the turn it continued', () => {
    // r1 is not among the turns `router labels` printed: the gateway read it as a
    // continuation of r0's turn, so its block is r0's task.
    const session = buildMixedSession([
      { user: 'review PR 21' },
      { command: 'gh pr diff 21 --repo o/r' },
      { user: 'also look at the tests' },
      { command: 'cat x.test.ts' },
    ])
    const blocks = deterministicBlocks(session)
    expect(blockTaskTypes(session, blocks, new Map([['r0', { task_type: 'coding:review' }]]))).toEqual([
      'coding:review',
      'coding:review',
    ])
  })

  it('a review read after a commit, in the same turn, is still a review', async () => {
    const session = buildMixedSession([
      { user: 'review PR 21' },
      { command: 'git commit -m "notes"' },
      { command: 'gh pr diff 21 --repo o/r' },
    ])
    const res = await enrichSession.run(ctx(session, null, [], undefined, taskTypes('coding:review')))
    expect(res.blockArtifacts.filter((b) => b.role === 'reviewed').map((b) => b.blockIdx)).toEqual([0, 1])
  })

  it('no labels, no review links: an organization without a classifier gets none', async () => {
    const session = buildSession([{ command: 'gh pr diff 21 --repo o/r' }])
    const res = await enrichSession.run(ctx(session, null))
    expect(res.sessionArtifacts).toEqual([])
    expect(res.blockArtifacts).toEqual([])
  })

  it('an organization that renamed coding:review gets no review links', async () => {
    const session = buildSession([{ command: 'gh pr diff 21 --repo o/r' }])
    const res = await enrichSession.run(ctx(session, null, [], undefined, taskTypes('code-review')))
    expect(res.sessionArtifacts).toEqual([])
  })

  it('labels are worth asking for only where a PR the session neither opened nor reviewed is read', () => {
    expect(readsAPrToReview(buildSession([{ command: 'gh pr diff 21 --repo o/r' }]))).toBe(true)
    expect(readsAPrToReview(buildSession([{ command: 'cat a.ts' }, { command: 'git commit -m "AL-5: x"' }]))).toBe(
      false,
    )
    // Its own PR, read back.
    expect(
      readsAPrToReview(
        buildSession([
          { command: 'gh pr create --fill', raw: 'https://github.com/o/r/pull/21' },
          { command: 'gh pr view 21 --repo o/r' },
        ]),
      ),
    ).toBe(false)
    // Reviewed explicitly: Layer 1's, never a derived link.
    expect(
      readsAPrToReview(
        buildSession([{ command: 'gh pr diff 21 --repo o/r' }, { command: 'gh pr review 21 --repo o/r --approve' }]),
      ),
    ).toBe(false)
  })
})
