/**
 * The defect trace (docs/metrics.md §6): one closed Jira Bug in, one
 * `defects` row out. Enterprise's apps/worker/src/defect-trace.ts, ported:
 *
 * 1. The ticket's facts, from Jira or else its artifact row. Not a bug, or
 *    not done, and nothing is written (a reopened ticket's row is deleted).
 * 2. Its fix PR: its key in a merged PR's branch or title, then a session
 *    that worked on both, then a PR its own text names as the fix.
 * 3. The origin, by the blame ladder: blame the fix's landed diff at the
 *    commit before it (defect-blame.ts), and take the top PR or commit when
 *    it clears the concentration gate. With the organization's analysis
 *    model (Settings → Analysis, defect origin tracking on), one call may
 *    dispute a gated origin (the veto), and the investigation agent
 *    (defect-agent.ts) decides a fix the gate couldn't, or one the veto
 *    disputed: its high-confidence link is `inferred`. Either one's insight
 *    (category, root cause, what would have caught it) and pinpoint of the
 *    code are kept. Without the model, the ungated fix is `untraced`.
 *
 * There is deliberately no fallback attribution, as there: when blame is
 * unavailable the fix chain is recorded `untraced`. A wrong link is worse
 * than none.
 *
 * GitHub failing the blame is not that answer (AL-317). Failing every file,
 * the trace fails, for the queue to try again, and records the fix
 * `blame-failed` unless a row was already blamed for it. Failing some, the
 * trace goes on without them and records which; such a row never replaces
 * one blamed from every file of the same fix.
 */
import type { LlmClient } from '@tuneloop/cp-analysis/enterprise/core/processor'
import { lineHash, normalizeLine } from '@tuneloop/cp-store/lines'
import type { AnalysisModel } from './gateway-model'
import {
  deleteDefect,
  dominantLineSession,
  dominantPrSession,
  findFixPrCandidates,
  findPrByShorthand,
  getDefect,
  storedPullRequest,
  upsertDefect,
  type CulpritBlock,
  type DefectInput,
  type DefectLlmInsight,
  type DefectLlmVerdict,
  type FixPrCandidate,
  type OriginCandidate,
  type OriginResolver,
} from '@tuneloop/cp-store/defects'
import type { DB } from '@tuneloop/cp-store'
import type { IssueText, JiraGateway } from '@tuneloop/cp-store/jira-gateway'
import {
  cleanCulprits,
  clipDiffPreferring,
  investigateOrigin,
  type AgentOutcome,
  type CulpritRef,
} from './defect-agent'
import {
  buildBlameEvidence,
  concentrationGate,
  fetchCommit,
  fetchFileAt,
  renderAnnotatedDiff,
  renderTarget,
  targetKey,
  type BlameEvidence,
  type BlameTarget,
  type Logger,
} from './defect-blame'
import type { GithubApi } from './github-api'

export interface DefectTraceDeps {
  db: DB
  orgId: string
  /** The organization's Jira; null when it can't be read (the ticket's artifact row stands in). */
  jira: Pick<JiraGateway, 'issue' | 'issueText'> | null
  /** GitHub under the organization's installation; null leaves every fix untraced. */
  github: GithubApi | null
  /** The organization's analysis model, while defect origin tracking is on; without it, blame alone decides. */
  llm?: AnalysisModel | null
  log: Logger
}

export interface DefectTraceJob {
  key: string
  /** Trace again though the ticket's close hasn't changed. */
  force?: boolean
}

export type DefectTraceOutcome =
  'linked' | 'untraced' | 'unlinked' | 'not_a_bug' | 'not_done' | 'unknown_ticket' | 'unchanged'

const DAY_MS = 86_400_000

/** Everything the trace needs to know about the ticket itself. */
interface TicketFacts {
  key: string
  title: string | null
  priority: string | null
  issuetype: string | null
  state: string | null
  createdAt: string | null
  closedAt: string | null
}

const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const t = new Date(v as string | Date)
  return Number.isNaN(t.getTime()) ? null : t.toISOString()
}

