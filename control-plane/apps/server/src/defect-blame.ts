/**
 * Blame evidence for defect-origin tracing (docs/internal/metrics.md §6): enterprise's
 * apps/worker/src/defect-blame.ts, ported. One change: the fix's merge commit
 * comes from GraphQL's `mergeCommit`, since REST API version 2026-03-10 no
 * longer returns `merge_commit_sha` (migrations/072_pr_base_sha.sql).
 *
 * Answers, deterministically: for every line the fix removed (and the context
 * around what it changed), which commit — and which PR, when one exists —
 * authored that line in the code the fix was applied to?
 *
 * Mechanics, chosen for exactness across all merge strategies:
 *   - The diff is the fix's LANDED RANGE (`preFixSha...postFixSha`) — not the
 *     PR's own diff, whose merge base can be stale. Merge and squash commits
 *     expose that range directly; a rebased PR is reconstructed by walking
 *     its contiguous first-parent commits. Old-side line numbers then align
 *     1:1 with a blame of `preFixSha`.
 *   - Blame is GitHub's GraphQL blame (git blame under the hood — follows
 *     renames), one query per touched file, then one for the associated PRs
 *     of the commits that own the fix's lines (enterprise asked for every
 *     range's PRs in the blame, past GitHub's limit on a large file). A file
 *     GitHub fails to blame is left out, its removed lines voting for no one.
 *   - Commit → PR: earliest-merged associated PR in the same repo that merged
 *     before the fix — the innermost PR of a stack (a commit reachable from a
 *     stacked child and its parent PR lists both; the child is where the code
 *     was authored and reviewed). No survivor → the commit itself is the origin.
 *   - Refactor masking (`git blame -w` in spirit): before the concentration
 *     gate trusts its top target, each blamed line is verified AUTHORED by its
 *     commit — added with no normalized-identical removed twin in the same
 *     commit's patch. A masked line re-blames at the masking commit's parent
 *     (content-located, bounded hops); still masked → kept but marked
 *     `viaRefactor` and excluded from gate votes.
 *
 */
import { TRACE_MIN_LINES, TRACE_MIN_SHARE } from '@tuneloop/cp-store/defects'
import { isGeneratedFile, normalizeLine } from '@tuneloop/cp-store/lines'
import type { GithubApi } from './github-api'

/** The log calls the trace makes: a Fastify logger, or a silent one in tests. */
export interface Logger {
  debug(msg: string): void
  info(msg: string): void
  warn(msg: string): void
  error(msg: string): void
}

export interface BlameDeps {
  github: GithubApi
  log: Logger
}

export interface FixCoord {
  repoOwner: string
  repoName: string
  number: number
  mergedAt: string
}

/** A PR derived from a blamed commit's associations. */
export interface BlamePr {
  repoOwner: string
  repoName: string
  number: number
  title: string | null
  mergedAt: string
}

/** One pre-fix line of the landed diff, annotated with its blame. */
export interface BlamedLine {
  /** Old-side path (the rename-aware pre-fix path). */
  path: string
  /** 1-based line number in the pre-fix file. */
  oldLine: number
  text: string
  kind: 'removed' | 'context'
  sha: string
  committedDate: string | null
  messageHeadline: string | null
  /** Null = no surviving associated PR: the commit itself is the origin. */
  pr: BlamePr | null
  /** The last toucher was a refactor/move and the true author could not be
   *  resolved within the hop budget — visible evidence, never a gate vote. */
  viaRefactor?: boolean
}

/** One aggregated origin candidate: a PR, or a bare commit with no PR. */
export interface BlameTarget {
  kind: 'pr' | 'commit'
  pr?: BlamePr
  sha?: string
  committedDate?: string | null
  messageHeadline?: string | null
  removedLines: number
  contextLines: number
}

export interface BlameEvidence {
  mergeSha: string
  preFixSha: string
  /** Every parsed row of the landed diff, for rendering (added rows carry no blame). */
  files: ParsedFile[]
  /** Blamed pre-fix lines (meaningful removed + context rows only). */
  lines: BlamedLine[]
  /** Aggregated candidates, most removed lines first. viaRefactor lines don't vote. */
  targets: BlameTarget[]
  /**
   * The gate's denominator: meaningful removed lines that received a blame, viaRefactor ones included, and those of
   * `unblamedPaths`, which vote for no one.
   */
  removedTotal: number
  /** Paths skipped as noise or unblameable, for honest logging/rendering. */
  skipped: string[]
  /** Paths GitHub failed to blame (also in `skipped`): left out, as the trace records. */
  unblamedPaths: string[]
}

