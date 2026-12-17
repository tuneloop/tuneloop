/**
 * The defect-origin investigation agent (docs/internal/metrics.md §6): enterprise's
 * apps/worker/src/defect-agent.ts, ported as it is, asking the organization's
 * analysis model through the gateway (Settings → Analysis).
 *
 * Runs only where determinism ends: the concentration gate never fired
 * (added-only fix, blame spread across targets) or the one-shot veto disputed
 * the gated target. A ReAct loop over `chooseTool`: each turn the model calls
 * one of five tools (get_pr, get_commit, expand_context, blame_before, finish);
 * our code runs it and appends the result to a rendered transcript, so each
 * turn is one request with no multi-turn tool use, and each step a structured,
 * loggable record. The last turn offers only finish.
 *
 * Enterprise offered the actions as values of one forced `next_action` tool. Models that think
 * (Sonnet 5.5, Opus 5.5) refuse a forced tool, so it went out with `tool_choice` auto, and the model then
 * called the actions as tools of their own (`get_pr`) that the request never declared: the agent could
 * finish but not investigate (AL-314). Five declared tools, one call per reply, is what the model reaches for.
 *
 * The finish gate is enforced in CODE, not prompt trust:
 *   - only `confidence: 'high'` links anything — medium/low IS none;
 *   - a PR target must have been SEEN this run (evidence or a tool result) and
 *     must hydrate as merged-in-this-repo-before-the-fix;
 *   - a commit target must have been SEEN, hydrate successfully, be an ancestor
 *     of the pre-fix tree, predate the fix, and have no earlier merged PR.
 * A wrong link is worse than a safe none.
 */
import type { IssueText } from '@tuneloop/cp-store/jira-gateway'
import type { AnalysisModel, ToolSpec } from './gateway-model'
import type { GithubApi } from './github-api'
import {
  blameFile,
  fetchCommit,
  fetchFileAt,
  locateLine,
  pickAssociatedPr,
  renderAnnotatedDiff,
  renderTarget,
  type BlameEvidence,
  type BlamePr,
  type FixCoord,
  type Logger,
} from './defect-blame'

export interface AgentDeps {
  github: GithubApi
  llm: AnalysisModel
  log: Logger
}

export interface AgentTicket {
  key: string
  title: string | null
  createdAt: string | null
}

export interface AgentInput {
  ticket: AgentTicket
  prose: IssueText | null
  fix: FixCoord & { title: string | null }
  evidence: BlameEvidence
  /** When escalated from a veto dispute: the veto's target and its objection. */
  disputed?: { target: string; rationale: string } | null
}

export type AgentOrigin =
  | { kind: 'pr'; pr: BlamePr }
  | { kind: 'commit'; sha: string; committedDate: string | null; messageHeadline: string | null }

export interface CulpritRef {
  path: string
  startLine: number
  endLine: number
  why: string
}

export interface AgentOutcome {
  origin: AgentOrigin | null
  confidence: 'high' | 'medium' | 'low'
  rationale: string
  insight: { category: string; rootCause: string; preventability: string } | null
  /** Where the bug lives (pre-fix line numbers), as pinpointed at finish. */
  culpritLines: CulpritRef[]
  /** Tool calls spent (finish excluded) — logged for the eval. */
  steps: number
}

/** Tool-call budget. On exhaustion the model is forced to finish; not finishing is none. */
export const MAX_AGENT_STEPS = 8

const MAX_RESULT_CHARS = 6000
const MAX_EXPAND_LINES = 200
const MAX_DIFF_CHARS = 12_000

// ---------------------------------------------------------------------------
// the tools (one call per turn; params validated in code)
// ---------------------------------------------------------------------------

const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  additionalProperties: false,
  required,
  properties,
})

const FINISH: ToolSpec = {
  name: 'finish',
  description: 'Deliver the verdict. Ends the investigation.',
  schema: object(
    {
      originKind: {
        type: 'string',
        enum: ['pr', 'commit', 'none'],
        description: 'What introduced the defect: a PR, a bare commit, or none if no attribution is defensible',
      },
      originNumber: { type: ['integer', 'null'], description: 'The origin PR number (originKind pr)' },
      originSha: { type: ['string', 'null'], description: 'The origin commit sha (originKind commit)' },
      confidence: {
        type: 'string',
        enum: ['high', 'medium', 'low'],
        description:
          "high = you could defend this attribution to the code's authors, line by line. Only high links; medium/low records none.",
      },
      rationale: { type: 'string', description: '1-3 sentences: why this origin (or why none)' },
      culpritLines: {
        type: 'array',
        description:
          'WHERE the bug lives: 1-4 blocks of pre-fix code (use the pre-fix line numbers from the evidence). ' +
          'For an added-only fix, the block that should have handled the case. Each with a one-line why.',
        items: object(
          {
            path: { type: 'string' },
            startLine: { type: 'integer' },
            endLine: { type: 'integer' },
            why: { type: 'string', description: 'one line: what is wrong in (or missing from) this block' },
          },
          ['path', 'startLine', 'endLine', 'why'],
        ),
      },
      category: {
        type: 'string',
        enum: ['logic', 'missing-validation', 'race', 'config', 'integration', 'other'],
        description: 'Defect category',
      },
      rootCause: { type: 'string', description: '2-3 sentence root-cause summary' },
      preventability: { type: 'string', description: 'One sentence: what would have caught this earlier' },
    },
    ['originKind', 'confidence', 'rationale'],
  ),
}

