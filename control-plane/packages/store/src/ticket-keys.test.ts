import { describe, expect, it } from 'vitest'
import { isIssueKey, keysIn, ticketId } from './ticket-keys'

describe('ticket keys', () => {
  it('finds each key once, in order', () => {
    expect(keysIn('AL-12: fix the retry (AL-9, see AL-12)')).toEqual(['AL-12', 'AL-9'])
  })

  it('is case-sensitive by default for prose, and case-insensitive when asked (e.g. branches)', () => {
    expect(keysIn('feat/al-12-retry')).toEqual([])
    expect(keysIn('AL-12-retry')).toEqual(['AL-12'])
    expect(keysIn('feat/al-12-retry', { caseInsensitive: true })).toEqual(['AL-12'])
    expect(keysIn('al-12 and AL-12', { caseInsensitive: true })).toEqual(['AL-12'])
  })

  it('leaves out lookalikes including X86-64', () => {
    expect(keysIn('SHA-256 and UTF-8 and ISO-8601 and X86-64, then OPS-4')).toEqual(['OPS-4'])
    expect(keysIn('sha-256 x86-64 feat/ops-4', { caseInsensitive: true })).toEqual(['OPS-4'])
  })

  it('names a ticket by its uppercased key', () => {
    expect(ticketId('al-3')).toBe('jira:AL-3')
    expect(isIssueKey(' al-3 ')).toBe(true)
    expect(isIssueKey('AL3')).toBe(false)
  })
})
