/**
 * The session document as the gateway stores it (`session_blobs`), and as the readers downstream (`mining/`) read
 * it: `crates/core/src/session/model.rs`, restated. Enterprise's `model.ts` is what that was ported from; the two
 * have since parted (attachments, `abandoned`, `requestId`, `git`), and this is the side the readers were written
 * against.
 */
import type { CanonicalAction, TokenUsage } from './enterprise/core/model'

export type { CanonicalAction, TokenUsage }

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; isError: boolean; content: unknown }
  | { type: 'image'; mediaType?: string; sha256?: string }
  | { type: 'document'; mediaType?: string; sha256?: string }

interface Base {
  uuid?: string
  parentUuid?: string
  ts?: string
  isSidechain: boolean
  agentId?: string
  /** Written only when true. */
  abandoned?: true
}

/** Whose turn a message opens, as `requests.turn_kind` names the two kinds that open one. */
export type TurnKind = 'user' | 'subagent'

export interface UserMessage extends Base {
  kind: 'user'
  /** The gateway's: the request that first carried it (`requests.id`). An import's: the turn it opens or goes with,
   * named by the turn's first message, on the messages the developer sent only. */
  requestId?: string
  /** An import's: whose turn the message opens. The gateway's document has `requests.turn_kind` for that. */
  turnKind?: TurnKind
  text: string
  blocks: ContentBlock[]
}

export interface AssistantMessage extends Base {
  kind: 'assistant'
  model?: string
  blocks: ContentBlock[]
  usage: TokenUsage
  costUsd?: number
}

export interface SystemEvent extends Base {
  kind: 'system'
  logicalParentUuid?: string
  subtype?: string
  text?: string
}

export type Event = UserMessage | AssistantMessage | SystemEvent

export interface ToolCall {
  id: string
  parentId?: string
  name: string
  action: CanonicalAction
  input: unknown
  target: { paths?: string[]; command?: string }
  result: { ok: boolean; isError: boolean; raw?: unknown }
  isSidechain: boolean
  ts?: string
}

export interface SubagentMeta {
  agentId: string
  agentType?: string
  description?: string
  toolUseId?: string
}

/** `codex_session_meta` is an import's: a Codex rollout's own record of its checkout (`session_meta.git`). */
export type GitSource =
  'tuneloop_header' | 'codex_header' | 'codex_session_meta' | 'claude_code_git_status' | 'working_directory'

export interface GitStart {
  source: GitSource
  cwd?: string
  remote?: string
  branch?: string
  commit?: string
  dirty?: boolean
  dirtyFiles?: string[]
}

export interface GitState {
  start?: GitStart
}

export interface Document {
  id: string
  sessionId: string
  source: string
  provider: string
  project: { cwd?: string; repo?: string; branch?: string }
  startedAt?: string
  endedAt?: string
  models: string[]
  tokens: TokenUsage
  events: Event[]
  toolCalls: ToolCall[]
  subagents?: SubagentMeta[]
  git?: GitState
  raw: { path: string; contentHash: string }
}
