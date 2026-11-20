import { describe, expect, it } from 'vitest'
import { complete, entryAt, matches, suggest, type ModelChoice } from './model-suggest'

const choices: ModelChoice[] = [
  { ref: 'anthropic/claude-opus-5-5' },
  { ref: 'bedrock/claude-opus-5-5' },
  { ref: 'bedrock/claude-sonnet-5-5' },
  { ref: 'fireworks/glm-5.3' },
]
const refs = (list: ModelChoice[]) => list.map((c) => c.ref)

describe('entryAt', () => {
  it('reads the comma-separated entry under the caret, and the others', () => {
    const value = 'a/x, bed, c/z'
    expect(entryAt(value, value.indexOf('bed') + 2)).toMatchObject({ text: 'bed', others: ['a/x', 'c/z'] })
  })

  it('is empty after a trailing separator', () => {
    const value = 'a/x, b/y, '
    expect(entryAt(value, value.length)).toMatchObject({ text: '', others: ['a/x', 'b/y'] })
  })

  it('is the whole value when there is no comma', () => {
    expect(entryAt('opus', 2)).toMatchObject({ text: 'opus', others: [] })
  })
})

describe('complete', () => {
  it('replaces the last entry and leaves the caret ready for the next', () => {
    const value = 'anthropic/claude-opus-5-5, bed'
    expect(complete(value, value.length, 'bedrock/claude-opus-5-5', true)).toEqual({
      value: 'anthropic/claude-opus-5-5, bedrock/claude-opus-5-5, ',
      caret: 'anthropic/claude-opus-5-5, bedrock/claude-opus-5-5, '.length,
    })
  })

  it('replaces an entry in the middle without touching its neighbours', () => {
    const value = 'a/x,  opu , c/z'
    expect(complete(value, value.indexOf('opu') + 1, 'anthropic/claude-opus-5-5', true)).toEqual({
      value: 'a/x, anthropic/claude-opus-5-5, c/z',
      caret: 'a/x, anthropic/claude-opus-5-5'.length,
    })
  })

  it('replaces the whole value when the field holds one model', () => {
    expect(complete('opu', 3, 'anthropic/claude-opus-5-5', false)).toEqual({
      value: 'anthropic/claude-opus-5-5',
      caret: 'anthropic/claude-opus-5-5'.length,
    })
  })
})

describe('suggest', () => {
  it('matches every word typed, in any order, ignoring case', () => {
    expect(refs(suggest(choices, 'OPUS bed', []))).toEqual(['bedrock/claude-opus-5-5'])
  })

  it('reads `.` and `-` as the same, so a version can be typed either way', () => {
    expect(refs(suggest(choices, 'opus 5.5', []))).toEqual(['anthropic/claude-opus-5-5', 'bedrock/claude-opus-5-5'])
    expect(refs(suggest(choices, 'glm-5-3', []))).toEqual(['fireworks/glm-5.3'])
  })

  it('leaves out what the list already names, and offers the rest in order when nothing is typed', () => {
    expect(refs(suggest(choices, '', ['bedrock/claude-opus-5-5']))).toEqual([
      'anthropic/claude-opus-5-5',
      'bedrock/claude-sonnet-5-5',
      'fireworks/glm-5.3',
    ])
  })
})

describe('matches', () => {
  it('finds every word typed in a model picker, in any order, a version typed either way', () => {
    expect(matches('bedrock/claude-opus-5-5', 'OPUS bed')).toBe(true)
    expect(matches('bedrock/claude-opus-5-5', 'opus 5.5')).toBe(true)
    expect(matches('fireworks/glm-5.3', 'glm 5-3')).toBe(true)
    expect(matches('bedrock/claude-opus-5-5', 'opus 7')).toBe(false)
  })

  it('takes everything when nothing is typed', () => {
    expect(matches('fireworks/glm-5.3', '  ')).toBe(true)
  })
})
