/**
 * A real human turn, as against the machinery a harness sends as a "user"
 * message: enterprise's `packages/core/src/core/turns.ts`, only as much of it
 * as the block partition and the enrichment digest read.
 *
 * Enterprise's `isRealUserEvent` is `!ev.isMeta && isRealUserText(ev.text)`: the
 * transcript's own flag for an injected message, then its `SYNTHETIC_USER_RE`
 * over the whole text with reminders stripped. Our documents are rebuilt from
 * the wire, which carries no `isMeta`, so the rule is the one the Sessions
 * drawer already uses (`hasPrompt` in `session-doc.ts`): the same expression
 * held to the start of each text block, judged block by block, plus Claude
 * Code's "Tool loaded.", image notes and background-task events. A prompt
 * typed in one message with a command's echo is still the developer's there,
 * where enterprise's whole-text test would have dropped it.
 */
import { hasPrompt } from '@tuneloop/cp-store/session-doc'
import type { Session, UserMessage } from './model'

/** True when a "user" event is a genuine human prompt (not injected machinery). */
export function isRealUserEvent(ev: UserMessage): boolean {
  return hasPrompt(ev)
}

/** Strip injected <system-reminder> blocks (and the trailing space they leave). */
export function stripReminders(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

/**
 * All main-thread human turns, in order. Excludes sidechain (subagent) turns,
 * strips injected reminders, and drops Claude-injected pseudo-user turns —
 * slash-command echoes, local-command caveats/stdout, interrupts, tool
 * rejections. Those are machinery, not the human steering the agent; counting
 * them skews the opener (the first REAL prompt) and the steering signal.
 */
export function userTurns(s: Session): string[] {
  const out: string[] = []
  for (const ev of s.events) {
    if (ev.kind !== 'user' || ev.isSidechain || !isRealUserEvent(ev)) continue
    out.push(stripReminders(ev.text))
  }
  return out
}
