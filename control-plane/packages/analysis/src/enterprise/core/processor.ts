/**
 * The shapes enterprise's enrichment reads (`packages/core/src/core/processor.ts`
 * and `packages/core/src/llm/types.ts`), as much of them as the ported layers
 * use (docs/internal/artifacts.md §13): the ticket candidates, the owner's backlog pool,
 * and the structured model call. Enterprise's comments are kept where they say
 * what a field means.
 */
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import type { TokenUsage } from './model'

/**
 * How a session touched a ticket, strongest signal first. `sighted` is the only
 * passive one — the key was written down in a branch or commit message, not
 * acted on — and the attribution prompt treats it as evidence, not a charge.
 *
 * Two of them are not transcript signals at all:
 *
 * - `hand_linked` — a human attached the ticket to this session from the dashboard.
 *   The strongest evidence there is, and often the ONLY one: no parser can find a
 *   key nobody wrote down.
 * - `ancestor` — the ticket was never touched here; it is in the list only because
 *   a ticket that WAS hangs off it (design §4.3). It exists so the prompt can draw
 *   the full parent chain — an epic whose story this session worked on is exactly
 *   the row a reader needs to see — and, when the work genuinely spans several
 *   children, so the parent can be charged rather than the cost split by guesswork.
 *
 * Here every sighting is `sighted` and every parent `ancestor`: the Jira tool
 * calls that give the others aren't read yet (AL-307), nor are links made by
 * hand (AL-310).
 */
export type TicketTouch = 'created' | 'transitioned' | 'edited' | 'referenced' | 'sighted' | 'hand_linked' | 'ancestor'

/**
 * The developer a session is attributed to. `email` is the whole identity: the
 * login address IS the Jira address (no mapping table), which is a stated
 * decision, not an oversight.
 */
export interface SessionOwner {
  userId: string
  email: string
  name: string | null
}

/**
 * A ticket the session's OWNER had live around the time the session ran — the
 * backlog pool, offered to attribution beside the evidence-backed candidates.
 *
 * Deliberately a different type from `TicketCandidate`, not a flag on it: the two
 * lists mean different things (evidence vs possibility) and merging them is what
 * makes a model read backlog membership as proof it did that ticket's work.
 */
export interface BacklogTicket {
  /** `jira:AL-118` — the artifact id a charge would cite. */
  artifactId: string
  /** Uppercase issue key. */
  key: string
  title: string | null
  /** Normalized lifecycle state (`open` / `in_progress` / `done` / `wont_do`). */
  status: string | null
  /** Jira's own type label (`Story`, `Task`), verbatim. */
  issuetype: string | null
  /** Parent artifact id — Jira's real edge, whoever the parent is assigned to. */
  parentArtifactId: string | null
  /**
   * True when this row is an ANCESTOR of a pool member rather than an assignment of
   * the owner's own — pulled in by the climb so the hierarchy is whole.
   */
  elder: boolean
  /** Jira's `updated`, the recency the cap orders by. */
  updatedAt: string | null
  /** The parsed issue, for the status write a charge performs. */
  issue: ParsedIssue
}

/** The owner's backlog pool for one session, plus why it looks the way it does. */
export interface BacklogPool {
  tickets: BacklogTicket[]
  /** True when the cap dropped tickets — the prompt says so, so the model doesn't reason as if it saw everything. */
  truncated: boolean
  /** Why the pool is empty, when it is. Null when it has members. */
  reason: BacklogSkipReason | null
}

export type BacklogSkipReason =
  // No Jira connection, or no model to offer the pool to: no pool can exist.
  | 'no_resolver'
  | 'no_owner' // the session is not attributed to a user
  | 'no_timestamp' // the session has no start time to anchor the window to
  | 'empty' // we asked, and Jira had nothing for this person in the window
  | 'error' // the question failed (a 403, a network fault) — NOT the same as empty

/**
 * A ticket this session touched, as `outcomes-ticket` recorded it — the input to
 * LLM cost attribution (design §3b, AL-118).
 *
 * `title`/`status` are null when nothing could supply them: no connector, or a
 * 403 on the detail fetch. Such a ticket is still a candidate (excluding it would
 * guarantee zero attribution) — the prompt labels it and tells the model to judge
 * from the transcript.
 */
export interface TicketCandidate {
  artifactId: string
  /** Uppercase issue key, e.g. `AL-118`. */
  key: string
  title: string | null
  /** Normalized lifecycle state (`open` / `in_progress` / `done` / `wont_do`). */
  status: string | null
  touches: TicketTouch[]
  /** Parent artifact id, for indenting the prompt's candidate list (AL-126). Presentation only. */
  parentArtifactId?: string | null
  /** Jira's own type label (`Story`, `Sub-task`, `Epic`), verbatim. */
  issuetype?: string | null
  /**
   * Does this session already have a `session_artifacts` row for the ticket?
   * False exactly for the ancestors pulled in for context: the charging step then
   * writes the missing link itself, keeping "a charged artifact is a linked artifact".
   */
  linked?: boolean
}

/** A JSON Schema object describing the structured output a completion must return. */
export type JsonSchema = Record<string, unknown>

export interface StructuredRequest {
  system: string
  user: string
  /** JSON Schema for the result — the tool's input schema. */
  schema: JsonSchema
  /** Name of the single tool. */
  toolName: string
  maxTokens?: number
  /** Send the system prompt as a cacheable block, for a caller that repeats it (the defect agent's turns). */
  cacheSystem?: boolean
}

export interface LlmResult {
  /** The model's structured output (the tool's input), normalized by the caller. */
  data: Record<string, unknown>
  usage: TokenUsage
}

/** One structured completion per call: the output schema is one tool, and the tool's input is the result. */
export interface LlmClient {
  provider: string
  model: string
  completeStructured(req: StructuredRequest): Promise<LlmResult>
}