// ---------------------------------------------------------------------------
// pure: landed-diff parsing
// ---------------------------------------------------------------------------

export interface ParsedRow {
  marker: '+' | '-' | ' '
  /** 1-based old-side line number; null for added rows. */
  oldLine: number | null
  text: string
}

export interface ParsedHunk {
  header: string
  rows: ParsedRow[]
}

export interface ParsedFile {
  /** Pre-fix path (previous_filename on renames) — what blame is asked about. */
  oldPath: string
  newPath: string
  hunks: ParsedHunk[]
}

/** A REST commit's `files[]` entry — the landed diff, one patch per file. */
export interface CommitFile {
  filename: string
  previous_filename?: string
  status?: string
  patch?: string
}

/** Lockfiles, minified/generated artifacts, vendored trees: their lines are
 *  churned mechanically and would drown the gate in meaningless authorship. */
export function isNoisePath(path: string): boolean {
  if (isGeneratedFile(path)) return true
  return (
    /(^|\/)(dist|build|out|vendor|node_modules|__snapshots__)\//.test(path) ||
    /\.(min\.[a-z]+|map|snap|svg|lock)$/.test(path)
  )
}

/** Parse the landed diff's per-file patches, tracking old-side line numbers. */
export function parseCommitFiles(files: CommitFile[]): { parsed: ParsedFile[]; skipped: string[] } {
  const parsed: ParsedFile[] = []
  const skipped: string[] = []
  for (const f of files) {
    if (!f.patch) {
      skipped.push(f.filename)
      continue
    }
    if (isNoisePath(f.filename)) {
      skipped.push(f.filename)
      continue
    }
    // A brand-new file has no pre-fix side to blame; its bug cannot have been
    // introduced in it earlier. Parsed anyway (the rendered fix should show
    // it), but oldPath keeps the new name and no rows carry old numbers.
    const oldPath = f.previous_filename ?? f.filename
    const hunks: ParsedHunk[] = []
    let cur: ParsedHunk | null = null
    let oldLine = 0
    for (const raw of f.patch.split('\n')) {
      const hm = raw.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/)
      if (hm) {
        oldLine = Number(hm[1])
        cur = { header: raw, rows: [] }
        hunks.push(cur)
        continue
      }
      if (!cur) continue
      const marker = raw[0]
      if (marker === '+') {
        cur.rows.push({ marker, oldLine: null, text: raw.slice(1) })
      } else if (marker === '-') {
        cur.rows.push({ marker, oldLine, text: raw.slice(1) })
        oldLine++
      } else if (marker === ' ' || raw === '') {
        cur.rows.push({ marker: ' ', oldLine, text: raw.slice(1) })
        oldLine++
      }
      // '\ No newline at end of file' and anything else: ignored.
    }
    if (hunks.length) parsed.push({ oldPath, newPath: f.filename, hunks })
  }
  return { parsed, skipped }
}

