import { describe, expect, it } from 'vitest'
import { ratesFrom, ratesText } from './custom-rates'

describe("a custom model's rates", () => {
  it('come back from the form as they went in, the one-hour cache write included', () => {
    const saved = { input: 5, output: 25, cache_read: 0.5, cache_write_5m: 6.25, cache_write_1h: 10 }
    expect(ratesFrom('opus', ratesText(saved))).toEqual({ rates: saved, problem: null })
  })

  it('are none without both input and output, and refuse a box that is not a number', () => {
    expect(ratesFrom('m', ratesText({ input: 1, output: 2 }))).toEqual({
      rates: { input: 1, output: 2 },
      problem: null,
    })
    expect(ratesFrom('m', { ...ratesText(null), input: '1' }).rates).toBeNull()
    expect(ratesFrom('m', { ...ratesText({ input: 1, output: 2 }), cache_read: 'a lot' }).problem).toBe(
      'm: cache_read must be a number',
    )
  })
})