const TOOLS: ToolSpec[] = [
  {
    name: 'get_pr',
    description: "Read a PR: its description, commits and diff, the sections touching the fix's files first.",
    schema: object({ number: { type: 'integer', description: 'The PR number' } }, ['number']),
  },
  {
    name: 'get_commit',
    description: 'Read a commit: its message, patch and the PRs it belongs to.',
    schema: object({ sha: { type: 'string', description: 'The commit sha' } }, ['sha']),
  },
  {
    name: 'expand_context',
    description: `Read more of a file at the pre-fix commit, blame-annotated (at most ${MAX_EXPAND_LINES} lines).`,
    schema: object(
      {
        path: { type: 'string', description: 'The pre-fix file path' },
        start: { type: 'integer', description: 'First line (1-based, pre-fix numbering)' },
        end: { type: 'integer', description: 'Last line' },
      },
      ['path', 'start', 'end'],
    ),
  },
  {
    name: 'blame_before',
    description:
      'Who owned a pre-fix line BEFORE a commit touched it: by default the commit that last touched the line at the pre-fix commit.',
    schema: object(
      {
        path: { type: 'string', description: 'The pre-fix file path' },
        line: { type: 'integer', description: 'The line number (pre-fix numbering)' },
        sha: {
          type: 'string',
          description:
            "Another commit to look past, by a sha a result showed you. Leave it out to look past the line's last toucher.",
        },
      },
      ['path', 'line'],
    ),
  },
  FINISH,
]

/**
 * The tool a call names: exactly, or by a name that differs only in letter case, which models that think
 * occasionally send. Anything else is null, and the model is told the tools' names.
 */
function toolNamed(name: string): Action['action'] | null {
  const tool = TOOLS.find((t) => t.name === name) ?? TOOLS.find((t) => t.name.toLowerCase() === name.toLowerCase())
  return (tool?.name as Action['action'] | undefined) ?? null
}

// ---------------------------------------------------------------------------
// prompts
// ---------------------------------------------------------------------------

