/**
 * A real human turn, as against the machinery a harness sends as a "user"
 * message: enterprise's `packages/core/src/core/turns.ts`, only as much of it
 * as the block partition reads.
 *
 * Enterprise's `isRealUserEvent` is `!ev.isMeta && isRealUserText(ev.text)`: the
 * transcript's own flag for an injected message, then its `SYNTHETIC_USER_RE`
 * over the whole text with reminders stripped. Our documents are rebuilt from
 * the wire, which carries no `isMeta`, so the rule is the one the Sessions
 * drawer already uses (`hasPrompt` in `session-doc.ts`): the same expression
 * held to the start of each text block, judged block by block, plus Claude
 * Code's "Tool loaded." and image notes. A prompt typed in one message with a
 * command's echo is still the developer's there, where enterprise's
 * whole-text test would have dropped it.
 */
import { hasPrompt } from '@tuneloop/cp-store/session-doc'
import type { UserMessage } from './model'

/**
 * Claude Code's background-task event as an imported transcript records it.
 * On the wire it is a bare `<system-reminder>`, which `hasPrompt` already
 * strips (crates/core/src/turn.rs, `BackgroundEvent`).
 */
const TASK_NOTIFICATION = /^\s*<task-notification>/

/** True when a "user" event is a genuine human prompt (not injected machinery). */
export function isRealUserEvent(ev: UserMessage): boolean {
  return hasPrompt(ev) && !TASK_NOTIFICATION.test(ev.text)
}
