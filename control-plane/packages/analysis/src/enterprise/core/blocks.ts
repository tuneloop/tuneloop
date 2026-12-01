/**
 * Enterprise's block partition (`packages/core/src/core/blocks.ts`), ported
 * whole but for `NORMALIZE_VERSION`, which versioned
 * enterprise's ingest, where `seq` was written into the blob. Ours assigns
 * `seq` when a document is read (`session.ts`), and `ANALYSIS_VERSION`
 * versions everything here.
 *
 * Enterprise's comment, as it stands there:
 *
 * Block-level attribution (handling_long_sessions). A long session is no longer
 * one unit of work — it ships several PRs, advances several features, moves
 * through several use-cases. We split each session's MAIN thread into a
 * deterministic partition of contiguous **blocks** so cost attributes at block
 * grain instead of being charged whole-session to every artifact it touched.
 *
 * Everything here is a pure function of the normalized `Session`, so it is
 * vendor-neutral (a new harness works once its adapter produces canonical
 * actions + sidechain links — see ARCHITECTURE.md). The partition is owned by the
 * `segment-blocks` processor, but `deterministicBlocks` is shared: outcomes-git
 * (block→PR) and enrich-session (block→use_case/feature) recompute it to know
 * which block their links/labels attach to, so all agree on `idx` without
 * cross-processor store reads.
 */
import type { Event, Session, ToolCall } from './model'
import { isRealUserEvent, stripReminders } from './turns'
// The one deliberate core → processors import. Jira boundary detection needs the
// issue-key gate (`create_issue` is also a GitHub MCP tool), which is real
// machinery, not a regex — so it stays in `jira-ticket.ts` beside the matchers it
// shares with `parseTicketRefs` rather than being copied here. The PR matchers
// below are cheap enough to mirror inline; this one is not. No cycle:
// `jira-ticket` pulls only types from core plus `stripInertRegions`.
import { ticketBoundaryKind } from '../processors/jira-ticket'

/** A tool action that closes a block (cost-attribution boundary). */
export type BoundaryKind = 'commit' | 'pr_create' | 'pr_merge' | 'pr_review' | 'ticket_create' | 'ticket_transition'

export interface Block {
  idx: number
  /** Inclusive main-thread seq of the block's first event. */
  startSeq: number
  /** Inclusive main-thread seq of the block's last event. */
  endSeq: number
  /** What closed the block. */
  boundaryKind: BoundaryKind | 'user_turn' | 'session_end'
  tsStart?: string
  tsEnd?: string
}

/** Block index per usage_facts.idx and per tool_calls.idx (a total partition). */
export interface BlockMembership {
  /** usage[k] = block idx for the k-th assistant message (== usage_facts.idx). */
  usage: number[]
  /** tool[i] = block idx for session.toolCalls[i] (== tool_calls.idx). */
  tool: number[]
}

/**
 * Assign a dense ordinal `seq` to every MAIN-THREAD event, in order. Sidechain
 * events get none (they're clumped per-file by merge and roll up to the block
 * that spawned them). Run once, post-merge, before ingest — `seq` then rides the
 * session blob and is the coordinate the partition is defined in.
 */
export function assignSeq(session: Session): void {
  let seq = 0
  for (const ev of session.events) {
    if (ev.isSidechain) {
      ev.seq = undefined
      continue
    }
    ev.seq = seq++
  }
}

/**
 * Same-message dominance rank (design §3a): when one assistant message fires
 * several boundaries, the strongest wins —
 * `pr_merge`/`pr_create` > `ticket_transition`/`ticket_create` > `pr_review` >
 * `commit`. Producing a PR is the biggest unit of work in a message; a ticket
 * create/transition marks a phase change and outranks the review/commit
 * mechanics that led to it.
 */
export const BOUNDARY_RANK: Record<BoundaryKind, number> = {
  pr_merge: 4,
  pr_create: 4,
  ticket_transition: 3,
  ticket_create: 3,
  pr_review: 2,
  commit: 1,
}

/** Highest rank — no later call in the same message can beat it, so scanning stops. */
const MAX_BOUNDARY_RANK = 4

/** Classify a tool call as a block-closing boundary (shared with outcomes-git). */
export function boundaryKind(tc: ToolCall): BoundaryKind | null {
  if (tc.action === 'shell' && typeof tc.target.command === 'string') {
    const cmd = tc.target.command
    if (/\bgh\s+pr\s+merge\b/.test(cmd)) return 'pr_merge'
    if (/\bgh\s+pr\s+create\b/.test(cmd)) return 'pr_create'
    // A ticket create/transition outranks the commit in the same command, so it
    // is tested first (`acli jira workitem transition ... && git commit`).
    const ticket = ticketBoundaryKind(tc)
    if (ticket) return ticket
    // Posting a review closes a block too: the reading/analysis leading up to it is
    // its own unit of work, so it doesn't bleed into the next (produce-a-PR) stretch.
    if (/\bgh\s+pr\s+review\b/.test(cmd)) return 'pr_review'
    if (/\bgit\b[^\n]*\bcommit\b/.test(cmd)) return 'commit'
    return null
  }
  if (tc.action === 'mcp_call') {
    if (/pull_request/i.test(tc.name)) {
      // Review FIRST — `create_pull_request_review` contains "create" but is a POSTED
      // review, not a PR creation (mirrors parsePrRefs' ordering). A review READ
      // (get/list ...review) closes nothing.
      if (/review/i.test(tc.name)) return /(?:create|submit|add)/i.test(tc.name) ? 'pr_review' : null
      if (/merge/i.test(tc.name)) return 'pr_merge'
      if (/create/i.test(tc.name)) return 'pr_create'
      return null
    }
    return ticketBoundaryKind(tc)
  }
  return null
}

