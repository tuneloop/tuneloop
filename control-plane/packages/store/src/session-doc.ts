/**
 * The session document, and the transcript the viewer reads off it.
 *
 * The document is enterprise's `Session` (packages/core/src/core/model.ts),
 * written by the gateway's rebuild (`crates/core/src/session/model.rs`) into
 * `session_blobs.gz`. Only what the viewer reads is declared here.
 */

export interface TokenUsage {
  input: number
  output: number
  cacheCreate5m: number
  cacheCreate1h: number
  cacheRead: number
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; isError: boolean; content: unknown }

interface BaseEvent {
  ts?: string
  isSidechain: boolean
  /** The subagent whose thread it is in; absent on the main thread. */
  agentId?: string
  /** This event's id, and the one it follows on its branch. */
  uuid?: string
  parentUuid?: string
  /**
   * On a mark that starts a history again (a compaction, a break, a gap):
   * the last message before it. The conversation goes on through it; the
   * context, which `parentUuid` alone follows, does not.
   */
  logicalParentUuid?: string
}

export type SessionEvent =
  | (BaseEvent & { kind: 'user'; text: string; blocks: ContentBlock[] })
  | (BaseEvent & { kind: 'assistant'; model?: string; blocks: ContentBlock[]; usage: TokenUsage; costUsd?: number })
  | (BaseEvent & { kind: 'system'; subtype?: string; text?: string })

export type CanonicalAction =
  | 'file_read'
  | 'file_write'
  | 'shell'
  | 'search'
  | 'web'
  | 'task_spawn'
  | 'skill'
  | 'todo'
  | 'mcp_call'
  | 'other'

export interface ToolCall {
  id: string
  /** The raw tool_use id this call was recovered from, when it came out of an envelope. */
  parentId?: string
  name: string
  action: CanonicalAction
  input: unknown
  target: { paths?: string[]; command?: string }
  result: { ok: boolean; isError: boolean; raw?: unknown }
  isSidechain: boolean
  ts?: string
}

export interface SubagentMeta {
  agentId: string
  agentType?: string
  description?: string
  /** The tool_use id of the call that spawned it, in the parent's thread. */
  toolUseId?: string
}

export interface SessionDoc {
  id: string
  sessionId: string
  source: string
  provider: string
  startedAt?: string
  endedAt?: string
  models: string[]
  tokens: TokenUsage
  events: SessionEvent[]
  toolCalls: ToolCall[]
  subagents?: SubagentMeta[]
}

export interface TranscriptTool {
  name: string
  action: string
  ok: boolean
  /** This call's index in `toolCalls`: the viewer anchors a failed call as `txerr-<idx>`. */
  idx?: number
  target?: string
  command?: string
  output?: string
  hunks?: { del: string; ins: string }[]
  fileDiffs?: Array<{ path: string; hunks: { del: string; ins: string }[] }>
  error?: string
  /** The subagent this call spawned. */
  agentId?: string
}

export interface TranscriptTurn {
  role: 'user' | 'assistant' | 'system'
  ts?: string
  sidechain: boolean
  agentId?: string
  text: string
  tools: TranscriptTool[]
  /** On a `system` turn: where the history was rewound, compacted or broken. */
  mark?: string
  /**
   * On a `history_branch` mark: the turn the new branch continues from, as a
   * global index; -1 when it goes back before the first turn.
   */
  fork?: number
  /** Part of a branch a rewind left, which the conversation did not go on with. */
  abandoned?: boolean
}

export interface SubagentInfo {
  agentId: string
  agentType?: string
  description?: string
  toolUseId?: string
}

export interface Transcript {
  turns: TranscriptTurn[]
  subagents: SubagentInfo[]
}

export interface FileEdit {
  path: string
  op: 'edit' | 'multiedit' | 'write'
  hunks: { del: string; ins: string }[]
  ts?: string
  turn: number
  userTurn: number
}

/**
 * The rebuild's marks: where a thread's history stopped following the one
 * before (`crates/core/src/session/assemble.rs`). Enterprise's viewer shows no
 * system event; these are shown, so a rewind's abandoned branch does not read
 * as the conversation carrying on. A context note (`context`) is not.
 */