const AGENT_SYSTEM = `You are a software-forensics investigator. A bug was fixed by a pull request; your job is to determine which PAST change should have prevented this defect — where the flawed decision was made, not merely who last touched the text.

## The evidence
You get the fix's landed diff with a blame annotation on every pre-fix line: \`[#94 "title" 2026-07-24]\` means that PR authored the line; \`[commit ab12cd3 "msg" — no PR]\` means the line came from a commit with no pull request (initial import, direct push) — that commit IS a valid origin to name. Blame is git-exact but it can lie three ways: (1) a refactor/format commit may be the last toucher of logic it merely moved — lines marked "last touch was a refactor/move" are exactly that, unresolved; (2) stacked PRs: when the same change appears in an inner PR that merged into an outer PR's branch, the INNER (earliest-merged) PR is the true origin; (3) the bug may live where the fix patched AROUND it, not where the fix's lines point.

## How fixes reveal bugs
- Removed/rewritten logic → the origin is whoever authored the removed logic.
- An added guard / exception handler → the origin is whoever wrote the code block that should have handled it: read the blame of the CONTEXT lines around the addition.
- A newly handled case → the origin is whoever built the case structure the new case was added to.
- A tightened constraint (version floor, limit, validation rule, config value) → the origin is the change that FIRST made the constraint insufficient. That is often a LATER addition that violated a constraint that was correct when written (a new dependency with a higher floor, a new caller, a new data shape) — NOT whoever wrote the constraint line the fix edits. Establish the timeline: was the constraint already wrong when its author wrote it, or did a later change break it? Finishing high here requires having IDENTIFIED the change that made the constraint insufficient (expand_context on the file that declares the violating dependency/caller shows its blame); "the constraint's author should have enforced it better" is not an origin, it is a hedge.

## Investigate before you conclude — when unsure, your next move is a tool call, not a guess
- A hunk is truncated or the structure is unclear → expand_context.
- A candidate's intent is unclear, or you must verify it authored the logic rather than moved text → get_pr / get_commit and READ its change.
- The last toucher looks cosmetic (format, rename, move) → blame_before to see who owned the line before it.
- The evidence shows MORE THAN ONE plausible target (different blame annotations across the fix's hunks) → inspect the strongest competitor too and rule it out explicitly. Finishing "high" while a visible competitor went unexamined is not defensible — until you have ruled it out, your confidence is at most medium.
- Verify the story: the origin you name must have plausibly introduced the FLAW the fix corrects, not just the characters the fix touched. Do not burn calls restating evidence that is already decisive.

## Finishing
Only confidence "high" is accepted — high means you could defend the attribution to the code's authors, line by line. Two calibration rules:
- A bare-commit origin (initial import, direct push — "no PR") is a normal, fully defensible answer, not a hedge. When the evidence shows the flawed code was authored in that commit and no later change reworked its logic, finish with originKind "commit" and confidence HIGH — do not downgrade merely because the origin predates PR history.
- High confidence requires having ruled out the visible alternatives, not merely preferring one.
- If your own rationale hypothesizes an alternative cause you did NOT verify with tools ("a later change may have…", "possibly a dependency bump…"), you have not ruled it out — your confidence is at most medium. Verify the hypothesis, or answer none.
If your budget runs out and you are still torn between candidates, finish with originKind "none": a wrong link is WORSE than no link, and "none" is the honest, correct answer when the evidence does not single one out. The bug report naming a PR is an unverified hint, never proof. Never name a PR or commit you have not seen in the evidence or a tool result. Always fill category/rootCause/preventability — they describe the bug itself and are needed even when the origin is none. When you finish, also pinpoint WHERE the bug lives in culpritLines: 1-4 small blocks of pre-fix code (use the pre-fix line numbers shown in the evidence), each with a one-line why — for an added-only fix, the block that should have handled the case.`

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n…[truncated]` : s
}

function baseContext(input: AgentInput): string {
  const { ticket, prose, fix, evidence } = input
  const parts: string[] = [
    `## Bug ticket ${ticket.key}: ${ticket.title ?? '(no title)'} (reported ${ticket.createdAt ?? '?'})`,
  ]
  if (prose?.description) parts.push(`### Description\n${clip(prose.description, 2000)}`)
  let commentBudget = 4000
  for (const c of prose?.comments ?? []) {
    if (commentBudget <= 0) break
    const body = clip(c.body, Math.min(800, commentBudget))
    commentBudget -= body.length
    parts.push(`### Comment (${c.author ?? 'unknown'})\n${body}`)
  }
  parts.push(
    `## Fix PR ${fix.repoOwner}/${fix.repoName}#${fix.number}: ${fix.title ?? '(no title)'} — merged ${fix.mergedAt}`,
    `## The fix's landed diff, blame-annotated (pre-fix line numbers)\n${renderAnnotatedDiff(evidence, MAX_DIFF_CHARS)}`,
    `## Blame aggregation over the fix's removed lines\n${evidence.targets.map((t) => `- ${renderTarget(t)}`).join('\n') || '(no removed lines — an added-only fix; reason from the context lines)'}`,
  )
  if (input.disputed) {
    parts.push(
      `## Prior analysis (unverified)\nA first-pass review DISPUTED the top blame target ${input.disputed.target}: "${input.disputed.rationale}". Weigh this, verify it, and decide for yourself.`,
    )
  }
  return parts.join('\n\n')
}

// ---------------------------------------------------------------------------
// the loop
// ---------------------------------------------------------------------------

interface Action {
  action: 'get_pr' | 'get_commit' | 'expand_context' | 'blame_before' | 'finish'
  number?: number | null
  sha?: string | null
  path?: string | null
  start?: number | null
  end?: number | null
  line?: number | null
  originKind?: 'pr' | 'commit' | 'none' | null
  originNumber?: number | null
  originSha?: string | null
  confidence?: 'high' | 'medium' | 'low' | null
  rationale?: string | null
  culpritLines?: Array<{ path?: string; startLine?: number; endLine?: number; why?: string }> | null
  category?: string | null
  rootCause?: string | null
  preventability?: string | null
}

/** Sanitize the model's culprit refs: full coords, sane ranges, ≤4 blocks. */
export function cleanCulprits(raw: Action['culpritLines']): CulpritRef[] {
  const out: CulpritRef[] = []
  for (const c of raw ?? []) {
    if (!c?.path || c.startLine == null || c.endLine == null) continue
    const start = Math.max(1, Math.floor(c.startLine))
    const end = Math.max(start, Math.floor(c.endLine))
    if (end - start > 200) continue // a "block" spanning hundreds of lines pinpoints nothing
    out.push({ path: c.path, startLine: start, endLine: end, why: c.why ?? '' })
    if (out.length >= 4) break
  }
  return out
}