export async function traceDefect(deps: DefectTraceDeps, job: DefectTraceJob): Promise<DefectTraceOutcome> {
  const key = job.key.trim().toUpperCase()
  const ticket = await resolveTicket(deps, key)
  if (!ticket) {
    deps.log.warn(`defect-trace ${key}: unknown to the store and to Jira`)
    return 'unknown_ticket'
  }
  if (ticket.issuetype && !/bug|defect/i.test(ticket.issuetype)) return 'not_a_bug'
  if (ticket.state !== 'done') {
    // A reopened (or won't-do) ticket is no longer a confirmed defect.
    if (await getDefect(deps.db, deps.orgId, key)) {
      await deleteDefect(deps.db, deps.orgId, key)
      deps.log.info(`defect-trace ${key}: ticket is ${ticket.state ?? 'not done'}, defect row retracted`)
    }
    return 'not_done'
  }

  // A sweep that sees the ticket again must not trace a chain that can't have changed.
  const existing = await getDefect(deps.db, deps.orgId, key)
  if (existing && !job.force && existing.ticketClosedAt === ticket.closedAt) return 'unchanged'

  let prose: IssueText | null = null
  if (deps.jira?.issueText) {
    try {
      prose = await deps.jira.issueText(key)
    } catch (err) {
      deps.log.warn(`defect-trace ${key}: ticket text unavailable (${(err as Error).message})`)
    }
  }
  const textFixes = await resolveTextFixes(deps, prose, ticket)

  // ---- fix PR --------------------------------------------------------------
  const candidates = await findFixPrCandidates(deps.db, deps.orgId, key)
  const fix = pickFixPr(candidates, textFixes, ticket)
  if (!fix) {
    await upsertDefect(deps.db, deps.orgId, { ...emptyChain(ticket), status: 'unlinked' })
    return 'unlinked'
  }

  // ---- origin: the blame ladder, or an honest untraced ----------------------
  let blame: BlameEvidence | null = null
  let blameError: Error | null = null
  if (deps.github) {
    try {
      blame = await buildBlameEvidence({ github: deps.github, log: deps.log }, fix)
    } catch (err) {
      blameError = err as Error
    }
  }
  // The existing row, when blame built it for this same fix: GitHub failing a later trace mustn't take it away.
  const blamedBefore =
    existing &&
    existing.fixRepoOwner === fix.repoOwner &&
    existing.fixRepoName === fix.repoName &&
    existing.fixNumber === fix.number &&
    (existing.originResolver === 'gate' || existing.originResolver === 'agent' || existing.originResolver === 'none')
      ? existing
      : null
  if (blame?.unblamedPaths.length && blamedBefore && !blamedBefore.unblamedPaths.length) {
    throw new Error(
      `GitHub could not blame ${blame.unblamedPaths.join(', ')} of fix #${fix.number}; the row blamed from every file stands`,
    )
  }
  const fixSession = await dominantPrSession(deps.db, deps.orgId, fix)
  const fixSide = {
    fixRepoOwner: fix.repoOwner,
    fixRepoName: fix.repoName,
    fixNumber: fix.number,
    fixTitle: fix.title,
    fixUrl: fix.url,
    fixMergedAt: fix.mergedAt,
    fixSessionId: fixSession?.sessionId ?? null,
    fixUserId: fixSession?.userId ?? null,
    timeToFixDays: daysBetween(ticket.createdAt, fix.mergedAt),
  }
  if (blameError) {
    // GitHub failing is not an answer: the trace fails, for the queue to try again. A row blamed for this fix
    // stays as it is; otherwise the fix is recorded as one GitHub failed, apart from one with nothing to blame.
    if (!blamedBefore) {
      await upsertDefect(deps.db, deps.orgId, {
        ...emptyChain(ticket),
        ...fixSide,
        status: 'untraced',
        originResolver: 'blame-failed',
      })
    }
    throw new Error(`blame unavailable for fix #${fix.number} (${blameError.message})`)
  }
  if (!blame) {
    deps.log.warn(`defect-trace ${key}: no blame evidence for fix #${fix.number}, untraced`)
    await upsertDefect(deps.db, deps.orgId, {
      ...emptyChain(ticket),
      ...fixSide,
      status: 'untraced',
      originResolver: 'no-blame',
    })
    return 'untraced'
  }

  const gate = concentrationGate(blame.targets, blame.removedTotal)

  // ---- the model: a veto on the gated origin, the agent where the gate ended ---
  const llm = deps.llm ?? null
  const github = deps.github!
  let veto: Veto | null = null
  let agent: AgentOutcome | null = null
  // Whether the model gave the last answer this trace needed: a veto's verdict that stands, or the agent's finish.
  // A row it didn't (a failed call, a reply with no verdict, a dispute whose agent failed) is marked failed, and
  // traced again daily while its close is recent.
  let asked = false
  if (gate && llm) {
    try {
      const dossier = await originDossier(deps, fix, gate, blame)
      veto = await vetoBlamedOrigin(llm, { ticket, prose, fix, blame, gate, dossier })
      asked = veto !== null && !veto.disputes
    } catch (err) {
      // The chain stands on the gate; a failed veto costs only the dispute and the insight.
      deps.log.warn(`defect-trace ${key}: veto call failed (${(err as Error).message})`)
    }
  }
  if (llm && (!gate || veto?.disputes)) {
    try {
      agent = await investigateOrigin(
        { github, llm, log: deps.log },
        {
          ticket: { key, title: ticket.title, createdAt: ticket.createdAt },
          prose,
          fix: {
            repoOwner: fix.repoOwner,
            repoName: fix.repoName,
            number: fix.number,
            mergedAt: fix.mergedAt,
            title: fix.title,
          },
          evidence: blame,
          disputed: gate && veto?.disputes ? { target: renderTarget(gate), rationale: veto.rationale } : null,
        },
      )
      asked = true
    } catch (err) {
      deps.log.warn(`defect-trace ${key}: investigation agent failed (${(err as Error).message})`)
    }
  }

  const plan = planOriginV2(!!gate, !!veto?.disputes, !!agent?.origin)
  let origin: ResolvedOrigin | null = null
  if (plan === 'gated' && gate) origin = await resolveGatedOrigin(deps, fix, blame, gate)
  else if (plan === 'agent' && agent?.origin) origin = await resolveAgentOrigin(deps, fix, blame, agent.origin)

  // Sessions join a PR origin's OWN net-added rows on the exact blamed pairs:
  // a last-touch join would credit a stacked carrier PR that re-recorded them.
  // A traced origin with human lines stays unattributed; only an inferred one
  // falls back to the PR's dominant session.
  let originSession: { sessionId: string | null; source: string | null; userId: string | null } | null = null
  if (origin?.kind === 'pr' && origin.number != null) {
    const coord = { repoOwner: origin.repoOwner, repoName: origin.repoName, number: origin.number }
    const k = targetKey({ pr: { ...coord, title: null, mergedAt: '' } })
    const pairs = blame.lines
      .filter((l) => l.kind === 'removed' && targetKey(l) === k)
      .map((l) => ({ path: l.path, lineHash: lineHash(normalizeLine(l.text)) }))
    originSession = await dominantLineSession(deps.db, deps.orgId, coord, pairs)
    if (!originSession?.sessionId && origin.source === 'inferred') {
      const dom = await dominantPrSession(deps.db, deps.orgId, coord)
      if (dom) originSession = { sessionId: dom.sessionId, source: dom.source, userId: dom.userId }
    }
  }

  const verdict: DefectLlmVerdict | null = agent
    ? {
        verdict: agent.origin ? 'picked' : 'none',
        origin:
          agent.origin?.kind === 'pr'
            ? { repoOwner: fix.repoOwner, repoName: fix.repoName, number: agent.origin.pr.number }
            : null,
        rationale: agent.rationale,
      }
    : veto
      ? { verdict: veto.disputes ? 'disputes' : 'confirms', origin: null, rationale: veto.rationale }
      : null
  const insight: DefectLlmInsight | null = agent?.insight ?? veto?.insight ?? null

  // Where it went wrong: the model's pinpoint (the agent's, else a confirming
  // veto's), with the code before the fix; without one, blocks around the
  // traced lines.
  const originCandidates = blameCandidates(blame, origin)
  if (origin && originCandidates[0]) {
    const refs = agent?.culpritLines.length ? agent.culpritLines : !veto?.disputes ? (veto?.culpritLines ?? []) : []
    const blocks = await buildCulpritBlocks({ github, log: deps.log }, blame, origin, refs)
    if (blocks.length) originCandidates[0].culpritBlocks = blocks
  }

  const originResolver: OriginResolver = plan === 'gated' ? 'gate' : plan === 'agent' ? 'agent' : 'none'
  const row: DefectInput = {
    ...emptyChain(ticket),
    ...fixSide,
    status: origin ? 'linked' : 'untraced',
    originResolver,
    originRepoOwner: origin?.repoOwner ?? null,
    originRepoName: origin?.repoName ?? null,
    originNumber: origin?.number ?? null,
    originTitle: origin?.title ?? null,
    originUrl: origin?.url ?? null,
    originMergedAt: origin?.mergedAt ?? null,
    originSessionId: originSession?.sessionId ?? null,
    originUserId: originSession?.userId ?? null,
    originSource: origin?.source ?? null,
    originKind: origin?.kind ?? null,
    originCommitSha: origin?.commitSha ?? null,
    originCommitDate: origin?.commitDate ?? null,
    originCommitMsg: origin?.commitMsg ?? null,
    originHarness: originSession?.source ?? null,
    aiIntroduced: !!originSession?.sessionId,
    tracedLines: origin?.lines ?? 0,
    originCandidates,
    latentDays: daysBetween(origin?.mergedAt ?? origin?.commitDate ?? null, ticket.createdAt),
    llmVerdict: verdict,
    llmInsight: insight,
    llmModel: asked && llm ? llm.model : null,
    unblamedPaths: blame.unblamedPaths,
    llmFailed: !!llm && !asked,
  }
  await upsertDefect(deps.db, deps.orgId, row)
  const stage = plan === 'gated' ? `gate${veto ? ' + veto' : ''}` : `agent, ${agent?.steps ?? 0} step(s)`
  deps.log.info(
    `defect-trace ${key}: ${row.status}, fix ${fix.repoOwner}/${fix.repoName}#${fix.number}` +
      (origin
        ? ` ← ${origin.kind === 'commit' ? `commit ${origin.commitSha?.slice(0, 7)}` : `#${origin.number}`} (${stage}, ${origin.lines} blamed line(s))`
        : ` (${gate ? 'veto disputed' : 'no gate'}, agent ${agent ? `confidence ${agent.confidence}` : llm ? 'failed' : 'not asked'})`) +
      (blame.unblamedPaths.length ? `; GitHub could not blame ${blame.unblamedPaths.join(', ')}` : ''),
  )
  return row.status as DefectTraceOutcome
}