/**
 * The deterministic block partition. A new block starts at session start, at each
 * real human user turn, and immediately after each commit / PR-create / PR-merge
 * tool call. Blocks are contiguous, non-overlapping, and exhaustive over the
 * main-thread seq range. Requires `assignSeq` to have run.
 */
export function deterministicBlocks(session: Session): Block[] {
  const main = session.events.filter((e): e is Event => !e.isSidechain && e.seq != null)
  main.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)) // defensive; already in order
  const m = main.length
  if (m === 0) return []

  const idToTools = new Map<string, ToolCall[]>()
  for (const tc of session.toolCalls) {
    for (const id of [tc.id, tc.parentId].filter((x): x is string => !!x)) {
      const arr = idToTools.get(id) ?? []
      arr.push(tc)
      idToTools.set(id, arr)
    }
  }

  // Per main event: does it START a block (real user turn), and does a boundary
  // tool call CLOSE it (cut after)?
  const userStart: boolean[] = new Array(m).fill(false)
  const closeKind: (BoundaryKind | null)[] = new Array(m).fill(null)
  for (let i = 0; i < m; i++) {
    const ev = main[i]!
    if (ev.kind === 'user' && isRealUserEvent(ev)) userStart[i] = true
    else if (ev.kind === 'assistant') {
      // Strongest boundary in the message wins (BOUNDARY_RANK); ties keep the
      // first, so a message closing on two commits reports the earlier one.
      let bk: BoundaryKind | null = null
      let rank = 0
      for (const b of ev.blocks) {
        if (b.type !== 'tool_use') continue
        for (const tc of idToTools.get(b.id) ?? []) {
          const k = boundaryKind(tc)
          if (k && BOUNDARY_RANK[k] > rank) {
            bk = k
            rank = BOUNDARY_RANK[k]
          }
        }
        if (rank === MAX_BOUNDARY_RANK) break // nothing can outrank a PR create/merge
      }
      closeKind[i] = bk
    }
  }

  // Block start positions (indices into `main`).
  const starts = new Set<number>([0])
  for (let i = 0; i < m; i++) {
    if (userStart[i]) starts.add(i)
    if (closeKind[i] && i + 1 < m) starts.add(i + 1)
  }
  const sorted = [...starts].sort((a, b) => a - b)

  const blocks: Block[] = []
  for (let s = 0; s < sorted.length; s++) {
    const startPos = sorted[s]!
    const endPos = (s + 1 < sorted.length ? sorted[s + 1]! : m) - 1
    const startEv = main[startPos]!
    const endEv = main[endPos]!
    const boundary: Block['boundaryKind'] = closeKind[endPos] ?? (endPos === m - 1 ? 'session_end' : 'user_turn')
    blocks.push({
      idx: blocks.length,
      startSeq: startEv.seq!,
      endSeq: endEv.seq!,
      boundaryKind: boundary,
      tsStart: startEv.ts,
      tsEnd: endEv.ts,
    })
  }
  return blocks
}

/**
 * Attribute every block to the PR it fed into: each block belongs to the nearest
 * PR-closing block at or after it (a backward fill over `closingBlockToArtifact`,
 * which maps a PR-closing block idx → its PR artifact id). Blocks after the last
 * PR belong to none. This gives cost-per-PR the FULL cost of producing a PR
 * (all the commit-bounded blocks that led up to its create/merge), not just the
 * one block the `gh pr create` sat in.
 */
export function attributeBlocksToPrs(
  blocks: Block[],
  closingBlockToArtifact: Map<number, string>,
): Array<{ blockIdx: number; artifactId: string }> {
  const out: Array<{ blockIdx: number; artifactId: string }> = []
  let nextPr: string | undefined
  for (let i = blocks.length - 1; i >= 0; i--) {
    const closing = closingBlockToArtifact.get(i)
    if (closing) nextPr = closing
    if (nextPr) out.push({ blockIdx: i, artifactId: nextPr })
  }
  return out
}

/**
 * Map every usage_facts / tool_calls row to its block. Main-thread rows map by
 * seq; sidechain rows roll up to the block that holds their spawning `Task` call
 * (`agentId → SubagentMeta.toolUseId → seq`); orphan sidechain rows (workflow
 * subagents with no spawning call) fall back to the nearest block by timestamp,
 * so the partition stays exhaustive (the master Σ-invariant depends on it).
 */