const MARKS = new Set(['history_branch', 'compact_boundary', 'history_break', 'history_gap'])

/** The viewer's transcript: one flat list of turns, each tagged with its thread, and the subagents. */
export function buildTranscript(session: SessionDoc): Transcript {
  return {
    turns: buildTranscriptCore(session).turns,
    subagents: (session.subagents ?? []).map((s) => ({
      agentId: s.agentId,
      agentType: s.agentType,
      description: s.description,
      toolUseId: s.toolUseId,
    })),
  }
}

/**
 * The session's successful file edits, in order, each with the turn it happened
 * in and the prompt before it -- the Files tab. Enterprise's `fileChanges`.
 */
export function fileChanges(session: SessionDoc): FileEdit[] {
  const { toolTurn } = buildTranscriptCore(session)
  const out: FileEdit[] = []
  for (const tc of session.toolCalls) {
    if (tc.action !== 'file_write' || !tc.result.ok) continue
    const ref = toolTurn.get(tc.id) ?? { turn: -1, userTurn: -1 }
    // Codex's apply_patch is patch text, and one call can touch many files.
    if (typeof tc.input === 'string') {
      for (const fe of parseApplyPatch(tc.input)) out.push({ ...fe, ts: tc.ts, turn: ref.turn, userTurn: ref.userTurn })
      continue
    }
    const path = tc.target.paths?.[0]
    if (!path) continue
    const input = (tc.input ?? {}) as Record<string, unknown>
    let op: FileEdit['op']
    let hunks: Array<{ del: string; ins: string }>
    // By the input's shape, not the tool's name, which each harness spells its own way.
    if (Array.isArray(input.edits)) {
      op = 'multiedit'
      hunks = (input.edits as Array<Record<string, unknown>>).map((e) => ({
        del: clip(String(e.old_string ?? e.oldString ?? e.oldText ?? ''), 4000),
        ins: clip(String(e.new_string ?? e.newString ?? e.newText ?? ''), 4000),
      }))
    } else if (input.content != null) {
      op = 'write'
      hunks = [{ del: '', ins: clip(String(input.content ?? ''), 16000) }]
    } else {
      op = 'edit'
      hunks = [
        {
          del: clip(String(input.old_string ?? input.oldString ?? ''), 4000),
          ins: clip(String(input.new_string ?? input.newString ?? ''), 4000),
        },
      ]
    }
    out.push({ path, op, hunks, ts: tc.ts, turn: ref.turn, userTurn: ref.userTurn })
  }
  return out
}

/**
 * Enterprise's `buildTranscriptCore`: the turns, plus where each tool call
 * landed and the prompt before it, for the Files tab to link an edit back to
 * its intent. Turn indices are positions in `turns`, which the viewer anchors
 * as `txt-<i>`.
 */
