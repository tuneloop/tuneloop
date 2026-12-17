/** `router labels` as the idle pass runs it (docs/internal/artifacts.md §13): its flags, and what it printed. */
import { describe, expect, it } from 'vitest'
import { parseLabels, routerLabeller, type Ran } from './router-labels'

const ran = (over: Partial<Ran>): Ran => ({ stdout: '', stderr: '', code: null, ...over })

describe('routerLabeller', () => {
  it("labels one session's main-thread turns, keeping answers, without waiting on another run", async () => {
    const calls: Array<{ bin: string; args: string[] }> = []
    const label = routerLabeller({
      bin: '/usr/local/bin/router',
      run: async (bin, args) => {
        calls.push({ bin, args })
        return ran({
          stdout: JSON.stringify({
            fingerprint: 'f',
            spent_usd: 0.002,
            sessions: { s1: { r1: { task_type: 'coding:review' }, r2: null } },
          }),
        })
      },
    })
    const answer = await label('org_a', 's1')
    expect(calls).toEqual([
      {
        bin: '/usr/local/bin/router',
        args: ['labels', '--org', 'org_a', '--sessions', 's1', '--keep-answers', '--main-thread', '--no-wait'],
      },
    ])
    // A turn nobody labelled stays, as null: it opened a turn, unlike a message absent here.
    expect(answer).toEqual({
      kind: 'labelled',
      labels: new Map([
        ['r1', { task_type: 'coding:review' }],
        ['r2', null],
      ]),
      spentUsd: 0.002,
    })
  })

  it('no binary on this machine reads as no classifier, so the ticket call still runs', async () => {
    const label = routerLabeller({ bin: 'router', run: async () => ran({ code: 'ENOENT' }) })
    expect(await label('org_a', 's1')).toEqual({ kind: 'refused', reason: 'router is not installed here' })
  })

  it('a run that fails throws, with the end of what it said', async () => {
    const label = routerLabeller({
      bin: 'router',
      run: async () => ran({ code: 1, stderr: 'Error: connecting to postgres: refused' }),
    })
    await expect(label('org_a', 's1')).rejects.toThrow(
      'router labels failed (1): Error: connecting to postgres: refused',
    )
  })
})

describe('parseLabels', () => {
  it('reads a refusal and a busy answer', () => {
    expect(parseLabels('{"refused": "the organization publishes no classifier"}', 's1')).toEqual({
      kind: 'refused',
      reason: 'the organization publishes no classifier',
    })
    expect(parseLabels('{"busy": "another run is labelling this organization"}', 's1')).toEqual({ kind: 'busy' })
  })

  it('a session the answer does not name has no labels', () => {
    expect(parseLabels('{"fingerprint": "f", "sessions": {}}', 's1')).toEqual({
      kind: 'labelled',
      labels: new Map(),
      spentUsd: 0,
    })
  })
})