/** The meaningful pre-fix rows a file contributes to blame (deduped by line). */
export function blameableRows(
  file: ParsedFile,
  isNew: boolean,
): Array<{ oldLine: number; text: string; kind: 'removed' | 'context' }> {
  if (isNew) return []
  const out: Array<{ oldLine: number; text: string; kind: 'removed' | 'context' }> = []
  const seen = new Set<number>()
  for (const h of file.hunks) {
    for (const r of h.rows) {
      if (r.oldLine == null || seen.has(r.oldLine)) continue
      if (!normalizeLine(r.text)) continue
      seen.add(r.oldLine)
      out.push({ oldLine: r.oldLine, text: r.text, kind: r.marker === '-' ? 'removed' : 'context' })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// pure: commit → PR resolution and target aggregation
// ---------------------------------------------------------------------------

export interface AssociatedPrNode {
  number: number
  title?: string | null
  mergedAt?: string | null
  repository?: { nameWithOwner?: string | null } | null
}

/**
 * The PR a blamed commit belongs to: merged, same repo, merged at or before
 * the fix, not the fix itself — earliest merged wins (the innermost PR of a
 * stack: #94 over the #66 that carried it to main). Null → commit-only origin.
 */
export function pickAssociatedPr(nodes: AssociatedPrNode[], fix: FixCoord): BlamePr | null {
  const repo = `${fix.repoOwner}/${fix.repoName}`.toLowerCase()
  let best: BlamePr | null = null
  // By the clock, not the string: GraphQL's `2026-07-24T00:00:00Z` and a stored `…00.000Z` are the same moment.
  const fixAt = Date.parse(fix.mergedAt)
  for (const n of nodes) {
    if (!n.mergedAt || n.number === fix.number) continue
    if ((n.repository?.nameWithOwner ?? '').toLowerCase() !== repo) continue
    if (Date.parse(n.mergedAt) > fixAt) continue
    if (!best || Date.parse(n.mergedAt) < Date.parse(best.mergedAt)) {
      best = {
        repoOwner: fix.repoOwner,
        repoName: fix.repoName,
        number: n.number,
        title: n.title ?? null,
        mergedAt: n.mergedAt,
      }
    }
  }
  return best
}

export function targetKey(t: { pr?: BlamePr | null; sha?: string }): string {
  return t.pr ? `pr:${t.pr.repoOwner}/${t.pr.repoName}#${t.pr.number}`.toLowerCase() : `commit:${t.sha}`
}

/** Group blamed lines into origin candidates. viaRefactor lines never vote. */
export function aggregateTargets(lines: BlamedLine[]): BlameTarget[] {
  const byKey = new Map<string, BlameTarget>()
  for (const l of lines) {
    if (l.viaRefactor) continue
    const key = targetKey(l)
    let t = byKey.get(key)
    if (!t) {
      t = l.pr
        ? { kind: 'pr', pr: l.pr, removedLines: 0, contextLines: 0 }
        : {
            kind: 'commit',
            sha: l.sha,
            committedDate: l.committedDate,
            messageHeadline: l.messageHeadline,
            removedLines: 0,
            contextLines: 0,
          }
      byKey.set(key, t)
    }
    if (l.kind === 'removed') t.removedLines++
    else t.contextLines++
  }
  return [...byKey.values()].sort((a, b) => b.removedLines - a.removedLines || b.contextLines - a.contextLines)
}

/**
 * The deterministic gate: the top target owns ≥ minLines removed lines AND
 * ≥ minShare of all blamed removed lines. Context lines are hints for the
 * LLM, never votes. Fires for commits as well as PRs — "the initial commit
 * wrote this" is a deterministic answer, not a trace failure.
 */
export function concentrationGate(
  targets: BlameTarget[],
  removedTotal: number,
  min: { lines: number; share: number } = { lines: TRACE_MIN_LINES, share: TRACE_MIN_SHARE },
): BlameTarget | null {
  const top = targets[0]
  if (!top || removedTotal === 0) return null
  if (top.removedLines < min.lines) return null
  if (top.removedLines / removedTotal < min.share) return null
  return top
}

/**
 * Authorship check for one blamed line against its commit's own patch for that
 * path: authored iff the patch ADDS the line (normalized) with no normalized-
 * identical REMOVED twin — a reformat or a move has a twin, genuine logic has
 * none. Null patch (file missing from the commit, patch too large) → unverifiable,
 * treated as authored (blame stands).
 */
export function isAuthoredByPatch(patch: string | null | undefined, lineText: string): boolean {
  if (!patch) return true
  const norm = normalizeLine(lineText)
  if (!norm) return true
  let added = false
  let removedTwin = false
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('+') && !raw.startsWith('+++') && normalizeLine(raw.slice(1)) === norm) added = true
    else if (raw.startsWith('-') && !raw.startsWith('---') && normalizeLine(raw.slice(1)) === norm) removedTwin = true
  }
  return added && !removedTwin
}

/** Locate `text` (normalized) in a file body; null when absent or ambiguous —
 *  an ambiguous match must not re-attribute a line (correctness over coverage). */
export function locateLine(body: string, text: string): number | null {
  const norm = normalizeLine(text)
  if (!norm) return null
  let found: number | null = null
  const lines = body.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (normalizeLine(lines[i]!) === norm) {
      if (found != null) return null
      found = i + 1
    }
  }
  return found
}

// ---------------------------------------------------------------------------
// pure: rendering (the LLM's and the drawer's view of the evidence)
// ---------------------------------------------------------------------------