// ---------------------------------------------------------------------------
// The ticket, and the fixes its text names
// ---------------------------------------------------------------------------

/** The ticket's facts from Jira, falling back to its artifact row (a sweep's bug may have none). */
async function resolveTicket(deps: DefectTraceDeps, key: string): Promise<TicketFacts | null> {
  const stored = await deps.db.get<{
    title: string | null
    status: string | null
    createdAt: Date | null
    completedAt: Date | null
    details: Record<string, unknown> | null
  }>(
    `SELECT title, status, created_at AS "createdAt", completed_at AS "completedAt", details
       FROM artifacts WHERE org_id = $1 AND id = $2`,
    [deps.orgId, `jira:${key}`],
  )
  const details = stored?.details ?? {}
  // A Jira error throws, for the queue to try again an hour later. Enterprise fell back on the stored row,
  // which a sweep's bug may not have (its queue entry was then dropped as unknown) or may have stale (a
  // reopen read from it retracted a real row). The row still stands in when Jira has no such issue.
  const issue = deps.jira ? await deps.jira.issue(key) : null
  if (!stored && !issue) return null
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
  return {
    key,
    title: issue?.title ?? stored?.title ?? null,
    priority: str(issue?.details.priority) ?? str(details.priority),
    issuetype: str(issue?.details.issuetype) ?? str(details.issuetype),
    state: issue?.state ?? stored?.status ?? null,
    createdAt: iso(issue?.createdAt ?? stored?.createdAt),
    closedAt: iso(issue?.resolvedAt ?? stored?.completedAt),
  }
}

