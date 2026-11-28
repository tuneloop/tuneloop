import { describe, expect, it } from 'vitest'
import { isRealUserEvent } from './turns'
import type { UserMessage } from './model'

const user = (text: string): UserMessage =>
  ({ kind: 'user', isSidechain: false, text, blocks: [{ type: 'text', text }] }) as UserMessage

describe('isRealUserEvent', () => {
  it('takes a typed prompt', () => {
    expect(isRealUserEvent(user('fix the retry path'))).toBe(true)
  })

  it("leaves out Claude Code's background-task event in its wire form", () => {
    expect(
      isRealUserEvent(
        user(
          '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.\n</system-reminder>',
        ),
      ),
    ).toBe(false)
  })

  // An imported Claude Code transcript records the same event as a <task-notification> (crates/core/src/turn.rs,
  // `BackgroundEvent`): nobody typed it, so it opens no block.
  it('leaves out the same event in its transcript form', () => {
    expect(
      isRealUserEvent(
        user(
          '<task-notification>\n<task-id>b7q2xk</task-id>\n<status>completed</status>\n<summary>Background command "cargo test" completed</summary>\n</task-notification>',
        ),
      ),
    ).toBe(false)
  })
})
