/**
 * Enterprise's `packages/core/src/processors/outcomes-git.ts`: the PRs a session
 * created, merged or explicitly reviewed, and the backward block fill.
 *
 * Ported as a pure function of the session. Enterprise's processor also asked
 * GitHub for each PR's live state (`enrichPrArtifact`); here a PR's details are
 * `pull_requests`', joined in when its row is written (`store.ts`), so each
 * artifact returned is the base row. Its `version` is not carried: what is
 * analysed is versioned as a whole (`ANALYSIS_VERSION`). Each `reviewed` link
 * carries its verdict (ours), since there is no outcomes table here to hold
 * `pr_approved` and `pr_changes_requested`; the outcomes are still returned, as
 * enterprise returns them.
 *
 * Enterprise's comment, as it stands there:
 *
 * Static + network extractor: detect commits and PRs from the transcript, then
 * query the GitHub App API for live PR status (degrades gracefully when the App
 * is not configured). A commit with no resolvable SHA yields a session-level
 * `commit_pushed` outcome with no artifact — the nullable-artifact case from
 * the data model.
 *
 * Post-hoc status transitions (a PR merging AFTER its session was analyzed) are
 * owned by the GitHub webhook path (apps/worker/github-webhook.ts), which is
 * why this processor no longer carries a refresh() hook.
 *
 * Also detects EXPLICIT reviews (Layer 1): a `gh pr review` / GitHub MCP review
 * tool is a deterministic "this session reviewed PR X" — linked here as
 * `reviewed` (source='explicit', confidence 1.0) with a verdict outcome. (The
 * softer, LLM-derived Layer 2 lives in `enrich-session`; it defers to this one.)
 * PRs a session only READ — without an explicit review — are still left to Layer 2.
 */
import { attributeBlocksToPrs, blockMembership, deterministicBlocks } from '../core/blocks'
import type { Session } from '../core/model'
import type { ArtifactInput, BlockArtifactInput, OutcomeInput, SessionArtifactInput } from '../store/types'
import { parsePrRefs, prArtifactBase, stripInertRegions } from './github-pr'
import type { PrVerdict } from './github-pr'

// Re-exported so existing tests (and any importer) keep their import path stable.
export { stripInertRegions } from './github-pr'

export interface OutcomesGitResult {
  artifacts: ArtifactInput[]
  sessionArtifacts: SessionArtifactInput[]
  outcomes: OutcomeInput[]
  blockArtifacts: BlockArtifactInput[]
}