function annotation(l: BlamedLine | undefined): string {
  if (!l) return ''
  const mask = l.viaRefactor ? '; last touch was a refactor/move, true author unresolved' : ''
  const label = l.pr
    ? `#${l.pr.number}${l.pr.title ? ` "${l.pr.title}"` : ''} ${l.pr.mergedAt.slice(0, 10)}`
    : `commit ${l.sha.slice(0, 7)}${l.messageHeadline ? ` "${l.messageHeadline}"` : ''} ${(l.committedDate ?? '').slice(0, 10)} — no PR`
  return `   [${label}${mask}]`
}

/**
 * The fix's landed diff with per-line blame annotations — what the veto and
 * the agent read. Hunks with removed lines render first; `maxChars` clips the
 * whole with an explicit truncation marker (the agent can expand_context).
 * `display: true` renders for the DRAWER instead: no blame annotations, no
 * agent-tool phrasing, no skipped-files note — a plain unified diff.
 */
export function renderAnnotatedDiff(evidence: BlameEvidence, maxChars: number, opts?: { display?: boolean }): string {
  const display = !!opts?.display
  const byLine = new Map<string, BlamedLine>()
  for (const l of evidence.lines) byLine.set(`${l.path}:${l.oldLine}`, l)
  const chunks: Array<{ hasRemoved: boolean; text: string }> = []
  for (const f of evidence.files) {
    for (const h of f.hunks) {
      const out: string[] = [`### ${f.oldPath === f.newPath ? f.newPath : `${f.oldPath} → ${f.newPath}`}`, h.header]
      let hasRemoved = false
      for (const r of h.rows) {
        if (r.marker === '-') hasRemoved = true
        const ann = !display && r.oldLine != null ? annotation(byLine.get(`${f.oldPath}:${r.oldLine}`)) : ''
        const no = r.oldLine != null ? String(r.oldLine).padStart(5) : '     '
        out.push(`${r.marker}${no}| ${r.text}${ann}`)
      }
      chunks.push({ hasRemoved, text: out.join('\n') })
    }
  }
  chunks.sort((a, b) => Number(b.hasRemoved) - Number(a.hasRemoved))
  const parts: string[] = []
  let used = 0
  let dropped = 0
  for (const c of chunks) {
    if (used + c.text.length > maxChars) {
      dropped++
      continue
    }
    used += c.text.length
    parts.push(c.text)
  }
  if (dropped) {
    parts.push(
      display
        ? `… ${dropped} more hunk(s) not shown`
        : `…[${dropped} hunk(s) omitted for length — use expand_context to read more]`,
    )
  }
  if (!display && evidence.skipped.length) parts.push(`(files without evidence: ${evidence.skipped.join(', ')})`)
  return parts.join('\n\n')
}

/** One target as a prompt line: "#94 "feat: …" merged 2026-07-24 — 12 removed + 3 context lines". */
export function renderTarget(t: BlameTarget): string {
  const who =
    t.kind === 'pr'
      ? `PR #${t.pr!.number}${t.pr!.title ? ` "${t.pr!.title}"` : ''} merged ${t.pr!.mergedAt.slice(0, 10)}`
      : `commit ${t.sha!.slice(0, 7)}${t.messageHeadline ? ` "${t.messageHeadline}"` : ''} (${(t.committedDate ?? '').slice(0, 10)}, belongs to no PR)`
  return `${who} — ${t.removedLines} removed + ${t.contextLines} context line(s)`
}

// ---------------------------------------------------------------------------
// GitHub plumbing (thin, all failures degrade)
// ---------------------------------------------------------------------------

/**
 * The blame alone. Enterprise's query also asked for every range's PRs, which on a large file runs past GitHub's own
 * limit (AL-317: 907 ranges of an 8,990-line file, an error page at 11 s; 3.2 s without them). The PRs are looked up
 * after, for the few commits that own the lines a caller wants (`PRS_QUERY`).
 */
const BLAME_QUERY = `
query ($owner: String!, $name: String!, $oid: GitObjectID!, $path: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        blame(path: $path) {
          ranges {
            startingLine
            endingLine
            commit { oid committedDate messageHeadline }
          }
        }
      }
    }
  }
}`

/** The most commits one PR lookup asks about. */
const PRS_PER_QUERY = 25

