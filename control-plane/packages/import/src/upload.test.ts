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
})
