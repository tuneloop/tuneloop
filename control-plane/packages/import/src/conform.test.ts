import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { build } from './build'
import type { AssistantMessage, Document, UserMessage } from './document'

const dir = mkdtempSync(join(tmpdir(), 'cp-import-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const SESSION = '11111111-2222-3333-4444-555555555555'
let n = 0
const at = () => `2026-11-14T10:00:${String(n++).padStart(2, '0')}.000Z`
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

function user(uuid: string, content: unknown, extra: Record<string, unknown> = {}) {
  return { type: 'user', uuid, timestamp: at(), sessionId: SESSION, message: { role: 'user', content }, ...extra }
}
function assistant(uuid: string, id: string, block: unknown, extra: Record<string, unknown> = {}) {
  return {
    type: 'assistant',
    uuid,
    timestamp: at(),
    sessionId: SESSION,
    message: { role: 'assistant', id, model: 'claude-opus-5-5', content: [block], usage },
    ...extra,
  }
}
const result = (id: string, content: unknown) => ({ type: 'tool_result', tool_use_id: id, content })
/** What Claude Code queued while the agent worked, delivered beside the next results: an attachment line. */
function queued(uuid: string, parentUuid: string, prompt: unknown, origin: Record<string, unknown>) {
  return {
    type: 'attachment',
    uuid,
    parentUuid,
    timestamp: at(),
    sessionId: SESSION,
    attachment: {
      type: 'queued_command',
      prompt,
      origin,
      commandMode: origin.kind === 'human' ? 'prompt' : origin.kind,
    },
  }
}

/** A Claude Code session folder: the main transcript and, under `<id>/subagents`, a subagent's. */
function session(main: unknown[], sub: unknown[] = []): string[] {
  const root = mkdtempSync(join(dir, 'p-'))
  const files = [join(root, `${SESSION}.jsonl`)]
  writeFileSync(files[0]!, main.map((r) => JSON.stringify(r)).join('\n') + '\n')
  if (sub.length) {
    mkdirSync(join(root, SESSION, 'subagents'), { recursive: true })
    const path = join(root, SESSION, 'subagents', 'agent-a1.jsonl')
    writeFileSync(path, sub.map((r) => JSON.stringify(r)).join('\n') + '\n')
    writeFileSync(path.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'Explore', toolUseId: 't3' }))
    files.push(path)
  }
  return files
}

async function one(files: string[]): Promise<Document> {
  const docs = await build('claude-code', files)
  expect(docs).toHaveLength(1)
  return docs[0]!
}

const main = (d: Document) => d.events.filter((e) => !e.agentId)