/**
 * Fix PRs the ticket's own text names: full GitHub PR URLs and the
 * `repo#123` / `owner/repo#123` shorthand. The words before a mention decide
 * fix ("fixed in") from origin ("introduced by"); with neither, the clock
 * does (merged before the ticket existed is not a fix). Origin mentions are
 * dropped, not collected: the blame ladder finds origins from code.
 */
async function resolveTextFixes(
  deps: DefectTraceDeps,
  prose: IssueText | null,
  ticket: TicketFacts,
): Promise<FixPrCandidate[]> {
  const fixes: FixPrCandidate[] = []
  if (!prose) return fixes
  const text = [prose.description, ...prose.comments.map((c) => c.body)].join('\n')

  interface Ref {
    coord: { repoOwner: string; repoName: string; number: number }
    /** The ~40 characters before the mention, for the verb read. */
    context: string
  }
  const refs: Ref[] = []
  const contextOf = (m: RegExpMatchArray): string => text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0)
  for (const m of text.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g)) {
    if (!isPrNumber(m[3]!)) continue
    refs.push({
      coord: { repoOwner: m[1]!.toLowerCase(), repoName: m[2]!.toLowerCase(), number: Number(m[3]!) },
      context: contextOf(m),
    })
  }
  for (const m of text.matchAll(/(?<![\w./-])([\w.-]+(?:\/[\w.-]+)?)#(\d+)\b/g)) {
    if (!isPrNumber(m[2]!)) continue
    const coord = await findPrByShorthand(deps.db, deps.orgId, m[1]!, Number(m[2]!))
    if (coord) refs.push({ coord, context: contextOf(m) })
  }

  const seen = new Set<string>()
  const createdAt = ticket.createdAt ? Date.parse(ticket.createdAt) : null
  for (const ref of refs) {
    const id = `${ref.coord.repoOwner}/${ref.coord.repoName}#${ref.coord.number}`.toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    const pr = await storedPullRequest(deps.db, deps.orgId, ref.coord)
    if (!pr || pr.state !== 'merged' || !pr.mergedAt) continue
    const fixWords = /fix|resolv|clos|patch|address/i.test(ref.context)
    const originWords = /introduc|caus|origin|regress|blame|broke/i.test(ref.context)
    const isFix =
      fixWords && !originWords
        ? true
        : originWords && !fixWords
          ? false
          : !(createdAt != null && Date.parse(pr.mergedAt) < createdAt)
    if (isFix) fixes.push({ ...ref.coord, title: pr.title, url: pr.htmlUrl, mergedAt: pr.mergedAt, via: 'text' })
  }
  return fixes
}

/** Whether digits from ticket text can name a PR: `pull_requests.number` is a Postgres integer. */
const isPrNumber = (digits: string): boolean => Number(digits) <= 2_147_483_647

/**
 * How long after the ticket closed a merge can still be its fix. A ticket is
 * often closed in the same minute its fix merges, on either side of it.
 */
const FIX_AFTER_CLOSE_MS = 60 * 60 * 1000

/**
 * The fix that closed the ticket: the strongest tier, then the last merge by
 * the close, else the first one just after it. The tiers are docs/metrics.md
 * §6's: the key in a branch or title, a session that worked on both, a PR the
 * ticket's text names. Enterprise ranked a named PR with the key, so a later
 * mention beat the PR carrying the key; and it took the newest merge, so a
 * follow-up naming the ticket after it closed (tests, docs) beat the fix.
 */
function pickFixPr(
  candidates: FixPrCandidate[],
  textFixes: FixPrCandidate[],
  ticket: TicketFacts,
): FixPrCandidate | null {
  const merged = (c: FixPrCandidate): number => Date.parse(c.mergedAt)
  const closed = ticket.closedAt ? Date.parse(ticket.closedAt) : null
  const all = [...candidates, ...textFixes].filter((c) => closed == null || merged(c) <= closed + FIX_AFTER_CLOSE_MS)
  if (all.length === 0) return null
  // A fix can't merge before the bug was reported: drop clearly earlier PRs that merely name the key.
  const created = ticket.createdAt ? Date.parse(ticket.createdAt) : null
  const plausible = created != null ? all.filter((c) => merged(c) >= created) : all
  const pool = plausible.length ? plausible : all
  const tier = (v: FixPrCandidate['via']): number => (v === 'key' ? 0 : v === 'session' ? 1 : 2)
  const late = (c: FixPrCandidate): boolean => closed != null && merged(c) > closed
  pool.sort(
    (a, b) =>
      tier(a.via) - tier(b.via) ||
      Number(late(a)) - Number(late(b)) ||
      (late(a) ? merged(a) - merged(b) : merged(b) - merged(a)),
  )
  return pool[0]!
}

