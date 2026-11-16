/**
 * Enterprise's merged session, as the document our readers read (docs/local-session-import.md, piece 5).
 *
 * The adapters produce the model `model.rs` was ported from, not the document the readers were tuned on. This
 * step is ours, outside the sync surface, so the parsers stay file-compatible with enterprise's. What it fills is
 * what the capture-vs-transcript diff (`tuneloop_mining.import_diff`) shows the readers missing.
 *
 * Claude Code writes a transcript line per content block, and a tool's result as soon as the tool ran, between the
 * reply's lines: one reply is one event here, its results after it. A turn opens at each message the developer sent
 * (`markOpeners`), which is what the readers key turns on (`requestId`, `turnKind`). The import names no request:
 * nothing the readers read needs one, and a transcript holds none.
 */
import { codex, type Rollout } from './codex'
import type { OcDb } from './enterprise/adapters/opencode/db'
import { opencode } from './opencode'
import { pi } from './pi'
import { blocks, event, toolCall } from './event'
import { markOpeners } from './openers'
import { claudeCodeStart, codexStart } from './start'
import type * as E from './enterprise/core/model'
import type { AssistantMessage, Document, Event, GitStart, UserMessage } from './document'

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

/** Claude Code's own text inside a message that is otherwise the developer's: `turn.rs`'s `is_synthetic`. */
const SYNTHETIC =
  /^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted|^<\/?(local-)?command-[a-z]+>|^The user doesn't want to proceed with this tool use|^<environment_context>|^Tool loaded\.$|^\[Image: original \d+x\d+, displayed at \d+x\d+\./i

/** A background task's event as the transcript writes it. The wire carries it as a reminder, which `turn.rs`
 * strips, so it is no more what the developer said than the reminder is. */
const TASK_NOTIFICATION = '<task-notification>'

/**
 * Whether the developer sent a message: `turn.rs`'s reading of what opens a turn, on one message. Text that is left
 * once the harness's reminders and its own blocks are out, an image or a file, or the result that approves a plan.
 * Not a compaction's summary, which Claude Code writes and flags (`isCompactSummary`).
 */
function sentByDeveloper(e: UserMessage, lines: Lines, names: Map<string, string>): boolean {
  const line = e.uuid ? lines.get(e.uuid) : undefined
  if (line?.isCompactSummary) return false
  const said = e.blocks.flatMap((b) => (b.type === 'text' ? [stripReminders(b.text)] : []))
  if (said.some((t) => t && !SYNTHETIC.test(t) && !t.startsWith(TASK_NOTIFICATION))) return true
  // The adapter keeps no image block, so the line says.
  const content = line?.message?.content
  if (Array.isArray(content) && content.some((b) => b?.type === 'image' || b?.type === 'document')) return true
  const first = e.blocks.find((b) => b.type === 'tool_result')
  return first?.type === 'tool_result' && names.get(first.toolUseId) === 'ExitPlanMode'
}

/** What Claude Code queued while the agent worked (`queued_command`): a line of its own, hanging off the result it
 * went out beside, or off the one queued before it. A prompt typed meanwhile, a background task's event, a
 * subagent's message. */
function queuedAfter(uuid: string | undefined, children: Map<string, Line[]>, e: E.Event): E.UserMessage[] {
  const out: E.UserMessage[] = []
  const walk = (parent: string | undefined) => {
    for (const line of (parent && children.get(parent)) || []) {
      const a = line.attachment
      // A subagent's hand-back is Claude Code's own note: the model reads the report as the spawning call's result.
      if (a?.type === 'queued_command' && a.origin?.handback !== true) {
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
          // It went out beside the line it hangs off, whenever it was typed: the agent read it then.
          ts: [line.timestamp, e.ts]
            .filter((t): t is string => typeof t === 'string')
            .sort()
            .at(-1),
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

/** One thread's events (the main thread's, or a subagent's), each reply one event and what came in after it. */
function claudeCodeThread(events: E.Event[], lines: Lines, ctx: Context, subagent: boolean): Event[] {
  const out: Event[] = []
  let reply: { id?: string; event: AssistantMessage } | null = null
  // What was written after a reply's first line, its results among it: it goes after the reply, in its order.
  let after: Event[] = []
  const close = () => {
    if (reply) out.push(reply.event)
    out.push(...after)
    reply = null
    after = []
  }
  const into = () => (reply ? after : out)
  for (const e of events) {
    if (e.kind === 'assistant') {
      const id: string | undefined = e.uuid ? lines.get(e.uuid)?.message?.id : undefined
      if (reply && id && reply.id === id) {
        // A further line of the reply under way.
        reply.event.blocks.push(...blocks(e.blocks))
        // The gateway times a reply when it ended: its last line's.
        if (e.ts) reply.event.ts = e.ts
        reply.event.usage = add(reply.event.usage, e.usage)
      } else {
        close()
        reply = { id, event: event(e) as AssistantMessage }
      }
    } else into().push(event(e))
    into().push(...queuedAfter(e.uuid, ctx.attachments, e).map(event))
  }
  close()
  markOpeners(out, subagent, (m) => sentByDeveloper(m, lines, ctx.names))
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

/** What the adapter dropped, for each harness's step: Claude Code's lines by `uuid`, Codex's rollouts, each pi
 * transcript's entries by its path, OpenCode's rows. */
export interface Sources {
  lines?: Lines
  rollouts?: Rollout[]
  piFiles?: Map<string, Line[]>
  opencode?: OcDb
}

function conformed(s: E.Session, from: Sources): Pick<Document, 'events' | 'toolCalls' | 'subagents'> {
  switch (s.source) {
    case 'claude-code':
      return { ...claudeCode(s, from.lines ?? new Map()), subagents: s.subagents }
    case 'codex':
      return codex(s, from.rollouts ?? [])
    case 'pi': {
      const file = from.piFiles?.get(s.raw.path)
      if (!file) throw new Error(`pi session ${s.sessionId}: its transcript was not given`)
      return pi(s, file)
    }
    case 'opencode':
      if (!from.opencode) throw new Error(`OpenCode session ${s.sessionId}: its rows were not given`)
      return { ...opencode(s, from.opencode), subagents: s.subagents }
    default:
      return { events: s.events.map(event), toolCalls: s.toolCalls.map(toolCall), subagents: s.subagents }
  }
}

/** Where the session started, from its harness's own record (`start.ts`). */
function startOf(s: E.Session, from: Sources): GitStart | undefined {
  switch (s.source) {
    case 'claude-code':
      return claudeCodeStart(s.sessionId, from.lines?.values() ?? [], s.project.cwd)
    case 'codex':
      return codexStart(from.rollouts?.find((r) => r.id === s.sessionId)?.meta, s.project.cwd)
    default:
      return s.project.cwd ? { source: 'working_directory', cwd: s.project.cwd } : undefined
  }
}

export function conform(s: E.Session, from: Sources = {}): Document {
  const { events, toolCalls, subagents } = conformed(s, from)
  const start = startOf(s, from)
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
    ...(start ? { git: { start } } : {}),
    raw: s.raw,
  }
}
