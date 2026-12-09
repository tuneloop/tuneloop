/**
 * What a `sessions` row holds besides the document: the columns the Sessions list reads, as `router sessions` fills
 * them from a rebuild (`RebuiltSession` in `crates/core/src/session/assemble.rs`).
 */
import { isPromptText } from '@tuneloop/cp-store/session-doc'
import { stripReminders } from './conform'
import type { Document, Event, TokenUsage } from './document'
import { repoOfRemote } from './repos'

export interface Summary {
  provider: string
  startedAt: Date | null
  endedAt: Date | null
  nToolCalls: number
  models: string[]
  tokens: TokenUsage
  firstPrompt: string | null
  cwd: string | null
  repo: string | null
  branch: string | null
}

const REPO_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

export function summaryOf(doc: Document): Summary {
  const start = doc.git?.start
  const remote = start?.remote?.trim() || null
  const projectRepo = doc.project.repo
    ? (repoOfRemote(doc.project.repo) ?? (REPO_SLUG.test(doc.project.repo) ? doc.project.repo : null))
    : null
  return {
    provider: doc.provider,
    startedAt: doc.startedAt ? new Date(doc.startedAt) : null,
    endedAt: doc.endedAt ? new Date(doc.endedAt) : null,
    nToolCalls: doc.toolCalls.length,
    models: doc.models,
    tokens: { ...doc.tokens },
    firstPrompt: firstPrompt(doc.events),
    cwd: start?.cwd ?? doc.project.cwd ?? null,
    repo: repoOfRemote(remote) ?? projectRepo,
    branch: start?.branch ?? doc.project.branch ?? null,
  }
}

/**
 * The developer's first real prompt on the main thread, on one line: `first_prompt` in `assemble.rs`, so an imported
 * session reads the same in the list as a captured one. Judged per text block by the rule every reader shares
 * (`isPromptText`), since a slash command's echo and the ask typed after it can be blocks of one message.
 */
export function firstPrompt(events: Event[]): string | null {
  for (const e of events) {
    if (e.kind !== 'user' || e.isSidechain) continue
    for (const b of e.blocks) {
      if (b.type !== 'text' || !isPromptText(b.text)) continue
      return stripReminders(b.text).split(/\s+/).filter(Boolean).join(' ')
    }
  }
  return null
}
