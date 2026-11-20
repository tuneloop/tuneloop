import type { AssistantMessage, Event, UserMessage } from './document'

/**
 * Where turns open: at each message the developer sent. What they sent before the agent answered is one turn (two
 * prompts queued while it worked), named by its first message's id (`requestId`); `turnKind` says whose it is.
 * Nothing else is named: a result, a reminder, the harness's own text.
 */
export function markOpeners(events: Event[], subagent: boolean, sent: (e: UserMessage) => boolean): void {
  let turn: string | undefined
  for (const e of events) {
    if (e.kind === 'assistant') turn = undefined
    else if (e.kind === 'user' && e.uuid && sent(e)) {
      turn ??= e.uuid
      e.requestId = turn
      e.turnKind = subagent ? 'subagent' : 'user'
    }
  }
}

/**
 * Whether a reply came back. A call the provider refused (a bad key, a 503) leaves the harness's record of a reply
 * with nothing in it and nothing billed; the gateway's document has none, and the developer's retry goes with the
 * message it repeats.
 */
export function cameBack(e: AssistantMessage): boolean {
  const u = e.usage
  return e.blocks.length > 0 || u.input + u.output + u.cacheRead + u.cacheCreate5m + u.cacheCreate1h > 0
}
