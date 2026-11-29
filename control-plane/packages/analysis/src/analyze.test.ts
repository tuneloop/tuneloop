/**
 * What the analysis loop writes for one session, before any of it is written:
 * its usage rows and their blocks, each call's block, its PR links and the
 * ticket keys its commits name.
 */
import { describe, expect, it } from 'vitest'
import type { SessionDoc, SessionEvent, ToolCall } from '@tuneloop/cp-store/session-doc'
import { analyzeSession, type CapturedRequest } from './analyze'

const usage = { input: 1, output: 1, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
const T = (s: number) => new Date(Date.UTC(2026, 10, 20, 10, 0, s))
const iso = (s: number) => T(s).toISOString()

const prompt = (text: string, s: number, requestId?: string): SessionEvent => ({
  kind: 'user',
  text,
  blocks: [{ type: 'text', text }],
  isSidechain: false,
  ts: iso(s),
  ...(requestId ? { requestId } : {}),
})
const results = (ids: string[], s: number): SessionEvent => ({
  kind: 'user',
  text: '',
  blocks: ids.map((id) => ({ type: 'tool_result', toolUseId: id, isError: false, content: 'ok' })),
  isSidechain: false,
  ts: iso(s),
})
const reply = (requestId: string | undefined, ids: string[], s: number, agentId?: string): SessionEvent => ({
  kind: 'assistant',
  blocks: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: {} })),
  usage,
  isSidechain: agentId !== undefined,
  ...(agentId ? { agentId } : {}),
  ts: iso(s),
  ...(requestId ? { requestId } : {}),
})
const shell = (id: string, command: string, raw?: string, extra: Partial<ToolCall> = {}): ToolCall => ({
  id,
  name: 'Bash',
  action: 'shell',
  input: { command },
  target: { command },
  result: { ok: true, isError: false, ...(raw !== undefined ? { raw } : {}) },
  isSidechain: false,
  ...extra,
})
const request = (id: string, s: number, costUsd: number, agentId: string | null = null): CapturedRequest => ({
  id,
  receivedAt: T(s),
  agentId,
  costUsd,
})

function doc(events: SessionEvent[], toolCalls: ToolCall[], subagents?: SessionDoc['subagents']): SessionDoc {
  return {
    id: 'claude-code:s1',
    sessionId: 's1',
    source: 'claude-code',
    provider: 'anthropic',
    models: [],
    tokens: usage,
    events,
    toolCalls,
    ...(subagents ? { subagents } : {}),
  }
}

/**
 * Two blocks, cut by a commit: [prompt, spawn, result, commit] [result, create].
 * A subagent works for the spawn call. Requests r1..r4 are the main thread's,
 * s1 the subagent's.
 */
const session = doc(
  [
    prompt('add retries', 10, 'r1'),
    reply('r1', ['spawn'], 12),
    results(['spawn'], 30),
    reply('r2', ['commit'], 32),
    results(['commit'], 40),
    reply('r3', ['create'], 42),
    prompt('look into it', 20, 's1'),
    reply('s1', [], 25, 'ag1'),
  ].map((e, i) => (i >= 6 ? { ...e, isSidechain: true, agentId: 'ag1' } : e)),
  [
    { ...shell('spawn', ''), name: 'Task', action: 'task_spawn', target: {} },
    shell('commit', 'git commit -m "AL-7: retry the upload"'),
    shell('create', 'gh pr create --title "AL-7: retries"', 'https://github.com/Acme/Widgets/pull/12\n'),
  ],
  [{ agentId: 'ag1', toolUseId: 'spawn' }],
)

