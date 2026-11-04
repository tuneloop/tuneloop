import { describe, expect, it } from 'vitest'
import type { TranscriptTurn } from '@/lib/api'
import type { Item } from './drawer'
import { placeTask, type TaskSpan } from './task-session'

const prompt = (requestId?: string, agentId?: string): TranscriptTurn => ({
  role: 'user',
  sidechain: Boolean(agentId),
  text: 'p',
  tools: [],
  ...(requestId ? { requestId } : {}),
  ...(agentId ? { agentId } : {}),
})
const reply = (): TranscriptTurn => ({ role: 'assistant', sidechain: false, text: 'r', tools: [] })
const items = (turns: TranscriptTurn[]): Item[] => turns.map((t, gi) => ({ gi, t }))
const span = (over: Partial<TaskSpan> = {}): TaskSpan => ({
  agentId: 'main',
  firstRequestId: 'q2',
  lastRequestId: 'q3',
  followUps: [],
  given: new Map(),
  ...over,
})

describe('placeTask', () => {
  const thread = items([
    prompt('q1'),
    reply(), // 0, 1: before the task
    prompt('q2'),
    reply(), // 2: its first message
    prompt('q3'),
    reply(), // 4: its last request
    prompt(),
    reply(), // 6: a message no request carried first (an interrupt's): still the last request's
    prompt('q4'),
    reply(), // 8: the next prompt, after the task
  ])

  it('runs from its first request to the next prompt after its last', () => {
    expect(placeTask(thread, span())).toEqual({ start: 2, end: 8, followUps: [] })
  })

  it('numbers the later messages the replay plays, within the task only', () => {
    expect(placeTask(thread, span({ followUps: ['q1', 'q3', 'q4'] }))?.followUps).toEqual([{ k: 4, n: 1 }])
  })

  it('runs to the thread’s end when nothing follows its last request', () => {
    expect(placeTask(thread, span({ lastRequestId: 'q4' }))).toMatchObject({ start: 2, end: 10 })
  })

  it('is unplaced when its first request is not in the transcript', () => {
    expect(placeTask(thread, span({ firstRequestId: 'q9' }))).toBeNull()
  })

  it("is a subagent's whole run", () => {
    const run = items([prompt(undefined, 'a1'), reply(), reply()])
    expect(placeTask(run, span({ agentId: 'a1' }))).toEqual({ start: 0, end: 3, followUps: [] })
  })
})
