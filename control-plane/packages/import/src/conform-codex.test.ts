import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { build } from './build'
import type { AssistantMessage, Document, UserMessage } from './document'

const dir = mkdtempSync(join(tmpdir(), 'cp-import-codex-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const MAIN = '01a10000-0000-7000-8000-000000000001'
const CHILD = '01a10000-0000-7000-8000-000000000002'
let n = 0
const at = () =>
  `2026-11-14T10:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n++ % 60).padStart(2, '0')}.000Z`

const meta = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'session_meta',
  timestamp: at(),
  payload: { id, cwd: '/r', thread_source: 'user', ...extra },
})
const item = (payload: Record<string, unknown>) => ({ type: 'response_item', timestamp: at(), payload })
const msg = (role: string, text: string) =>
  item({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
const call = (id: string, name: string, args: unknown) =>
  item({ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) })
const exec = (id: string, program: string) =>
  item({ type: 'custom_tool_call', name: 'exec', call_id: id, input: program })
const out = (id: string, output: unknown) => item({ type: 'function_call_output', call_id: id, output })
const xout = (id: string, output: unknown) => item({ type: 'custom_tool_call_output', call_id: id, output })
let total = 0
const tokens = (input: number) => {
  total += input
  return {
    type: 'event_msg',
    timestamp: at(),
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: input, output_tokens: 5, cached_input_tokens: 0 },
        total_token_usage: { input_tokens: total, output_tokens: total },
      },
    },
  }
}
const turn = () => ({ type: 'turn_context', timestamp: at(), payload: { model: 'gpt-6', turn_id: 't' } })
const printed = (...texts: string[]) => texts.map((text) => ({ type: 'input_text', text }))

function rollout(id: string, lines: unknown[]): string {
  const path = join(dir, `rollout-2026-11-14T10-00-00-${id}-${n}.jsonl`)
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return path
}

async function one(...files: string[]): Promise<Document> {
  const docs = await build('codex', files)
  expect(docs).toHaveLength(1)
  return docs[0]!
}

const main = (d: Document) => d.events.filter((e) => !e.agentId)
const requests = (d: Document, agent?: string) =>
  d.events.filter((e): e is UserMessage => e.kind === 'user' && e.agentId === agent)
const openers = (d: Document) => requests(d).flatMap((e) => (e.turnKind ? [[e.text, e.turnKind]] : []))

