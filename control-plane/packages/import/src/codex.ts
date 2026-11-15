/**
 * A Codex session's rollouts, as the document the gateway builds from the same session's requests.
 *
 * Enterprise's adapter keeps a Codex user message only where Codex echoed a prompt, folds a call's result into the
 * call, and splits an `exec` program's output by block count. The readers were tuned on the gateway's document
 * instead (`crates/core/src/session`), so this reads the rollout lines again, as the wire carried them:
 *
 * - **Requests and replies.** A reply is the model's items up to the `token_count` that prices it; what comes in
 *   before the next reply (results, messages) is one request, named (`requestId`) and read as `turn.rs` reads it
 *   (`turnKind`): it opens a turn where its last item is a user message that is not a subagent's notice, or, in a
 *   subagent's thread, the message handing it a task.
 * - **Messages.** User text Codex injects (a tagged envelope, AGENTS.md) and developer messages are context marks,
 *   `/goal`'s block is what the developer did (`responses.rs`). A compaction is a `compact_boundary` mark, and the
 *   summary it hands on is in the next request.
 * - **Calls,** in the order made, each once, where it was first made: a forked thread's rollout begins with its
 *   parent's history, copied. An `exec` program is the calls in it (enterprise's reader), each with the blocks it
 *   printed by `exec.rs`'s rule, and a `wait` on a running program's cell is the rest of its output.
 * - **Subagents,** linked to the spawn whose result names the path the child states (`agent_path`).
 */
import { createHash } from 'node:crypto'
import { mapAction, shellPatchBody } from './enterprise/adapters/codex/actions'
import { extractExecEnvelope, type ExecOperation } from './enterprise/adapters/codex/exec-envelope'
import type * as E from './enterprise/core/model'
import type {
  AssistantMessage,
  ContentBlock,
  Document,
  Event,
  SubagentMeta,
  ToolCall,
  TurnKind,
  UserMessage,
} from './document'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Line = any

/** One rollout file: its thread's id and what it states about itself (`session_meta`), and its lines. */
export interface Rollout {
  id: string
  meta: Line
  lines: Line[]
}

export function rolloutOf(lines: Line[]): Rollout | null {
  const meta = lines.find((l) => l?.type === 'session_meta')?.payload
  return meta && typeof meta.id === 'string' ? { id: meta.id, meta, lines } : null
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((p) => typeof p?.text === 'string')
    .map((p) => p.text as string)
    .join('\n')
}

const GOAL_OPENING = '<codex_internal_context source="user_goal">'
const GOAL_CLOSING = '</codex_internal_context>'

/** `turn.rs`'s `codex_user_goal`: what the developer did with `/goal`, from the block Codex declares it in. */
function userGoal(text: string): string | null {
  const t = text.trim()
  return t.startsWith(GOAL_OPENING) && t.endsWith(GOAL_CLOSING)
    ? t.slice(GOAL_OPENING.length, -GOAL_CLOSING.length).trim()
    : null
}

/** `responses.rs`'s `injected`: text Codex puts in the user's role that nobody typed. */
function injected(text: string): boolean {
  const t = text.trim()
  if (t.startsWith('# AGENTS.md instructions')) return true
  const name = /^<([A-Za-z0-9_-]+)/.exec(t)?.[1]
  return !!name && t.endsWith(`</${name}>`)
}

/** An image or a file the developer sent, as a marker: its media type and the sha256 of its bytes. */
function attached(part: Line): ContentBlock | null {
  const kind = part?.type === 'input_image' ? 'image' : part?.type === 'input_file' ? 'document' : null
  if (!kind) return null
  const url: unknown = kind === 'image' ? part.image_url : part.file_data
  const m = typeof url === 'string' ? /^data:([^,]*?);base64,(.*)$/s.exec(url) : null
  if (!m) return { type: kind }
  const sha256 = createHash('sha256').update(Buffer.from(m[2]!, 'base64')).digest('hex')
  return { type: kind, ...(m[1] ? { mediaType: m[1] } : {}), sha256 }
}

function usageOf(last: Line): E.TokenUsage {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const cached = n(last.cached_input_tokens)
  return {
    input: Math.max(0, n(last.input_tokens) - cached),
    output: n(last.output_tokens),
    cacheCreate5m: 0,
    cacheCreate1h: 0,
    cacheRead: cached,
  }
}