function buildTranscriptCore(session: SessionDoc): {
  turns: TranscriptTurn[]
  toolTurn: Map<string, { turn: number; userTurn: number }>
} {
  const tcById = new Map(session.toolCalls.map((t) => [t.id, t]))
  const idxById = new Map(session.toolCalls.map((t, i) => [t.id, i]))
  const childrenByParent = new Map<string, ToolCall[]>()
  for (const tc of session.toolCalls) {
    if (!tc.parentId) continue
    const children = childrenByParent.get(tc.parentId) ?? []
    children.push(tc)
    childrenByParent.set(tc.parentId, children)
  }
  // A spawning call's tool_use id → the subagent it spawned.
  const spawnToAgent = new Map<string, string>()
  for (const sa of session.subagents ?? []) if (sa.toolUseId) spawnToAgent.set(sa.toolUseId, sa.agentId)
  const turns: TranscriptTurn[] = []
  const toolTurn = new Map<string, { turn: number; userTurn: number }>()
  let lastUserIdx = -1
  // A branch mark names the turn its branch continues from: the turn of the
  // parent of the next message in its thread. Each event's turn is kept by
  // its id -- its own, or for one no turn shows (a context note, a message of
  // tool results), its parent's: along the branch, not the latest in the log,
  // which after a rewind is the branch it left. Each thread's mark waits for
  // the message after it.
  const turnAt = new Map<string, number>()
  // The turn each event shows as, a mark's included.
  const shownAs = new Map<string, number>()
  const waiting = new Map<string, TranscriptTurn>()
  let emitted: number | undefined
  const emit = (turn: TranscriptTurn) => {
    turns.push(turn)
    emitted = turns.length - 1
  }
  for (const ev of session.events) {
    const thread = ev.agentId ?? 'main'
    const mark = waiting.get(thread)
    if (mark && ev.kind !== 'system') {
      if (ev.parentUuid) mark.fork = turnAt.get(ev.parentUuid)
      waiting.delete(thread)
    }
    emitted = undefined
    const before = turns.length
    place(ev)
    if (ev.uuid) {
      turnAt.set(ev.uuid, emitted ?? (ev.parentUuid ? (turnAt.get(ev.parentUuid) ?? -1) : -1))
      if (turns.length > before) shownAs.set(ev.uuid, turns.length - 1)
    }
  }
  for (const uuid of leftBehind(session.events)) {
    const at = shownAs.get(uuid)
    if (at !== undefined) turns[at]!.abandoned = true
  }
  return { turns, toolTurn }

  function place(ev: SessionEvent): void {
    if (ev.kind === 'assistant') {
      let text = ''
      const tools: TranscriptTool[] = []
      const ids: string[] = []
      for (const b of ev.blocks) {
        if (b.type === 'text') text += (text ? '\n' : '') + b.text
        else if (b.type === 'tool_use') {
          const direct = tcById.get(b.id)
          const children = childrenByParent.get(b.id) ?? []
          const candidates: Array<{ tc?: ToolCall; name: string; input: unknown; semantic?: boolean }> = direct
            ? [{ tc: direct, name: b.name, input: b.input }]
            : children.length
              ? children.map((tc) => ({ tc, name: tc.name, input: tc.input, semantic: true }))
              : [{ name: b.name, input: b.input }]

          for (const candidate of candidates) {
            const tc = candidate.tc
            const input = candidate.input as Record<string, unknown> | undefined
            ids.push(tc ? tc.id : b.id)
            const target = tc?.target.paths?.[0] ?? tc?.target.command
            const res = tc?.result
            const ok = res ? res.ok : true
            const command = toolCommandText(tc, input)
            const output = res?.raw != null ? clipOutput(readableOutput(tc?.action, res.raw)) : undefined
            const tool: TranscriptTool = {
              name: candidate.name,
              action: candidate.semantic ? (tc?.action ?? '') : '',
              ok,
              idx: tc ? idxById.get(tc.id) : undefined,
              target: clip(target, 1500),
            }
            if (command) tool.command = command
            if (output) tool.output = output
            // The diff reads the call's normalized input, not the block's: a Codex
            // shell `apply_patch` keeps {cmd} on the block and the patch on the call.
            const fileInput = tc?.action === 'file_write' ? tc.input : candidate.input
            if (tc?.action === 'file_write' && typeof fileInput === 'string') {
              const patchEdits = parseApplyPatch(fileInput)
              if (patchEdits.length) {
                tool.fileDiffs = patchEdits.map((edit) => ({ path: edit.path, hunks: edit.hunks }))
                tool.command = patchEdits.length === 1 ? patchEdits[0]!.path : `${patchEdits.length} files changed`
              }
            } else if (tc?.action === 'file_write' && fileInput && typeof fileInput === 'object') {
              const fi = fileInput as Record<string, unknown>
              if (Array.isArray(fi.edits)) {
                tool.hunks = (fi.edits as Array<Record<string, unknown>>).map((e) => ({
                  del: clip(String(e.old_string ?? e.oldString ?? e.oldText ?? ''), 2000),
                  ins: clip(String(e.new_string ?? e.newString ?? e.newText ?? ''), 2000),
                }))
              } else {
                const oldS = clip(String(fi.old_string ?? fi.oldString ?? ''), 2000)
                const newS = clip(String(fi.new_string ?? fi.newString ?? ''), 2000)
                if (oldS || newS) tool.hunks = [{ del: oldS, ins: newS }]
                else {
                  const content = clip(String(fi.content ?? ''), 2000)
                  if (content) tool.hunks = [{ del: '', ins: content }]
                }
              }
            }
            if (!ok) tool.error = clipError(resultText(res?.raw))
            const spawned = spawnToAgent.get(tc?.id ?? b.id) ?? spawnToAgent.get(b.id)
            if (spawned) tool.agentId = spawned
            tools.push(tool)
          }
        }
      }
      if (!text && tools.length === 0) return
      const idx = turns.length
      for (const id of ids) toolTurn.set(id, { turn: idx, userTurn: lastUserIdx })
      emit({ role: 'assistant', ts: ev.ts, sidechain: ev.isSidechain, agentId: ev.agentId, text: clip(text, 20000), tools })
    } else if (ev.kind === 'user') {
      const text = ev.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ').trim()
      if (!text) return
      // Only a real prompt is the intent an edit links back to.
      if (!isSyntheticUser(text)) lastUserIdx = turns.length
      emit({ role: 'user', ts: ev.ts, sidechain: ev.isSidechain, agentId: ev.agentId, text: clip(text, 20000), tools: [] })
    } else if (ev.subtype && MARKS.has(ev.subtype)) {
      const turn: TranscriptTurn = { role: 'system', ts: ev.ts, sidechain: ev.isSidechain, agentId: ev.agentId, text: '', tools: [], mark: ev.subtype }
      turns.push(turn)
      if (ev.subtype === 'history_branch') waiting.set(ev.agentId ?? 'main', turn)
    }
  }
}

