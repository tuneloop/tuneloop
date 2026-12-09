import { homedir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { readsOf } from './reads'

const home = homedir()
const lines = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

describe('the paths a session’s tool calls name', () => {
  it('in Claude Code, are its tool_use inputs: the path fields and the home paths in a command', () => {
    const content = lines(
      { type: 'user', message: { role: 'user', content: `look at ${home}/projects/notes/todo.md` } },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: `I'll read ${home}/projects/said-only/x.ts` },
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${home}/projects/enterprise/src/a.ts` } },
            { type: 'tool_use', id: 't2', name: 'Grep', input: { pattern: 'x', path: '~/projects/plugin-setup' } },
            {
              type: 'tool_use',
              id: 't3',
              name: 'Bash',
              input: { command: 'cd $HOME/projects/pi && git log -1; cat /tmp/out.txt' },
            },
            { type: 'tool_use', id: 't4', name: 'Read', input: { file_path: 'relative/file.ts' } },
            { type: 'tool_use', id: 't5', name: 'Agent', input: { prompt: `port ${home}/projects/prompted/y.ts` } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't3', content: `${home}/projects/listed/z.ts` }],
        },
      },
    )
    expect(readsOf('claude-code-jsonl', [content]).sort()).toEqual(
      [`${home}/projects/enterprise/src/a.ts`, `${home}/projects/pi`, `${home}/projects/plugin-setup`].sort(),
    )
  })

  it('in Codex, are its function calls’ arguments, and the paths in a custom tool’s input', () => {
    const content = lines(
      { type: 'session_meta', payload: { cwd: `${home}/projects/app` } },
      {
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'rg -n foo ~/projects/lib/src', workdir: `${home}/projects/tools` }),
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'shell',
          arguments: JSON.stringify({ command: ['bash', '-lc', `ls ${home}/projects/shell-arg`] }),
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'apply_patch',
          input: `*** Begin Patch\n*** Update File: ${home}/projects/patched/a.py\n@@\n-x\n+y\n*** End Patch\n`,
        },
      },
      { type: 'response_item', payload: { type: 'function_call_output', output: `${home}/projects/output/q` } },
    )
    expect(readsOf('codex-jsonl', [content]).sort()).toEqual(
      [
        `${home}/projects/lib/src`,
        `${home}/projects/tools`,
        `${home}/projects/shell-arg`,
        `${home}/projects/patched/a.py`,
      ].sort(),
    )
  })

  it('in pi, are its toolCall arguments', () => {
    const content = lines({
      type: 'message',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: `${home}/projects/pi-read/a.ts` } }],
      },
    })
    expect(readsOf('pi-jsonl', [content])).toEqual([`${home}/projects/pi-read/a.ts`])
  })

  it('in OpenCode, are its tool parts’ inputs', () => {
    const part = (data: unknown) => ({ id: 'p', data: JSON.stringify(data) })
    const content = JSON.stringify({
      session: { id: 's' },
      messages: [],
      parts: [
        part({ type: 'tool', tool: 'read', callID: 'c1', state: { input: { filePath: `${home}/projects/oc/a.ts` } } }),
        part({ type: 'text', text: `${home}/projects/oc-text` }),
      ],
    })
    expect(readsOf('opencode-raw', [content])).toEqual([`${home}/projects/oc/a.ts`])
  })

  it('in Antigravity, are its PLANNER_RESPONSE tool_calls double-encoded Path and CommandLine arguments', () => {
    const content = lines(
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\ncheck ${home}/projects/prompt-only/a.ts\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(`${home}/projects/agy-repo/src/lib.rs`) } },
          { name: 'grep_search', args: { SearchPath: JSON.stringify('~/projects/agy-other') } },
          {
            name: 'run_command',
            args: { CommandLine: JSON.stringify(`cargo test --manifest-path ${home}/projects/agy-cmd/Cargo.toml`) },
          },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        content: `Created At: 2026-12-07T00:00:00Z\nCompleted At: 2026-12-07T00:00:01Z\n${home}/projects/result-only/x.rs`,
      },
    )
    expect(readsOf('antigravity-jsonl', [content]).sort()).toEqual(
      [
        `${home}/projects/agy-cmd/Cargo.toml`,
        `${home}/projects/agy-other`,
        `${home}/projects/agy-repo/src/lib.rs`,
      ].sort(),
    )
  })

  it('are under this machine’s home folder alone', () => {
    const content = lines({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/etc/hosts' } },
          { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/Users/someone-else/x.ts' } },
        ],
      },
    })
    expect(readsOf('claude-code-jsonl', [content])).toEqual([])
  })
})