function argsOf(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {}
  try {
    return JSON.parse(raw)
  } catch {
    return { _raw: raw }
  }
}

/** An item the model produced, as a block of its reply; null for an item that is not one. */
function produced(p: Line): ContentBlock | null {
  switch (p?.type) {
    case 'reasoning':
      return {
        type: 'thinking',
        text: Array.isArray(p.summary)
          ? p.summary
              .filter((s: Line) => typeof s?.text === 'string')
              .map((s: Line) => s.text)
              .join('\n')
          : '',
      }
    case 'message':
      return p.role === 'assistant' ? { type: 'text', text: textOf(p.content) } : null
    case 'function_call': {
      const name = String(p.name ?? '')
      const ns = typeof p.namespace === 'string' && p.namespace.startsWith('mcp__') ? `${p.namespace}__` : ''
      return { type: 'tool_use', id: String(p.call_id ?? ''), name: ns + name, input: argsOf(p.arguments) }
    }
    case 'custom_tool_call':
      return { type: 'tool_use', id: String(p.call_id ?? ''), name: String(p.name ?? ''), input: p.input ?? null }
    case 'tool_search_call':
      return { type: 'tool_use', id: String(p.call_id ?? ''), name: 'tool_search', input: p.arguments ?? null }
    default:
      return null
  }
}

const RESULTS = new Set(['function_call_output', 'custom_tool_call_output', 'tool_search_output'])

interface Thread {
  rollout: Rollout
  /** A subagent's id; none for the main thread. */
  agentId?: string
  /** `thread_source`: `user`, `subagent`, `guardian_review`, `system`. */
  source: string
  /** The path agents address it by: `/root`, `/root/<task>`. */
  path: string
}

/** What a request was: `turn.rs`'s `read_responses`, on the items it carried. */
function kindOf(items: Line[], thread: Thread): TurnKind {
  if (thread.source === 'guardian_review') return 'harness'
  const last = items.at(-1)
  const starts =
    last?.type === 'message' && last.role === 'user'
      ? !textOf(last.content).trim().startsWith('<subagent_notification>')
      : thread.source === 'subagent' && last?.type === 'agent_message'
  if (!starts) return 'continuation'
  if (thread.source === 'subagent') return 'subagent'
  if (thread.source === 'system') return 'harness'
  return 'user'
}

