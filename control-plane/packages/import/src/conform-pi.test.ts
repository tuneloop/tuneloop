import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { build } from './build'
import type { Document } from './document'

const dir = mkdtempSync(join(tmpdir(), 'cp-import-pi-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const PI = '01a1cbe9-427d-7753-9b84-7a625de1d3ad'
let n = 0
const at = () => new Date(Date.UTC(2026, 10, 14, 10, 0, n++)).toISOString()
// Each call's usage is its own, as a real one's is: the adapter tells a branch's own work from what it shares by it.
let calls = 0
const billed = () => ({ input: 10, output: 5 + calls++, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } })
const nothing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }

/** pi's entries hang off one another (`parentId`); a message entry holds what went to or came from the model. */
function message(id: string, parentId: string, message: Record<string, unknown>) {
  return { type: 'message', id, parentId, timestamp: at(), message: { timestamp: Date.now(), ...message } }
}
const user = (id: string, parentId: string, content: unknown) => message(id, parentId, { role: 'user', content })
const reply = (id: string, parentId: string, content: unknown[], extra: Record<string, unknown> = {}) =>
  message(id, parentId, {
    role: 'assistant',
    content,
    model: 'claude-opus-5-5',
    provider: 'tuneloop',
    usage: billed(),
    stopReason: 'stop',
    ...extra,
  })

function file(entries: unknown[]): string[] {
  const path = join(dir, `2026-11-14T10-00-00-000Z_${PI}.jsonl`)
  const header = { type: 'session', version: 3, id: PI, timestamp: at(), cwd: '/repo' }
  writeFileSync(path, [header, ...entries].map((e) => JSON.stringify(e)).join('\n') + '\n')
  return [path]
}

const openers = (d: Document) =>
  d.events.flatMap((e) => (e.kind === 'user' && e.turnKind ? [[e.requestId, e.turnKind]] : []))

describe('a pi session, conformed', () => {
  it("opens a turn at each message the developer sent, named by the message's entry", async () => {
    const [doc] = await build(
      'pi',
      file([
        { type: 'model_change', id: 'm0', parentId: null, timestamp: at(), provider: 'tuneloop', modelId: 'x' },
        user('u1', 'm0', [{ type: 'text', text: 'list the files' }]),
        reply('a1', 'u1', [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], {
          stopReason: 'toolUse',
        }),
        message('r1', 'a1', {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'a' }],
        }),
        reply('a2', 'r1', [{ type: 'text', text: 'One file.' }]),
        user('u2', 'a2', 'now count them'),
        reply('a3', 'u2', [{ type: 'text', text: 'One.' }]),
      ]),
    )
    expect(openers(doc!)).toEqual([
      [`${PI}:u1`, 'user'],
      [`${PI}:u2`, 'user'],
    ])
    expect(doc!.toolCalls.map((c) => c.id)).toEqual(['c1'])
  })

  // The gateway refused the call (a bad key, a provider's 503): pi writes a reply with nothing in it and nothing
  // billed, and the developer sends the prompt again. No reply came back, so both messages are one turn.
  it("leaves out a reply the provider refused, so the developer's retry is the same turn", async () => {
    const [doc] = await build(
      'pi',
      file([
        user('u1', null as unknown as string, [{ type: 'text', text: 'make a worktree' }]),
        reply('a1', 'u1', [], { usage: nothing, stopReason: 'error', errorMessage: '401 authentication_error' }),
        user('u2', 'a1', [{ type: 'text', text: 'make a worktree' }]),
        reply('a2', 'u2', [{ type: 'text', text: 'Done.' }]),
        user('u3', 'a2', [{ type: 'text', text: 'thanks' }]),
        // Interrupted after it was billed: a reply the developer stopped, not one that never came.
        reply('a3', 'u3', [{ type: 'thinking', thinking: '' }], { stopReason: 'aborted' }),
        user('u4', 'a3', [{ type: 'text', text: 'never mind' }]),
      ]),
    )
    expect(openers(doc!)).toEqual([
      [`${PI}:u1`, 'user'],
      [`${PI}:u1`, 'user'],
      [`${PI}:u3`, 'user'],
      [`${PI}:u4`, 'user'],
    ])
    expect(doc!.events.filter((e) => e.kind === 'assistant')).toHaveLength(2)
  })

  // A conversation the developer took back to an earlier point and went on from: one file, two leaves. The adapter
  // makes a session of each branch, the latest the session itself; an earlier branch's keeps only its own work.
  it("names each branch's messages by the entries on that branch", async () => {
    const docs = await build(
      'pi',
      file([
        user('u1', null as unknown as string, [{ type: 'text', text: 'first' }]),
        reply('a1', 'u1', [{ type: 'text', text: 'ok' }]),
        user('u2', 'a1', [{ type: 'text', text: 'try this' }]),
        reply('a2', 'u2', [{ type: 'text', text: 'tried' }]),
        user('u3', 'a1', [{ type: 'text', text: 'try that instead' }]),
        reply('a3', 'u3', [{ type: 'text', text: 'tried that' }]),
      ]),
    )
    const by = new Map(docs.map((d) => [d.sessionId, openers(d).map(([id]) => id)]))
    expect(by.get(PI)).toEqual([`${PI}:u1`, `${PI}:u3`])
    expect(by.get(`${PI}~a2`)).toEqual([`${PI}:u2`])
  })
})
