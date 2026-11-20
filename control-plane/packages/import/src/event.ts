/**
 * Enterprise's events and tool calls, as the document's: the mapping every harness's conform step starts from.
 */
import type { ContentBlock, Event, ToolCall } from './document'
import type * as E from './enterprise/core/model'

export function blocks(bs: E.ContentBlock[]): ContentBlock[] {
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

/** A user message's blocks, a prompt typed as plain text included: the adapter keeps that only as `text`. */
function userBlocks(e: E.UserMessage): ContentBlock[] {
  return e.blocks.length || !e.text ? blocks(e.blocks) : [{ type: 'text', text: e.text }]
}

export function event(e: E.Event): Event {
  switch (e.kind) {
    case 'user':
      return { kind: 'user', ...base(e), text: e.text, blocks: userBlocks(e) }
    case 'assistant':
      return {
        kind: 'assistant',
        ...base(e),
        ...(e.model ? { model: e.model } : {}),
        blocks: blocks(e.blocks),
        usage: { ...e.usage },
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

export function toolCall(c: E.ToolCall): ToolCall {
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
