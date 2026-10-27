/**
 * The session document as the viewer reads it: enterprise's transcript
 * shaping (`buildTranscriptCore`, `fileChanges` in its store.ts), run on the
 * documents the gateway's rebuild writes.
 *
 * The cases are the ones the viewer depends on: what is a turn, how a tool
 * call meets its result, how a subagent is reached from the call that spawned
 * it, and the marks the rebuild leaves where a history was rewound, compacted
 * or broken -- which enterprise's viewer never had.
 */
import { describe, expect, it } from 'vitest'
import { buildTranscript, fileChanges, type SessionDoc, type SessionEvent, type ToolCall } from './session-doc'

const at = (s: number) => `2026-10-27T10:00:${String(s).padStart(2, '0')}.000Z`

function doc(events: SessionEvent[], toolCalls: ToolCall[] = [], extra: Partial<SessionDoc> = {}): SessionDoc {
  return {
    id: 'claude-code:s1',
    sessionId: 's1',
    source: 'claude-code',
    provider: 'anthropic',
    models: ['claude-opus-5'],
    tokens: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
    events,
    toolCalls,
    ...extra,
  }
}

const usage = { input: 1, output: 1, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }

function user(text: string, s: number, extra: Partial<SessionEvent> = {}): SessionEvent {
  return { kind: 'user', ts: at(s), isSidechain: false, text, blocks: [{ type: 'text', text }], ...extra } as SessionEvent
}

function results(ids: string[], s: number): SessionEvent {
  return {
    kind: 'user',
    ts: at(s),
    isSidechain: false,
    text: '',
    blocks: ids.map((id) => ({ type: 'tool_result' as const, toolUseId: id, isError: false, content: 'ok' })),
  }
}

function assistant(blocks: Extract<SessionEvent, { kind: 'assistant' }>['blocks'], s: number, extra = {}): SessionEvent {
  return { kind: 'assistant', ts: at(s), isSidechain: false, model: 'claude-opus-5', blocks, usage, costUsd: 0.01, ...extra }
}

function call(id: string, name: string, action: ToolCall['action'], input: unknown, result: ToolCall['result'], target: ToolCall['target'] = {}): ToolCall {
  return { id, name, action, input, target, result, isSidechain: false }
}