/**
 * The events of each branch a rewind left. What the conversation as it ended
 * went through -- each thread's latest message's ancestry, crossing a
 * compaction by its logical parent -- is never left, so a branch the
 * developer returned to (pi's /tree) shows again, and what a compaction on
 * that path summarised stays. Of the rest, what lies between a rewind's fork
 * and its mark was left: both halves of a branch that had its own compaction.
 */
function leftBehind(events: SessionEvent[]): Set<string> {
  const byId = new Map<string, SessionEvent>()
  const threads = new Map<string, SessionEvent[]>()
  for (const ev of events) {
    if (ev.uuid) byId.set(ev.uuid, ev)
    const key = ev.agentId ?? 'main'
    const thread = threads.get(key) ?? []
    thread.push(ev)
    threads.set(key, thread)
  }
  const isMark = (ev: SessionEvent) => ev.kind === 'system' && ev.subtype !== undefined && MARKS.has(ev.subtype)
  const left = new Set<string>()
  for (const thread of threads.values()) {
    // Every link back, a compaction mark's to what it kept and to where the
    // conversation was alike.
    const path = new Set<string>()
    const latest = [...thread].reverse().find((ev) => ev.uuid && !isMark(ev))
    const todo = latest?.uuid ? [latest.uuid] : []
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      if (path.has(id)) continue
      path.add(id)
      const ev = byId.get(id)
      if (ev?.parentUuid) todo.push(ev.parentUuid)
      if (ev?.logicalParentUuid) todo.push(ev.logicalParentUuid)
    }
    const index = new Map(thread.map((ev, j) => [ev.uuid, j]))
    thread.forEach((mark, i) => {
      if (mark.kind !== 'system' || mark.subtype !== 'history_branch') return
      // The fork is the resumed message's nearest ancestor from before the
      // mark: its parent may be a context note the new branch opened with.
      const resumed = thread.slice(i + 1).find((ev) => ev.kind !== 'system')
      let fork = resumed?.parentUuid
      while (fork !== undefined && (index.get(fork) ?? -1) > i) fork = byId.get(fork)?.parentUuid
      const at = fork === undefined ? -1 : (index.get(fork) ?? -1)
      if (at < 0) return
      for (const ev of thread.slice(at + 1, i)) if (ev.uuid && !path.has(ev.uuid)) left.add(ev.uuid)
    })
  }
  return left
}

