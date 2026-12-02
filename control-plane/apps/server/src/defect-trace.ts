/**
 * The defect trace (docs/metrics.md §6): one closed Jira Bug in, one
 * `defects` row out. Enterprise's apps/worker/src/defect-trace.ts, ported
 * without its LLM arms:
 *
 * 1. The ticket's facts, from Jira or else its artifact row. Not a bug, or
 *    not done, and nothing is written (a reopened ticket's row is deleted).
 * 2. Its fix PR: its key in a merged PR's branch or title, then a session
 *    that worked on both, then a PR its own text names as the fix.
 * 3. The origin, by the blame ladder: blame the fix's landed diff at the
 *    commit before it (defect-blame.ts), and take the top PR or commit when
 *    it clears the concentration gate.
 *
 * What is left out until the LLM layer (§6): enterprise's veto of a gated
 * origin, its investigation agent for a fix the gate can't decide, and its
 * insight (category, root cause). Without them enterprise records the
 * ungated fix `untraced`, as this does; the agent only ever adds links.
 *
 * There is deliberately no fallback attribution, as there: when blame is
 * unavailable the fix chain is recorded `untraced`. A wrong link is worse
 * than none.
 */
import { lineHash, normalizeLine } from '@tuneloop/cp-store/lines'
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
  type FixPrCandidate,
  type OriginCandidate,
  type OriginResolver,
} from '@tuneloop/cp-store/defects'
import type { DB } from '@tuneloop/cp-store'
import type { IssueText, JiraGateway } from '@tuneloop/cp-store/jira-gateway'
import {
  buildBlameEvidence,
  concentrationGate,
  fetchFileAt,
  renderAnnotatedDiff,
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
  if (deps.github) {
    try {
      blame = await buildBlameEvidence({ github: deps.github, log: deps.log }, fix)
    } catch (err) {
      deps.log.warn(`defect-trace ${key}: blame unavailable (${(err as Error).message})`)
    }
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
  const plan = planOriginV2(!!gate, false, false)
  const origin = plan === 'gated' && gate ? await resolveGatedOrigin(deps, fix, blame, gate) : null

  // Sessions join a PR origin's OWN net-added rows on the exact blamed pairs:
  // a last-touch join would credit a stacked carrier PR that re-recorded them.
  let originSession: { sessionId: string | null; source: string | null; userId: string | null } | null = null
  if (origin?.kind === 'pr' && origin.number != null) {
    const coord = { repoOwner: origin.repoOwner, repoName: origin.repoName, number: origin.number }
    const k = targetKey({ pr: { ...coord, title: null, mergedAt: '' } })
    const pairs = blame.lines
      .filter((l) => l.kind === 'removed' && targetKey(l) === k)
      .map((l) => ({ path: l.path, lineHash: lineHash(normalizeLine(l.text)) }))
    originSession = await dominantLineSession(deps.db, deps.orgId, coord, pairs)
  }

  const originCandidates = blameCandidates(blame, origin)
  if (origin && originCandidates[0] && deps.github) {
    const blocks = await buildCulpritBlocks({ github: deps.github, log: deps.log }, blame, origin)
    if (blocks.length) originCandidates[0].culpritBlocks = blocks
  }

  const originResolver: OriginResolver = plan === 'gated' ? 'gate' : 'none'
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
  }
  await upsertDefect(deps.db, deps.orgId, row)
  deps.log.info(
    `defect-trace ${key}: ${row.status}, fix ${fix.repoOwner}/${fix.repoName}#${fix.number}` +
      (origin
        ? ` ← ${origin.kind === 'commit' ? `commit ${origin.commitSha?.slice(0, 7)}` : `#${origin.number}`} (${origin.lines} blamed line(s))`
        : ' (no origin cleared the gate)'),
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
 * The fix that closed the ticket: the strongest tier, the newest merge. The
 * tiers are docs/metrics.md §6's: the key in a branch or title, a session
 * that worked on both, a PR the ticket's text names. Enterprise ranked a
 * named PR with the key, so a later mention beat the PR carrying the key.
 */
function pickFixPr(
  candidates: FixPrCandidate[],
  textFixes: FixPrCandidate[],
  ticket: TicketFacts,
): FixPrCandidate | null {
  const all = [...candidates, ...textFixes]
  if (all.length === 0) return null
  // A fix can't merge before the bug was reported: drop clearly earlier PRs that merely name the key.
  const created = ticket.createdAt ? Date.parse(ticket.createdAt) : null
  const plausible = created != null ? all.filter((c) => Date.parse(c.mergedAt) >= created) : all
  const pool = plausible.length ? plausible : all
  const tier = (v: FixPrCandidate['via']): number => (v === 'key' ? 0 : v === 'session' ? 1 : 2)
  pool.sort((a, b) => tier(a.via) - tier(b.via) || Date.parse(b.mergedAt) - Date.parse(a.mergedAt))
  return pool[0]!
}

// ---------------------------------------------------------------------------
// The blame ladder
// ---------------------------------------------------------------------------

/**
 * The ladder's decision table (enterprise's, whole, for when the LLM layer
 * lands): a gate the veto didn't dispute is `gated` (traced); otherwise an
 * agent link is `agent` (inferred); else `none`. Called here with no veto
 * and no agent.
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

interface CulpritRef {
  path: string
  startLine: number
  endLine: number
  why: string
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
 * the origin marked. A file that can't be read is skipped, never guessed.
 */
async function buildCulpritBlocks(
  deps: { github: GithubApi; log: Logger },
  blame: BlameEvidence,
  origin: ResolvedOrigin,
): Promise<CulpritBlock[]> {
  const traced = tracedLineSet(blame, origin)
  const bodies = new Map<string, string | null>()
  const repo = { repoOwner: origin.repoOwner, repoName: origin.repoName }
  const out: CulpritBlock[] = []
  for (const ref of derivedCulpritRefs(traced)) {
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
  }
}
