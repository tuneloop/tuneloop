/**
 * Enterprise's merged session, as the document our readers read (docs/local-session-import.md, piece 5).
 *
 * The adapters produce the model `model.rs` was ported from, not the document the readers were tuned on. This
 * step is ours, outside the sync surface, so the parsers stay file-compatible with enterprise's. For now it maps
 * one shape onto the other and fills none of the gaps the design lists; the capture-vs-transcript diff decides
 * which of them are real work.
 */
import type * as E from './enterprise/core/model'
import type { ContentBlock, Document, Event, ToolCall } from './document'

function blocks(bs: E.ContentBlock[]): ContentBlock[] {
  return bs.map((b) => ({ ...b }))
}

function base(e: E.Event) {
  return {
    ...(e.uuid ? { uuid: e.uuid } : {}),
    ...(e.parentUuid ? { parentUuid: e.parentUuid } : {}),
    ...(e.ts ? { ts: e.ts } : {}),
    isSidechain: e.isSidechain,
    ...(e.agentId ? { agentId: e.agentId } : {}),
  }
}

function event(e: E.Event): Event {
  switch (e.kind) {
    case 'user':
      return { kind: 'user', ...base(e), text: e.text, blocks: blocks(e.blocks) }
    case 'assistant':
      return {
        kind: 'assistant',
        ...base(e),
        ...(e.model ? { model: e.model } : {}),
        blocks: blocks(e.blocks),
        usage: e.usage,
        ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}),
      }
    case 'system':
      return {
        kind: 'system',
        ...base(e),
        ...(e.subtype ? { subtype: e.subtype } : {}),
        ...(e.text !== undefined ? { text: e.text } : {}),
      }
  }
}

function toolCall(c: E.ToolCall): ToolCall {
  return {
    id: c.id,
    ...(c.parentId ? { parentId: c.parentId } : {}),
    name: c.name,
    action: c.action,
    input: c.input,
    target: c.target,
    result: c.result,
    isSidechain: c.isSidechain,
    ...(c.ts ? { ts: c.ts } : {}),
  }
}

export function conform(s: E.Session): Document {
  return {
    id: s.id,
    sessionId: s.sessionId,
    source: s.source,
    provider: s.provider,
    project: s.project,
    ...(s.startedAt ? { startedAt: s.startedAt } : {}),
    ...(s.endedAt ? { endedAt: s.endedAt } : {}),
    models: s.models,
    tokens: s.tokens,
    events: s.events.map(event),
    toolCalls: s.toolCalls.map(toolCall),
    ...(s.subagents ? { subagents: s.subagents } : {}),
    raw: s.raw,
  }
}