// Claude Code's own "user" messages: slash-command echoes and output, the
// local-command caveat, skill preambles, interrupts, refused tools.
// Enterprise's SYNTHETIC_USER_RE (core/turns.ts).
const SYNTHETIC_USER_RE =
  /^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted|<\/?(local-)?command-[a-z]+>|The user doesn't want to proceed with this tool use/i

function isSyntheticUser(text: string): boolean {
  return SYNTHETIC_USER_RE.test(text)
}

/** A tool's output as text, unwrapping a file read's content. */
function readableOutput(action: CanonicalAction | undefined, raw: unknown): string {
  if (raw == null) return ''
  if (action === 'file_read' && typeof raw === 'object' && !Array.isArray(raw)) {
    const file = (raw as Record<string, unknown>).file as Record<string, unknown> | undefined
    if (file && typeof file.content === 'string') return file.content
  }
  return resultText(raw)
}

/**
 * One line describing a call, by its canonical action rather than its vendor
 * name, so each harness's spelling stays in the rebuild's vocabularies.
 */
function toolCommandText(tc: ToolCall | undefined, input: Record<string, unknown> | undefined): string {
  if (!input) return ''
  switch (tc?.action) {
    case 'file_read':
    case 'file_write':
      return clip(tc.target.paths?.[0] ?? '', 2000)
    case 'shell':
      return clip(tc.target.command ?? '', 2000)
    case 'task_spawn':
      return firstStringField(input, ['prompt'])
    case 'skill':
      return firstStringField(input, ['skill', 'name'])
    case 'web':
      return firstStringField(input, ['url', 'query'])
    case 'search':
      return firstStringField(input, ['pattern', 'query', 'path'])
    case 'todo':
      return renderTodos(input)
  }
  // A question to the developer, or a generic query, else the input as JSON.
  const qs = input.questions
  if (Array.isArray(qs) && qs.length && typeof qs[0] === 'object' && qs[0]) {
    return String((qs[0] as Record<string, unknown>).question ?? '')
  }
  const query = firstStringField(input, ['query'])
  if (query) return query
  try {
    return clip(JSON.stringify(input, null, 2), 2000)
  } catch {
    return ''
  }
}

function firstStringField(input: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const val = input[k]
    if (typeof val === 'string' && val) return clip(val, 2000)
  }
  return ''
}

function renderTodos(input: Record<string, unknown>): string {
  const todos = input.todos
  if (!Array.isArray(todos) || !todos.length) return ''
  const lines = todos.map((t) => {
    const o = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>
    const status = typeof o.status === 'string' ? o.status : ''
    const mark = status === 'completed' ? '✓' : status === 'in_progress' ? '▶' : '○'
    return `${mark} ${typeof o.content === 'string' ? o.content : ''}`
  })
  return clip(lines.join('\n'), 2000)
}

function clip(s: string | undefined, n: number): string {
  if (!s) return ''
  return s.length > n ? s.slice(0, n) + ' …' : s
}

/** Tool output, cut with a stated tail rather than a silent one. */
const OUTPUT_MAX = 20000
function clipOutput(s: string): string {
  if (!s) return ''
  if (s.length <= OUTPUT_MAX) return s
  return s.slice(0, OUTPUT_MAX) + `\n\n… ${s.length - OUTPUT_MAX} more characters truncated …`
}

/** A long error, keeping both ends: the first line says what ran, the tail what broke. */
function clipError(s: string): string {
  const MAX = 1000
  if (s.length <= MAX) return s
  const head = 160
  const tail = MAX - head
  return s.slice(0, head).trimEnd() + `\n  … ${s.length - head - tail} chars omitted … \n` + s.slice(-tail).trimStart()
}

/**
 * A tool result's readable text, whatever shape the harness stored it in.
 * Enterprise's `resultText` (core/result-text.ts). An empty text field is an
 * answer -- the command printed nothing -- not a missing one.
 */