describe('turns', () => {
  it('a prompt is shown without its reminders, and a message of only tool results is not a turn', () => {
    const t = buildTranscript(
      doc([
        user('<system-reminder>CLAUDE.md says…</system-reminder>\nfix the flaky test', 0),
        assistant([{ type: 'thinking', text: 'look first' }, { type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'a.rs' } }], 1),
        results(['tu_1'], 2),
        assistant([{ type: 'text', text: 'Fixed.' }], 3),
      ], [call('tu_1', 'Read', 'file_read', { file_path: 'a.rs' }, { ok: true, isError: false, raw: 'fn a() {}' }, { paths: ['a.rs'] })]),
    )
    expect(t.turns.map((x) => [x.role, x.text])).toEqual([
      ['user', 'fix the flaky test'],
      ['assistant', 'Reading.'],
      ['assistant', 'Fixed.'],
    ])
  })

  it('a tool call is shown with its result, and a failed one with its error', () => {
    const t = buildTranscript(
      doc(
        [
          user('run it', 0),
          assistant([
            { type: 'tool_use', id: 'tu_ok', name: 'Bash', input: { command: 'ls' } },
            { type: 'tool_use', id: 'tu_bad', name: 'Bash', input: { command: 'make' } },
          ], 1),
        ],
        [
          call('tu_ok', 'Bash', 'shell', { command: 'ls' }, { ok: true, isError: false, raw: { stdout: 'a.rs', stderr: '' } }, { command: 'ls' }),
          call('tu_bad', 'Bash', 'shell', { command: 'make' }, { ok: false, isError: true, raw: 'Exit code 2\nmake: *** No rule' }, { command: 'make' }),
        ],
      ),
    )
    const [ok, bad] = t.turns[1]!.tools
    expect(ok).toMatchObject({ name: 'Bash', ok: true, idx: 0, command: 'ls', output: 'a.rs' })
    expect(ok!.error).toBeUndefined()
    expect(bad).toMatchObject({ ok: false, idx: 1, command: 'make', error: 'Exit code 2\nmake: *** No rule' })
  })

  it("a call that spawned a subagent links to it, and the subagent's turns say whose they are", () => {
    const t = buildTranscript(
      doc(
        [
          user('audit the spool', 0),
          assistant([{ type: 'tool_use', id: 'SPAWN1', name: 'Agent', input: { prompt: 'audit the spool', description: 'spool audit' } }], 1),
          { kind: 'user', ts: at(2), isSidechain: true, agentId: 'agent-1', text: 'audit the spool', blocks: [{ type: 'text', text: 'audit the spool' }] },
          assistant([{ type: 'text', text: 'Same race at spool.rs:88.' }], 3, { isSidechain: true, agentId: 'agent-1' }),
        ],
        [call('SPAWN1', 'Agent', 'task_spawn', { prompt: 'audit the spool' }, { ok: true, isError: false, raw: 'done' })],
        { subagents: [{ agentId: 'agent-1', agentType: 'Explore', description: 'spool audit', toolUseId: 'SPAWN1' }] },
      ),
    )
    expect(t.turns[1]!.tools[0]).toMatchObject({ agentId: 'agent-1', command: 'audit the spool' })
    expect(t.turns.slice(2).map((x) => [x.role, x.sidechain, x.agentId])).toEqual([
      ['user', true, 'agent-1'],
      ['assistant', true, 'agent-1'],
    ])
    expect(t.subagents).toEqual([{ agentId: 'agent-1', agentType: 'Explore', description: 'spool audit', toolUseId: 'SPAWN1' }])
  })

  it('a rewind, a compaction or a break is a mark in its thread; a context note is not shown', () => {
    const t = buildTranscript(
      doc([
        { kind: 'system', ts: at(0), isSidechain: false, subtype: 'context', text: 'AGENTS.md: be terse' },
        user('now the tests', 1),
        assistant([{ type: 'text', text: 'Tests pass.' }], 2),
        { kind: 'system', ts: at(3), isSidechain: false, subtype: 'history_branch' },
        user('now the docs', 3),
        { kind: 'system', ts: at(4), isSidechain: true, agentId: 'agent-1', subtype: 'compact_boundary' },
      ]),
    )
    expect(t.turns.map((x) => [x.role, x.mark ?? x.text, x.agentId ?? null])).toEqual([
      ['user', 'now the tests', null],
      ['assistant', 'Tests pass.', null],
      ['system', 'history_branch', null],
      ['user', 'now the docs', null],
      ['system', 'compact_boundary', 'agent-1'],
    ])
  })
})