// ---------------------------------------------------------------------------
// The blame ladder
// ---------------------------------------------------------------------------

/**
 * The ladder's decision table, enterprise's: a gate the veto didn't dispute
 * (it confirmed, or no model) is `gated` (traced): the model can veto, never
 * override silently. Otherwise (no gate: a fix that only adds lines, or blame
 * spread out; or a dispute) an agent link the code validated is `agent`
 * (inferred); else `none`. A wrong link is worse than none.
 */
export function planOriginV2(gate: boolean, vetoDisputes: boolean, agentLinked: boolean): 'gated' | 'agent' | 'none' {
  if (gate && !vetoDisputes) return 'gated'
  return agentLinked ? 'agent' : 'none'
}

/** What the ladder settled on, before it becomes a row. */
interface ResolvedOrigin {
  kind: 'pr' | 'commit'
  repoOwner: string
  repoName: string
  number: number | null
  title: string | null
  url: string | null
  mergedAt: string | null
  commitSha: string | null
  commitDate: string | null
  commitMsg: string | null
  source: 'traced' | 'inferred'
  lines: number
}

/** The commit behind a PR target: the majority sha among its blamed removed lines. */
function majoritySha(blame: BlameEvidence, key: string): string | null {
  const counts = new Map<string, number>()
  for (const l of blame.lines) {
    if (l.kind !== 'removed' || l.viaRefactor || targetKey(l) !== key) continue
    counts.set(l.sha, (counts.get(l.sha) ?? 0) + 1)
  }
  let best: string | null = null
  let n = 0
  for (const [sha, c] of counts) {
    if (c > n) {
      best = sha
      n = c
    }
  }
  return best
}

async function resolveGatedOrigin(
  deps: DefectTraceDeps,
  fix: FixPrCandidate,
  blame: BlameEvidence,
  gate: BlameTarget,
): Promise<ResolvedOrigin> {
  if (gate.kind === 'commit') {
    return {
      kind: 'commit',
      repoOwner: fix.repoOwner,
      repoName: fix.repoName,
      number: null,
      title: null,
      url: `https://github.com/${fix.repoOwner}/${fix.repoName}/commit/${gate.sha}`,
      mergedAt: null,
      commitSha: gate.sha ?? null,
      commitDate: iso(gate.committedDate),
      commitMsg: gate.messageHeadline ?? null,
      source: 'traced',
      lines: gate.removedLines,
    }
  }
  const pr = gate.pr!
  const stored = await storedPullRequest(deps.db, deps.orgId, pr)
  return {
    kind: 'pr',
    repoOwner: pr.repoOwner,
    repoName: pr.repoName,
    number: pr.number,
    title: stored?.title ?? pr.title,
    url: stored?.htmlUrl ?? `https://github.com/${pr.repoOwner}/${pr.repoName}/pull/${pr.number}`,
    mergedAt: iso(pr.mergedAt),
    commitSha: majoritySha(blame, targetKey({ pr })),
    commitDate: null,
    commitMsg: null,
    source: 'traced',
    lines: gate.removedLines,
  }
}

/** The agent's pick as an origin: a PR it named (and the finish gate checked), or a bare commit. */
async function resolveAgentOrigin(
  deps: DefectTraceDeps,
  fix: FixPrCandidate,
  blame: BlameEvidence,
  picked: NonNullable<AgentOutcome['origin']>,
): Promise<ResolvedOrigin> {
  if (picked.kind === 'commit') {
    return {
      kind: 'commit',
      repoOwner: fix.repoOwner,
      repoName: fix.repoName,
      number: null,
      title: null,
      url: `https://github.com/${fix.repoOwner}/${fix.repoName}/commit/${picked.sha}`,
      mergedAt: null,
      commitSha: picked.sha,
      commitDate: iso(picked.committedDate),
      commitMsg: picked.messageHeadline,
      source: 'inferred',
      lines: blame.targets.find((t) => t.kind === 'commit' && t.sha === picked.sha)?.removedLines ?? 0,
    }
  }
  const pr = picked.pr
  const stored = await storedPullRequest(deps.db, deps.orgId, pr)
  const target = blame.targets.find((t) => t.kind === 'pr' && t.pr!.number === pr.number)
  return {
    kind: 'pr',
    repoOwner: pr.repoOwner,
    repoName: pr.repoName,
    number: pr.number,
    title: stored?.title ?? pr.title,
    url: stored?.htmlUrl ?? `https://github.com/${pr.repoOwner}/${pr.repoName}/pull/${pr.number}`,
    mergedAt: iso(pr.mergedAt),
    commitSha: majoritySha(blame, targetKey({ pr })),
    commitDate: null,
    commitMsg: null,
    source: 'inferred',
    lines: target?.removedLines ?? 0,
  }
}

function originKey(origin: ResolvedOrigin): string {
  return origin.kind === 'pr'
    ? targetKey({
        pr: {
          repoOwner: origin.repoOwner,
          repoName: origin.repoName,
          number: origin.number!,
          title: null,
          mergedAt: '',
        },
      })
    : `commit:${origin.commitSha}`
}