/** One thread's rollout as events: each reply one, each request's context marks and then its message. */
function walk(thread: Thread): Event[] {
  const out: Event[] = []
  const side = { isSidechain: !!thread.agentId, ...(thread.agentId ? { agentId: thread.agentId } : {}) }
  let model: string | undefined
  let reply: AssistantMessage | null = null
  let pending: { line: Line; index: number }[] = []
  let priced: string | null = null
  const close = () => {
    if (reply) out.push(reply)
    reply = null
  }
  const request = () => {
    if (!pending.length) return
    const items = pending
    pending = []
    const blocks: ContentBlock[] = []
    for (const { line } of items) {
      const p = line.payload
      const ts = typeof line.timestamp === 'string' ? { ts: line.timestamp } : {}
      if (RESULTS.has(p.type)) {
        blocks.push({
          type: 'tool_result',
          toolUseId: String(p.call_id ?? ''),
          isError: false,
          content: p.output ?? p.tools ?? null,
        })
      } else if (p.type === 'message') {
        const text = textOf(p.content)
        const goal = p.role === 'user' ? userGoal(text) : null
        if (goal !== null) blocks.push({ type: 'text', text: goal })
        else if (p.role === 'user' && !injected(text)) {
          blocks.push({ type: 'text', text })
          for (const part of Array.isArray(p.content) ? p.content : []) {
            const marker = attached(part)
            if (marker) blocks.push(marker)
          }
        } else out.push({ kind: 'system', ...ts, ...side, subtype: 'context', text })
      }
    }
    if (!blocks.length) return
    // A request goes out once its last item is in: the gateway times it when it came.
    const last = items.at(-1)!.line
    const message: UserMessage = {
      kind: 'user',
      ...(typeof last.timestamp === 'string' ? { ts: last.timestamp } : {}),
      ...side,
      requestId: `${thread.rollout.id}:${items[0]!.index}`,
      turnKind: kindOf(
        items.map((i) => i.line.payload),
        thread,
      ),
      text: blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n'),
      blocks,
    }
    out.push(message)
  }

  thread.rollout.lines.forEach((line: Line, index: number) => {
    const p = line?.payload
    if (line?.type === 'turn_context' && typeof p?.model === 'string') model = p.model
    if (line?.type === 'event_msg' && p?.type === 'token_count' && p.info?.last_token_usage) {
      // A count re-sent with the same running total prices nothing new.
      const total = p.info.total_token_usage
      const sig = total ? `${total.input_tokens}/${total.output_tokens}` : null
      if (sig !== null && sig === priced) return
      priced = sig
      if (reply) {
        reply.usage = usageOf(p.info.last_token_usage)
        close()
      }
      return
    }
    if (line?.type === 'compacted' && p) {
      // The history starts again from what the compaction kept, which the next request carries; its last item is
      // the summary, the one message in it the conversation has not seen.
      close()
      request()
      const summary = Array.isArray(p.replacement_history) ? p.replacement_history.at(-1) : undefined
      // The compactor's own call, written just before: its reply is the summary, not the agent going on.
      const said = textOf(summary?.content)
      const prev = out.at(-1)
      if (prev?.kind === 'assistant') {
        const texts = prev.blocks.flatMap((b) => (b.type === 'text' ? [b.text.trim()] : []))
        if (texts.length && texts.every((t) => t && said.includes(t))) out.pop()
      }
      out.push({
        kind: 'system',
        ...(typeof line.timestamp === 'string' ? { ts: line.timestamp } : {}),
        ...side,
        subtype: 'compact_boundary',
      })
      if (summary?.type === 'message' && summary.role === 'user')
        pending.push({ line: { type: 'response_item', timestamp: line.timestamp, payload: summary }, index })
      return
    }
    if (line?.type !== 'response_item' || !p) return
    const block = produced(p)
    if (block) {
      if (pending.length) {
        close()
        request()
      }
      reply ??= {
        kind: 'assistant',
        ...(typeof line.timestamp === 'string' ? { ts: line.timestamp } : {}),
        ...side,
        ...(model ? { model } : {}),
        blocks: [],
        usage: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
      }
      reply.blocks.push(block)
      // The gateway times a reply when it ended: its last item's.
      if (typeof line.timestamp === 'string') reply.ts = line.timestamp
      return
    }
    const incoming =
      (p.type === 'message' && p.role !== 'assistant') ||
      RESULTS.has(p.type) ||
      (p.type === 'agent_message' && p.recipient === thread.path)
    if (incoming) pending.push({ line, index })
  })
  close()
  request()
  return out
}

type Ended = { how: 'completed' | 'failed' | 'unframed' } | { how: 'running'; cell: string }

/** `exec.rs`'s `printed`: how a program ended, by the runtime's first line, and the blocks it printed after it. */
function printed(output: unknown): { ended: Ended; blocks: unknown[] } {
  const endedBy = (line: string | undefined): Ended | null => {
    if (line === 'Script completed') return { how: 'completed' }
    if (line === 'Script failed') return { how: 'failed' }
    const cell = line?.startsWith('Script running with cell ID ') ? line.slice(27).trim() : null
    return cell !== null ? { how: 'running', cell } : null
  }
  if (Array.isArray(output)) {
    const first = typeof output[0]?.text === 'string' ? (output[0].text as string).split('\n')[0] : undefined
    const ended = endedBy(first)
    return ended ? { ended, blocks: output.slice(1) } : { ended: { how: 'unframed' }, blocks: [...output] }
  }
  if (typeof output === 'string') {
    const ended = endedBy(output.split('\n')[0])
    if (!ended) return { ended: { how: 'unframed' }, blocks: [output] }
    const at = output.indexOf('Output:\n')
    const rest = at >= 0 ? output.slice(at + 8) : ''
    return { ended, blocks: rest ? [rest] : [] }
  }
  return output === undefined || output === null
    ? { ended: { how: 'unframed' }, blocks: [] }
    : { ended: { how: 'unframed' }, blocks: [output] }
}

