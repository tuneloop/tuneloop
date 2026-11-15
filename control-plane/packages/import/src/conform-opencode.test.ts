import { describe, expect, it } from 'vitest'
import { buildOpencode } from './build'
import type { OpencodeUpload } from './opencode'
import type { Document } from './document'

let t = Date.UTC(2026, 10, 14, 10, 0, 0)
const tick = () => (t += 1000)
const tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
const none = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

/** What plugin-setup uploads for one OpenCode session (`opencode-raw`): its row, its messages, their parts. */
function upload(id: string, parent: string | null, title: string): OpencodeUpload {
  const at = tick()
  return {
    session: {
      id,
      parent_id: parent,
      directory: '/repo',
      title,
      agent: parent ? 'explore' : null,
      model: null,
      version: '1.18.30',
      cost: 0,
      tokens_input: 0,
      tokens_output: 0,
      tokens_reasoning: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      time_created: at,
      time_updated: at,
      branch: null,
    },
    messages: [],
    parts: [],
  }
}
function message(u: OpencodeUpload, id: string, data: Record<string, unknown>, parts: Record<string, unknown>[] = []) {
  const at = tick()
  u.messages.push({
    id,
    session_id: u.session.id,
    time_created: at,
    data: JSON.stringify({ ...data, time: { created: at } }),
  })
  parts.forEach((p, i) =>
    u.parts.push({
      id: `${id}-p${i}`,
      message_id: id,
      session_id: u.session.id,
      time_created: at,
      data: JSON.stringify(p),
    }),
  )
}
const asks = (u: OpencodeUpload, id: string, text: string) => message(u, id, { role: 'user' }, [{ type: 'text', text }])
const answers = (
  u: OpencodeUpload,
  id: string,
  parts: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
) =>
  message(
    u,
    id,
    { role: 'assistant', modelID: 'claude-opus-5-5', providerID: 'tuneloop', tokens, cost: 0.01, ...extra },
    parts,
  )
const text = (text: string) => ({ type: 'text', text })

const openers = (d: Document, agent?: string) =>
  d.events.flatMap((e) => (e.kind === 'user' && e.agentId === agent && e.turnKind ? [[e.requestId, e.turnKind]] : []))

describe('an OpenCode session, conformed', () => {
  it("opens a turn at each message the developer sent, and a subagent's at the task it was given", () => {
    const main = upload('ses_main', null, 'Find the config')
    const child = upload('ses_child', 'ses_main', 'Find the config file (@explore subagent)')
    asks(main, 'msg_u1', 'where is the config?')
    answers(main, 'msg_a1', [
      {
        type: 'tool',
        callID: 'call_1',
        tool: 'task',
        state: {
          status: 'completed',
          input: { description: 'Find the config file', subagent_type: 'explore', prompt: 'find it' },
          output: 'config.toml',
          time: { start: t, end: t + 5 },
        },
      },
    ])
    asks(child, 'msg_c1', 'find it')
    answers(child, 'msg_c2', [text('config.toml')])
    answers(main, 'msg_a2', [text('It is config.toml.')])
    asks(main, 'msg_u2', 'thanks')
    answers(main, 'msg_a3', [text('Welcome.')])

    const [doc] = buildOpencode([main, child])
    expect(openers(doc!)).toEqual([
      ['msg_u1', 'user'],
      ['msg_u2', 'user'],
    ])
    expect(openers(doc!, 'ses_child')).toEqual([['msg_c1', 'subagent']])
    expect(doc!.subagents).toEqual([expect.objectContaining({ agentId: 'ses_child', toolUseId: 'call_1' })])
  })

  // The provider refused the call: OpenCode writes a reply with an error, no parts and nothing billed, and the
  // developer sends the prompt again. No reply came back, so both messages are one turn. A reply the developer
  // stopped after it had begun is a reply.
  it("leaves out a reply the provider refused, so the developer's retry is the same turn", () => {
    const main = upload('ses_main', null, 'Tests')
    asks(main, 'msg_u1', 'and the tests?')
    answers(main, 'msg_a1', [], {
      tokens: none,
      cost: 0,
      error: { name: 'APIError', data: { message: 'API key is invalid.' } },
    })
    asks(main, 'msg_u2', 'and the tests?')
    answers(main, 'msg_a2', [text('Look')], { tokens: none, cost: 0, error: { name: 'MessageAbortedError', data: {} } })
    asks(main, 'msg_u3', 'go on')
    answers(main, 'msg_a3', [text('They pass.')])

    const [doc] = buildOpencode([main])
    expect(openers(doc!)).toEqual([
      ['msg_u1', 'user'],
      ['msg_u1', 'user'],
      ['msg_u3', 'user'],
    ])
    expect(doc!.events.filter((e) => e.kind === 'assistant')).toHaveLength(2)
  })
})
