/**
 * Enterprise's merged session, as the document our readers read (docs/local-session-import.md, piece 5).
 *
 * The adapters produce the model `model.rs` was ported from, not the document the readers were tuned on. This
 * step is ours, outside the sync surface, so the parsers stay file-compatible with enterprise's. What it fills is
 * what the capture-vs-transcript diff (`tuneloop_mining.import_diff`) shows the readers missing.
 *
 * Claude Code writes a transcript line per content block, and a tool's result as soon as the tool ran, between the
 * reply's lines. What went over the wire was one reply, and then one request whose new user message holds every
 * user entry since. The gateway's document is made of those, so this makes one event of each reply and one of
 * each request's entries, and names the request (`requestId`, the first entry's own id) and what it was
 * (`turnKind`, `requests.turn_kind`'s values): the readers open a turn at a `user` or `subagent` one.
 */
import { codex, type Rollout } from './codex'
import type * as E from './enterprise/core/model'
import type { AssistantMessage, ContentBlock, Document, Event, ToolCall, TurnKind, UserMessage } from './document'

/** A transcript line, as the harness wrote it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Line = any

/** The transcript's lines, by their own id (`uuid`): what the adapter dropped and this step needs. */
export type Lines = Map<string, Line>

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/gi

/** `crates/core/src/turn.rs`'s: what a person wrote, with the harness's reminders taken out. */
export function stripReminders(text: string): string {
  return text
    .replace(REMINDER, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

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

/** A user message's blocks, a prompt typed as plain text included: the adapter keeps that only as `text`. */
function userBlocks(e: E.UserMessage): ContentBlock[] {
  return e.blocks.length || !e.text ? blocks(e.blocks) : [{ type: 'text', text: e.text }]
}

function event(e: E.Event): Event {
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

/** Claude Code's own text inside a message that is otherwise the developer's: `turn.rs`'s `is_synthetic`. */
const SYNTHETIC =
  /^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted|^<\/?(local-)?command-[a-z]+>|^The user doesn't want to proceed with this tool use|^<environment_context>|^Tool loaded\.$|^\[Image: original \d+x\d+, displayed at \d+x\d+\./i

/** A background task's event as the transcript writes it. The wire carries it as a reminder, which `turn.rs`
 * strips, so it is no more what the developer said than the reminder is. */
const TASK_NOTIFICATION = '<task-notification>'

function texts(e: E.UserMessage): string[] {
  const ts = e.blocks.length ? e.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])) : e.text ? [e.text] : []
  return ts.map(stripReminders)
}

/** What a request was, from the user entries it carried: `turn.rs`'s reading of the same request on the wire
 * (`read_anthropic`). Text beside results that is the developer's opens a turn, as does the result that approves a
 * plan; a request of nothing but the harness's own text is the harness's. */
function kindOf(entries: E.UserMessage[], opensThread: boolean, names: Map<string, string>, lines: Lines): TurnKind {
  const real = entries.flatMap(texts).filter((t) => t && !SYNTHETIC.test(t) && !t.startsWith(TASK_NOTIFICATION))
  const results = entries.flatMap((e) => e.blocks.flatMap((b) => (b.type === 'tool_result' ? [b] : [])))
  if (results.length)
    return real.length || names.get(results[0]!.toolUseId) === 'ExitPlanMode' ? 'user' : 'continuation'
  if (opensThread) return 'subagent'
  // An image the developer pasted is something sent; the adapter keeps no image block, so the line says.
  if (!real.length) return entries.some((e) => sentFile(e, lines)) ? 'user' : 'harness'
  return 'user'
}

function sentFile(e: E.UserMessage, lines: Lines): boolean {
  const content = e.uuid ? lines.get(e.uuid)?.message?.content : undefined
  return Array.isArray(content) && content.some((b) => b?.type === 'image' || b?.type === 'document')
}

/** What Claude Code queued while the agent worked (`queued_command`): a line of its own, hanging off the result it
 * went out beside, or off the one queued before it. */