export async function investigateOrigin(deps: AgentDeps, input: AgentInput): Promise<AgentOutcome> {
  const repo = { repoOwner: input.fix.repoOwner, repoName: input.fix.repoName }
  const blameDeps = { github: deps.github, log: deps.log }
  // Anti-hallucination ledger: what this run has actually seen.
  const seenPrs = new Set<number>()
  const seenShas = new Set<string>()
  for (const l of input.evidence.lines) {
    seenShas.add(l.sha)
    if (l.pr) seenPrs.add(l.pr.number)
  }
  const fileCache = new Map<string, string | null>()
  const fileAt = async (path: string): Promise<string | null> => {
    if (!fileCache.has(path)) fileCache.set(path, await fetchFileAt(blameDeps, repo, input.evidence.preFixSha, path))
    return fileCache.get(path) ?? null
  }

  const transcript: string[] = []
  const base = baseContext(input)
  let steps = 0

  for (let turn = 0; turn <= MAX_AGENT_STEPS; turn++) {
    const mustFinish = turn === MAX_AGENT_STEPS
    const user = [
      base,
      ...transcript,
      mustFinish
        ? `## Budget exhausted — you MUST call finish now (remember: still torn → originKind "none").`
        : `## Your move (${MAX_AGENT_STEPS - turn} tool call(s) remaining before you must finish)`,
    ].join('\n\n')
    const call = await deps.llm.chooseTool({
      system: AGENT_SYSTEM,
      user,
      tools: mustFinish ? [FINISH] : TOOLS,
      // 5000: the finish call carries rationale + up to 4 culpritLines
      // blocks + insight; a tighter budget truncates it into an unparseable {}.
      maxTokens: 5000,
      cacheSystem: true,
      // At medium the model often finished at high confidence without opening what it named, and said so; at high
      // it looked first. A bug is traced once, so the extra thinking is cheap.
      effort: 'high',
    })
    const tool = toolNamed(call.name)
    const act = { ...call.input, action: tool ?? call.name } as Action

    if (tool === 'finish' || mustFinish) {
      return finalize(deps, input, act, { seenPrs, seenShas, steps })
    }
    steps++
    const result = tool
      ? await runTool(blameDeps, repo, input, act, { seenPrs, seenShas, fileAt })
      : `no tool named ${call.name}; the tools are ${TOOLS.map((t) => t.name).join(', ')}`
    transcript.push(`## Tool call ${steps}: ${describe(act)}\n${clip(result, MAX_RESULT_CHARS)}`)
  }
  // Unreachable (mustFinish returns), but the compiler wants an exit.
  return {
    origin: null,
    confidence: 'low',
    rationale: 'agent loop ended without a verdict',
    insight: null,
    culpritLines: [],
    steps,
  }
}

function describe(a: Action): string {
  switch (a.action) {
    case 'get_pr':
      return `get_pr(#${a.number})`
    case 'get_commit':
      return `get_commit(${(a.sha ?? '').slice(0, 10)})`
    case 'expand_context':
      return `expand_context(${a.path}:${a.start}-${a.end})`
    case 'blame_before':
      return `blame_before(${a.path}:${a.line}${a.sha ? ` before ${a.sha.slice(0, 10)}` : ''})`
    default:
      return a.action
  }
}

// ---------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------

interface ToolCtx {
  seenPrs: Set<number>
  seenShas: Set<string>
  fileAt: (path: string) => Promise<string | null>
}

async function runTool(
  deps: { github: GithubApi; log: Logger },
  repo: { repoOwner: string; repoName: string },
  input: AgentInput,
  act: Action,
  ctx: ToolCtx,
): Promise<string> {
  try {
    switch (act.action) {
      case 'get_pr':
        return act.number != null
          ? await toolGetPr(deps, repo, input, act.number, ctx)
          : 'invalid arguments: get_pr needs `number`'
      case 'get_commit':
        return act.sha ? await toolGetCommit(deps, repo, act.sha, ctx) : 'invalid arguments: get_commit needs `sha`'
      case 'expand_context':
        return act.path && act.start != null && act.end != null
          ? await toolExpandContext(deps, repo, input, act.path, act.start, act.end, ctx)
          : 'invalid arguments: expand_context needs `path`, `start`, `end`'
      case 'blame_before':
        return act.path && act.line != null
          ? await toolBlameBefore(deps, repo, input, act.path, act.line, act.sha ? String(act.sha) : null, ctx)
          : 'invalid arguments: blame_before needs `path`, `line`'
      default:
        return `unknown action ${act.action}`
    }
  } catch (err) {
    return `tool failed: ${(err as Error).message}`
  }
}