describe('rewinds', () => {
  it('a branch mark says which turn the new branch continues from, by the next message’s parent', () => {
    const ids = (e: SessionEvent, uuid: string, parentUuid?: string) => ({ ...e, uuid, ...(parentUuid ? { parentUuid } : {}) }) as SessionEvent
    const t = buildTranscript(
      doc([
        ids(user('fix the writer', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'Fixed.' }], 1), 'main.1', 'main.0'),
        ids(user('now the tests', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'Tests pass.' }], 3), 'main.3', 'main.2'),
        { kind: 'system', ts: at(4), isSidechain: false, subtype: 'history_branch' },
        ids(user('now the docs', 4), 'main.5', 'main.1'),
        ids(assistant([{ type: 'text', text: 'Docs done.' }], 5), 'main.6', 'main.5'),
        { kind: 'system', ts: at(6), isSidechain: false, subtype: 'history_break' },
        ids(user('start over', 6), 'main.8'),
      ]),
    )
    const marks = t.turns.filter((x) => x.role === 'system').map((x) => [x.mark, x.fork])
    // Back to "Fixed.", turn 1; a break has no turn it continues from.
    expect(marks).toEqual([
      ['history_branch', 1],
      ['history_break', undefined],
    ])
  })

  // What a branch left is what the conversation as it ended does not go
  // through: the latest message's ancestry, across compactions by their
  // logical parents, decides it -- not the order things were placed in.
  const ids = (e: SessionEvent, uuid: string, parentUuid?: string, logicalParentUuid?: string) =>
    ({ ...e, uuid, ...(parentUuid ? { parentUuid } : {}), ...(logicalParentUuid ? { logicalParentUuid } : {}) }) as SessionEvent
  const branch = (uuid: string) => ids({ kind: 'system', ts: at(9), isSidechain: false, subtype: 'history_branch' }, uuid)
  const compaction = (uuid: string, logical: string) =>
    ids({ kind: 'system', ts: at(9), isSidechain: false, subtype: 'compact_boundary' }, uuid, undefined, logical)
  const left = (t: { turns: { role: string; text: string; mark?: string; abandoned?: boolean }[] }) =>
    t.turns.filter((x) => x.abandoned).map((x) => x.mark ?? x.text)

  it('a branch the developer returns to is shown again; the one in between is what was left', () => {
    // pi's /tree: rewind to P, work on B, then switch back to A and go on.
    const t = buildTranscript(
      doc([
        ids(user('P', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'p' }], 1), 'main.1', 'main.0'),
        ids(user('A', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'a' }], 3), 'main.3', 'main.2'),
        branch('main.4'),
        ids(user('B', 4), 'main.5', 'main.1'),
        ids(assistant([{ type: 'text', text: 'b' }], 5), 'main.6', 'main.5'),
        branch('main.7'),
        ids(user('A again', 6), 'main.8', 'main.3'),
        ids(assistant([{ type: 'text', text: 'a2' }], 7), 'main.9', 'main.8'),
      ]),
    )
    expect(left(t)).toEqual(['history_branch', 'B', 'b'])
  })

  it('a rewind across a compaction leaves both halves of the branch it left', () => {
    const t = buildTranscript(
      doc([
        ids(user('P', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'p' }], 1), 'main.1', 'main.0'),
        ids(user('A1', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'a1' }], 3), 'main.3', 'main.2'),
        compaction('main.4', 'main.3'),
        ids(user('summary of A1', 4), 'main.5', 'main.4'),
        ids(assistant([{ type: 'text', text: 'a2' }], 5), 'main.6', 'main.5'),
        branch('main.7'),
        ids(user('B', 6), 'main.8', 'main.1'),
        ids(assistant([{ type: 'text', text: 'b' }], 7), 'main.9', 'main.8'),
      ]),
    )
    expect(left(t)).toEqual(['A1', 'a1', 'compact_boundary', 'summary of A1', 'a2'])
  })

  it('a compaction on the branch the conversation ended on keeps everything before it', () => {
    const t = buildTranscript(
      doc([
        ids(user('P', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'p' }], 1), 'main.1', 'main.0'),
        ids(user('A', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'a' }], 3), 'main.3', 'main.2'),
        branch('main.4'),
        ids(user('B', 4), 'main.5', 'main.1'),
        ids(assistant([{ type: 'text', text: 'b' }], 5), 'main.6', 'main.5'),
        compaction('main.7', 'main.6'),
        ids(user('summary of B', 6), 'main.8', 'main.7'),
        ids(assistant([{ type: 'text', text: 'c' }], 7), 'main.9', 'main.8'),
      ]),
    )
    expect(left(t)).toEqual(['A', 'a'])
  })

  it('a new branch that opens with a context note still leaves the branch before it', () => {
    const t = buildTranscript(
      doc([
        ids(user('P', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'p' }], 1), 'main.1', 'main.0'),
        ids(user('A', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'a' }], 3), 'main.3', 'main.2'),
        branch('main.4'),
        ids({ kind: 'system', ts: at(4), isSidechain: false, subtype: 'context', text: 'AGENTS.md: be terse' }, 'main.5', 'main.1'),
        ids(user('B', 5), 'main.6', 'main.5'),
      ]),
    )
    expect(left(t)).toEqual(['A', 'a'])
  })

  it('a compaction that keeps an old message does not leave the branch the developer returned to', () => {
    // Back to A after B, then a compaction that keeps P's message: it hangs
    // under what it kept, and names where the conversation was as its
    // logical parent.
    const t = buildTranscript(
      doc([
        ids(user('P', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'p' }], 1), 'main.1', 'main.0'),
        ids(user('A', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'a' }], 3), 'main.3', 'main.2'),
        branch('main.4'),
        ids(user('B', 4), 'main.5', 'main.1'),
        ids(assistant([{ type: 'text', text: 'b' }], 5), 'main.6', 'main.5'),
        branch('main.7'),
        ids(user('A again', 6), 'main.8', 'main.3'),
        ids(assistant([{ type: 'text', text: 'a2' }], 7), 'main.9', 'main.8'),
        ids({ kind: 'system', ts: at(8), isSidechain: false, subtype: 'compact_boundary' }, 'main.10', 'main.0', 'main.9'),
        ids(user('summary', 8), 'main.11', 'main.10'),
        ids(assistant([{ type: 'text', text: 'c' }], 9), 'main.12', 'main.11'),
      ]),
    )
    expect(left(t)).toEqual(['history_branch', 'B', 'b'])
  })

  it('a hidden message at the start of the new branch leads back to its parent’s turn, not the latest one', () => {
    const ids = (e: SessionEvent, uuid: string, parentUuid?: string) => ({ ...e, uuid, ...(parentUuid ? { parentUuid } : {}) }) as SessionEvent
    const t = buildTranscript(
      doc([
        ids(user('fix the writer', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'Fixed.' }], 1), 'main.1', 'main.0'),
        ids(user('now the tests', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'Tests pass.' }], 3), 'main.3', 'main.2'),
        { kind: 'system', ts: at(4), isSidechain: false, subtype: 'history_branch' },
        // A note the new branch's request carried first, which no turn shows.
        ids({ kind: 'system', ts: at(4), isSidechain: false, subtype: 'context', text: 'AGENTS.md: be terse' }, 'main.5', 'main.1'),
        ids(user('now the docs', 4), 'main.6', 'main.5'),
      ]),
    )
    expect(t.turns.filter((x) => x.role === 'system').map((x) => x.fork)).toEqual([1])
  })
})

