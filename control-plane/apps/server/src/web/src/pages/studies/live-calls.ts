/**
 * A running run's live call list (AL-297): its latest model calls as its worker last wrote them, every 30 seconds
 * (`replay/cell.py` `Progress`), oldest first. One row a call: one step of the agent's loop, or of its grader's. The
 * tool results aren't in it: they reach the model only inside the next call. Once the run ends, its transcript takes
 * the list's place.
 */
import type { StudyRunCall } from '@/lib/api'

/** Where a call stands: still answered, answered, refused by the gateway, or broken off part way. */
export type CallState = 'answering' | 'answered' | 'refused' | 'broke'

export interface CallRow extends StudyRunCall {
  state: CallState
  /** How long its answer took; null while it is answered. */
  seconds: number | null
}

export function callRows(calls: StudyRunCall[]): CallRow[] {
  return calls.map((c) => {
    const seconds = c.ended ? Math.max(0, (Date.parse(c.ended) - Date.parse(c.at)) / 1000) : null
    const state: CallState =
      seconds === null
        ? 'answering'
        : c.status === null || c.status < 200 || c.status >= 300
          ? 'refused'
          : c.error
            ? 'broke'
            : 'answered'
    return { ...c, state, seconds }
  })
}

/** How many of its calls came before those the list holds. */
export const olderCalls = (total: number | null, calls: StudyRunCall[]) => Math.max(0, (total ?? 0) - calls.length)
