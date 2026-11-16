import { describe, expect, it } from 'vitest'
import { cwdsFromContent, startOfContent } from './bundle'

const lines = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

describe('where and when a transcript ran', () => {
  it('names each folder it worked in once, in order', () => {
    const claude = lines(
      { type: 'summary' },
      { type: 'user', cwd: '/w/router', timestamp: '2026-11-14T10:00:00.000Z' },
      { type: 'assistant', cwd: '/w/router/.claude/worktrees/x' },
      { type: 'user', cwd: '/w/router' },
    )
    expect(cwdsFromContent(claude)).toEqual(['/w/router', '/w/router/.claude/worktrees/x'])
    const codex = lines(
      { type: 'session_meta', payload: { cwd: '/w/app' } },
      { type: 'turn_context', payload: { cwd: '/w/app' } },
    )
    expect(cwdsFromContent(codex)).toEqual(['/w/app'])
  })

  it('begins at its first entry that says when', () => {
    expect(startOfContent(lines({ type: 'summary' }, { timestamp: '2026-11-14T10:00:00.000Z' }))).toBe(
      Date.parse('2026-11-14T10:00:00.000Z'),
    )
    expect(startOfContent(lines({ timestamp: 1_790_000_000 }))).toBe(1_790_000_000_000)
    expect(startOfContent(lines({ type: 'summary' }))).toBeNull()
  })
})