const EXIT_LINE = /^(?:Process exited with code|Exit code:)\s*(\d+)/m
const EXEC_FAILED_LINE = /^exec_command failed(?: for |: )/m

/** `codex.rs`'s `failed`: a non-zero exit code, or Codex's framing of a call that never ran. */
function failed(output: string): boolean {
  let code: number | null = null
  try {
    const v = JSON.parse(output)
    if (typeof v?.metadata?.exit_code === 'number') code = v.metadata.exit_code
  } catch {
    // not JSON: the text's own exit line
  }
  if (code === null) {
    const m = EXIT_LINE.exec(output)
    if (m) code = parseInt(m[1]!, 10)
  }
  if (code !== null) return code !== 0
  return output.includes('tool call error:') || EXEC_FAILED_LINE.test(output) || output.includes('rejected by user')
}

/** `codex.rs`'s `call_failed`: a call in a program, by the blocks it printed. */
function callFailed(blocks: unknown[]): boolean {
  const texts = blocks.flatMap((b: Line) => (typeof b === 'string' ? [b] : typeof b?.text === 'string' ? [b.text] : []))
  const codes = new Set<number>()
  let rejected = false
  const visit = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(visit)
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      if (typeof o.exit_code === 'number' && Number.isInteger(o.exit_code)) codes.add(o.exit_code)
      if (o.status === 'rejected') rejected = true
      Object.values(o).forEach(visit)
    }
  }
  for (const t of texts) {
    try {
      visit(JSON.parse(t))
    } catch {
      // text, not a result object
    }
  }
  if (codes.size === 1) return [...codes][0] !== 0
  return rejected || texts.some(failed)
}

/** For a shell `apply_patch` the vocabulary calls a file write, the patch as its input, as `parse.ts` keeps it. */
function inputOf(action: string, input: unknown): unknown {
  const cmd = input && typeof input === 'object' ? (input as Record<string, unknown>).cmd : undefined
  return action === 'file_write' && typeof cmd === 'string' ? (shellPatchBody(cmd) ?? input) : input
}

interface Envelope {
  id: string
  agentId?: string
  ops: ExecOperation[]
  ended: Ended
  blocks: unknown[]
}

/** `assemble.rs`'s `tool_calls`, for Codex: every call, once, joined to its result and classified. */
function toolCalls(events: Event[]): ToolCall[] {
  const results = new Map<string, unknown>()
  for (const e of events)
    if (e.kind === 'user') for (const b of e.blocks) if (b.type === 'tool_result') results.set(b.toolUseId, b.content)

  const envelopes = new Map<string, Envelope>()
  const order: Envelope[] = []
  const waits = new Set<string>()
  for (const e of events) {
    if (e.kind !== 'assistant') continue
    for (const b of e.blocks) {
      if (b.type !== 'tool_use' || envelopes.has(b.id)) continue
      if (b.name === 'exec' && typeof b.input === 'string') {
        const ops = extractExecEnvelope(b.input).operations
        if (!ops.length) continue
        const env: Envelope = { id: b.id, agentId: e.agentId, ops, ...printed(results.get(b.id)) }
        envelopes.set(b.id, env)
        order.push(env)
      } else if (b.name === 'wait' && b.input && typeof b.input === 'object') {
        const raw = (b.input as Record<string, unknown>).cell_id
        const cell = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : null
        if (cell === null || !results.has(b.id)) continue
        const env = [...order]
          .reverse()
          .find((x) => x.agentId === e.agentId && x.ended.how === 'running' && x.ended.cell === cell)
        if (!env) continue
        const more = printed(results.get(b.id))
        env.ended = more.ended
        env.blocks.push(...more.blocks)
        waits.add(b.id)
      }
    }
  }

  const calls: ToolCall[] = []
  const made = new Set<string>()
  for (const e of events) {
    if (e.kind !== 'assistant') continue
    for (const b of e.blocks) {
      if (b.type !== 'tool_use' || made.has(b.id)) continue
      made.add(b.id)
      if (waits.has(b.id)) continue
      const where = { isSidechain: e.isSidechain, ...(e.ts ? { ts: e.ts } : {}) }
      const env = envelopes.get(b.id)
      const n = env?.ops.length ?? 0
      // A program of several calls that stopped part way does not say which ran: it stays one call.
      if (env && (n === 1 || env.ended.how === 'completed' || env.ended.how === 'running')) {
        const own: (unknown[] | undefined)[] =
          n === 1
            ? [env.blocks.length ? env.blocks : undefined]
            : env.blocks.length === n
              ? env.blocks.map((x) => [x])
              : new Array(n).fill(undefined)
        env.ops.forEach((op, k) => {
          const mapped = op.resolved ? mapAction(op.name, op.input) : { action: 'other' as const, target: {} }
          const blocks = own[k]
          const isError = blocks ? callFailed(blocks) : false
          calls.push({
            id: `${env.id}:${k}`,
            parentId: env.id,
            name: ('name' in mapped && mapped.name) || op.name,
            action: mapped.action,
            // An argument the program computes is kept as written (the reader's `{_raw}`).
            input: op.resolved ? inputOf(mapped.action, op.input) : op.input,
            target: mapped.target,
            result: { ok: !isError, isError, ...(blocks ? { raw: blocks } : {}) },
            ...where,
          })
        })
        continue
      }
      const mapped = mapAction(b.name, b.input)
      const output = results.get(b.id)
      const isError = output !== undefined && failed(typeof output === 'string' ? output : JSON.stringify(output))
      calls.push({
        id: b.id,
        name: mapped.name ?? b.name,
        action: mapped.action,
        input: inputOf(mapped.action, b.input),
        target: mapped.target,
        result: { ok: !isError, isError, ...(output !== undefined ? { raw: output } : {}) },
        ...where,
      })
    }
  }
  return calls
}

