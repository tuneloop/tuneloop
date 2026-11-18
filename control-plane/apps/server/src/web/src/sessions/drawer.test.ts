/**
 * The transcript's blocks as the drawer and the Session Replay pages draw them:
 * how a reply's thinking sits among its tool calls and messages.
 */
import { describe, expect, it } from 'vitest'
import type { SubagentInfo, TranscriptTool, TranscriptTurn } from '@/lib/api'
import { transcriptBlocks, type Item } from './drawer'

const prompt = (text: string): TranscriptTurn => ({ role: 'user', sidechain: false, text, tools: [] })
const reply = (text: string, tools: TranscriptTool[] = [], thinking?: string): TranscriptTurn => ({
  role: 'assistant',
  sidechain: false,
  text,
  tools,
  ...(thinking !== undefined ? { thinking } : {}),
})
const calls = (...names: string[]): TranscriptTool[] => names.map((name) => ({ name, action: '', ok: true }))

function html(turns: TranscriptTurn[], subagents: SubagentInfo[] = []): string {
  const items: Item[] = turns.map((t, gi) => ({ gi, t }))
  return transcriptBlocks(subagents).scope(items, false, null).blocksHtml
}

/** Each needle's position, which must rise: the blocks read in this order. */
function inOrder(s: string, needles: string[]): void {
  let from = 0
  for (const n of needles) {
    const at = s.indexOf(n, from)
    expect(at, `"${n}" after position ${from}`).toBeGreaterThanOrEqual(0)
    from = at + n.length
  }
}

describe('thinking', () => {
  it('a turn with thinking starts a group of tool calls, its thinking folded at the head', () => {
    const out = html([
      prompt('add the test'),
      reply('', calls('Bash')),
      reply('', calls('Grep', 'Read'), 'Verify which models hit this path.'),
      // No thinking: it folds into the run, as every tool-only turn did.
      reply('', calls('Edit')),
      reply('Red for the expected reason.'),
    ])
    inOrder(out, [
      'Tool calls · 1',
      '>Bash<',
      'Tool calls · 3',
      '<div class="tx-thinking">',
      'Verify which models hit this path.',
      '>Grep<',
      '>Read<',
      '>Edit<',
      'Red for the expected reason.',
    ])
    expect(out.match(/Tool calls · /g)).toHaveLength(2)
  })

  it('each turn with thinking starts its own group', () => {
    const out = html([reply('', calls('Grep'), 'first'), reply('', calls('Read'), 'second')])
    inOrder(out, ['Tool calls · 1', 'first', '>Grep<', 'Tool calls · 1', 'second', '>Read<'])
  })

  it('a turn whose thinking was recorded empty reads as it did before', () => {
    const turns = (thinking?: string) => [prompt('go'), reply('', calls('Bash')), reply('', calls('Read'), thinking)]
    expect(html(turns(''))).toBe(html(turns()))
    expect(html(turns())).toContain('Tool calls · 2')
    expect(html(turns())).not.toContain('tx-thinking')
  })

  it("a message's thinking is folded above it", () => {
    inOrder(html([reply('Here is the diff.', calls('Bash'), 'Show the diff after fmt.')]), [
      'Assistant',
      '<div class="tx-thinking">',
      'Show the diff after fmt.',
      'Here is the diff.',
      '>Bash<',
    ])
  })

  it('the thinking of a turn that spawned a subagent comes before the spawn', () => {
    const spawn: TranscriptTool = { name: 'Agent', action: 'task_spawn', ok: true, agentId: 'a1' }
    const out = html([reply('', [spawn, ...calls('Read')], 'Hand the survey to a subagent.')], [{ agentId: 'a1' }])
    inOrder(out, ['Hand the survey to a subagent.', 'Spawned subagent', 'Tool calls · 1', '>Read<'])
  })
})
