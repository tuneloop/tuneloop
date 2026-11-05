import { describe, expect, it } from 'vitest'
import type { TranscriptTool, TranscriptTurn } from '@/lib/api'
import { envBadges, replayTimeline, type EnvEntry, type SimDecision } from './replay-timeline'

const prompt = (text: string, agentId?: string): TranscriptTurn => ({
  role: 'user',
  sidechain: Boolean(agentId),
  text,
  tools: [],
  ...(agentId ? { agentId } : {}),
})
const reply = (text = 'r', agentId?: string): TranscriptTurn => ({
  role: 'assistant',
  sidechain: Boolean(agentId),
  text,
  tools: [],
  ...(agentId ? { agentId } : {}),
})
const decide = (action: string, why = ''): SimDecision => ({ action, why })

describe('replayTimeline', () => {
  const turns = [
    prompt('[Current time: Mon]\n\nThis continues an earlier session…<transcript>…</transcript>\n\nadd a parser'),
    reply('Two ways.'),
    reply('brief', 'a1'), // a subagent's: not on the timeline's thread
    prompt('[Current time: Mon]\n\nuse option 2'),
    reply('Done.'),
  ]

  it('shows each prompt as the user said it, never the history atop the first', () => {
    const t = replayTimeline(turns, ['add a parser', 'use option 2'], [])
    expect(t.items.map((x) => [x.gi, x.t.text])).toEqual([
      [0, 'add a parser'],
      [1, 'Two ways.'],
      [3, 'use option 2'],
      [4, 'Done.'],
    ])
    expect(turns[0]!.text).toContain('<transcript>')
    expect([t.tag(0), t.tag(3), t.tag(1)]).toEqual(['task', 'message 2', ''])
  })

  it("puts the simulated user's decision after each run, a skip with the decision that followed it", () => {
    const t = replayTimeline(
      turns,
      ['add a parser', 'use option 2'],
      [decide('skip', 'already done'), decide('send'), decide('end')],
    )
    expect(t.before(3).map((d) => d.action)).toEqual(['skip', 'send'])
    expect(t.before(0)).toEqual([])
    expect(t.tail.map((d) => d.action)).toEqual(['end'])
  })

  it('keeps a prompt it has no message for as the transcript has it', () => {
    const t = replayTimeline([prompt('first'), reply(), prompt('[Request interrupted by user]')], ['first'], [])
    expect(t.items.map((x) => x.t.text)).toEqual(['first', 'r', '[Request interrupted by user]'])
  })
})

describe('envBadges', () => {
  const tool = (over: Partial<TranscriptTool>): TranscriptTool => ({ name: 'Bash', action: 'shell', ok: true, ...over })
  const log: EnvEntry[] = [
    { command: 'gh pr view 3', decision: 'respond', why: 'recorded' },
    { command: 'ls', decision: 'run' },
    { command: 'Read /Users/dev/.aws/config', decision: 'no_access', read: 'cat /Users/dev/.aws/config' },
  ]

  it('marks the calls the environment answered, and only those', () => {
    const badge = envBadges(log)
    expect(badge(tool({ command: 'gh pr view 3' }))).toContain('played back')
    expect(badge(tool({ command: 'ls' }))).toBe('')
    expect(badge(tool({ name: 'Read', action: 'file_read', target: '/Users/dev/.aws/config' }))).toContain('no access')
    expect(badge(tool({ command: 'pwd' }))).toBe('')
  })
})
