/**
 * What a `sessions` row holds besides the document: the columns the Sessions list reads, as `router sessions` fills
 * them from a rebuild (`RebuiltSession` in `crates/core/src/session/assemble.rs`).
 */
import { stripReminders } from './conform'
import type { Document, Event, TokenUsage } from './document'

export interface Summary {
  provider: string
  startedAt: Date | null
  endedAt: Date | null
  nToolCalls: number
  models: string[]
  tokens: TokenUsage
  firstPrompt: string | null
}

export function summaryOf(doc: Document): Summary {
  return {
    provider: doc.provider,
    startedAt: doc.startedAt ? new Date(doc.startedAt) : null,
    endedAt: doc.endedAt ? new Date(doc.endedAt) : null,
    nToolCalls: doc.toolCalls.length,
    models: doc.models,
    tokens: { ...doc.tokens },
    firstPrompt: firstPrompt(doc.events),
  }
}

/**
 * A user message Claude Code wrote rather than the developer: a slash command's echo, arguments or output, the
 * local-command caveat, a skill's preamble, an interrupt, a refused tool. `is_machinery` in `assemble.rs`, every
 * marker held to the block's start, so a prompt that quotes one is still the developer's.
 */
const MACHINERY =
  /^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted|^<\/?(local-)?command-[a-z]+>|^The user doesn't want to proceed with this tool use|^Tool loaded\.$/i

/**
 * The developer's first real prompt on the main thread, on one line: `first_prompt` in `assemble.rs`, so an imported
 * session reads the same in the list as a captured one. Judged per text block, since a slash command's echo and the
 * ask typed after it can be blocks of one message.
 */
export function firstPrompt(events: Event[]): string | null {
  for (const e of events) {
    if (e.kind !== 'user' || e.isSidechain) continue
    for (const b of e.blocks) {
      if (b.type !== 'text') continue
      const text = stripReminders(b.text)
      const line = text.split(/\s+/).filter(Boolean).join(' ')
      if (line && !MACHINERY.test(text)) return line
    }
  }
  return null
}