async function toolGetPr(
  deps: { github: GithubApi; log: Logger },
  repo: { repoOwner: string; repoName: string },
  input: AgentInput,
  number: number,
  ctx: ToolCtx,
): Promise<string> {
  const pr = await deps.github.json<{
    title?: string | null
    body?: string | null
    merged_at?: string | null
    state?: string
    base?: { ref?: string }
    head?: { ref?: string }
  }>(`/repos/${repo.repoOwner}/${repo.repoName}/pulls/${number}`)
  if (!pr) return `PR #${number} not found in ${repo.repoOwner}/${repo.repoName}`
  ctx.seenPrs.add(number)
  const commits = await deps.github
    .paged<{ commit?: { message?: string } }>(
      `/repos/${repo.repoOwner}/${repo.repoName}/pulls/${number}/commits?per_page=100`,
      { maxPages: 1 },
    )
    .catch((err: Error) => {
      deps.log.debug(`defect-agent: PR #${number} commits fetch failed (${err.message})`)
      return []
    })
  const subjects = [
    ...new Set(commits.map((c) => (c.commit?.message ?? '').split('\n')[0]!.trim()).filter(Boolean)),
  ].slice(0, 15)
  const evidencePaths = new Set(input.evidence.files.flatMap((f) => [f.oldPath, f.newPath]))
  const diffSection = await fetchPrDiffSection(deps, repo, number, evidencePaths, MAX_RESULT_CHARS - 2000)
  const parts = [
    `PR #${number} "${pr.title ?? ''}" — ${pr.merged_at ? `merged ${pr.merged_at}` : `state ${pr.state ?? 'unknown'}, NOT merged`}` +
      ` (${pr.head?.ref ?? '?'} → ${pr.base?.ref ?? '?'})`,
  ]
  if (pr.body) parts.push(`Description:\n${clip(pr.body, 1500)}`)
  if (subjects.length) parts.push(`Commits:\n${subjects.map((s) => `- ${s}`).join('\n')}`)
  if (diffSection) parts.push(diffSection)
  return parts.join('\n')
}

async function toolGetCommit(
  deps: { github: GithubApi; log: Logger },
  repo: { repoOwner: string; repoName: string },
  sha: string,
  ctx: ToolCtx,
): Promise<string> {
  const c = await fetchCommit(deps, repo, sha)
  if (!c) return `commit ${sha} not found`
  ctx.seenShas.add(c.sha)
  // Associated PRs via REST (also feeds the seen-ledger for a finish target).
  const assoc = await deps.github.paged<{ number: number; title?: string; merged_at?: string | null }>(
    `/repos/${repo.repoOwner}/${repo.repoName}/commits/${sha}/pulls?per_page=20`,
    { maxPages: 1 },
  )
  for (const p of assoc) ctx.seenPrs.add(p.number)
  const patches = c.files
    .filter((f) => f.patch)
    .map((f) => `--- ${f.filename}\n${f.patch}`)
    .join('\n')
  const parts = [
    `commit ${c.sha.slice(0, 10)} (parents: ${c.parents.map((p) => p.slice(0, 10)).join(', ') || 'none — initial commit'})`,
    `Message:\n${clip(c.message ?? '', 1000)}`,
    assoc.length
      ? `Associated PRs: ${assoc.map((p) => `#${p.number}${p.merged_at ? ` (merged ${p.merged_at.slice(0, 10)})` : ' (unmerged)'}`).join(', ')}`
      : 'Associated PRs: none — this commit reached the branch outside any PR',
  ]
  if (patches) parts.push(`Patch:\n${clip(patches, MAX_RESULT_CHARS - 1500)}`)
  return parts.join('\n')
}

async function toolExpandContext(
  deps: { github: GithubApi; log: Logger },
  repo: { repoOwner: string; repoName: string },
  input: AgentInput,
  path: string,
  start: number,
  end: number,
  ctx: ToolCtx,
): Promise<string> {
  const body = await ctx.fileAt(path)
  if (body == null) return `file ${path} not readable at the pre-fix commit`
  const lines = body.split('\n')
  const from = Math.max(1, start)
  const to = Math.min(lines.length, end, from + MAX_EXPAND_LINES - 1)
  const ranges = await blameFile(
    deps,
    repo,
    input.evidence.preFixSha,
    path,
    Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i),
  )
  const out: string[] = [`${path} lines ${from}-${to} at the pre-fix commit (blame-annotated):`]
  for (let n = from; n <= to; n++) {
    const range = ranges?.find((g) => g.startingLine <= n && n <= g.endingLine)
    let ann = ''
    if (range) {
      ctx.seenShas.add(range.commit.oid)
      const pr = pickAssociatedPr(range.commit.associatedPullRequests?.nodes ?? [], input.fix)
      if (pr) ctx.seenPrs.add(pr.number)
      ann = pr
        ? `   [#${pr.number}${pr.title ? ` "${pr.title}"` : ''} ${pr.mergedAt.slice(0, 10)}]`
        : `   [commit ${range.commit.oid.slice(0, 7)}${range.commit.messageHeadline ? ` "${range.commit.messageHeadline}"` : ''} — no PR]`
    }
    out.push(`${String(n).padStart(5)}| ${lines[n - 1] ?? ''}${ann}`)
  }
  if (to < end) out.push(`…[stopped at ${to}: ${MAX_EXPAND_LINES}-line cap]`)
  return out.join('\n')
}

