/**
 * The session the ported code reads: our document (`session-doc.ts`, written by
 * `crates/core/src/session/model.rs`) with enterprise's `seq`.
 *
 * Enterprise's `packages/core/src/core/model.ts` is copied at
 * `packages/import/src/enterprise/core/model.ts`. The two share their field
 * names (the rebuild was ported from it), so the ported code reads ours as
 * it is, but for two fields enterprise's transcripts carry and ours do not:
 *
 * - `seq`, the main-thread ordinal the block partition is defined in. Enterprise
 *   wrote it into the session blob at ingest; it is assigned here, when the
 *   document is read (`assignSeq`, `session.ts`).
 * - `isMeta`, Claude Code's own flag for a user message it injected. Nothing on
 *   the wire carries it, so a real user turn is decided as the Sessions drawer
 *   decides it (`turns.ts`).
 */
import type {
  CanonicalAction,
  ContentBlock,
  SessionDoc,
  SessionEvent,
  SubagentMeta,
  TokenUsage,
  ToolCall,
} from '@tuneloop/cp-store/session-doc'

export type { CanonicalAction, ContentBlock, SubagentMeta, TokenUsage, ToolCall }

/** A document's event, with its main-thread ordinal once `assignSeq` has run. */
export type Event = SessionEvent & {
  /** Dense ordinal over main-thread events (sidechain events have none). */
  seq?: number
}

export type UserMessage = Extract<Event, { kind: 'user' }>
export type AssistantMessage = Extract<Event, { kind: 'assistant' }>

export interface Session extends Omit<SessionDoc, 'events'> {
  events: Event[]
}

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
}
