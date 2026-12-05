import { describe, expect, it } from 'vitest'
import { formatBucketLabel, formatBucketTick, sharePct, usd } from './charts'

describe('charts formatting helpers', () => {
  it('formats currency with thousands separators', () => {
    expect(usd(0)).toBe('$0.00')
    expect(usd(18.4)).toBe('$18.40')
    expect(usd(1234.56)).toBe('$1,234.56')
  })

  it('guards share percentages from rounding across 0% and 100% boundaries', () => {
    expect(sharePct(0, 100)).toBe('0%')
    expect(sharePct(100, 100)).toBe('100%')
    expect(sharePct(998, 1000)).toBe('>99%')
    expect(sharePct(0.5, 200)).toBe('<1%')
    expect(sharePct(50, 100)).toBe('50%')
  })

  it('formats day, ISO week, and month buckets as calendar dates', () => {
    expect(formatBucketTick('2026-11-05')).toBe('Nov 5')
    expect(formatBucketLabel('2026-11-05')).toBe('Nov 5, 2026')
    expect(formatBucketTick('2026-W30')).toBe('Jul 20')
    expect(formatBucketLabel('2026-W30')).toBe('Jul 20 – Jul 26, 2026')
    expect(formatBucketTick('2026-07')).toBe("Jul '26")
    expect(formatBucketLabel('2026-07')).toBe('Jul 2026')
  })
})