/**
 * A commit and its first parent, by full or abbreviated sha. Not REST's commit fetch: that answers a sha it can't
 * resolve with a 422, as it does other failures, and reads the whole patch; here an unknown sha is no object.
 */
const COMMIT_QUERY = `
query ($owner: String!, $name: String!, $sha: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $sha) { ... on Commit { oid parents(first: 1) { nodes { oid } } } }
  }
}`

/** A sha as the tools show one: hex, at least the 7 characters of the shortest. */
const SHA = /^[0-9a-f]{7,40}$/i

/**
 * Who owned a pre-fix line before `sha` touched it; without one, before the commit that last touched it at the
 * pre-fix commit. The diff and expand_context label a line a PR wrote by its PR, not a sha, so the default is the call
 * the model can make (AL-320).
 */
async function toolBlameBefore(
  deps: { github: GithubApi; log: Logger },
  repo: { repoOwner: string; repoName: string },
  input: AgentInput,
  path: string,
  line: number,
  sha: string | null,
  ctx: ToolCtx,
): Promise<string> {
  // A ref resolves to whatever it names today ("HEAD": the default branch's tip, after the fix), so only a sha is
  // looked up.
  if (sha && !SHA.test(sha))
    return `"${sha.slice(0, 40)}" is not a commit sha (7-40 hex characters); leave sha out to look past the commit that last touched the line`
  const preBody = await ctx.fileAt(path)
  const text = preBody?.split('\n')[line - 1]
  if (text == null) return `line ${line} of ${path} not readable at the pre-fix commit`
  let past = sha?.toLowerCase()
  if (!past) {
    const ranges = await blameFile(deps, repo, input.evidence.preFixSha, path, [line])
    const last = ranges?.find((g) => g.startingLine <= line && line <= g.endingLine)
    if (!last) return `blame of ${path} at the pre-fix commit unavailable`
    ctx.seenShas.add(last.commit.oid)
    past = last.commit.oid
  }
  const data = await deps.github.graphql<{
    repository?: { object?: { oid?: string; parents?: { nodes?: Array<{ oid: string }> | null } } | null } | null
  }>(COMMIT_QUERY, { owner: repo.repoOwner, name: repo.repoName, sha: past })
  const commit = data.repository?.object
  if (!commit?.oid)
    return `no commit ${past} in ${repo.repoOwner}/${repo.repoName}; leave sha out to look past the commit that last touched the line`
  const short = commit.oid.slice(0, 10)
  const parent = commit.parents?.nodes?.[0]?.oid
  if (!parent) return `commit ${short} has no parent (initial commit) — nothing exists before it`
  const body = await fetchFileAt(deps, repo, parent, path)
  if (body == null) return `${path} does not exist before ${short} — that commit (or a rename) introduced it`
  const at = locateLine(body, text)
  if (at == null)
    return `the line's content ("${clip(text.trim(), 80)}") is not present (or not unique) in ${path} before ${short} — that commit genuinely authored or disambiguated it`
  const ranges = await blameFile(deps, repo, parent, path, [at])
  const range = ranges?.find((g) => g.startingLine <= at && at <= g.endingLine)
  if (!range) return `blame before ${short} unavailable for ${path}`
  ctx.seenShas.add(range.commit.oid)
  const pr = pickAssociatedPr(range.commit.associatedPullRequests?.nodes ?? [], input.fix)
  if (pr) ctx.seenPrs.add(pr.number)
  // The owner's sha either way, so the model can look past it in turn.
  const who = pr
    ? `#${pr.number}${pr.title ? ` "${pr.title}"` : ''} (merged ${pr.mergedAt.slice(0, 10)}) in commit ${range.commit.oid.slice(0, 7)}`
    : `commit ${range.commit.oid.slice(0, 7)}${range.commit.messageHeadline ? ` "${range.commit.messageHeadline}"` : ''} — no PR`
  const before = sha ? short : `${short} (the line's last toucher at the pre-fix commit)`
  return `before ${before}, ${path}:${at} ("${clip(text.trim(), 80)}") was owned by ${who} (${(range.commit.committedDate ?? '').slice(0, 10)})`
}

export interface PrFile {
  filename: string
  previous_filename?: string
  status?: string
  additions?: number
  deletions?: number
  patch?: string
}

/** GitHub's `/pulls/{n}/files` endpoint caps at 3,000 files (30 pages of 100). */
const MAX_PR_FILES_PAGES = 30

function isDiffTooLarge(err: Error): boolean {
  return (err as { status?: number }).status === 406 || /:\s*406\b|too_large/i.test(err.message)
}