export const outcomesGit = {
  name: 'outcomes-git',
  run(ctx: { session: Session }): OutcomesGitResult {
    const { session } = ctx
    const artifacts: ArtifactInput[] = []
    const sessionArtifacts: SessionArtifactInput[] = []
    const outcomes: OutcomeInput[] = []

    // A commit with no resolvable SHA: a session-level outcome with no artifact.
    let committed = false
    for (const t of session.toolCalls) {
      if (t.action === 'shell' && typeof t.target.command === 'string') {
        // Match the executable skeleton so fixture/doc text isn't counted.
        if (/\bgit\b[^\n]*\bcommit\b/.test(stripInertRegions(t.target.command))) {
          committed = true
          break
        }
      }
    }
    if (committed) outcomes.push({ type: 'commit_pushed', artifactId: null, ts: session.endedAt })

    // Only attribute PRs this session actually created/merged — NOT ones it merely
    // read (those are handled, gated on the review use-case, by enrich-session).
    const refs = parsePrRefs(session)
    const mutating = refs.filter((r) => r.kind === 'create' || r.kind === 'merge')
    const byId = new Map<string, (typeof mutating)[number]>()
    for (const r of mutating) if (!byId.has(r.id)) byId.set(r.id, r)

    for (const ref of byId.values()) {
      const art = prArtifactBase(ref)
      artifacts.push(art)
      sessionArtifacts.push({ artifactId: ref.id, role: 'created', source: 'explicit' })
      outcomes.push({ type: 'pr_created', artifactId: ref.id, ts: session.endedAt })
      if (art.status === 'merged' || art.completedAt) {
        outcomes.push({ type: 'pr_merged', artifactId: ref.id, ts: art.completedAt })
      }
    }

    const blocks = deterministicBlocks(session)
    const tool = blocks.length ? blockMembership(session, blocks).tool : []
    const blockArtifacts: BlockArtifactInput[] = []

    // Layer 1 — EXPLICIT reviews (`gh pr review` / MCP review tool). Deterministic, so
    // the link is source='explicit', confidence 1.0. Self-created PRs are excluded (you
    // don't "review" your own PR here). enrich-session's derived Layer 2 skips any PR
    // linked here. Block-grain cost is assigned below, alongside created PRs.
    const mutatingIds = new Set(mutating.map((r) => r.id))
    const reviewed = new Map<string, { ref: (typeof refs)[number]; verdict?: PrVerdict }>()
    for (const r of refs) {
      if (r.kind !== 'review' || mutatingIds.has(r.id)) continue
      const prev = reviewed.get(r.id)
      // Keep a decisive verdict (approved / changes_requested) over a bare comment.
      if (!prev || rankVerdict(r.verdict) > rankVerdict(prev.verdict))
        reviewed.set(r.id, { ref: r, verdict: r.verdict })
    }
    for (const [id, { ref, verdict }] of reviewed) {
      artifacts.push(prArtifactBase(ref))
      sessionArtifacts.push({
        artifactId: id,
        role: 'reviewed',
        source: 'explicit',
        confidence: 1,
        ...(verdict ? { verdict } : {}),
      })
      outcomes.push({ type: 'pr_reviewed', artifactId: id, ts: session.endedAt })
      if (verdict === 'approved') outcomes.push({ type: 'pr_approved', artifactId: id, ts: session.endedAt })
      else if (verdict === 'changes_requested')
        outcomes.push({ type: 'pr_changes_requested', artifactId: id, ts: session.endedAt })
    }

    // Block→PR — ONE backward-fill over both event kinds, so every block belongs to
    // exactly one PR under one role (1-1): each block is attributed to the NEXT event
    // at/after it — `gh pr create`/`merge` → `contributed` (the work producing the PR,
    // incl. the blocks leading up to it); `gh pr review` → `reviewed` (the reading/
    // analysis leading up to posting the review). Because `gh pr review` is now a block
    // boundary (deterministicBlocks), a review and a later create never collapse into
    // one block. A create/merge + review in the SAME message go to production (create/
    // merge dominate). Blocks after the last event stay unattributed, as for create-only.
    if (blocks.length) {
      const anchors = new Map<number, string>()
      const roleOf = new Map<string, 'contributed' | 'reviewed'>()
      for (const ref of mutating) {
        const bi = tool[ref.toolIndex]
        if (bi != null) {
          anchors.set(bi, ref.id)
          roleOf.set(ref.id, 'contributed')
        }
      }
      for (const [id, { ref }] of reviewed) {
        const bi = tool[ref.toolIndex]
        if (bi != null && !anchors.has(bi)) {
          anchors.set(bi, id)
          roleOf.set(id, 'reviewed')
        } // create/merge on a shared block wins
      }
      for (const { blockIdx, artifactId } of attributeBlocksToPrs(blocks, anchors)) {
        const role = roleOf.get(artifactId)!
        blockArtifacts.push({
          blockIdx,
          artifactId,
          role,
          source: 'explicit',
          ...(role === 'reviewed' ? { confidence: 1 } : {}),
        })
      }
    }

    return { artifacts, sessionArtifacts, outcomes, blockArtifacts }
  },
}

/** A decisive verdict (approved / changes_requested) outranks a bare comment. */
function rankVerdict(v?: PrVerdict): number {
  return v && v !== 'commented' ? 1 : 0
}