/** Each of `count` commits' associated PRs, one aliased field per commit: `c0`, `c1`, …. */
function prsQuery(count: number): string {
  const ids = Array.from({ length: count }, (_, i) => `c${i}`)
  return `
query ($owner: String!, $name: String!, ${ids.map((c) => `$${c}: GitObjectID!`).join(', ')}) {
  repository(owner: $owner, name: $name) {
${ids
  .map(
    (c) =>
      `    ${c}: object(oid: $${c}) { ... on Commit { associatedPullRequests(first: 5) { nodes { number title mergedAt repository { nameWithOwner } } } } }`,
  )
  .join('\n')}
  }
}`
}

interface BlameRange {
  startingLine: number
  endingLine: number
  commit: {
    oid: string
    committedDate?: string | null
    messageHeadline?: string | null
    associatedPullRequests?: { nodes?: AssociatedPrNode[] | null } | null
  }
}

/** Each commit's associated PRs, by sha, batched. A GitHub error throws, as the blame's does. */
async function associatedPrs(
  deps: BlameDeps,
  repo: { repoOwner: string; repoName: string },
  shas: string[],
): Promise<Map<string, AssociatedPrNode[]>> {
  const out = new Map<string, AssociatedPrNode[]>()
  for (let i = 0; i < shas.length; i += PRS_PER_QUERY) {
    const batch = shas.slice(i, i + PRS_PER_QUERY)
    const vars: Record<string, unknown> = { owner: repo.repoOwner, name: repo.repoName }
    batch.forEach((sha, j) => (vars[`c${j}`] = sha))
    const data = await deps.github.graphql<{
      repository?: Record<string, { associatedPullRequests?: { nodes?: AssociatedPrNode[] | null } | null } | null>
    }>(prsQuery(batch.length), vars)
    batch.forEach((sha, j) => out.set(sha, data.repository?.[`c${j}`]?.associatedPullRequests?.nodes ?? []))
  }
  return out
}

/**
 * Blame one file at one commit → the ranges that own `lines`, each commit with
 * its associated PRs; null when GitHub has no blame for it. A range owning none
 * of `lines` is left out rather than returned without PRs, which would read as
 * a commit no PR carried.
 *
 * A GitHub error throws. `buildBlameEvidence` leaves that file out of the
 * evidence; the agent's tools report it.
 */
export async function blameFile(
  deps: BlameDeps,
  repo: { repoOwner: string; repoName: string },
  sha: string,
  path: string,
  lines: number[],
): Promise<BlameRange[] | null> {
  const data = await deps.github.graphql<{
    repository?: { object?: { blame?: { ranges?: BlameRange[] } } | null } | null
  }>(BLAME_QUERY, { owner: repo.repoOwner, name: repo.repoName, oid: sha, path })
  const ranges = data.repository?.object?.blame?.ranges
  if (!ranges) return null
  const owning = ranges.filter((g) => lines.some((n) => g.startingLine <= n && n <= g.endingLine))
  const prs = await associatedPrs(deps, repo, [...new Set(owning.map((g) => g.commit.oid))])
  return owning.map((g) => ({
    ...g,
    commit: { ...g.commit, associatedPullRequests: { nodes: prs.get(g.commit.oid) ?? [] } },
  }))
}

export interface CommitDetails {
  sha: string
  parents: string[]
  message: string | null
  /** Committer date (author date fallback). */
  date: string | null
  files: CommitFile[]
}

export interface LandedRange {
  preFixSha: string
  postFixSha: string
  /** Net patch as applied to preFixSha, never merely the final rebase commit. */
  files: CommitFile[]
}

/** REST commit fetch: parents + per-file patches (the landed diff when the
 *  commit is a merge/squash commit; the authorship patch otherwise). Null on
 *  a 404; a GitHub error throws, as `blameFile`'s does: a commit that
 *  couldn't be read must not pass the authorship check as genuine. */
export async function fetchCommit(
  deps: BlameDeps,
  repo: { repoOwner: string; repoName: string },
  sha: string,
): Promise<CommitDetails | null> {
  const c = await deps.github.json<{
    sha: string
    parents?: Array<{ sha: string }>
    commit?: { message?: string; committer?: { date?: string }; author?: { date?: string } }
    files?: CommitFile[]
  }>(`/repos/${repo.repoOwner}/${repo.repoName}/commits/${sha}`)
  if (!c) return null
  return {
    sha: c.sha,
    parents: (c.parents ?? []).map((p) => p.sha),
    message: c.commit?.message ?? null,
    date: c.commit?.committer?.date ?? c.commit?.author?.date ?? null,
    files: c.files ?? [],
  }
}