/** `assemble.rs`'s `linked`, for Codex: the spawn whose result names the child's path, else whose `task_name` is
 * its last part. */
function linked(threads: Thread[], calls: ToolCall[]): SubagentMeta[] {
  const spawns = calls.filter((c) => c.action === 'task_spawn')
  const used = new Set<string>()
  const pathOf = (c: ToolCall): string | undefined => {
    try {
      const r = typeof c.result.raw === 'string' ? JSON.parse(c.result.raw) : c.result.raw
      return typeof r?.task_name === 'string' ? r.task_name : undefined
    } catch {
      return undefined
    }
  }
  const field = (c: ToolCall | undefined, k: string) => {
    const v = c && c.input && typeof c.input === 'object' ? (c.input as Record<string, unknown>)[k] : undefined
    return typeof v === 'string' ? v : undefined
  }
  return threads.map((t) => {
    const spawn = spawns
      .filter((c) => !used.has(c.id))
      .find((c) => {
        const named = pathOf(c)
        return named !== undefined ? named === t.path : field(c, 'task_name') === t.path.split('/').pop()
      })
    if (spawn) used.add(spawn.id)
    const description = field(spawn, 'description') ?? field(spawn, 'task_name')?.replace(/_/g, ' ')
    return {
      agentId: t.agentId!,
      ...(description ? { description } : {}),
      ...(spawn ? { toolUseId: spawn.id } : {}),
    }
  })
}

export function codex(s: E.Session, rollouts: Rollout[]): Pick<Document, 'events' | 'toolCalls' | 'subagents'> {
  const byId = new Map(rollouts.map((r) => [r.id, r]))
  const thread = (r: Rollout, agentId?: string): Thread => ({
    rollout: r,
    ...(agentId ? { agentId } : {}),
    source: typeof r.meta.thread_source === 'string' ? r.meta.thread_source : 'user',
    path:
      typeof r.meta.agent_path === 'string'
        ? r.meta.agent_path
        : (r.meta.source?.subagent?.thread_spawn?.agent_path ?? '/root'),
  })
  const root = byId.get(s.sessionId)
  // The main thread, then each subagent's, as enterprise merges them.
  const children = (s.subagents ?? []).flatMap((m) => {
    const r = byId.get(m.agentId)
    return r ? [thread(r, m.agentId)] : []
  })
  const threads = [...(root ? [thread(root)] : []), ...children]
  const events = threads.flatMap(walk)
  const calls = toolCalls(events)
  const subagents = linked(children, calls)
  return { events, toolCalls: calls, ...(subagents.length ? { subagents } : {}) }
}