export function resultText(raw: unknown): string {
  if (raw == null) return ''
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    return raw
      .map((b) => (typeof b === 'string' ? b : b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : ''))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    let reported = false
    for (const k of ['stdout', 'stderr', 'error', 'message', 'content']) {
      const v = o[k]
      if (typeof v === 'string') {
        if (v) return v
        reported = true
        continue
      }
      if (Array.isArray(v)) return resultText(v)
    }
    if (reported) return ''
    try {
      return JSON.stringify(o)
    } catch {
      return ''
    }
  }
  return String(raw)
}

/**
 * A Codex `apply_patch` (the `*** Begin Patch … *** End Patch` text) as one
 * edit per file. Enterprise's `parseApplyPatch` (store/apply-patch.ts): an
 * added file is a write of its `+` lines, an updated one a hunk per `@@`
 * section with context on both sides, a deleted one an empty edit, and a move
 * renames the current file.
 */
export function parseApplyPatch(patch: string): Array<Pick<FileEdit, 'path' | 'op' | 'hunks'>> {
  const WRITE_CAP = 16000
  const EDIT_CAP = 4000
  const out: Array<Pick<FileEdit, 'path' | 'op' | 'hunks'>> = []
  type Cur = { path: string; mode: 'add' | 'update' | 'delete'; addLines: string[]; hunks: Array<{ del: string[]; ins: string[] }> }
  let cur: Cur | null = null

  const flush = (): void => {
    if (!cur) return
    if (cur.mode === 'add') {
      out.push({ path: cur.path, op: 'write', hunks: [{ del: '', ins: clip(cur.addLines.join('\n'), WRITE_CAP) }] })
    } else if (cur.mode === 'delete') {
      out.push({ path: cur.path, op: 'edit', hunks: [{ del: '', ins: '' }] })
    } else {
      const hunks = cur.hunks
        .filter((h) => h.del.length || h.ins.length)
        .map((h) => ({ del: clip(h.del.join('\n'), EDIT_CAP), ins: clip(h.ins.join('\n'), EDIT_CAP) }))
      if (hunks.length) out.push({ path: cur.path, op: hunks.length > 1 ? 'multiedit' : 'edit', hunks })
    }
    cur = null
  }

  for (const raw of patch.split('\n')) {
    const add = /^\*\*\* Add File: (.+)$/.exec(raw)
    const upd = /^\*\*\* Update File: (.+)$/.exec(raw)
    const del = /^\*\*\* Delete File: (.+)$/.exec(raw)
    const mov = /^\*\*\* Move to: (.+)$/.exec(raw)
    if (add) {
      flush()
      cur = { path: add[1]!.trim(), mode: 'add', addLines: [], hunks: [] }
      continue
    }
    if (upd) {
      flush()
      cur = { path: upd[1]!.trim(), mode: 'update', addLines: [], hunks: [{ del: [], ins: [] }] }
      continue
    }
    if (del) {
      flush()
      cur = { path: del[1]!.trim(), mode: 'delete', addLines: [], hunks: [] }
      continue
    }
    if (mov) {
      if (cur) cur.path = mov[1]!.trim()
      continue
    }
    if (/^\*\*\* (?:Begin|End) Patch/.test(raw)) continue
    if (!cur) continue
    if (cur.mode === 'add') {
      cur.addLines.push(raw.startsWith('+') ? raw.slice(1) : raw)
      continue
    }
    if (cur.mode === 'update') {
      if (raw.startsWith('@@')) {
        const last = cur.hunks[cur.hunks.length - 1]!
        if (last.del.length || last.ins.length) cur.hunks.push({ del: [], ins: [] })
        continue
      }
      const h = cur.hunks[cur.hunks.length - 1]!
      const tag = raw[0]
      const body = raw.slice(1)
      if (tag === '+') h.ins.push(body)
      else if (tag === '-') h.del.push(body)
      else {
        h.del.push(body)
        h.ins.push(body)
      }
    }
  }
  flush()
  return out
}