/**
 * Only the selected origin's entry is kept: it carries the evidence (the
 * lines it introduced, the fix's diff), not a list of also-rans.
 */
function blameCandidates(blame: BlameEvidence, origin: ResolvedOrigin | null): OriginCandidate[] {
  if (!origin) return []
  const key = originKey(origin)
  const entry: OriginCandidate = {
    repoOwner: origin.repoOwner,
    repoName: origin.repoName,
    number: origin.number ?? 0,
    ...(origin.kind === 'commit' ? { sha: origin.commitSha } : {}),
    lines: origin.lines,
    title: origin.title ?? origin.commitMsg,
  }
  entry.introducedLines = blame.lines
    .filter((l) => l.kind === 'removed' && targetKey(l) === key)
    .slice(0, 40)
    .map((l) => ({ path: l.path, text: l.text }))
  // The fix's landed diff, rendered for display.
  entry.contextDiff = renderAnnotatedDiff(blame, 3000, { display: true })
  return [entry]
}

/** The (path, pre-fix line) set the origin wrote among the fix's removals. */
function tracedLineSet(blame: BlameEvidence, origin: ResolvedOrigin): Set<string> {
  const key = originKey(origin)
  const set = new Set<string>()
  for (const l of blame.lines) {
    if (l.kind === 'removed' && targetKey(l) === key) set.add(`${l.path}:${l.oldLine}`)
  }
  return set
}

/** Blocks around the traced lines: near-consecutive lines grouped per file, with 3 lines of context. */
function derivedCulpritRefs(traced: Set<string>): CulpritRef[] {
  const byPath = new Map<string, number[]>()
  for (const k of traced) {
    const i = k.lastIndexOf(':')
    const path = k.slice(0, i)
    const no = Number(k.slice(i + 1))
    const arr = byPath.get(path) ?? []
    arr.push(no)
    byPath.set(path, arr)
  }
  const refs: CulpritRef[] = []
  for (const [path, nos] of byPath) {
    nos.sort((a, b) => a - b)
    let start = nos[0]!
    let prev = nos[0]!
    for (const no of nos.slice(1).concat([Number.MAX_SAFE_INTEGER])) {
      if (no - prev > 6) {
        refs.push({ path, startLine: Math.max(1, start - 3), endLine: prev + 3, why: '' })
        start = no
      }
      prev = no
    }
    if (refs.length >= 4) break
  }
  return refs.slice(0, 4)
}

/** The most lines kept per block: a pinpoint, not a file. */
const CULPRIT_BLOCK_MAX_LINES = 60

/**
 * The culprit blocks' code from the commit before the fix, so they show
 * without asking GitHub again, with the lines the fix removed that blame to
 * the origin marked: the model's `refs` when it gave some, else blocks around
 * the traced lines. A file that can't be read is skipped, never guessed.
 */
async function buildCulpritBlocks(
  deps: { github: GithubApi; log: Logger },
  blame: BlameEvidence,
  origin: ResolvedOrigin,
  refs: CulpritRef[],
): Promise<CulpritBlock[]> {
  const traced = tracedLineSet(blame, origin)
  const wanted = refs.length ? refs : derivedCulpritRefs(traced)
  const bodies = new Map<string, string | null>()
  const repo = { repoOwner: origin.repoOwner, repoName: origin.repoName }
  const out: CulpritBlock[] = []
  for (const ref of wanted.slice(0, 4)) {
    if (!bodies.has(ref.path)) {
      // Blocks are what the page shows beside the origin, not evidence for it: a read that fails costs one block.
      const body = await fetchFileAt(deps, repo, blame.preFixSha, ref.path).catch((err: Error) => {
        deps.log.debug(`defect-trace: contents ${ref.path} failed — ${err.message}`)
        return null
      })
      bodies.set(ref.path, body)
    }
    const body = bodies.get(ref.path)
    if (body == null) continue
    const fileLines = body.split('\n')
    const start = Math.min(Math.max(1, ref.startLine), fileLines.length)
    const end = Math.min(Math.max(start, ref.endLine), fileLines.length, start + CULPRIT_BLOCK_MAX_LINES - 1)
    const lines: CulpritBlock['lines'] = []
    for (let no = start; no <= end; no++) {
      const isTraced = traced.has(`${ref.path}:${no}`)
      lines.push({ no, text: fileLines[no - 1] ?? '', ...(isTraced ? { traced: true } : {}) })
    }
    out.push({ path: ref.path, startLine: start, endLine: end, why: ref.why, lines })
  }
  return out
}

// ---------------------------------------------------------------------------
// The veto
// ---------------------------------------------------------------------------

