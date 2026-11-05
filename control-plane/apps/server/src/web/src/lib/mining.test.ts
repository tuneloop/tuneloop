import { describe, expect, it } from 'vitest'
import type { TaskProgress } from './api'
import { reasonKey, stages, stopped } from './mining'

let n = 0
function task(over: Partial<TaskProgress>): TaskProgress {
  n += 1
  return {
    taskKey: `k${n}`,
    sessionId: `s${n}`,
    agentId: 'main',
    firstRequestId: `r${n}`,
    lastRequestId: `r${n}`,
    turns: 1,
    taskType: 'coding:implement',
    labels: {},
    origin: 'labels',
    firstPrompt: null,
    stage: 'snapshot',
    status: 'waiting',
    ended: false,
    reasons: [],
    droppedBy: null,
    verdictSummary: null,
    taskId: null,
    reused: false,
    ...over,
  }
}

describe('reasonKey', () => {
  it('takes out what names one task, so the same reason groups', () => {
    expect(reasonKey("subagent /root/explorer's task was sent encrypted, so nothing says what it was asked")).toBe(
      "subagent …'s task was sent encrypted, so nothing says what it was asked",
    )
    expect(reasonKey("3 of the task's own steps diverged in its checkout")).toBe(
      "… of the task's own steps diverged in its checkout",
    )
    expect(reasonKey("the task's first or last request is not in the session (r_ab12, r_cd34)")).toBe(
      "the task's first or last request is not in the session (…, …)",
    )
    expect(reasonKey('the session recorded no start (rebuilt before parse version 4?)')).toBe(
      'the session recorded no start (rebuilt before parse version …)',
    )
  })
})

describe('stopped', () => {
  it('groups the tasks that stopped or failed by stage, status and reason, most first', () => {
    const encrypted = (agent: string) =>
      task({
        stage: 'snapshot',
        status: 'dropped',
        ended: true,
        reasons: [`subagent ${agent}'s task was sent encrypted, so nothing says what it was asked`],
      })
    const list = [
      encrypted('/root/a'),
      encrypted('/root/b'),
      task({ stage: 'draft', status: 'retrying', reasons: ['TimeoutError: the gateway took too long'] }),
      task({
        stage: 'verify',
        status: 'dropped',
        ended: true,
        droppedBy: ['environment_sufficient'],
        verdictSummary: 'It needs a running database.',
      }),
      task({ stage: 'fix', status: 'out_of_rounds', ended: true }),
      task({ stage: 'snapshot', status: 'waiting' }),
      task({ stage: 'frozen', status: 'frozen', ended: true, taskId: 'tr-1' }),
    ]
    const groups = stopped(list)
    expect(groups.map((g) => [g.stage, g.status, g.label, g.tasks.length])).toEqual([
      ['snapshot', 'dropped', "subagent …'s task was sent encrypted, so nothing says what it was asked", 2],
      ['draft', 'retrying', 'TimeoutError: the gateway took too long', 1],
      ['verify', 'dropped', 'did not pass: environment sufficient', 1],
      ['fix', 'out_of_rounds', 'judged fix again after every fix round', 1],
    ])
  })

  it('keeps a reason word for word when every task in its group gave the same one', () => {
    const exited = () =>
      task({ stage: 'snapshot', status: 'gave_up', ended: true, reasons: ['RuntimeError: modal sandbox exited 137'] })
    expect(stopped([exited()]).map((g) => g.label)).toEqual(['RuntimeError: modal sandbox exited 137'])
    expect(stopped([exited(), exited()]).map((g) => g.label)).toEqual(['RuntimeError: modal sandbox exited 137'])
  })

  it("names a verifier's drop by the checks and criteria that dropped it", () => {
    const groups = stopped([
      task({ stage: 'verify', status: 'dropped', ended: true, droppedBy: ['start_clean', 'no_leakage'] }),
      task({ stage: 'verify', status: 'dropped', ended: true, droppedBy: ['no_leakage', 'start_clean'] }),
      task({ stage: 'verify', status: 'dropped', ended: true, droppedBy: [], reasons: ["the task's spec is gone"] }),
    ])
    expect(groups.map((g) => [g.label, g.tasks.length])).toEqual([
      ['did not pass: no leakage, start clean', 2],
      ["the task's spec is gone", 1],
    ])
  })
})

describe('stages', () => {
  it('counts the tasks standing at each stage, by what came of them there', () => {
    const counted = stages([
      task({ stage: 'snapshot', status: 'waiting' }),
      task({ stage: 'snapshot', status: 'dropped', ended: true }),
      task({ stage: 'snapshot', status: 'dropped', ended: true }),
      task({ stage: 'verify', status: 'running' }),
      task({ stage: 'frozen', status: 'frozen', ended: true }),
    ])
    expect(counted.map((s) => [s.stage, s.total, s.statuses])).toEqual([
      [
        'snapshot',
        3,
        [
          ['dropped', 2],
          ['waiting', 1],
        ],
      ],
      ['draft', 0, []],
      ['verify', 1, [['running', 1]]],
      ['fix', 0, []],
      ['freeze', 0, []],
      ['frozen', 1, [['frozen', 1]]],
    ])
  })
})