describe('a Codex rollout, conformed', () => {
  const asked = () => [
    meta(MAIN),
    msg('developer', 'You are Codex.'),
    msg('user', '<environment_context>\n  <cwd>/r</cwd>\n</environment_context>'),
    turn(),
    msg('user', 'fix the bug'),
    call('c1', 'exec_command', { cmd: 'make' }),
    tokens(10),
    out('c1', 'Process exited with code 2\nOutput:\nboom'),
    msg('assistant', 'it failed'),
    tokens(20),
  ]

  it('makes each reply one event, with its usage, and each message and result one of its own', async () => {
    const d = await one(rollout(MAIN, asked()))
    expect(main(d).map((e) => [e.kind, e.kind === 'system' ? e.subtype : e.blocks.map((b) => b.type)])).toEqual([
      ['system', 'context'],
      ['system', 'context'],
      ['user', ['text']],
      ['assistant', ['tool_use']],
      ['user', ['tool_result']],
      ['assistant', ['text']],
    ])
    const replies = main(d).filter((e): e is AssistantMessage => e.kind === 'assistant')
    expect(replies.map((e) => e.usage.input)).toEqual([10, 20])
  })

  it('opens a turn where the developer asked, and names nothing else', async () => {
    const d = await one(rollout(MAIN, asked()))
    expect(requests(d).map((e) => [e.text, e.turnKind, !!e.requestId])).toEqual([
      ['fix the bug', 'user', true],
      ['', undefined, false],
    ])
  })

  it("keeps a call's output as the model read it, failed by its exit code", async () => {
    const d = await one(rollout(MAIN, asked()))
    expect(d.toolCalls.map((c) => [c.id, c.result.isError, c.result.raw])).toEqual([
      ['c1', true, 'Process exited with code 2\nOutput:\nboom'],
    ])
  })

  it('gives each call in an exec program the block it printed', async () => {
    const program = [
      'const a = await tools.exec_command({cmd: "ls"});',
      'text(a);',
      'const b = await tools.exec_command({cmd: "false"});',
      'text(b);',
    ].join('\n')
    const ok = JSON.stringify({ output: 'a.py\n', exit_code: 0 })
    const bad = JSON.stringify({ output: '', exit_code: 1 })
    const d = await one(
      rollout(MAIN, [
        meta(MAIN),
        turn(),
        msg('user', 'look'),
        exec('x1', program),
        tokens(10),
        xout('x1', printed('Script completed\nWall time 0.1 seconds\nOutput:\n', ok, bad)),
        msg('assistant', 'one failed'),
        tokens(20),
      ]),
    )
    expect(d.toolCalls.map((c) => [c.id, c.parentId, c.result.isError, c.result.raw])).toEqual([
      ['x1:0', 'x1', false, [{ type: 'input_text', text: ok }]],
      ['x1:1', 'x1', true, [{ type: 'input_text', text: bad }]],
    ])
  })

  it('finishes a program still running from the wait on its cell, which is no call of its own', async () => {
    const done = JSON.stringify({ output: 'built\n', exit_code: 0 })
    const d = await one(
      rollout(MAIN, [
        meta(MAIN),
        turn(),
        msg('user', 'build it'),
        exec('x1', 'const r = await tools.exec_command({cmd: "make"});\ntext(r);'),
        tokens(10),
        xout('x1', printed('Script running with cell ID 7\nWall time 10.0 seconds\nOutput:\n')),
        call('w1', 'wait', { cell_id: '7' }),
        tokens(20),
        out('w1', printed('Script completed\nWall time 0.3 seconds\nOutput:\n', done)),
        msg('assistant', 'built'),
        tokens(30),
      ]),
    )
    expect(d.toolCalls.map((c) => [c.id, c.result.raw])).toEqual([['x1:0', [{ type: 'input_text', text: done }]]])
  })

  it("reads /goal's block as what the developer did", async () => {
    const goal = 'User set the goal: "ship it"'
    const d = await one(
      rollout(MAIN, [
        meta(MAIN),
        turn(),
        msg('user', `<codex_internal_context source="user_goal">\n${goal}\n</codex_internal_context>`),
        msg('assistant', 'on it'),
        tokens(10),
      ]),
    )
    expect(openers(d)).toEqual([[goal, 'user']])
  })

  it("does not open a turn at a subagent's notice that it finished", async () => {
    const d = await one(
      rollout(MAIN, [
        ...asked(),
        msg('user', '<subagent_notification>\n{"agent_path":"/root/spec"}\n</subagent_notification>'),
        msg('assistant', 'the spec agent is done'),
        tokens(30),
      ]),
    )
    expect(openers(d)).toEqual([['fix the bug', 'user']])
  })

  describe('a forked subagent', () => {
    const spawn = { task_name: 'spec', message: 'gAAAAABencrypted' }
    const parent = () =>
      rollout(MAIN, [
        meta(MAIN),
        turn(),
        msg('user', 'review it'),
        call('s1', 'spawn_agent', spawn),
        tokens(10),
        out('s1', '{"task_name":"/root/spec"}'),
        msg('assistant', 'spawned'),
        tokens(20),
      ])
    // Its rollout starts with the parent's history, copied, and no usage: then its own turn.
    const child = () =>
      rollout(CHILD, [
        meta(CHILD, {
          thread_source: 'subagent',
          forked_from_id: MAIN,
          agent_path: '/root/spec',
          source: { subagent: { thread_spawn: { parent_thread_id: MAIN, agent_path: '/root/spec' } } },
        }),
        msg('user', 'review it'),
        call('s1', 'spawn_agent', spawn),
        msg('developer', 'You are now a newly spawned child agent.'),
        { type: 'event_msg', timestamp: at(), payload: { type: 'task_started' } },
        item({
          type: 'agent_message',
          author: '/root',
          recipient: '/root/spec',
          content: [{ type: 'encrypted_content', encrypted_content: 'x' }],
        }),
        call('k1', 'exec_command', { cmd: 'cat spec.md' }),
        tokens(30),
        out('k1', 'Process exited with code 0\nOutput:\nthe spec'),
        msg('assistant', 'the spec says so'),
        tokens(40),
      ])

    it('is linked to the call that spawned it, by its path', async () => {
      const d = await one(parent(), child())
      expect(d.subagents).toEqual([{ agentId: CHILD, description: 'spec', toolUseId: 's1' }])
    })

    it('counts a copied call once, where it was first made', async () => {
      const d = await one(parent(), child())
      expect(d.toolCalls.map((c) => [c.id, c.isSidechain])).toEqual([
        ['s1', false],
        ['k1', true],
      ])
    })

    it('opens its thread at the history it was handed', async () => {
      const d = await one(parent(), child())
      const first = requests(d, CHILD)[0]!
      expect([first.text, first.turnKind]).toEqual(['review it', 'subagent'])
    })
  })

  it('times a reply when it ended, as the gateway does', async () => {
    const think = item({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'hmm' }] })
    const act = call('c1', 'exec_command', { cmd: 'make' })
    const d = await one(rollout(MAIN, [meta(MAIN), turn(), msg('user', 'go'), think, act, tokens(10)]))
    expect(main(d).find((e) => e.kind === 'assistant')?.ts).toBe(act.timestamp)
  })

  it('marks a compaction, and opens no turn at its summary, which the developer did not send', async () => {
    const summary = 'Another language model started to solve this problem and produced a summary.'
    const d = await one(
      rollout(MAIN, [
        ...asked(),
        {
          type: 'compacted',
          timestamp: at(),
          payload: {
            message: summary,
            replacement_history: [
              { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex.' }] },
              { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] },
              { type: 'message', role: 'user', content: [{ type: 'input_text', text: summary }] },
            ],
          },
        },
        turn(),
        call('c2', 'exec_command', { cmd: 'make test' }),
        tokens(30),
      ]),
    )
    const marks = main(d).flatMap((e) => (e.kind === 'system' && e.subtype !== 'context' ? [e.subtype] : []))
    expect(marks).toEqual(['compact_boundary'])
    expect(openers(d)).toEqual([['fix the bug', 'user']])
  })

  it("leaves out the compactor's own reply, which the summary repeats", async () => {
    const body = '## Active task\n\nFix the bug.'
    const summary = `Another language model started to solve this problem and produced a summary.\n${body}`
    const d = await one(
      rollout(MAIN, [
        ...asked(),
        item({ type: 'reasoning', summary: [] }),
        msg('assistant', body),
        tokens(25),
        {
          type: 'compacted',
          timestamp: at(),
          payload: {
            message: summary,
            replacement_history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: summary }] }],
          },
        },
        call('c2', 'exec_command', { cmd: 'make test' }),
        tokens(30),
      ]),
    )
    const said = main(d).flatMap((e) =>
      e.kind === 'assistant' ? e.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])) : [],
    )
    expect(said).toEqual(['it failed'])
  })

  it('times a turn by the message that opened it', async () => {
    const prompt = msg('user', 'try again')
    const d = await one(
      rollout(MAIN, [
        ...asked(),
        call('c2', 'exec_command', { cmd: 'sleep 60' }),
        tokens(30),
        out('c2', 'Process exited with code 130\nOutput:\n'),
        msg('developer', '<turn_aborted>\nThe user interrupted.\n</turn_aborted>'),
        prompt,
        msg('assistant', 'trying'),
        tokens(40),
      ]),
    )
    expect(requests(d).at(-1)?.ts).toBe(prompt.timestamp)
  })

  it('starts where the rollout says its checkout was', async () => {
    const git = { commit_hash: 'a'.repeat(40), branch: 'feat', repository_url: 'git@github.com:o/r.git' }
    const d = await one(rollout(MAIN, [meta(MAIN, { git }), ...asked().slice(1)]))
    expect(d.git?.start).toEqual({
      source: 'codex_session_meta',
      cwd: '/r',
      remote: 'git@github.com:o/r.git',
      branch: 'feat',
      commit: 'a'.repeat(40),
    })
  })

  it('starts at the working directory alone when the rollout names no checkout', async () => {
    const d = await one(rollout(MAIN, asked()))
    expect(d.git?.start).toEqual({ source: 'working_directory', cwd: '/r' })
  })

  it('keeps an argument a program computes as written, once', async () => {
    const d = await one(
      rollout(MAIN, [
        meta(MAIN),
        turn(),
        msg('user', 'look'),
        exec('x1', 'const cmd = ["l", "s"].join("");\nconst r = await tools.exec_command({cmd});\ntext(r);'),
        tokens(10),
      ]),
    )
    const input = d.toolCalls[0]?.input as Record<string, unknown>
    expect(typeof input?._raw).toBe('string')
  })
})