/**
 * Fetch a PR's diff, keeping sections touching `prefer` paths first and clipped
 * to `maxChars`. GitHub refuses the whole diff (`application/vnd.github.v3.diff`)
 * with 406 past 20,000 lines (AL-319); when it fails, fall back to the paginated
 * `/files` patches, and if those fail too, return an honest note so the caller
 * still keeps the PR's title, description and commits.
 */
export async function fetchPrDiffSection(
  deps: { github: GithubApi; log: Logger },
  repo: { repoOwner: string; repoName: string },
  number: number,
  prefer: Set<string>,
  maxChars: number,
): Promise<string | null> {
  const base = `/repos/${repo.repoOwner}/${repo.repoName}/pulls/${number}`
  let rawErr: Error
  try {
    const diff = await deps.github.raw(base, 'application/vnd.github.v3.diff')
    return diff
      ? `Diff (sections touching the fix's files first):\n${clipDiffPreferring(diff, prefer, maxChars)}`
      : null
  } catch (err) {
    rawErr = err as Error
    deps.log.debug(`defect-agent: PR #${number} diff fetch failed (${rawErr.message}); trying /files`)
  }

  const tooLarge = isDiffTooLarge(rawErr)
  try {
    const files = await deps.github.paged<PrFile>(`${base}/files?per_page=100`, { maxPages: MAX_PR_FILES_PAGES })
    if (files.length) {
      const header = tooLarge
        ? "Diff (too large to read whole; per-file patches, sections touching the fix's files first):"
        : "Diff (whole diff unavailable; per-file patches, sections touching the fix's files first):"
      return `${header}\n${clipPrFilesPreferring(files, prefer, maxChars)}`
    }
    return tooLarge
      ? 'Diff: too large to read whole (GitHub returned no per-file patches).'
      : `Diff: unavailable (${rawErr.message}).`
  } catch (filesErr) {
    deps.log.debug(`defect-agent: PR #${number} /files fallback failed (${(filesErr as Error).message})`)
    return tooLarge
      ? `Diff: too large to read whole (per-file patches unavailable: ${(filesErr as Error).message}).`
      : `Diff: unavailable (${rawErr.message}).`
  }
}

function clipSections(sections: Array<{ s: string; hit: boolean }>, maxChars: number): string {
  let out = ''
  let dropped = 0
  for (const { s, hit } of sections) {
    if (out.length + s.length > maxChars) {
      if (hit && maxChars - out.length >= 200) out += `${s.slice(0, maxChars - out.length)}\n…[clipped]\n`
      else dropped++
      continue
    }
    out += s
  }
  if (!dropped) return out
  return out
    ? `${out}\n…[${dropped} file section(s) omitted for length]`
    : `…[${dropped} file section(s) omitted for length]`
}

/**
 * Keep diff sections touching `prefer` paths first, then the rest, clipped. A
 * preferred section too long for what's left is cut to fit rather than dropped
 * (enterprise dropped it, so a large origin file went missing from the very
 * diff meant to show it).
 */
export function clipDiffPreferring(diff: string, prefer: Set<string>, maxChars: number): string {
  const sections = diff.split(/^(?=diff --git )/m)
  const scored = sections.map((s) => {
    const m = s.match(/^diff --git a\/(\S+) b\/(\S+)/)
    const hit = !!m && (prefer.has(m[1]!) || prefer.has(m[2]!))
    return { s, hit }
  })
  scored.sort((a, b) => Number(b.hit) - Number(a.hit))
  return clipSections(scored, maxChars)
}

/**
 * Same ranking and budget as `clipDiffPreferring`, over `/pulls/{n}/files`
 * entries when GitHub refuses the whole diff. Preferred files come first
 * (keeping a stub when GitHub omitted a single file's patch, so the reader
 * still sees the PR touched it); non-preferred files with patches come before
 * those without.
 */
export function clipPrFilesPreferring(files: PrFile[], prefer: Set<string>, maxChars: number): string {
  const scored = files.map((f) => {
    const oldPath = f.previous_filename ?? f.filename
    const hit = prefer.has(oldPath) || prefer.has(f.filename)
    const hasPatch = !!f.patch
    const body = f.patch
      ? f.patch.endsWith('\n')
        ? f.patch
        : `${f.patch}\n`
      : `[patch omitted by GitHub — ${f.status ?? 'changed'}, +${f.additions ?? 0}/-${f.deletions ?? 0}]\n`
    return { s: `diff --git a/${oldPath} b/${f.filename}\n${body}`, hit, hasPatch }
  })
  scored.sort((a, b) => Number(b.hit) - Number(a.hit) || Number(b.hasPatch) - Number(a.hasPatch))
  return clipSections(scored, maxChars)
}

// ---------------------------------------------------------------------------
// finish validation — the code-enforced gate
// ---------------------------------------------------------------------------

