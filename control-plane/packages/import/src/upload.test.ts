import { describe, expect, it } from 'vitest'
import { documentsOf, opencodeRowsOf, parseBundle, type SessionBundle } from './upload'

const SESSION = '11111111-2222-3333-4444-555555555555'
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
let n = 0
const at = () => new Date(Date.UTC(2026, 10, 14, 10, 0, n++)).toISOString()
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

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

/** A Claude Code session as plugin-setup bundles it: the transcript, then its folder's files by their paths. */
function claudeCode(): SessionBundle {
  const side = { isSidechain: true, agentId: 'a1' }
  return {
    bundleVersion: 1,
    sessionKey: SESSION,
    primary: `${SESSION}.jsonl`,
    files: [
      {
        name: `${SESSION}.jsonl`,
        content: jsonl([
          user('u1', 'map the repo'),
          assistant('a1', 'msg_1', { type: 'tool_use', id: 't3', name: 'Task', input: { prompt: 'look around' } }),
          user('u2', [{ type: 'tool_result', tool_use_id: 't3', content: 'done' }], { parentUuid: 'a1' }),
          assistant('a2', 'msg_2', { type: 'text', text: 'mapped' }),
        ]),
      },
      {
        name: `${SESSION}/subagents/agent-a1.jsonl`,
        content: jsonl([
          user('s1', 'look around', side),
          assistant('s2', 'msg_s1', { type: 'text', text: 'found it' }, side),
        ]),
      },
      { name: `${SESSION}/subagents/agent-a1.meta.json`, content: JSON.stringify({ agentType: 'Explore' }) },
    ],
  }
}