describe('edits', () => {
  const edit = call(
    'tu_e',
    'Edit',
    'file_write',
    { file_path: 'src/a.rs', old_string: 'let x = 1;', new_string: 'let x = 2;' },
    { ok: true, isError: false, raw: 'ok' },
    { paths: ['src/a.rs'] },
  )
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.rs',
    '+fn new() {}',
    '*** Update File: src/b.rs',
    '@@ fn b',
    '-old',
    '+new',
    '*** End Patch',
  ].join('\n')
  const codexPatch = call('c_p', 'exec_command', 'file_write', patch, { ok: true, isError: false, raw: 'Done!' }, { paths: ['src/new.rs', 'src/b.rs'] })

  it('an edit is shown as a diff, and a Codex patch as one diff per file', () => {
    const t = buildTranscript(
      doc(
        [
          user('bump x', 0),
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 1),
          assistant([{ type: 'tool_use', id: 'c_p', name: 'exec_command', input: { cmd: "apply_patch <<'PATCH'\n…" } }], 2),
        ],
        [edit, codexPatch],
      ),
    )
    expect(t.turns[1]!.tools[0]).toMatchObject({ command: 'src/a.rs', hunks: [{ del: 'let x = 1;', ins: 'let x = 2;' }] })
    expect(t.turns[2]!.tools[0]).toMatchObject({
      command: '2 files changed',
      fileDiffs: [
        { path: 'src/new.rs', hunks: [{ del: '', ins: 'fn new() {}' }] },
        { path: 'src/b.rs', hunks: [{ del: 'old', ins: 'new' }] },
      ],
    })
  })

  it("the Files tab lists each successful edit with the prompt that led to it, never Claude Code's own messages", () => {
    const failed = { ...edit, id: 'tu_f', result: { ok: false, isError: true, raw: 'File has not been read yet' } }
    const edits = fileChanges(
      doc(
        [
          user('bump x', 0),
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 1),
          user('<command-name>/clear</command-name>', 2),
          assistant([{ type: 'tool_use', id: 'tu_f', name: 'Edit', input: edit.input }, { type: 'tool_use', id: 'c_p', name: 'exec_command', input: {} }], 3),
        ],
        [edit, failed, codexPatch],
      ),
    )
    expect(edits.map((e) => [e.path, e.op, e.turn, e.userTurn])).toEqual([
      ['src/a.rs', 'edit', 1, 0],
      ['src/new.rs', 'write', 3, 0],
      ['src/b.rs', 'edit', 3, 0],
    ])
  })
})