function queuedAfter(uuid: string | undefined, children: Map<string, Line[]>, e: E.Event): E.UserMessage[] {
  const out: E.UserMessage[] = []
  const walk = (parent: string | undefined) => {
    for (const line of (parent && children.get(parent)) || []) {
      const a = line.attachment
      if (a?.type === 'queued_command') {
        const prompt: unknown = a.prompt
        const text =
          typeof prompt === 'string'
            ? prompt
            : Array.isArray(prompt)
              ? prompt
                  .filter((b) => b?.type === 'text')
                  .map((b) => String(b.text ?? ''))
                  .join('\n')
              : ''
        out.push({
          kind: 'user',
          uuid: line.uuid,
          parentUuid: line.parentUuid ?? null,
          ts: typeof line.timestamp === 'string' ? line.timestamp : undefined,
          isSidechain: e.isSidechain,
          agentId: e.agentId,
          text,
          blocks: text ? [{ type: 'text', text }] : [],
        })
      }
      walk(line.uuid)
    }
  }
  walk(uuid)
  return out
}

/** One request's user entries, as the one message it sent. */
function request(
  entries: E.UserMessage[],
  opensThread: boolean,
  names: Map<string, string>,
  lines: Lines,
): UserMessage {
  const first = entries[0]!
  return {
    kind: 'user',
    ...base(first),
    requestId: first.uuid ?? '',
    turnKind: kindOf(entries, opensThread, names, lines),
    text: entries
      .map((e) => e.text)
      .filter(Boolean)
      .join('\n'),
    blocks: entries.flatMap(userBlocks),
  }
}

/** One thread's events (the main thread's, or a subagent's), each reply and each request made one event. */
function claudeCodeThread(events: E.Event[], lines: Lines, ctx: Context, subagent: boolean): Event[] {
  const out: Event[] = []
  let reply: { id?: string; event: AssistantMessage } | null = null
  let pending: E.UserMessage[] = []
  let requests = 0
  const flush = () => {
    if (reply) out.push(reply.event)
    reply = null
    if (pending.length) out.push(request(pending, subagent && requests++ === 0, ctx.names, lines))
    pending = []
  }
  for (const e of events) {
    if (e.kind === 'user') {
      // A background task's event goes out as a request of its own, whatever is typed after it.
      const notification =
        !e.blocks.some((b) => b.type === 'tool_result') && texts(e).every((t) => t.startsWith(TASK_NOTIFICATION))
      if (notification) flush()
      pending.push(e, ...queuedAfter(e.uuid, ctx.attachments, e))
      if (notification) flush()
      continue
    }
    if (e.kind === 'assistant') {
      const id: string | undefined = e.uuid ? lines.get(e.uuid)?.message?.id : undefined
      // A further line of the reply under way: the results written between its lines go after it.
      if (reply && id && reply.id === id) {
        reply.event.blocks.push(...blocks(e.blocks))
        // The gateway times a reply when it ended: its last line's.
        if (e.ts) reply.event.ts = e.ts
        reply.event.usage = add(reply.event.usage, e.usage)
        continue
      }
      flush()
      reply = { id, event: event(e) as AssistantMessage }
      pending.push(...queuedAfter(e.uuid, ctx.attachments, e))
      continue
    }
    flush()
    out.push(event(e))
  }
  flush()
  const abandoned = abandonedIn(lines, events[0]?.agentId)
  for (const e of out) if (e.uuid && abandoned.has(e.uuid)) e.abandoned = true
  return out
}

/**
 * What a rewind left in a thread (going back to an earlier message, or editing a prompt): `abandoned`, as the
 * gateway marks it. The branch the session went on with runs from the thread's last line back to its first, by
 * `parentUuid`, and through a compaction by `logicalParentUuid`. A rewind starts a new branch from the message gone
 * back to, so the old one hangs off that path, starting at a message: the prompt sent there, or a reply. Other
 * lines hang off the path too and are no branch: a reply's other lines and their calls' results (each result follows
 * its own call's line, and the conversation goes on from one of them), a mark, an attachment.
 */