export function blockMembership(session: Session, blocks: Block[]): BlockMembership {
  const usage: number[] = []
  const tool: number[] = []
  if (blocks.length === 0) return { usage, tool }

  const maxSeq = blocks[blocks.length - 1]!.endSeq
  const seqToBlock = new Array<number>(maxSeq + 1).fill(0)
  for (const b of blocks) for (let s = b.startSeq; s <= b.endSeq; s++) seqToBlock[s] = b.idx

  // tool_use id -> its containing main-thread seq / sidechain agentId
  const idToSeq = new Map<string, number>()
  const idToAgent = new Map<string, string>()
  for (const ev of session.events) {
    if (ev.kind !== 'assistant') continue
    for (const b of ev.blocks) {
      if (b.type !== 'tool_use') continue
      if (!ev.isSidechain && ev.seq != null) idToSeq.set(b.id, ev.seq)
      else if (ev.agentId) idToAgent.set(b.id, ev.agentId)
    }
  }

  // agentId -> block, via the spawning Task tool_use's seq
  const agentToBlock = new Map<string, number>()
  for (const sa of session.subagents ?? []) {
    if (!sa.toolUseId) continue
    const seq = idToSeq.get(sa.toolUseId)
    if (seq != null) agentToBlock.set(sa.agentId, seqToBlock[seq]!)
  }

  const nearestByTs = (ts?: string): number => {
    if (!ts) return 0
    let best = 0
    let bestTs = ''
    for (const b of blocks) {
      if (b.tsStart != null && b.tsStart <= ts && b.tsStart >= bestTs) {
        best = b.idx
        bestTs = b.tsStart
      }
    }
    return best
  }

  for (const ev of session.events) {
    if (ev.kind !== 'assistant') continue
    if (!ev.isSidechain && ev.seq != null) usage.push(seqToBlock[ev.seq]!)
    else usage.push((ev.agentId ? agentToBlock.get(ev.agentId) : undefined) ?? nearestByTs(ev.ts))
  }

  for (const tc of session.toolCalls) {
    const seq = idToSeq.get(tc.id) ?? (tc.parentId ? idToSeq.get(tc.parentId) : undefined)
    if (seq != null) tool.push(seqToBlock[seq]!)
    else {
      const agent = idToAgent.get(tc.id) ?? (tc.parentId ? idToAgent.get(tc.parentId) : undefined)
      tool.push((agent ? agentToBlock.get(agent) : undefined) ?? nearestByTs(tc.ts))
    }
  }

  return { usage, tool }
}

/**
 * How each boundary reads in the segmentation prompt. Keyed by BoundaryKind, so
 * a new kind is a type error here rather than a silently untagged block — the
 * model's only view of why a block ended.
 */
const BOUNDARY_TAGS: Record<BoundaryKind, string> = {
  pr_create: ' · opened a PR',
  pr_merge: ' · merged a PR',
  pr_review: ' · reviewed a PR',
  ticket_create: ' · created a ticket',
  ticket_transition: ' · moved a ticket',
  commit: ' · git commit',
}

/**
 * A complete numbered digest of the blocks for the segmentation prompt — every
 * block on one line: its opening user turn (truncated) + a compact action
 * summary. NOT truncated by block count: the idx labels must map 1:1 to the
 * model's runs, so this is the one place the digest can't elide the middle.
 */
export function blockSpine(session: Session, blocks: Block[]): string {
  if (blocks.length === 0) return '(no blocks)'
  const { tool } = blockMembership(session, blocks)
  const toolsByBlock = new Map<number, ToolCall[]>()
  session.toolCalls.forEach((tc, i) => {
    const b = tool[i]
    if (b == null) return
    const arr = toolsByBlock.get(b) ?? []
    arr.push(tc)
    toolsByBlock.set(b, arr)
  })
  const bySeq = new Map<number, Event>()
  for (const ev of session.events) if (!ev.isSidechain && ev.seq != null) bySeq.set(ev.seq, ev)

  const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)
  const lines: string[] = []
  for (const b of blocks) {
    let opener = ''
    for (let s = b.startSeq; s <= b.endSeq; s++) {
      const ev = bySeq.get(s)
      if (ev && ev.kind === 'user' && isRealUserEvent(ev)) {
        opener = stripReminders(ev.text).replace(/\s+/g, ' ')
        break
      }
    }
    const tcs = toolsByBlock.get(b.idx) ?? []
    const writes = tcs.filter((t) => t.action === 'file_write').length
    const shells = tcs.filter((t) => t.action === 'shell').length
    const acts = [writes ? `${writes} file write${writes > 1 ? 's' : ''}` : '', shells ? `${shells} shell` : '']
      .filter(Boolean)
      .join(', ')
    const tag = BOUNDARY_TAGS[b.boundaryKind as BoundaryKind] ?? ''
    const head = opener ? `user: "${clip(opener, 200)}"` : '(continued work — no new prompt)'
    lines.push(`[${b.idx}] ${head}${acts ? ` · ${acts}` : ''}${tag}`)
  }
  return lines.join('\n')
}