describe('an upload', () => {
  it('makes its session’s document, the subagent’s files read where the client found them', async () => {
    const docs = await documentsOf('claude-code-jsonl', claudeCode())
    expect(docs.map((d) => d.sessionId)).toEqual([SESSION])
    const d = docs[0]!
    expect(d.events.filter((e) => e.agentId === 'a1').map((e) => e.kind)).toEqual(['user', 'assistant'])
    expect(d.subagents?.map((s) => [s.agentId, s.agentType])).toEqual([['a1', 'Explore']])
  })

  it('names no file outside its own folder', () => {
    const bundle = claudeCode()
    bundle.files.push({ name: '../../etc/x.jsonl', content: '' })
    expect(parseBundle(JSON.stringify(bundle))).toMatchObject({ ok: false, error: 'files[3] has an unsafe name' })
  })

  it('from OpenCode is one session’s rows', () => {
    const rows = { session: { id: 'ses_1', parent_id: null }, messages: [], parts: [], repo: 'router' }
    const bundle: SessionBundle = {
      bundleVersion: 1,
      sessionKey: 'ses_1',
      primary: 'session.json',
      files: [{ name: 'session.json', content: JSON.stringify(rows) }],
    }
    expect(opencodeRowsOf(bundle)?.session.id).toBe('ses_1')
    expect(opencodeRowsOf({ ...bundle, files: [{ name: 'session.json', content: '{}' }] })).toBeNull()
  })

  it('from Antigravity decodes double-encoded args, pairs GENERIC outputs, normalizes models, and links subagents', async () => {
    const bundle: SessionBundle = {
      bundleVersion: 1,
      sessionKey: 'agy-root',
      primary: 'transcript.jsonl',
      files: [
        {
          name: 'meta.json',
          content: JSON.stringify({
            sessionId: 'agy-root',
            cwd: '/Users/b/router',
            repo: 'tuneloop/router',
            remote: 'git@github.com:tuneloop/router.git',
            branch: null,
            commit: null,
            subagents: [
              {
                conversationId: 'agy-sub-1',
                parentId: 'agy-root',
                typeName: 'research',
                role: 'Repo Auditor',
                spawnStepIndex: 2,
              },
            ],
          }),
        },
        {
          name: 'transcript.jsonl',
          content: jsonl([
            {
              step_index: 0,
              source: 'USER_EXPLICIT',
              type: 'USER_INPUT',
              status: 'DONE',
              created_at: '2026-12-07T05:53:05Z',
              content:
                '<USER_REQUEST>\nRead skill, edit src/a.rs, and spawn auditor.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmodel\n</USER_SETTINGS_CHANGE>',
            },
            // Failed retry step (status ERROR, no GENERIC output) must be skipped
            {
              step_index: 1,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'ERROR',
              created_at: '2026-12-07T05:53:06Z',
              model: 'gemini-4-carbon-high',
              input_tokens: 100,
              cache_read_tokens: 0,
              output_tokens: 10,
              tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('/Users/b/router/README.md') } }],
            },
            {
              step_index: 2,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: '2026-12-07T05:56:12Z',
              model: 'gemini-4-carbon-high',
              input_tokens: 2000,
              cache_read_tokens: 8000,
              output_tokens: 300,
              thinking: 'Checking skill and editing file.',
              content: 'Working on it.',
              tool_calls: [
                {
                  name: 'read_file',
                  args: { Path: JSON.stringify('/Users/b/.gemini/config/skills/ops/SKILL.md') },
                },
                {
                  name: 'edit_file',
                  args: {
                    Path: JSON.stringify('/Users/b/router/src/a.rs'),
                    Target: JSON.stringify('old()'),
                    Replacement: JSON.stringify('new()'),
                  },
                },
                {
                  name: 'invoke_subagent',
                  args: {
                    TypeName: JSON.stringify('research'),
                    Role: JSON.stringify('Repo Auditor'),
                    Prompt: JSON.stringify('Audit crates'),
                  },
                },
              ],
            },
            {
              step_index: 3,
              source: 'MODEL',
              type: 'GENERIC',
              status: 'DONE',
              created_at: '2026-12-07T05:56:15Z',
              content: 'Created At: 2026-12-07T11:26:15+05:30\nCompleted At: 2026-12-07T11:26:16+05:30\n# Ops Skill',
            },
            {
              step_index: 4,
              source: 'MODEL',
              type: 'GENERIC',
              status: 'DONE',
              created_at: '2026-12-07T05:56:15Z',
              content: 'Created At: 2026-12-07T11:26:15+05:30\nCompleted At: 2026-12-07T11:26:16+05:30\nEdited 1 hunk',
            },
            {
              step_index: 5,
              source: 'MODEL',
              type: 'GENERIC',
              status: 'DONE',
              created_at: '2026-12-07T05:56:15Z',
              content:
                'Created At: 2026-12-07T11:26:15+05:30\nCompleted At: 2026-12-07T11:26:16+05:30\n{"conversationId":"agy-sub-1"}',
            },
            // Compaction checkpoint must emit compact_boundary with summary text and count its tokens
            {
              step_index: 6,
              source: 'SYSTEM',
              type: 'CHECKPOINT',
              status: 'DONE',
              created_at: '2026-12-07T05:56:45Z',
              input_tokens: 300,
              cache_read_tokens: 9000,
              output_tokens: 150,
              content: '# Resuming from a compaction\nSummary of prior steps.',
            },
            // Background wakeup must NOT open a new user turn
            {
              step_index: 7,
              source: 'SYSTEM',
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: '2026-12-07T05:57:00Z',
              content:
                'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:57:00Z sender=agy-root/task-1 priority=HIGH content=Task finished\n</SYSTEM_MESSAGE>',
            },
            {
              step_index: 8,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: '2026-12-07T05:57:05Z',
              model: 'qwen3.8-max',
              input_tokens: 500,
              cache_read_tokens: 9500,
              output_tokens: 50,
              content: 'All done!',
            },
          ]),
        },
        {
          name: 'subagents/agy-sub-1.jsonl',
          content: jsonl([
            {
              step_index: 0,
              source: 'SYSTEM',
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: '2026-12-07T05:56:20Z',
              content:
                '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:56:20Z sender=agy-root priority=HIGH content=Audit crates\n</SYSTEM_MESSAGE>',
            },
            {
              step_index: 1,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: '2026-12-07T05:56:25Z',
              model: 'gemini-4-flash-medium',
              input_tokens: 400,
              cache_read_tokens: 0,
              output_tokens: 60,
              content: 'Audit complete.',
            },
          ]),
        },
      ],
    }

    const docs = await documentsOf('antigravity-jsonl', bundle)
    expect(docs).toHaveLength(1)
    const doc = docs[0]!
    expect(doc.sessionId).toBe('agy-root')
    expect(doc.source).toBe('antigravity')
    expect(doc.provider).toBe('google')
    expect(doc.models).toEqual(['gemini-4-carbon', 'qwen3.8-max', 'gemini-4-flash'])
    expect(doc.tokens).toEqual({
      input: 3200,
      cacheRead: 26500,
      output: 560,
      cacheCreate5m: 0,
      cacheCreate1h: 0,
    })
    expect(doc.git?.start).toEqual({
      source: 'working_directory',
      cwd: '/Users/b/router',
      remote: 'git@github.com:tuneloop/router.git',
    })
    const assistantTexts = doc.events.flatMap((e) =>
      e.kind === 'assistant' ? e.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])) : [],
    )
    expect(assistantTexts).toEqual(['Working on it.', 'All done!', 'Audit complete.'])
    expect(doc.events.filter((e) => e.kind === 'system')).toEqual([
      {
        kind: 'system',
        uuid: 'agy-root:step-6',
        ts: '2026-12-07T05:56:45Z',
        isSidechain: false,
        subtype: 'compact_boundary',
        text: '# Resuming from a compaction\nSummary of prior steps.',
      },
    ])

    const openers = doc.events.filter((e) => e.kind === 'user' && e.turnKind)
    expect(openers.map((e) => [e.kind === 'user' ? e.turnKind : null, e.kind === 'user' ? e.text : null])).toEqual([
      ['user', 'Read skill, edit src/a.rs, and spawn auditor.'],
      ['subagent', 'Audit crates'],
    ])

    expect(doc.toolCalls.map((c) => [c.action, c.name, c.result.raw])).toEqual([
      ['skill', 'ops', '# Ops Skill'],
      ['file_write', 'edit_file', 'Edited 1 hunk'],
      ['task_spawn', 'invoke_subagent', '{"conversationId":"agy-sub-1"}'],
    ])
    expect(doc.toolCalls[1]!.input).toEqual({
      Path: '/Users/b/router/src/a.rs',
      Target: 'old()',
      Replacement: 'new()',
    })
    expect(doc.subagents).toEqual([
      {
        agentId: 'agy-sub-1',
        agentType: 'research',
        description: 'Repo Auditor',
        toolUseId: doc.toolCalls[2]!.id,
      },
    ])
  })
})