function abandonedIn(lines: Lines, agentId: string | undefined): Set<string> {
  let leaf: Line | undefined
  const children = new Map<string, Line[]>()
  for (const line of lines.values()) {
    if ((line.agentId ?? undefined) !== agentId || !CHAINED.has(line.type)) continue
    leaf = line
    if (typeof line.parentUuid === 'string')
      children.set(line.parentUuid, [...(children.get(line.parentUuid) ?? []), line])
  }
  const kept = new Set<string>()
  for (let cur: Line | undefined = leaf; cur && !kept.has(cur.uuid);) {
    kept.add(cur.uuid)
    const parent = cur.parentUuid ?? cur.logicalParentUuid
    cur = typeof parent === 'string' ? lines.get(parent) : undefined
  }
  const abandoned = new Set<string>()
  const left = (line: Line) => {
    abandoned.add(line.uuid)
    for (const c of children.get(line.uuid) ?? []) if (!abandoned.has(c.uuid)) left(c)
  }
  // The replies on the path, by the API message's id: Claude Code writes one line per block.
  const replies = new Set<string>()
  for (const id of kept) if (typeof lines.get(id)?.message?.id === 'string') replies.add(lines.get(id).message.id)
  const queue = [...kept]
  while (queue.length) {
    for (const c of children.get(queue.pop()!) ?? []) {
      if (kept.has(c.uuid) || abandoned.has(c.uuid)) continue
      if (startsBranch(c) && !replies.has(c.message?.id)) left(c)
      else {
        kept.add(c.uuid)
        queue.push(c.uuid)
      }
    }
  }
  return abandoned
}

function startsBranch(line: Line): boolean {
  if (line.type === 'assistant') return true
  const content = line.message?.content
  return line.type === 'user' && !(Array.isArray(content) && content.some((b) => b?.type === 'tool_result'))
}

/** The lines Claude Code chains by `parentUuid`. */
const CHAINED = new Set(['user', 'assistant', 'system', 'attachment'])

function add(a: E.TokenUsage, b: E.TokenUsage): E.TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheCreate5m: a.cacheCreate5m + b.cacheCreate5m,
    cacheCreate1h: a.cacheCreate1h + b.cacheCreate1h,
    cacheRead: a.cacheRead + b.cacheRead,
  }
}

interface Context {
  /** Each call's tool, by the call's id. */
  names: Map<string, string>
  /** Attachment lines, by the line they hang off (`parentUuid`). */
  attachments: Map<string, Line[]>
}

function claudeCode(s: E.Session, lines: Lines): Pick<Document, 'events' | 'toolCalls'> {
  const ctx: Context = { names: new Map(), attachments: new Map() }
  for (const e of s.events)
    if (e.kind === 'assistant') for (const b of e.blocks) if (b.type === 'tool_use') ctx.names.set(b.id, b.name)
  for (const line of lines.values())
    if (line?.type === 'attachment' && typeof line.parentUuid === 'string')
      ctx.attachments.set(line.parentUuid, [...(ctx.attachments.get(line.parentUuid) ?? []), line])
  // Each file's events are together, the main thread's first: a thread is a run of one `agentId`.
  const events: Event[] = []
  for (let i = 0; i < s.events.length;) {
    let j = i
    while (j < s.events.length && s.events[j]!.agentId === s.events[i]!.agentId) j++
    events.push(...claudeCodeThread(s.events.slice(i, j), lines, ctx, !!s.events[i]!.agentId))
    i = j
  }
  // A result as the model read it: the tool_result's content, not the record Claude Code keeps for itself
  // (`toolUseResult`), which the adapter prefers.
  const read = new Map<string, { content: unknown; isError: boolean }>()
  for (const e of s.events)
    if (e.kind === 'user')
      for (const b of e.blocks)
        if (b.type === 'tool_result') read.set(b.toolUseId, { content: b.content, isError: b.isError })
  const toolCalls = s.toolCalls.map((c) => {
    const r = read.get(c.id)
    return toolCall(r ? { ...c, result: { ok: !r.isError, isError: r.isError, raw: r.content } } : c)
  })
  return { events, toolCalls }
}

export function conform(s: E.Session, lines: Lines = new Map(), rollouts: Rollout[] = []): Document {
  const { events, toolCalls, subagents }: Pick<Document, 'events' | 'toolCalls' | 'subagents'> =
    s.source === 'claude-code'
      ? { ...claudeCode(s, lines), subagents: s.subagents }
      : s.source === 'codex'
        ? codex(s, rollouts)
        : { events: s.events.map(event), toolCalls: s.toolCalls.map(toolCall), subagents: s.subagents }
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
    events,
    toolCalls,
    ...(subagents ? { subagents } : {}),
    raw: s.raw,
  }
}
