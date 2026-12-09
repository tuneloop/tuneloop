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
  return {
    kind: 'user',
    ts: at(s),
    isSidechain: false,
    text,
    blocks: [{ type: 'text', text }],
    ...extra,
  } as SessionEvent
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

function assistant(
  blocks: Extract<SessionEvent, { kind: 'assistant' }>['blocks'],
  s: number,
  extra = {},
): SessionEvent {
  return {
    kind: 'assistant',
    ts: at(s),
    isSidechain: false,
    model: 'claude-opus-5',
    blocks,
    usage,
    costUsd: 0.01,
    ...extra,
  }
}

function call(
  id: string,
  name: string,
  action: ToolCall['action'],
  input: unknown,
  result: ToolCall['result'],
  target: ToolCall['target'] = {},
): ToolCall {
  return { id, name, action, input, target, result, isSidechain: false }
}

describe('turns', () => {
  it('a prompt is shown without its reminders, and a message of only tool results is not a turn', () => {
    const t = buildTranscript(
      doc(
        [
          user('<system-reminder>CLAUDE.md says…</system-reminder>\nfix the flaky test', 0),
          assistant(
            [
              { type: 'thinking', text: 'look first' },
              { type: 'text', text: 'Reading.' },
              { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'a.rs' } },
            ],
            1,
          ),
          results(['tu_1'], 2),
          assistant([{ type: 'text', text: 'Fixed.' }], 3),
        ],
        [
          call(
            'tu_1',
            'Read',
            'file_read',
            { file_path: 'a.rs' },
            { ok: true, isError: false, raw: 'fn a() {}' },
            { paths: ['a.rs'] },
          ),
        ],
      ),
    )
    expect(t.turns.map((x) => [x.role, x.text])).toEqual([
      ['user', 'fix the flaky test'],
      ['assistant', 'Reading.'],
      ['assistant', 'Fixed.'],
    ])
  })

  it("a reply's thinking goes with its turn, where the recording has its text", () => {
    const t = buildTranscript(
      doc([
        user('add the test', 0),
        // A tool-only reply: the thinking is the only word of why.
        assistant(
          [
            { type: 'thinking', text: 'Verify which models hit this path.' },
            { type: 'tool_use', id: 'tu_1', name: 'Grep', input: { pattern: 'portable' } },
          ],
          1,
        ),
        results(['tu_1'], 2),
        // Recorded without its text (a redacted or omitted thinking block).
        assistant(
          [
            { type: 'thinking', text: ' \n' },
            { type: 'tool_use', id: 'tu_2', name: 'Read', input: { file_path: 'a.rs' } },
          ],
          3,
        ),
        results(['tu_2'], 4),
        assistant(
          [
            { type: 'thinking', text: 'No coverage yet.' },
            { type: 'thinking', text: '' },
            { type: 'thinking', text: 'Add one and watch it fail.' },
            { type: 'text', text: 'Red for the expected reason.' },
          ],
          5,
        ),
      ]),
    )
    expect(t.turns.map((x) => x.thinking)).toEqual([
      undefined,
      'Verify which models hit this path.',
      undefined,
      'No coverage yet.\n\nAdd one and watch it fail.',
    ])
    // An empty one adds nothing to the turn, which reads as it did before.
    expect(t.turns[2]).not.toHaveProperty('thinking')
  })

  it('a prompt says which request first carried it, so a task found by its requests can be placed', () => {
    const t = buildTranscript(
      doc([
        user('add paging', 0, { requestId: 'req_1' } as Partial<SessionEvent>),
        assistant([{ type: 'text', text: 'Done.' }], 1),
        user('now the tests', 2),
      ]),
    )
    expect(t.turns.map((x) => [x.role, x.requestId])).toEqual([
      ['user', 'req_1'],
      ['assistant', undefined],
      ['user', undefined],
    ])
  })

  it('a tool call is shown with its result, and a failed one with its error', () => {
    const t = buildTranscript(
      doc(
        [
          user('run it', 0),
          assistant(
            [
              { type: 'tool_use', id: 'tu_ok', name: 'Bash', input: { command: 'ls' } },
              { type: 'tool_use', id: 'tu_bad', name: 'Bash', input: { command: 'make' } },
            ],
            1,
          ),
        ],
        [
          call(
            'tu_ok',
            'Bash',
            'shell',
            { command: 'ls' },
            { ok: true, isError: false, raw: { stdout: 'a.rs', stderr: '' } },
            { command: 'ls' },
          ),
          call(
            'tu_bad',
            'Bash',
            'shell',
            { command: 'make' },
            { ok: false, isError: true, raw: 'Exit code 2\nmake: *** No rule' },
            { command: 'make' },
          ),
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
          assistant(
            [
              {
                type: 'tool_use',
                id: 'SPAWN1',
                name: 'Agent',
                input: { prompt: 'audit the spool', description: 'spool audit' },
              },
            ],
            1,
          ),
          {
            kind: 'user',
            ts: at(2),
            isSidechain: true,
            agentId: 'agent-1',
            text: 'audit the spool',
            blocks: [{ type: 'text', text: 'audit the spool' }],
          },
          assistant([{ type: 'text', text: 'Same race at spool.rs:88.' }], 3, {
            isSidechain: true,
            agentId: 'agent-1',
          }),
        ],
        [
          call(
            'SPAWN1',
            'Agent',
            'task_spawn',
            { prompt: 'audit the spool' },
            { ok: true, isError: false, raw: 'done' },
          ),
        ],
        { subagents: [{ agentId: 'agent-1', agentType: 'Explore', description: 'spool audit', toolUseId: 'SPAWN1' }] },
      ),
    )
    expect(t.turns[1]!.tools[0]).toMatchObject({ agentId: 'agent-1', command: 'audit the spool' })
    expect(t.turns.slice(2).map((x) => [x.role, x.sidechain, x.agentId])).toEqual([
      ['user', true, 'agent-1'],
      ['assistant', true, 'agent-1'],
    ])
    expect(t.subagents).toEqual([
      { agentId: 'agent-1', agentType: 'Explore', description: 'spool audit', toolUseId: 'SPAWN1' },
    ])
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

  // An imported Claude Code transcript records a background task's event as a <task-notification>; the wire
  // carries it as a reminder (crates/core/src/turn.rs, `BackgroundEvent`). Nobody typed it.
  it("a background task's event is a mark saying what it reported, not a prompt", () => {
    const note =
      '<task-notification>\n<task-id>b7q2xk</task-id>\n<status>completed</status>\n<summary>Background command "cargo test" completed (exit code 0)</summary>\n</task-notification>'
    const t = buildTranscript(
      doc([
        user('run the tests in the background', 0),
        assistant([{ type: 'text', text: 'Started.' }], 1),
        user(note, 2),
        assistant([{ type: 'text', text: 'They pass.' }], 3),
      ]),
    )
    expect(t.turns.map((x) => [x.role, x.mark ?? null, x.text])).toEqual([
      ['user', null, 'run the tests in the background'],
      ['assistant', null, 'Started.'],
      ['system', 'background_task', 'Background command "cargo test" completed (exit code 0)'],
      ['assistant', null, 'They pass.'],
    ])
  })
})

describe('rewinds', () => {
  it('a branch mark says which turn the new branch continues from, by the next message’s parent', () => {
    const ids = (e: SessionEvent, uuid: string, parentUuid?: string) =>
      ({ ...e, uuid, ...(parentUuid ? { parentUuid } : {}) }) as SessionEvent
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

  // Which events a rewind left is the rebuild's decision, made once for every
  // reader (`mark_abandoned` in crates/core/src/session/assemble.rs, where its
  // cases are tested). The viewer shows what the document says.
  const left = (t: { turns: { role: string; text: string; mark?: string; abandoned?: boolean }[] }) =>
    t.turns.filter((x) => x.abandoned).map((x) => x.mark ?? x.text)

  it('what the document marks abandoned is shown as abandoned, a mark included', () => {
    const gone = { abandoned: true }
    const t = buildTranscript(
      doc([
        user('P', 0),
        user('A', 1, gone),
        assistant([{ type: 'text', text: 'a' }], 2, gone),
        { kind: 'system', ts: at(3), isSidechain: false, subtype: 'history_branch', abandoned: true },
        // A note no turn shows adds nothing, abandoned or not.
        {
          kind: 'system',
          ts: at(3),
          isSidechain: false,
          subtype: 'context',
          text: 'AGENTS.md: be terse',
          abandoned: true,
        },
        user('B', 4),
      ]),
    )
    expect(left(t)).toEqual(['A', 'a', 'history_branch'])
  })

  it('a hidden message at the start of the new branch leads back to its parent’s turn, not the latest one', () => {
    const ids = (e: SessionEvent, uuid: string, parentUuid?: string) =>
      ({ ...e, uuid, ...(parentUuid ? { parentUuid } : {}) }) as SessionEvent
    const t = buildTranscript(
      doc([
        ids(user('fix the writer', 0), 'main.0'),
        ids(assistant([{ type: 'text', text: 'Fixed.' }], 1), 'main.1', 'main.0'),
        ids(user('now the tests', 2), 'main.2', 'main.1'),
        ids(assistant([{ type: 'text', text: 'Tests pass.' }], 3), 'main.3', 'main.2'),
        { kind: 'system', ts: at(4), isSidechain: false, subtype: 'history_branch' },
        // A note the new branch's request carried first, which no turn shows.
        ids(
          { kind: 'system', ts: at(4), isSidechain: false, subtype: 'context', text: 'AGENTS.md: be terse' },
          'main.5',
          'main.1',
        ),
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
  const codexPatch = call(
    'c_p',
    'exec_command',
    'file_write',
    patch,
    { ok: true, isError: false, raw: 'Done!' },
    { paths: ['src/new.rs', 'src/b.rs'] },
  )

  it('an edit is shown as a diff, and a Codex patch as one diff per file', () => {
    const t = buildTranscript(
      doc(
        [
          user('bump x', 0),
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 1),
          assistant(
            [{ type: 'tool_use', id: 'c_p', name: 'exec_command', input: { cmd: "apply_patch <<'PATCH'\n…" } }],
            2,
          ),
        ],
        [edit, codexPatch],
      ),
    )
    expect(t.turns[1]!.tools[0]).toMatchObject({
      command: 'src/a.rs',
      hunks: [{ del: 'let x = 1;', ins: 'let x = 2;' }],
    })
    expect(t.turns[2]!.tools[0]).toMatchObject({
      command: '2 files changed',
      fileDiffs: [
        { path: 'src/new.rs', hunks: [{ del: '', ins: 'fn new() {}' }] },
        { path: 'src/b.rs', hunks: [{ del: 'old', ins: 'new' }] },
      ],
    })
  })

  it('an edit shows its texts under each name a harness gives them, in the transcript and the Files tab', () => {
    for (const input of [
      // Claude Code also takes `old_str`/`new_str`, each name on its own
      { file_path: 'src/a.rs', old_str: 'let x = 1;', new_str: 'let x = 2;' },
      { file_path: 'src/a.rs', old_string: 'let x = 1;', new_str: 'let x = 2;' },
      // pi
      { path: 'src/a.rs', oldText: 'let x = 1;', newText: 'let x = 2;' },
    ]) {
      const named = call(
        'tu_e',
        'Edit',
        'file_write',
        input,
        { ok: true, isError: false, raw: 'ok' },
        { paths: ['src/a.rs'] },
      )
      const session = doc(
        [user('bump x', 0), assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input }], 1)],
        [named],
      )
      const hunks = [{ del: 'let x = 1;', ins: 'let x = 2;' }]
      expect(buildTranscript(session).turns[1]!.tools[0]!.hunks, JSON.stringify(input)).toEqual(hunks)
      expect(
        fileChanges(session).map((e) => e.hunks),
        JSON.stringify(input),
      ).toEqual([hunks])
    }
  })

  it("the Files tab lists each successful edit with the prompt that led to it, never Claude Code's own messages", () => {
    const failed = { ...edit, id: 'tu_f', result: { ok: false, isError: true, raw: 'File has not been read yet' } }
    const edits = fileChanges(
      doc(
        [
          user('bump x', 0),
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 1),
          user('<command-name>/clear</command-name>', 2),
          assistant(
            [
              { type: 'tool_use', id: 'tu_f', name: 'Edit', input: edit.input },
              { type: 'tool_use', id: 'c_p', name: 'exec_command', input: {} },
            ],
            3,
          ),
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

  it('an edit after a ToolSearch links back to the prompt, not to Claude Code\'s "Tool loaded."', () => {
    const loaded: SessionEvent = {
      kind: 'user',
      ts: at(2),
      isSidechain: false,
      text: 'Tool loaded.',
      blocks: [
        {
          type: 'tool_result',
          toolUseId: 'ts',
          isError: false,
          content: [{ type: 'tool_reference', tool_name: 'Monitor' }],
        },
        { type: 'text', text: 'Tool loaded.' },
      ],
    }
    const edits = fileChanges(
      doc(
        [
          user('bump x', 0),
          assistant([{ type: 'tool_use', id: 'ts', name: 'ToolSearch', input: {} }], 1),
          loaded,
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 3),
        ],
        [edit],
      ),
    )
    expect(edits.map((e) => e.userTurn)).toEqual([0])
  })

  it("an edit after a background task's event links back to the prompt, not to the event", () => {
    const note = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>'
    const edits = fileChanges(
      doc(
        [
          user('bump x once the build is done', 0),
          assistant([{ type: 'text', text: 'Waiting on the build.' }], 1),
          user(note, 2),
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 3),
        ],
        [edit],
      ),
    )
    expect(edits.map((e) => e.userTurn)).toEqual([0])
  })

  it("an edit after reading an image links back to the prompt, not to Claude Code's note on the image", () => {
    const note =
      '[Image: original 2284x1100, displayed at 2000x963. Multiply coordinates by 1.14 to map to original image.]'
    const read: SessionEvent = {
      kind: 'user',
      ts: at(2),
      isSidechain: false,
      text: note,
      blocks: [
        { type: 'tool_result', toolUseId: 'rd', isError: false, content: [{ type: 'image' }] },
        { type: 'text', text: note },
      ],
    }
    const edits = fileChanges(
      doc(
        [
          user('bump x', 0),
          assistant([{ type: 'tool_use', id: 'rd', name: 'Read', input: {} }], 1),
          read,
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 3),
        ],
        [edit],
      ),
    )
    expect(edits.map((e) => e.userTurn)).toEqual([0])
  })

  it('an edit links back to a prompt Claude Code sent in one message with its own blocks', () => {
    const batched: SessionEvent = {
      kind: 'user',
      ts: at(1),
      isSidechain: false,
      text: '<command-name>/model</command-name>\nnow bump y',
      blocks: [
        { type: 'text', text: '<command-name>/model</command-name>' },
        { type: 'text', text: 'now bump y' },
      ],
    }
    const edits = fileChanges(
      doc(
        [user('bump x', 0), batched, assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 2)],
        [edit],
      ),
    )
    expect(edits.map((e) => e.userTurn)).toEqual([1])
  })

  it('an edit links back to a prompt that quotes Claude Code machinery: only its opening says whose it is', () => {
    const edits = fileChanges(
      doc(
        [
          user('bump x', 0),
          user('why does `<command-name>` or "The user doesn\'t want to proceed with this tool use" hide this?', 1),
          assistant([{ type: 'tool_use', id: 'tu_e', name: 'Edit', input: edit.input }], 2),
        ],
        [edit],
      ),
    )
    expect(edits.map((e) => e.userTurn)).toEqual([1])
  })

  it('renders Antigravity edit_file, multi-edit Edits[], write_file Content, update_steps, and <SYSTEM_MESSAGE> wakeups', () => {
    const agySingleEdit = call(
      'c_1',
      'edit_file',
      'file_write',
      { Path: 'src/lib.rs', Target: 'fn old() {}', Replacement: 'fn next() {}' },
      { ok: true, isError: false, raw: 'Edited' },
      { paths: ['src/lib.rs'] },
    )
    const agyMultiEdit = call(
      'c_2',
      'edit_file',
      'file_write',
      {
        Path: 'src/main.rs',
        Edits: [
          { Target: 'a = 1', Replacement: 'a = 2' },
          { Target: 'b = 3', Replacement: 'b = 4' },
        ],
      },
      { ok: true, isError: false, raw: 'Edited 2' },
      { paths: ['src/main.rs'] },
    )
    const agyWrite = call(
      'c_3',
      'write_file',
      'file_write',
      { Path: 'src/new.rs', Content: 'pub mod x;\n' },
      { ok: true, isError: false, raw: 'Created' },
      { paths: ['src/new.rs'] },
    )
    const agySteps = call(
      'c_4',
      'update_steps',
      'todo',
      {
        steps: [
          { title: 'Read docs', status: 'done' },
          { title: 'Write code', status: 'in_progress' },
          { title: 'Open PR', status: 'pending' },
        ],
      },
      { ok: true, isError: false, raw: 'OK' },
      {},
    )
    const sysWakeup =
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T08:55:02Z sender=conv-1/task-5 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-5" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>'

    const session = doc(
      [
        user('implement feature', 0),
        assistant(
          [
            { type: 'tool_use', id: 'c_4', name: 'update_steps', input: agySteps.input },
            { type: 'tool_use', id: 'c_1', name: 'edit_file', input: agySingleEdit.input },
          ],
          1,
        ),
        user(sysWakeup, 2),
        assistant(
          [
            { type: 'tool_use', id: 'c_2', name: 'edit_file', input: agyMultiEdit.input },
            { type: 'tool_use', id: 'c_3', name: 'write_file', input: agyWrite.input },
          ],
          3,
        ),
      ],
      [agySteps, agySingleEdit, agyMultiEdit, agyWrite],
    )

    const t = buildTranscript(session)
    expect(t.turns[1]!.tools[0]!.command).toBe('✓ Read docs\n▶ Write code\n○ Open PR')
    expect(t.turns[1]!.tools[1]!.hunks).toEqual([{ del: 'fn old() {}', ins: 'fn next() {}' }])
    expect(t.turns[2]).toMatchObject({
      role: 'system',
      mark: 'background_task',
    })
    expect(t.turns[2]!.text).toContain('Task id "conv-1/task-5" finished')
    expect(t.turns[3]!.tools[0]!.hunks).toEqual([
      { del: 'a = 1', ins: 'a = 2' },
      { del: 'b = 3', ins: 'b = 4' },
    ])
    expect(t.turns[3]!.tools[1]!.hunks).toEqual([{ del: '', ins: 'pub mod x;\n' }])

    const changes = fileChanges(session)
    expect(changes.map((c) => [c.path, c.op, c.userTurn])).toEqual([
      ['src/lib.rs', 'edit', 0],
      ['src/main.rs', 'multiedit', 0],
      ['src/new.rs', 'write', 0],
    ])
  })
})