const MERGE_QUERY = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      mergeCommit { oid }
      commits { totalCount }
    }
  }
}`

/**
 * The commit a merged PR landed as, and how many commits it had: what
 * enterprise read from REST's `merge_commit_sha` and `commits`. Null when
 * GitHub names none.
 */
async function mergeCommitOf(deps: BlameDeps, fix: FixCoord): Promise<{ oid: string; commits: number | null } | null> {
  const data = await deps.github.graphql<{
    repository?: {
      pullRequest?: { mergeCommit?: { oid?: string | null } | null; commits?: { totalCount?: number } | null } | null
    } | null
  }>(MERGE_QUERY, { owner: fix.repoOwner, name: fix.repoName, number: fix.number })
  const pr = data?.repository?.pullRequest
  const oid = pr?.mergeCommit?.oid
  return oid ? { oid, commits: pr?.commits?.totalCount ?? null } : null
}

/** GitHub's PR commit listing is capped at 250; refuse an unbounded history
 * walk rather than risk crossing into unrelated base-branch commits. */
const MAX_LANDED_COMMITS = 250

/** Whether `sha` was introduced by this exact PR. For commits already on the
 * default branch, GitHub's association endpoint identifies the merged PR that
 * introduced them; this lets a rebase walk stop at the prior base tip. */
async function commitBelongsToFixPr(deps: BlameDeps, fix: FixCoord, sha: string): Promise<boolean> {
  const prs = await deps.github.paged<{ number: number }>(
    `/repos/${fix.repoOwner}/${fix.repoName}/commits/${sha}/pulls?per_page=100`,
    { maxPages: 1 },
  )
  return prs.some((pr) => pr.number === fix.number)
}

/**
 * Resolve the exact history interval landed by a merged PR.
 *
 * A merge commit names the pre-fix tip as its first parent. A squash or a
 * one-commit rebase does the same with its sole parent. For a multi-commit
 * rebase, GitHub stores only the final rebased commit in `merge_commit_sha`,
 * so walk backward while each parent was introduced by this PR, then compare
 * the proven endpoints to recover one aggregate patch. `base.sha` is
 * deliberately unused: it can remain stale while the target branch advances.
 *
 * Null means the range could not be proven within the PR's own commit count;
 * callers must fail closed rather than blame against a guessed base. A GitHub
 * error throws, for the trace to try again.
 */
export async function resolveLandedRange(deps: BlameDeps, fix: FixCoord): Promise<LandedRange | null> {
  const merged = await mergeCommitOf(deps, fix)
  const postFixSha = merged?.oid
  if (!postFixSha) return null
  const pr = { commits: merged.commits }

  const tip = await fetchCommit(deps, fix, postFixSha)
  const directPreFixSha = tip?.parents[0]
  if (!tip || !directPreFixSha) return null

  // Traditional merge: the first parent is exactly the target branch before
  // the PR landed, and the merge commit already carries the aggregate patch.
  if (tip.parents.length > 1) return { preFixSha: directPreFixSha, postFixSha, files: tip.files }

  const declaredCommits = Math.max(1, Math.min(pr.commits ?? MAX_LANDED_COMMITS, MAX_LANDED_COMMITS))
  let earliest = tip
  let landedCommits = 1

  while (true) {
    const candidatePreFixSha = earliest.parents[0]
    if (!candidatePreFixSha) return null
    if (!(await commitBelongsToFixPr(deps, fix, candidatePreFixSha))) {
      // Squashes and one-commit rebases need no comparison: their one commit
      // already contains the complete landed patch.
      if (landedCommits === 1) return { preFixSha: candidatePreFixSha, postFixSha, files: tip.files }

      const comparison = await deps.github.json<{
        status?: string
        total_commits?: number
        files?: CommitFile[]
      }>(`/repos/${fix.repoOwner}/${fix.repoName}/compare/${candidatePreFixSha}...${postFixSha}?per_page=100`)
      if (comparison?.status !== 'ahead' || comparison.total_commits !== landedCommits || !comparison.files) return null
      return { preFixSha: candidatePreFixSha, postFixSha, files: comparison.files }
    }

    if (landedCommits >= declaredCommits) return null
    const parent = await fetchCommit(deps, fix, candidatePreFixSha)
    if (!parent || parent.parents.length !== 1) return null
    earliest = parent
    landedCommits++
  }
}

/** File body at a ref, for content-locating a masked line at a parent commit. Null when the file isn't there. */
export async function fetchFileAt(
  deps: BlameDeps,
  repo: { repoOwner: string; repoName: string },
  ref: string,
  path: string,
): Promise<string | null> {
  return deps.github.raw(
    `/repos/${repo.repoOwner}/${repo.repoName}/contents/${encodeURIComponent(path).replaceAll('%2F', '/')}?ref=${ref}`,
    'application/vnd.github.raw+json',
  )
}

// ---------------------------------------------------------------------------
// the orchestrator
// ---------------------------------------------------------------------------

/** Cost bounds. Files beyond the cap contribute no evidence (logged). */
const MAX_BLAME_FILES = 30
/** Refactor-unmasking budget: hops per line and distinct (path, sha) re-blames. */
const MAX_UNMASK_HOPS = 3
const MAX_UNMASK_PAIRS = 8

/**
 * The full evidence build: landed diff → per-file blame → PR resolution →
 * authorship check on the top target (re-blame past refactors, bounded) →
 * aggregation. Null when the repo/PR state can't support it (no merge
 * commit, nothing blameable) — the caller records the fix 'untraced'.
 * Throws when GitHub fails anywhere but one file's blame, or every file's.
 */
export async function buildBlameEvidence(deps: BlameDeps, fix: FixCoord): Promise<BlameEvidence | null> {
  const repo = { repoOwner: fix.repoOwner, repoName: fix.repoName }
  const landed = await resolveLandedRange(deps, fix)
  if (!landed) return null
  const { preFixSha, postFixSha: mergeSha } = landed

  const { parsed, skipped } = parseCommitFiles(landed.files)
  const newPaths = new Set(landed.files.filter((f) => f.status === 'added').map((f) => f.filename))
  // Blame the highest-signal files first when over the cap: most removed rows.
  const withRows = parsed
    .map((f) => ({ f, rows: blameableRows(f, newPaths.has(f.newPath)) }))
    .filter((x) => x.rows.length > 0)
    .sort((a, b) => {
      const rem = (rs: typeof a.rows): number => rs.filter((r) => r.kind === 'removed').length
      return rem(b.rows) - rem(a.rows) || b.rows.length - a.rows.length
    })
  const capped = withRows.slice(0, MAX_BLAME_FILES)
  for (const x of withRows.slice(MAX_BLAME_FILES)) skipped.push(x.f.oldPath)
  if (!capped.length) return null

  const lines: BlamedLine[] = []
  const unblamedPaths: string[] = []
  let unblamedRemoved = 0
  let failure: Error | null = null
  for (const { f, rows } of capped) {
    let ranges: BlameRange[] | null
    try {
      ranges = await blameFile(
        deps,
        repo,
        preFixSha,
        f.oldPath,
        rows.map((r) => r.oldLine),
      )
    } catch (err) {
      // GitHub won't blame some files at all, its largest (AL-317), so one that fails is left out rather than
      // failing the fix. Its removed lines still count in the share, for no one: a file GitHub didn't answer can
      // stop a link, never make one. Enterprise dropped them from the share too, so the files that answered decided.
      failure = err as Error
      deps.log.warn(`defect-blame: ${f.oldPath} at ${preFixSha.slice(0, 7)} left out (${failure.message})`)
      unblamedPaths.push(f.oldPath)
      skipped.push(f.oldPath)
      unblamedRemoved += rows.filter((r) => r.kind === 'removed').length
      continue
    }
    if (!ranges) {
      skipped.push(f.oldPath)
      continue
    }
    for (const r of rows) {
      const range = ranges.find((g) => g.startingLine <= r.oldLine && r.oldLine <= g.endingLine)
      if (!range) continue
      lines.push({
        path: f.oldPath,
        oldLine: r.oldLine,
        text: r.text,
        kind: r.kind,
        sha: range.commit.oid,
        committedDate: range.commit.committedDate ?? null,
        messageHeadline: range.commit.messageHeadline ?? null,
        pr: pickAssociatedPr(range.commit.associatedPullRequests?.nodes ?? [], fix),
      })
    }
  }
  // Nothing blamed because GitHub failed is a failed blame, for the trace to try again, not a fix with nothing to blame.
  if (!lines.length && failure) throw failure
  if (!lines.length) return null

  await unmaskTopTarget(deps, repo, fix, lines)

  const targets = aggregateTargets(lines)
  // Lines the unmask walk couldn't see past vote for no one but stay in the share, so unknown authorship lowers
  // concentration rather than inflating it. Enterprise left them out: 3 known lines of 10 read as 100%.
  const removedTotal = lines.filter((l) => l.kind === 'removed').length + unblamedRemoved
  return { mergeSha, preFixSha, files: capped.map((x) => x.f), lines, targets, removedTotal, skipped, unblamedPaths }
}

/**
 * Refactor unmasking for the gate's would-be top target only: verify each of
 * its removed-line blames is genuine authorship; masked lines walk to the
 * masking commit's parent (content-located, ambiguous → stays masked). Re-blames
 * up to MAX_UNMASK_HOPS rounds so a format-PR stacked on a move still resolves.
 * Whoever ends up on top is checked too (unlike enterprise, which stopped
 * after its last hop, or when no masked line could be walked): one that still
 * fails, with the hops spent, has its masked lines taken out of the vote.
 */
async function unmaskTopTarget(
  deps: BlameDeps,
  repo: { repoOwner: string; repoName: string },
  fix: FixCoord,
  lines: BlamedLine[],
): Promise<void> {
  const commits = new Map<string, CommitDetails | null>()
  const commitOf = async (sha: string): Promise<CommitDetails | null> => {
    if (!commits.has(sha)) commits.set(sha, await fetchCommit(deps, repo, sha))
    return commits.get(sha) ?? null
  }
  let pairsUsed = 0
  let hops = 0
  // Ends: each round re-blames (at most MAX_UNMASK_HOPS of them) or takes lines out of the vote.
  for (;;) {
    const top = aggregateTargets(lines)[0]
    if (!top || top.removedLines === 0) return
    const topKey = targetKey(top.kind === 'pr' ? { pr: top.pr } : { sha: top.sha })
    const suspects = lines.filter((l) => l.kind === 'removed' && !l.viaRefactor && targetKey(l) === topKey)
    // Group masked lines by (blamed sha, path): one commit patch check, then
    // one contents + one blame fetch per pair.
    const masked: BlamedLine[] = []
    for (const l of suspects) {
      const c = await commitOf(l.sha)
      const patch = c?.files.find((f) => f.filename === l.path || f.previous_filename === l.path)?.patch
      if (!isAuthoredByPatch(patch, l.text)) masked.push(l)
    }
    if (!masked.length) return
    if (hops >= MAX_UNMASK_HOPS) {
      for (const l of masked) l.viaRefactor = true
      continue
    }
    hops++
    const byPair = new Map<string, BlamedLine[]>()
    for (const l of masked) {
      const k = `${l.sha}\n${l.path}`
      const arr = byPair.get(k) ?? []
      arr.push(l)
      byPair.set(k, arr)
    }
    for (const [pairKey, ls] of byPair) {
      if (pairsUsed >= MAX_UNMASK_PAIRS) {
        // Known-masked but out of budget: a non-voter, never a gate vote.
        for (const l of ls) l.viaRefactor = true
        continue
      }
      pairsUsed++
      const [sha, path] = pairKey.split('\n') as [string, string]
      const parent = (await commitOf(sha))?.parents[0]
      const body = parent ? await fetchFileAt(deps, repo, parent, path) : null
      const located = ls.map((l) => ({ l, at: body ? locateLine(body, l.text) : null }))
      const wanted = located.flatMap((x) => (x.at != null ? [x.at] : []))
      const ranges = parent && wanted.length ? await blameFile(deps, repo, parent, path, wanted) : null
      for (const { l, at } of located) {
        const range = at != null && ranges ? ranges.find((g) => g.startingLine <= at && at <= g.endingLine) : null
        if (!range) {
          l.viaRefactor = true
          continue
        }
        l.sha = range.commit.oid
        l.committedDate = range.commit.committedDate ?? null
        l.messageHeadline = range.commit.messageHeadline ?? null
        l.pr = pickAssociatedPr(range.commit.associatedPullRequests?.nodes ?? [], fix)
      }
    }
  }
}