const VETO_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'rationale', 'category', 'rootCause', 'preventability'],
  properties: {
    verdict: {
      type: 'string',
      enum: ['confirms', 'disputes'],
      description:
        'confirms: the presented origin introduced the defect. disputes: it did not (or you cannot defend it).',
    },
    rationale: { type: 'string', description: '1-2 sentences: why the origin is (or is not) the root cause' },
    culpritLines: {
      type: ['array', 'null'],
      description:
        'on confirms: WHERE the bug lives — 1-4 blocks of pre-fix code (use the pre-fix line numbers from the evidence), each with a one-line why',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'startLine', 'endLine', 'why'],
        properties: {
          path: { type: 'string' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
          why: { type: 'string' },
        },
      },
    },
    category: { type: 'string', enum: ['logic', 'missing-validation', 'race', 'config', 'integration', 'other'] },
    rootCause: { type: 'string', description: '2-3 sentence root-cause summary of the bug' },
    preventability: { type: 'string', description: 'one sentence: what would have caught this earlier, if anything' },
  },
} as const

/** The veto's answer: confirm or dispute, with the bug's insight and, on a confirm, where it lives. */
interface Veto {
  disputes: boolean
  rationale: string
  insight: DefectLlmInsight
  culpritLines: CulpritRef[]
}

/**
 * The presumptive origin's own story (its description, commit subjects and a
 * clipped diff, the fix's files first), so the veto judges the origin's
 * content and intent, not only the fix side's blame. Each read is bounded,
 * and a gap makes a shorter dossier, never a failed veto.
 */
async function originDossier(
  deps: DefectTraceDeps,
  fix: FixPrCandidate,
  gate: BlameTarget,
  blame: BlameEvidence,
): Promise<string> {
  const paths = new Set(blame.files.flatMap((f) => [f.oldPath, f.newPath]))
  const parts: string[] = []
  if (gate.kind === 'pr') {
    const pr = gate.pr!
    const coord = { repoOwner: pr.repoOwner, repoName: pr.repoName, number: pr.number }
    const body = await fetchPrBody(deps, coord)
    if (body) parts.push(`Description:\n${clipStr(body, 1500)}`)
    const subjects = await fetchCommitSubjects(deps, coord)
    if (subjects.length) parts.push(`Commits:\n${subjects.map((s) => `- ${s}`).join('\n')}`)
    if (deps.github) {
      try {
        const diff = await deps.github.raw(
          `/repos/${coord.repoOwner}/${coord.repoName}/pulls/${coord.number}`,
          'application/vnd.github.v3.diff',
        )
        if (diff)
          parts.push(`Diff (sections touching the fix's files first):\n${clipDiffPreferring(diff, paths, 6000)}`)
      } catch (err) {
        deps.log.debug(`defect-trace: origin diff fetch failed (${(err as Error).message})`)
      }
    }
  } else if (gate.sha && deps.github) {
    const c = await fetchCommit({ github: deps.github, log: deps.log }, fix, gate.sha).catch((err: Error) => {
      deps.log.debug(`defect-trace: origin commit fetch failed (${err.message})`)
      return null
    })
    if (c) {
      if (c.message) parts.push(`Message:\n${clipStr(c.message, 1000)}`)
      const patches = c.files
        .filter((f) => f.patch)
        .sort((a, b) => Number(paths.has(b.filename)) - Number(paths.has(a.filename)))
        .map((f) => `--- ${f.filename}\n${f.patch}`)
        .join('\n')
      if (patches) parts.push(`Patch (files the fix touched first):\n${clipStr(patches, 6000)}`)
    }
  }
  return parts.join('\n\n')
}

/**
 * One bounded call: confirm or dispute the gate's presumptive origin against
 * the blame-annotated evidence. Deliberately narrow: it can't name another
 * origin (that is the agent's job, with tools to check), only stop a wrong
 * one becoming a `traced` row. Null when the answer carries no verdict (a
 * reply cut short): the gate stands, as for a failed call.
 */
