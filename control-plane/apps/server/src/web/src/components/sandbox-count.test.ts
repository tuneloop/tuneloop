import { describe, expect, it } from 'vitest'
import { countOnPick } from './sandbox-count'

const DEFAULTS = { kubernetes: 4, docker: 1, modal: 4 }

describe('"Sandboxes at once" as the provider changes (AL-292)', () => {
  it('moves with the provider while it is the last one’s own count', () => {
    expect(countOnPick('4', 'kubernetes', 'docker', DEFAULTS)).toBe('1')
    expect(countOnPick('1', 'docker', 'modal', DEFAULTS)).toBe('4')
  })

  it('keeps a count of the user’s own', () => {
    expect(countOnPick('3', 'kubernetes', 'docker', DEFAULTS)).toBe('3')
    expect(countOnPick('2', 'docker', 'modal', DEFAULTS)).toBe('2')
  })
})
