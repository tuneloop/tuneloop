import { describe, expect, it } from 'vitest'
import { frontier, placeLabels, shortNames, sideColors, sideParts } from './sides'

const OPUS = 'claude-code/bedrock/claude-opus-5-5'
const SONNET = 'claude-code/bedrock/claude-sonnet-5-5'
const GLM = 'claude-code/fireworks/glm-5.3[1m]'

describe('sides', () => {
  it('are a model in a harness', () => {
    expect(sideParts('codex/openai/gpt-6.1-sol')).toEqual({ harness: 'codex', model: 'openai/gpt-6.1-sol' })
  })

  it('are named by their model, and by their harness too where one model runs in two', () => {
    expect([...shortNames([OPUS, GLM]).values()]).toEqual(['claude-opus-5-5', 'glm-5.3'])
    const two = shortNames([OPUS, 'codex/bedrock/claude-opus-5-5'])
    expect([...two.values()]).toEqual(['claude-opus-5-5 · Claude Code', 'claude-opus-5-5 · Codex'])
  })

  it('keep their family’s colour whatever else is run, and others take the next', () => {
    const a = sideColors([GLM, OPUS])
    const b = sideColors([SONNET, OPUS, GLM])
    expect(a.get(OPUS)).toBe(b.get(OPUS))
    expect(new Set(b.values()).size).toBe(3)
  })
})

describe('frontier', () => {
  it('is the sides no other is both cheaper than and rated above', () => {
    const p = (side: string, cost: number, elo: number) => ({ side, cost, elo, low: null, high: null, tasks: 1 })
    expect([...frontier([p('a', 1, 1000), p('b', 0.1, 990), p('c', 0.5, 980), p('d', 2, 1010)])].sort()).toEqual([
      'a',
      'b',
      'd',
    ])
  })
})

describe('placeLabels', () => {
  const bounds = { x0: 0, y0: 0, x1: 400, y1: 200 }

  it('puts a label right of its dot, or left where the right runs out of room', () => {
    const at = placeLabels(
      [
        { cx: 100, cy: 100, gap: 15, text: 'Opus 5.5' },
        { cx: 390, cy: 100, gap: 15, text: 'Sonnet 5' },
      ],
      [],
      bounds,
    )
    expect(at.map((a) => a.anchor)).toEqual(['start', 'end'])
  })

  it('moves a label off a neighbour’s label', () => {
    const at = placeLabels(
      [
        { cx: 100, cy: 100, gap: 15, text: 'Muse Spark 1.3' },
        { cx: 100, cy: 106, gap: 15, text: 'GLM 5.3' },
      ],
      [],
      bounds,
    )
    expect(at[1]).not.toEqual(at[0])
    expect(Math.abs(at[1]!.y - at[0]!.y) >= 12 || at[1]!.anchor !== at[0]!.anchor).toBe(true)
  })
})
