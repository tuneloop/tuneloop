/**
 * One session's analysis, before any of it is written (docs/internal/artifacts.md §3):
 * its usage rows and the block each falls in, each call's block, the PRs its
 * tool calls created, merged or reviewed, and the ticket keys its own commits
 * and PR titles name.
 *
 * The blocks and links are enterprise's, computed by the ported code under
 * `enterprise/`. What is ours is the usage side, since our model calls are the
 * gateway's requests rather than a transcript's replies:
 *
 * - **A captured session's rows are its requests,** so they sum to
 *   `sessions.cost_usd`, as enterprise's `usage_facts` summed to its session
 *   cost. A request goes to the block of the reply it got (`requestId`). One the
 *   document doesn't place (a side call, a retry the client dropped, one never
 *   answered) is read as enterprise reads an orphan sidechain reply in
 *   `blockMembership`: a subagent's goes to the block of the call that spawned
 *   its lineage, and anything else to the main-thread block running when it
 *   was made.
 * - **An imported session's rows are its replies,** enterprise's own rows, at
 *   the import's estimate.
 *
 * A rewound branch (`abandoned`) is partitioned like any other part of the main
 * thread: its replies were paid for, and enterprise's transcripts keep a rewound
 * branch's lines in place too.
 */
import type { SessionDoc } from '@tuneloop/cp-store/session-doc'
import { assignSeq, blockMembership, deterministicBlocks, type Block } from './enterprise/core/blocks'
import { emptyUsage, type Event, type Session } from './enterprise/core/model'
import { parseKeySightings } from './enterprise/processors/jira-ticket'
import { outcomesGit } from './enterprise/processors/outcomes-git'
import type { ArtifactInput, BlockArtifactInput, SessionArtifactInput } from './enterprise/store/types'

/**
 * What a session's analysis was made under: a session analysed under an older
 * one is analysed again. Bump it when anything here or under `enterprise/`
 * changes what is written.
 */
export const ANALYSIS_VERSION = 1

/** The producers this loop writes links as, and the only ones it replaces. */
export const PRODUCERS = { git: 'outcomes-git', ticket: 'outcomes-ticket' } as const

/** A captured request, as `usage_facts` takes it. */
export interface CapturedRequest {
  id: string
  receivedAt: Date
  /** `requests.agent_id`: the lineage it was on; null on the main thread. */
  agentId: string | null
  costUsd: number | null
}

export type SessionUsage =
  /** Its requests, in the order received (`received_at`, `id`). */
  | { kind: 'captured'; requests: CapturedRequest[] }
  /** Each reply's estimated cost, in the document's order. */
  | { kind: 'imported'; costs: Array<number | null> }

export interface UsageRow {
  idx: number
  requestId: string | null
  ts: string | null
  agentId: string | null
  costUsd: number | null
  estimated: boolean
}

export type Link = SessionArtifactInput & { producer: string }
export type BlockLink = BlockArtifactInput & { producer: string }

export interface SessionAnalysis {
  usage: UsageRow[]
  blocks: Block[]
  /** Each usage row's block. Empty when the session has no main thread, and so no blocks. */
  blockUsage: Array<{ usageIdx: number; blockIdx: number }>
  /** Each call's block, by its id. */
  blockTool: Array<{ callId: string; blockIdx: number }>
  /** The base row of each PR linked, one per PR. */
  prs: ArtifactInput[]
  links: Link[]
  blockLinks: BlockLink[]
  /** The tickets the session's commits and PR titles name, one per key. */
  tickets: Array<{ id: string; key: string }>
}

/** The session the ported code reads: the document, with `seq` assigned. */
export function sessionOf(doc: SessionDoc): Session {
  const session: Session = { ...doc, events: doc.events.map((e) => ({ ...e })) }
  assignSeq(session)
  return session
}

export function analyzeSession(doc: SessionDoc, usage: SessionUsage): SessionAnalysis {
  const session = sessionOf(doc)
  const blocks = deterministicBlocks(session)
  const replies = session.events.filter((e) => e.kind === 'assistant')

  const rows: UsageRow[] =
    usage.kind === 'captured'
      ? usage.requests.map((r, idx) => ({
          idx,
          requestId: r.id,
          ts: r.receivedAt.toISOString(),
          agentId: r.agentId,
          costUsd: r.costUsd,
          estimated: false,
        }))
      : replies.map((e, idx) => ({
          idx,
          requestId: null,
          ts: e.ts ?? null,
          agentId: e.agentId ?? null,
          costUsd: usage.costs[idx] ?? null,
          estimated: true,
        }))

  const blockUsage: SessionAnalysis['blockUsage'] = []
  const blockTool: SessionAnalysis['blockTool'] = []
  if (blocks.length) {
    // Each request the document doesn't place stands in as an orphan sidechain
    // reply, which `blockMembership` places by lineage, else by time.
    const placed = new Map<string, number>()
    replies.forEach((e, k) => {
      if (e.kind === 'assistant' && e.requestId && !placed.has(e.requestId)) placed.set(e.requestId, k)
    })
    const unplaced: Event[] =
      usage.kind === 'captured'
        ? usage.requests
            .filter((r) => !placed.has(r.id))
            .map((r) => ({
              kind: 'assistant',
              blocks: [],
              usage: emptyUsage(),
              isSidechain: true,
              ...(r.agentId ? { agentId: r.agentId } : {}),
              ts: r.receivedAt.toISOString(),
            }))
        : []
    const membership = blockMembership({ ...session, events: [...session.events, ...unplaced] }, blocks)
    let orphan = replies.length
    rows.forEach((row) => {
      const k = row.requestId === null ? row.idx : (placed.get(row.requestId) ?? orphan++)
      blockUsage.push({ usageIdx: row.idx, blockIdx: membership.usage[k]! })
    })
    // A Codex exec program's own id goes in too, at its first call's block: a reference replays a program it can't
    // unpack as one step named by that id (mining's plan.py), and its lines reach their block through it.
    const seen = new Set<string>()
    session.toolCalls.forEach((tc, i) => {
      for (const id of [tc.id, tc.parentId]) {
        if (!id || seen.has(id)) continue
        seen.add(id)
        blockTool.push({ callId: id, blockIdx: membership.tool[i]! })
      }
    })
  }

  const git = outcomesGit.run({ session })
  const prs = [...new Map(git.artifacts.map((a) => [a.id, a])).values()]
  const links: Link[] = git.sessionArtifacts.map((l) => ({ ...l, producer: PRODUCERS.git }))
  const blockLinks: BlockLink[] = git.blockArtifacts.map((l) => ({ ...l, producer: PRODUCERS.git }))

  // Enterprise's outcomes-ticket: one link per key, at its sightings' highest
  // confidence, as `contributed` and derived.
  const tickets = new Map<string, { id: string; key: string; confidence: number }>()
  for (const s of parseKeySightings(session)) {
    const t = tickets.get(s.id)
    if (!t) tickets.set(s.id, { id: s.id, key: s.key, confidence: s.confidence })
    else t.confidence = Math.max(t.confidence, s.confidence)
  }
  for (const t of tickets.values()) {
    links.push({
      artifactId: t.id,
      role: 'contributed',
      source: 'derived',
      confidence: t.confidence,
      producer: PRODUCERS.ticket,
    })
  }

  return {
    usage: rows,
    blocks,
    blockUsage,
    blockTool,
    prs,
    links,
    blockLinks,
    tickets: [...tickets.values()].map(({ id, key }) => ({ id, key })),
  }
}
