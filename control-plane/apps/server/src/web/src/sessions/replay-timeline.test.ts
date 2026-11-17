import { describe, expect, it } from 'vitest'
import type { TranscriptTool, TranscriptTurn } from '@/lib/api'
import { decisionHtml, envBadges, replayTimeline, type EnvEntry, type SimDecision } from './replay-timeline'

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

  it("shows a subagent's message to the main thread as it came, never as a message sent (AL-260)", () => {
    const agent = 'Another Claude session sent a message:\n<agent-message from="a1">\nRed evidence.\n</agent-message>'
    const messaged = [
      prompt('[Current time: Mon]\n\nfix it'),
      reply('Started a helper.'),
      prompt(agent),
      reply('Noted.'),
      prompt('[Current time: Mon]\n\nthe parser'),
      reply('Fixed.'),
    ]
    const t = replayTimeline(messaged, ['fix it', 'the parser'], [decide('send'), decide('end')])
    expect(t.items.map((x) => x.t.text)).toEqual([
      'fix it',
      'Started a helper.',
      agent,
      'Noted.',
      'the parser',
      'Fixed.',
    ])
    expect([t.tag(0), t.tag(2), t.tag(4)]).toEqual(['task', '', 'message 2'])
    expect(t.before(2)).toEqual([])
    expect(t.before(4).map((d) => d.action)).toEqual(['send'])
    expect(t.tail.map((d) => d.action)).toEqual(['end'])
  })

  it('finds a long message by its start, as the page cuts a turn to its first 20,000 characters', () => {
    const long = 'x'.repeat(30000) + ' the end'
    const t = replayTimeline(
      [prompt('fix it'), reply(), prompt('[Current time: Mon]\n\n' + 'x'.repeat(20000) + ' …'), reply()],
      ['fix it', long],
      [decide('send')],
    )
    expect(t.tag(2)).toBe('message 2')
    expect(t.before(2).map((d) => d.action)).toEqual(['send'])
  })

  it('puts the decisions before a message no turn matched before the next one that matched', () => {
    const t = replayTimeline(
      [prompt('fix it'), reply(), prompt('[Current time: Mon]\n\nthe parser'), reply()],
      ['fix it', 'a message the harness never showed', 'the parser'],
      [decide('rewrite'), decide('send'), decide('end')],
    )
    expect(t.tag(2)).toBe('message 3')
    expect(t.before(2).map((d) => d.action)).toEqual(['rewrite', 'send'])
    expect(t.tail.map((d) => d.action)).toEqual(['end'])
  })

  it('keeps a prompt it has no message for as the transcript has it', () => {
    const t = replayTimeline([prompt('first'), reply(), prompt('[Request interrupted by user]')], ['first'], [])
    expect(t.items.map((x) => x.t.text)).toEqual(['first', 'r', '[Request interrupted by user]'])
  })
})

describe('decisionHtml', () => {
  it('says what a nudge is, and which message went out late (AL-264)', () => {
    expect(decisionHtml({ action: 'nudge', why: 'a plan' })).toContain('Simulated user nudges the agent to go ahead<')
    const late = (action: string) => decisionHtml({ action, why: 'applies now', script_index: 0, held: 2 })
    expect(late('send')).toContain("Simulated user sends the session's message 2, which it had skipped<")
    expect(late('rewrite')).toContain("Simulated user rewrites the session's message 2, which it had skipped<")
    expect(decisionHtml({ action: 'send', script_index: 0 })).toContain('Simulated user sends the next message<')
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