async function vetoBlamedOrigin(
  llm: LlmClient,
  input: {
    ticket: TicketFacts
    prose: IssueText | null
    fix: FixPrCandidate
    blame: BlameEvidence
    gate: BlameTarget
    dossier: string
  },
): Promise<Veto | null> {
  const { ticket, prose, fix, blame, gate, dossier } = input
  const parts: string[] = [
    `## Bug ticket ${ticket.key}: ${ticket.title ?? '(no title)'} (reported ${ticket.createdAt ?? '?'})`,
  ]
  if (prose?.description) parts.push(`### Description\n${clipStr(prose.description, MAX_BODY_CHARS)}`)
  let commentBudget = 6000
  for (const c of prose?.comments ?? []) {
    if (commentBudget <= 0) break
    const body = clipStr(c.body, Math.min(MAX_COMMENT_CHARS, commentBudget))
    commentBudget -= body.length
    parts.push(`### Comment (${c.author ?? 'unknown'})\n${body}`)
  }
  parts.push(
    `## Fix PR ${fix.repoOwner}/${fix.repoName}#${fix.number}: ${fix.title ?? '(no title)'} — merged ${fix.mergedAt}`,
    `## The fix's landed diff, blame-annotated (pre-fix line numbers)\n${renderAnnotatedDiff(blame, 10_000)}`,
    `## Blame aggregation over the fix's removed lines\n${blame.targets.map((t) => `- ${renderTarget(t)}`).join('\n')}`,
    `## Presumptive origin (deterministic blame): ${renderTarget(gate)}` +
      (dossier ? `\n### The presumptive origin's own change\n${dossier}` : '') +
      `\nConfirm it introduced the defect the fix corrects, or dispute it.`,
  )
  const { data } = await llm.completeStructured({
    system:
      'You are a software-forensics analyst. A bug was fixed by a pull request; deterministic git blame over the ' +
      "fix's changed lines points at one origin (a PR, or a bare commit when the code predates any PR). Your job is " +
      'to CONFIRM that origin introduced the defect, or DISPUTE it. Read the fix: it reveals what was wrong by what ' +
      'it changes. Dispute when the presumptive origin merely touched the text without authoring the flaw — a ' +
      'refactor or move (lines marked "last touch was a refactor/move" are exactly that), incidental lines, or a fix ' +
      'that patches around a bug living elsewhere. Dispute also when the fix tightens a constraint (a version floor, ' +
      "a limit, a validation rule) that a LATER change violated — the origin is the violator, not the constraint's " +
      'author. If the bug report or a comment names a cause, treat it as an ' +
      'UNVERIFIED hint. Be conservative both ways: confirm only what the code supports; a wrong attribution is worse ' +
      'than none. Always summarize the root cause, category, and what could have caught it earlier. On confirms, also ' +
      'pinpoint WHERE the bug lives (culpritLines): 1-4 small blocks of pre-fix code, using the pre-fix line numbers ' +
      'shown in the evidence, each with a one-line why.',
    user: parts.join('\n\n'),
    schema: VETO_SCHEMA as unknown as Record<string, unknown>,
    toolName: 'origin_verdict',
    maxTokens: 5000,
  })
  const d = data as {
    verdict?: 'confirms' | 'disputes'
    rationale?: string
    culpritLines?: Array<{ path?: string; startLine?: number; endLine?: number; why?: string }> | null
    category?: string
    rootCause?: string
    preventability?: string
  }
  if (d.verdict !== 'confirms' && d.verdict !== 'disputes') return null
  return {
    disputes: d.verdict === 'disputes',
    rationale: d.rationale ?? '',
    insight: { category: d.category ?? 'other', rootCause: d.rootCause ?? '', preventability: d.preventability ?? '' },
    culpritLines: cleanCulprits(d.culpritLines),
  }
}

// Per-item caps, so the prompt stays bounded however large a ticket or PR is.
const MAX_BODY_CHARS = 2000
const MAX_COMMENT_CHARS = 800
const MAX_COMMIT_SUBJECTS = 20

function clipStr(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n…[truncated]` : s
}

/** A PR's description, read from GitHub. */
async function fetchPrBody(
  deps: DefectTraceDeps,
  coord: { repoOwner: string; repoName: string; number: number },
): Promise<string | null> {
  if (!deps.github) return null
  try {
    const pr = await deps.github.json<{ body?: string | null }>(
      `/repos/${coord.repoOwner}/${coord.repoName}/pulls/${coord.number}`,
    )
    return pr?.body ?? null
  } catch (err) {
    deps.log.debug(`defect-trace: PR body fetch failed (${(err as Error).message})`)
    return null
  }
}

/** A PR's commit subjects (each message's first line), deduped and capped: the intent behind the change. */
async function fetchCommitSubjects(
  deps: DefectTraceDeps,
  coord: { repoOwner: string; repoName: string; number: number },
): Promise<string[]> {
  if (!deps.github) return []
  try {
    const commits = await deps.github.paged<{ commit?: { message?: string } }>(
      `/repos/${coord.repoOwner}/${coord.repoName}/pulls/${coord.number}/commits`,
      { maxPages: 2 },
    )
    const subjects: string[] = []
    const seen = new Set<string>()
    for (const c of commits) {
      const subj = (c.commit?.message ?? '').split('\n')[0]!.trim()
      if (subj && !seen.has(subj)) {
        seen.add(subj)
        subjects.push(subj)
      }
      if (subjects.length >= MAX_COMMIT_SUBJECTS) break
    }
    return subjects
  } catch (err) {
    deps.log.debug(`defect-trace: commits fetch failed (${(err as Error).message})`)
    return []
  }
}

function daysBetween(fromIso: string | null, toIso: string | null): number | null {
  if (!fromIso || !toIso) return null
  return Math.max(0, Math.floor((Date.parse(toIso) - Date.parse(fromIso)) / DAY_MS))
}

function emptyChain(ticket: TicketFacts): DefectInput {
  return {
    ticketKey: ticket.key,
    ticketTitle: ticket.title,
    ticketPriority: ticket.priority,
    ticketCreatedAt: ticket.createdAt,
    ticketClosedAt: ticket.closedAt,
    status: 'unlinked',
    fixRepoOwner: null,
    fixRepoName: null,
    fixNumber: null,
    fixTitle: null,
    fixUrl: null,
    fixMergedAt: null,
    fixSessionId: null,
    fixUserId: null,
    originRepoOwner: null,
    originRepoName: null,
    originNumber: null,
    originTitle: null,
    originUrl: null,
    originMergedAt: null,
    originSessionId: null,
    originUserId: null,
    originSource: null,
    originResolver: null,
    originKind: null,
    originCommitSha: null,
    originCommitDate: null,
    originCommitMsg: null,
    originHarness: null,
    aiIntroduced: false,
    tracedLines: 0,
    originCandidates: [],
    latentDays: null,
    timeToFixDays: null,
    llmVerdict: null,
    llmInsight: null,
    llmModel: null,
    unblamedPaths: [],
    llmFailed: false,
  }
}