describe('a captured session', () => {
  it("has a row per request, each in its reply's block", () => {
    const out = analyzeSession(session, {
      kind: 'captured',
      requests: [
        request('r1', 10, 0.1),
        request('s1', 20, 0.05, 'ag1'),
        request('r2', 30, 0.2),
        request('r3', 40, 0.3),
      ],
    })
    expect(out.blocks.map((b) => [b.startSeq, b.endSeq, b.boundaryKind])).toEqual([
      [0, 3, 'commit'],
      [4, 5, 'pr_create'],
    ])
    expect(out.usage).toEqual([
      { idx: 0, requestId: 'r1', ts: iso(10), agentId: null, costUsd: 0.1, estimated: false },
      { idx: 1, requestId: 's1', ts: iso(20), agentId: 'ag1', costUsd: 0.05, estimated: false },
      { idx: 2, requestId: 'r2', ts: iso(30), agentId: null, costUsd: 0.2, estimated: false },
      { idx: 3, requestId: 'r3', ts: iso(40), agentId: null, costUsd: 0.3, estimated: false },
    ])
    expect(out.blockUsage).toEqual([
      { usageIdx: 0, blockIdx: 0 },
      { usageIdx: 1, blockIdx: 0 },
      { usageIdx: 2, blockIdx: 0 },
      { usageIdx: 3, blockIdx: 1 },
    ])
  })

  it("puts a request the document doesn't place in the main block running when it was made", () => {
    const out = analyzeSession(session, {
      kind: 'captured',
      requests: [
        request('title', 5, 0.001), // a side call before the first block: block 0
        request('r1', 10, 0.1),
        request('retry', 41, 0.02), // a dropped retry, after the second block starts
        request('r3', 40, 0.3),
        request('sub-unanswered', 50, 0.04, 'ag1'), // the subagent's: its spawn's block
        request('stray', 50, 0.03, 'ag-unknown'), // a lineage with no spawn: by time
      ],
    })
    expect(out.blockUsage.map((b) => b.blockIdx)).toEqual([0, 0, 1, 1, 0, 1])
  })

  it("maps every call to its block by id, a Codex exec program's calls by the call they came out of", () => {
    const codex = doc(
      [prompt('go', 0, 'r1'), reply('r1', ['outer'], 1), prompt('more', 2, 'r2'), reply('r2', ['other'], 3)],
      [
        shell('outer:0', 'pnpm test', undefined, { parentId: 'outer' }),
        shell('outer:1', 'ls', undefined, { parentId: 'outer' }),
        shell('other', 'ls'),
      ],
    )
    const out = analyzeSession(codex, { kind: 'captured', requests: [] })
    // The program itself too: a reference replays a program it can't unpack as one step named by the program's id
    // (mining's plan.py), and its lines reach their block through this row.
    expect(out.blockTool).toEqual([
      { callId: 'outer:0', blockIdx: 0 },
      { callId: 'outer', blockIdx: 0 },
      { callId: 'outer:1', blockIdx: 0 },
      { callId: 'other', blockIdx: 1 },
    ])
  })

  it('links the PR it created, fills its blocks back to the start, and names the tickets its commits do', () => {
    const out = analyzeSession(session, { kind: 'captured', requests: [] })
    expect(out.prs).toEqual([
      {
        id: 'pr:acme/widgets:12',
        kind: 'pr',
        repo: 'acme/widgets',
        ident: '12',
        externalId: 'https://github.com/Acme/Widgets/pull/12',
        source: 'github',
        status: 'open',
      },
    ])
    expect(out.links).toEqual([
      { artifactId: 'pr:acme/widgets:12', role: 'created', source: 'explicit', producer: 'outcomes-git' },
      {
        artifactId: 'jira:AL-7',
        role: 'contributed',
        source: 'derived',
        confidence: 0.4,
        producer: 'outcomes-ticket',
      },
    ])
    expect(out.blockLinks).toEqual([
      {
        blockIdx: 1,
        artifactId: 'pr:acme/widgets:12',
        role: 'contributed',
        source: 'explicit',
        producer: 'outcomes-git',
      },
      {
        blockIdx: 0,
        artifactId: 'pr:acme/widgets:12',
        role: 'contributed',
        source: 'explicit',
        producer: 'outcomes-git',
      },
    ])
    expect(out.tickets).toEqual([{ id: 'jira:AL-7', key: 'AL-7' }])
  })

  it('counts a rewound branch in the partition: its replies cost money, and its prompt opens a block', () => {
    const rewound = doc(
      [
        prompt('try it this way', 0, 'r1'),
        { ...reply('r1', [], 1), abandoned: true },
        prompt('no, the other way', 2, 'r2'),
        reply('r2', [], 3),
      ].map((e, i) => (i < 2 ? { ...e, abandoned: true } : e)),
      [],
    )
    const out = analyzeSession(rewound, { kind: 'captured', requests: [request('r1', 0, 0.5), request('r2', 2, 0.25)] })
    expect(out.blocks).toHaveLength(2)
    expect(out.blockUsage.map((b) => b.blockIdx)).toEqual([0, 1])
  })
})

describe('an imported session', () => {
  it("has a row per reply, at the import's estimate, marked estimated", () => {
    const out = analyzeSession(session, { kind: 'imported', costs: [0.1, 0.2, 0.3, null] })
    expect(out.usage).toEqual([
      { idx: 0, requestId: null, ts: iso(12), agentId: null, costUsd: 0.1, estimated: true },
      { idx: 1, requestId: null, ts: iso(32), agentId: null, costUsd: 0.2, estimated: true },
      { idx: 2, requestId: null, ts: iso(42), agentId: null, costUsd: 0.3, estimated: true },
      { idx: 3, requestId: null, ts: iso(25), agentId: 'ag1', costUsd: null, estimated: true },
    ])
    expect(out.blockUsage.map((b) => b.blockIdx)).toEqual([0, 0, 1, 0])
  })
})
