/**
 * The record shapes the ported processors return: enterprise's
 * `packages/core/src/store/types.ts`, only those they use. `ArtifactKind`
 * is narrowed to the two kinds `artifacts` holds here (migration 071), and a
 * session link may carry a review's verdict, which enterprise kept only as an
 * outcome.
 */
import type { PrVerdict } from '../processors/github-pr'

export type ArtifactKind = 'pr' | 'ticket'
export type LinkSource = 'explicit' | 'transitive' | 'derived' | 'user'
export type SessionArtifactRole = 'created' | 'edited' | 'contributed' | 'reviewed'

export interface ArtifactInput {
  id: string
  kind: ArtifactKind
  repo?: string
  ident?: string
  externalId?: string
  /** github | jira | linear | asana | user | codebase-inferred | transcript | ... */
  source?: string
  title?: string
  /** PR author / ticket assignee / feature owner — the "team" artifact filter. */
  owner?: string
  complexity?: number
  /** story_points | diff_size | equal_split */
  complexityBasis?: string
  status?: string
  createdAt?: string
  /** Merge / resolve / ship date. NULL until the artifact completes. */
  completedAt?: string
  parentArtifactId?: string
  json?: unknown
}

export interface SessionArtifactInput {
  artifactId: string
  role: SessionArtifactRole
  source: LinkSource
  confidence?: number
  /** Ours: an explicit review's verdict, on its `reviewed` link. */
  verdict?: PrVerdict
}

export interface OutcomeInput {
  type: string
  /** NULL for session-level outcomes (session_success, plan_drafted, ...). */
  artifactId?: string | null
  ts?: string
}

export interface BlockArtifactInput {
  blockIdx: number
  artifactId: string
  role: SessionArtifactRole
  source?: LinkSource
  confidence?: number
}