async function finalize(
  deps: AgentDeps,
  input: AgentInput,
  act: Action,
  ctx: { seenPrs: Set<number>; seenShas: Set<string>; steps: number },
): Promise<AgentOutcome> {
  const insight =
    act.category || act.rootCause || act.preventability
      ? {
          category: act.category ?? 'other',
          rootCause: act.rootCause ?? '',
          preventability: act.preventability ?? '',
        }
      : null
  const confidence = act.confidence ?? 'low'
  const rationale = act.rationale ?? ''
  const culpritLines = cleanCulprits(act.culpritLines)
  const none = (why: string): AgentOutcome => {
    if (why) deps.log.info(`defect-agent ${input.ticket.key}: link rejected — ${why}`)
    return { origin: null, confidence, rationale, insight, culpritLines, steps: ctx.steps }
  }

  if (act.action !== 'finish' || act.originKind === 'none' || !act.originKind) return none('')
  if (confidence !== 'high') return none(`confidence ${confidence} (only high links)`)

  if (act.originKind === 'pr') {
    const number = act.originNumber
    if (number == null || !ctx.seenPrs.has(number)) return none(`PR #${number} was never seen this run`)
    // Hydrate + causality: merged, in this repo, before the fix.
    const pr = await deps.github.json<{ title?: string | null; merged_at?: string | null }>(
      `/repos/${input.fix.repoOwner}/${input.fix.repoName}/pulls/${number}`,
    )
    if (!pr?.merged_at) return none(`PR #${number} is not a merged PR in this repo`)
    if (pr.merged_at > input.fix.mergedAt) return none(`PR #${number} merged after the fix`)
    if (number === input.fix.number) return none('a fix cannot be its own origin')
    return {
      origin: {
        kind: 'pr',
        pr: {
          repoOwner: input.fix.repoOwner,
          repoName: input.fix.repoName,
          number,
          title: pr.title ?? null,
          mergedAt: pr.merged_at,
        },
      },
      confidence,
      rationale,
      insight,
      culpritLines,
      steps: ctx.steps,
    }
  }

  const sha = act.originSha
  if (!sha) return none('originKind commit without originSha')
  const matches = [...ctx.seenShas].filter((s) => s === sha || s.startsWith(sha))
  if (!matches.length) return none(`commit ${sha} was never seen this run`)
  if (matches.length > 1) return none(`commit ${sha} is ambiguous among ${matches.length} seen commits`)
  const seen = matches[0]!
  const knownPr = input.evidence.lines.find((line) => line.sha === seen && line.pr)?.pr
  if (knownPr)
    return none(`commit ${seen} is already attributed to merged PR #${knownPr.number}; it is not a bare commit origin`)
  const repoPath = `/repos/${input.fix.repoOwner}/${input.fix.repoName}`
  const commit = await fetchCommit(deps, { repoOwner: input.fix.repoOwner, repoName: input.fix.repoName }, seen)
  if (!commit?.date) return none(`commit ${seen} could not be hydrated with a commit date`)

  const commitTime = Date.parse(commit.date)
  const fixTime = Date.parse(input.fix.mergedAt)
  if (!Number.isFinite(commitTime) || !Number.isFinite(fixTime))
    return none(`commit ${seen} has an invalid causal date`)
  if (commitTime > fixTime) return none(`commit ${seen} postdates the fix`)

  const causalPr = (p: { number: number; merged_at?: string | null }): boolean =>
    p.number !== input.fix.number && !!p.merged_at && p.merged_at <= input.fix.mergedAt
  try {
    const [comparison, associated] = await Promise.all([
      deps.github.json<{ merge_base_commit?: { sha?: string } }>(
        `${repoPath}/compare/${seen}...${input.evidence.preFixSha}`,
      ),
      deps.github.paged<{ number: number; merged_at?: string | null }>(
        `${repoPath}/commits/${seen}/pulls?per_page=100`,
        { stop: (page) => page.some(causalPr) },
      ),
    ])
    if (comparison?.merge_base_commit?.sha !== seen)
      return none(`commit ${seen} is not an ancestor of the pre-fix tree`)
    const pr = associated.find(causalPr)
    if (pr) return none(`commit ${seen} was introduced by merged PR #${pr.number}; it is not a bare commit origin`)
  } catch (err) {
    deps.log.debug(`defect-agent ${input.ticket.key}: commit ${seen} validation failed — ${(err as Error).message}`)
    return none(`commit ${seen} causality could not be validated`)
  }

  return {
    origin: {
      kind: 'commit',
      sha: seen,
      committedDate: commit.date,
      messageHeadline: (commit.message ?? '').split('\n')[0] || null,
    },
    confidence,
    rationale,
    insight,
    culpritLines,
    steps: ctx.steps,
  }
}