describe('a Claude Code transcript, conformed', () => {
  // One API reply written as three lines (its thinking, then each call), each call's result written as soon as it
  // ran, between the reply's lines.
  const turn = [
    user('u1', 'fix the bug'),
    assistant('a1', 'msg_1', { type: 'thinking', thinking: 'hmm' }),
    assistant('a2', 'msg_1', { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/r/a.py' } }),
    user('u2', [result('t1', '     1→x = 1')], {
      toolUseResult: { type: 'text', file: { filePath: '/r/a.py', content: 'x = 1' } },
    }),
    assistant('a3', 'msg_1', { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } }),
    user('u3', [result('t2', 'a.py')], { toolUseResult: { stdout: 'a.py', stderr: '' } }),
    assistant('a4', 'msg_2', { type: 'text', text: 'done' }),
  ]

  it('keeps a prompt typed as plain text as a text block', async () => {
    const d = await one(session(turn))
    const first = main(d)[0] as UserMessage
    expect(first.blocks).toEqual([{ type: 'text', text: 'fix the bug' }])
  })

  it('makes one event of a reply written as several lines, its results after it', async () => {
    const d = await one(session(turn))
    expect(main(d).map((e) => [e.kind, 'blocks' in e ? e.blocks.map((b) => b.type) : []])).toEqual([
      ['user', ['text']],
      ['assistant', ['thinking', 'tool_use', 'tool_use']],
      ['user', ['tool_result', 'tool_result']],
      ['assistant', ['text']],
    ])
  })

  it("counts a reply's usage once", async () => {
    const d = await one(session(turn))
    const replies = main(d).filter((e): e is AssistantMessage => e.kind === 'assistant')
    expect(replies.map((e) => e.usage.input)).toEqual([10, 10])
  })

  it('names each request the user messages went in, and which open a turn', async () => {
    const d = await one(session(turn))
    const users = main(d).filter((e): e is UserMessage => e.kind === 'user')
    expect(users.map((e) => [e.requestId, e.turnKind])).toEqual([
      ['u1', 'user'],
      ['u2', 'continuation'],
    ])
  })

  it('keeps a result as the model read it, not as Claude Code records it for itself', async () => {
    const d = await one(session(turn))
    expect(d.toolCalls.map((c) => [c.id, c.result.raw])).toEqual([
      ['t1', '     1→x = 1'],
      ['t2', 'a.py'],
    ])
  })

  it("reads a background task's event as the harness's, not an ask", async () => {
    const d = await one(
      session([
        ...turn,
        user('u4', '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>'),
        assistant('a5', 'msg_3', { type: 'text', text: 'it finished' }),
      ]),
    )
    const users = main(d).filter((e): e is UserMessage => e.kind === 'user')
    expect(users.at(-1)?.turnKind).toBe('harness')
  })

  it("opens a subagent's thread with its first message", async () => {
    const side = { isSidechain: true, agentId: 'a1' }
    const d = await one(
      session(turn, [
        user('s1', 'look around', side),
        assistant('s2', 'msg_s1', { type: 'text', text: 'found it' }, side),
      ]),
    )
    const first = d.events.find((e) => e.agentId === 'a1') as UserMessage
    expect([first.requestId, first.turnKind, first.blocks]).toEqual([
      's1',
      'subagent',
      [{ type: 'text', text: 'look around' }],
    ])
  })

  // The agent at work: a call, its result, and what was queued meanwhile hanging off the result.
  const working = (...extra: unknown[]) => [
    user('u1', 'fix the bug'),
    assistant('a1', 'msg_1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make' } }),
    user('u2', [result('t1', 'ok')], { parentUuid: 'a1' }),
    ...extra,
    assistant('a9', 'msg_9', { type: 'text', text: 'on it' }),
  ]
  const requests = (d: Document) => main(d).filter((e): e is UserMessage => e.kind === 'user')

  it('keeps what the developer typed while the agent worked, in the request it went in, as an ask', async () => {
    const d = await one(session(working(queued('q1', 'u2', 'also check the docs', { kind: 'human' }))))
    const last = requests(d).at(-1)!
    expect([last.requestId, last.turnKind, last.blocks.map((b) => b.type)]).toEqual([
      'u2',
      'user',
      ['tool_result', 'text'],
    ])
    expect(last.blocks.at(-1)).toEqual({ type: 'text', text: 'also check the docs' })
  })

  it("keeps a subagent's message to the main thread as an ask", async () => {
    const msg = '<agent-message from="a1">\nthe report\n</agent-message>'
    const d = await one(session(working(queued('q1', 'u2', msg, { kind: 'peer', from: 'a1' }))))
    expect(requests(d).at(-1)?.turnKind).toBe('user')
  })

  it("reads a background task's event queued beside results as the turn going on", async () => {
    const note = '<task-notification>\n<task-id>b1</task-id>\n</task-notification>'
    const d = await one(session(working(queued('q1', 'u2', note, { kind: 'task-notification' }))))
    expect(requests(d).at(-1)?.turnKind).toBe('continuation')
  })

  it('follows a run of queued prompts', async () => {
    const d = await one(
      session(working(queued('q1', 'u2', 'first', { kind: 'human' }), queued('q2', 'q1', 'second', { kind: 'human' }))),
    )
    expect(
      requests(d)
        .at(-1)
        ?.blocks.filter((b) => b.type === 'text'),
    ).toEqual([
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ])
  })

  it('opens a turn where a plan is approved', async () => {
    const d = await one(
      session([
        user('u1', 'plan it'),
        assistant('a1', 'msg_1', { type: 'tool_use', id: 'p1', name: 'ExitPlanMode', input: { plan: 'do it' } }),
        user('u2', [result('p1', 'User has approved your plan.')]),
        assistant('a2', 'msg_2', { type: 'text', text: 'starting' }),
      ]),
    )
    expect(requests(d).map((e) => e.turnKind)).toEqual(['user', 'user'])
  })

  it("reads a request of nothing but the harness's own text as the harness's", async () => {
    const d = await one(
      session([
        ...turn,
        user('u4', [{ type: 'text', text: '<command-name>/model</command-name>' }]),
        user('u5', [{ type: 'text', text: '<local-command-stdout>Set model</local-command-stdout>' }]),
      ]),
    )
    expect(requests(d).at(-1)?.turnKind).toBe('harness')
  })

  it('marks what a rewind left as abandoned, and nothing on the branch the session went on with', async () => {
    const d = await one(
      session([
        user('u1', 'start', { parentUuid: null }),
        assistant('a1', 'msg_1', { type: 'text', text: 'ok' }, { parentUuid: 'u1' }),
        user('u2', 'first try', { parentUuid: 'a1' }),
        assistant('a2', 'msg_2', { type: 'text', text: 'tried' }, { parentUuid: 'u2' }),
        // The developer went back to `a1` and asked again.
        user('u3', 'second try', { parentUuid: 'a1' }),
        assistant('a3', 'msg_3', { type: 'text', text: 'done' }, { parentUuid: 'u3' }),
      ]),
    )
    expect(main(d).map((e) => [e.uuid, !!e.abandoned])).toEqual([
      ['u1', false],
      ['a1', false],
      ['u2', true],
      ['a2', true],
      ['u3', false],
      ['a3', false],
    ])
  })

  it('goes on through a compaction to what came before it', async () => {
    const d = await one(
      session([
        user('u1', 'start', { parentUuid: null }),
        assistant('a1', 'msg_1', { type: 'text', text: 'ok' }, { parentUuid: 'u1' }),
        {
          type: 'system',
          subtype: 'compact_boundary',
          uuid: 'c1',
          parentUuid: null,
          logicalParentUuid: 'a1',
          timestamp: at(),
          sessionId: SESSION,
        },
        user('u2', 'go on', { parentUuid: 'c1' }),
        assistant('a2', 'msg_2', { type: 'text', text: 'going' }, { parentUuid: 'u2' }),
      ]),
    )
    expect(main(d).some((e) => e.abandoned)).toBe(false)
  })

  it("makes a background task's event a request of its own, apart from what was typed after it", async () => {
    const d = await one(
      session([
        ...turn,
        user('u4', '<task-notification>\n<task-id>b1</task-id>\n</task-notification>'),
        user('u5', 'continue please'),
        assistant('a5', 'msg_3', { type: 'text', text: 'continuing' }),
      ]),
    )
    expect(requests(d).map((e) => [e.requestId, e.turnKind])).toEqual([
      ['u1', 'user'],
      ['u2', 'continuation'],
      ['u4', 'harness'],
      ['u5', 'user'],
    ])
  })

  it("keeps the result of a reply's earlier call, which hangs off that call's line", async () => {
    const d = await one(
      session([
        user('u1', 'look', { parentUuid: null }),
        assistant('a1', 'msg_1', { type: 'tool_use', id: 't1', name: 'Read', input: {} }, { parentUuid: 'u1' }),
        assistant('a2', 'msg_1', { type: 'tool_use', id: 't2', name: 'Read', input: {} }, { parentUuid: 'a1' }),
        user('u2', [result('t1', 'one')], { parentUuid: 'a1' }),
        user('u3', [result('t2', 'two')], { parentUuid: 'a2' }),
        { type: 'system', subtype: 'turn_duration', uuid: 'd1', parentUuid: 'a2', timestamp: at(), sessionId: SESSION },
        assistant('a3', 'msg_2', { type: 'text', text: 'read both' }, { parentUuid: 'u3' }),
      ]),
    )
    expect(d.events.filter((e) => e.abandoned)).toEqual([])
  })

  it("keeps a reply's later line when the conversation went on from its earlier call's result", async () => {
    const d = await one(
      session([
        user('u1', 'look', { parentUuid: null }),
        assistant('a1', 'msg_1', { type: 'tool_use', id: 't1', name: 'Read', input: {} }, { parentUuid: 'u1' }),
        assistant('a2', 'msg_1', { type: 'tool_use', id: 't2', name: 'Read', input: {} }, { parentUuid: 'a1' }),
        // The later call finished first.
        user('u3', [result('t2', 'two')], { parentUuid: 'a2' }),
        user('u2', [result('t1', 'one')], { parentUuid: 'a1' }),
        assistant('a3', 'msg_2', { type: 'text', text: 'read both' }, { parentUuid: 'u2' }),
      ]),
    )
    expect(d.events.filter((e) => e.abandoned)).toEqual([])
  })

  it('times a reply written as several lines when its last line was written, as the gateway does', async () => {
    const d = await one(session(turn))
    const reply = main(d).find((e) => e.kind === 'assistant')!
    expect(reply.ts).toBe((turn[4] as { timestamp: string }).timestamp)
  })
})
