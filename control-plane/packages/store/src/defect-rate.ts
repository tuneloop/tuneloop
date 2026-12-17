/**
 * Defect rate's read (docs/internal/metrics.md §6): enterprise's
 * packages/store/src/defect-rate.ts and the two reads it composes from
 * defects.ts (`defectRateDenominators`, `listDefectsEnriched`), with an
 * organization on every query and this repository's scope.
 *
 * Two flat reads composed by pure functions, so the current headline, the
 * one before it and the trend can't disagree: three views of one row set.
 *
 * - Cohorts anchor on the ORIGIN's merge, so a bug-fixing sprint changes
 *   nothing about the current bucket.
 * - Rate = defective merged PRs / merged PRs. The numerator is distinct
 *   origin PRs (one PR causing two bugs is one bad PR), and only PRs in the
 *   denominator count: a defect from an origin outside it (another team's, or
 *   outside the window) shows in the lists and can't move the rate.
 * - W gates the rate only. A bucket younger than W is maturing.
 *
 * Where it differs from enterprise:
 * - **Every merged PR counts**, in a repo the App reaches, where enterprise
 *   counted only AI-assisted ones (content match credited a session with a
 *   line): most PRs are, so the AI-assisted rate is nearly this one, and the
 *   agent breakdown still reads PRs no session wrote apart ("No agent").
 *   Nor is the share of bugs AI-introduced reported (discussion of
 *   2026-12-02). A PR content match hasn't read yet is sized by GitHub's
 *   counts.
 * - **Scope is the spender rule** (docs/internal/metrics.md §3): a team's PRs are the
 *   ones its sessions touched, and its defects those whose origin (or, with
 *   none, fix) PR its sessions touched. Enterprise reached a PR through its
 *   repo. An unlinked defect has no PR, so a scope hides it, as there.
 * - **No team breakdown** (§1), so no team on a row.
 * - **Bucket labels are the tab's** (`2026-07-20`, `2026-W29`, `2026-07`, in
 *   UTC), where enterprise keyed weeks by their Monday's date.
 */
import { artifactReach, ORG_SCOPE, Params } from './artifacts'
import type { DB } from './db'
import { DEFECT_COLUMNS, DEFECT_SUMMARY_COLUMNS, hydrateDefect, type DefectRow } from './defects'
import type { MetricScope } from './policy'

export type DefectRateDimension = '' | 'harness' | 'complexity' | 'repo'

export interface DefectRateQuery {
  /** The window in days, or 'all'. Ignored when `from` or `to` is given. */
  days: number | 'all'
  /** Optional custom range bounds (ISO strings). */
  from?: string | null
  to?: string | null
  /** W: a defect counts against its origin only when its ticket was created within W days of the origin's merge. Null: every linked defect counts, and nothing is maturing. */
  lookback: number | null
  bucket: 'day' | 'week' | 'month'
  by: DefectRateDimension
  /** ISO "now", passed in so tests are deterministic. */
  now: string
  scope?: MetricScope
}

/** One merged PR: the rate's denominator grain. */
export interface DenominatorPr {
  repoOwner: string
  repoName: string
  number: number
  mergedAt: string
  /** Added plus removed lines: the attribution rollup's totals, or GitHub's before content match reads it. */
  lines: number
  /** The source of the session that wrote most of its added lines; null when none did. */
  harness: string | null
}

/** A defect row with what the page shows beside it. */
export interface DefectListRow extends DefectRow {
  /** The origin PR's GitHub author. */
  originAuthor: string | null
  /** The origin PR's added plus removed lines, when content match read it. */
  originLines: number | null
  fixAuthor: string | null
  /** The fix session's source. */
  fixHarness: string | null
}

export interface DefectRatePoint {
  bucket: string
  num: number
  denom: number
  rate: number | null
  maturing: boolean
}

interface Kpi {
  rate: number | null
  num: number
  denom: number
}

/** One row of the bugs list. */
export interface DefectSummary {
  ticketKey: string
  ticketTitle: string | null
  ticketUrl: string | null
  priority: string | null
  status: string
  aiIntroduced: boolean
  originSource: string | null
  category: string | null
  ticketCreatedAt: string | null
  ticketClosedAt: string | null
  latentDays: number | null
  timeToFixDays: number | null
  origin: DefectPrSide | null
  /** Set instead of `origin` when the blame resolved a bare commit no PR carried. */
  originCommit: DefectCommitSide | null
  fix: DefectPrSide | null
}

export interface DefectCommitSide {
  repo: string
  sha: string
  message: string | null
  url: string | null
  committedAt: string | null
}

export interface DefectPrSide {
  repo: string
  number: number
  title: string | null
  url: string | null
  mergedAt: string | null
  author: string | null
  harness: string | null
}

export interface DefectArtifactBug {
  ticketKey: string
  ticketTitle: string | null
  ticketUrl: string | null
  daysToDefect: number | null
}

/** One row of the "PRs that led to defects" table, grouped by distinct origin PR. */
export interface DefectArtifactRow {
  kind: 'pr'
  repo: string
  number: number
  title: string | null
  url: string | null
  author: string | null
  complexity: number
  cxBand: CxBand
  harness: string
  mergedAt: string
  defectRef: string
  bugs: DefectArtifactBug[]
  category: string | null
  daysToDefect: number | null
}

export interface DefectRateResponse {
  lookback: number | null
  kpi: { current: Kpi; previous: Kpi }
  buckets: string[]
  points: DefectRatePoint[]
  series: Array<{ label: string; points: DefectRatePoint[] }>
  breakdown: Array<{ label: string; num: number; denom: number; rate: number | null }>
  /** The LLM's root-cause categories over the window's linked defects; 'uncategorized' until that layer. */
  composition: Array<{ type: string; count: number }>
  /** How many closed bugs the pipeline couldn't chain. */
  counts: { linked: number; untraced: number; unlinked: number }
  medianLatentDays: number | null
  medianTimeToFixDays: number | null
  defects: DefectSummary[]
  artifacts: DefectArtifactRow[]
}

/** Size bands: the same keys and line ranges as the size filter. */
export type CxBand = 'trivial' | 'small' | 'medium' | 'large' | 'xl'
const CX_BANDS: Array<{ key: CxBand; max: number }> = [
  { key: 'trivial', max: 10 },
  { key: 'small', max: 100 },
  { key: 'medium', max: 500 },
  { key: 'large', max: 1500 },
  { key: 'xl', max: Infinity },
]
function bandOf(lines: number): CxBand {
  for (const b of CX_BANDS) if (lines <= b.max) return b.key
  return 'xl'
}

/** Session sources, as the Sessions tab names them. */
const HARNESS_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
  antigravity: 'Antigravity',
}
const NO_AGENT = 'No agent'
function harnessLabel(source: string | null): string {
  if (!source) return NO_AGENT
  return HARNESS_LABELS[source] ?? source
}

const DAY_MS = 86_400_000

/** A moment's bucket label, in UTC: the tab's other charts' (`bucketExpr`) day, ISO week and month. */
export function defectBucketKey(iso: string, bucket: 'day' | 'week' | 'month'): string {
  const d = new Date(iso)
  if (bucket === 'month') return d.toISOString().slice(0, 7)
  if (bucket === 'week') {
    // The ISO week: the one holding the Thursday of this date's Monday-to-Sunday week.
    const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
    thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7))
    const year = thursday.getUTCFullYear()
    const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) + 1
    return `${year}-W${String(week).padStart(2, '0')}`
  }
  return d.toISOString().slice(0, 10)
}

/**
 * Every bucket of the window, so quiet periods show as gaps. From the
 * cutoff's own bucket, which the KPI counts from: enterprise's started a day
 * later and left the partial first bucket off the chart.
 */
function axis(now: Date, days: number, bucket: 'day' | 'week' | 'month'): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (let d = days; d >= 0; d--) {
    const k = defectBucketKey(new Date(now.getTime() - d * DAY_MS).toISOString(), bucket)
    if (!seen.has(k)) {
      seen.add(k)
      out.push(k)
    }
  }
  return out
}

function rateOf(num: number, denom: number): number | null {
  return denom > 0 ? num / denom : null
}

/** The middle value, or the mean of the middle two; null when empty. */
function median(values: number[]): number | null {
  if (!values.length) return null
  const s = values.slice().sort((a, b) => a - b)
  const mid = s.length / 2
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[mid - 1]! + s[mid]!) / 2
}

function prKey(p: { repoOwner: string; repoName: string; number: number }): string {
  return `${p.repoOwner.toLowerCase()}/${p.repoName.toLowerCase()}#${p.number}`
}

function dimOf(pr: DenominatorPr, by: DefectRateDimension): string {
  if (by === 'harness') return harnessLabel(pr.harness)
  if (by === 'complexity') return bandOf(pr.lines)
  if (by === 'repo') return `${pr.repoOwner.toLowerCase()}/${pr.repoName.toLowerCase()}`
  return ''
}

/** A defect counts against its origin's cohort only when it surfaced within W; a null W counts every linked one. */
function countsWithinLookback(d: DefectListRow, lookback: number | null): boolean {
  return d.status === 'linked' && d.latentDays != null && (lookback == null || d.latentDays <= lookback)
}

function prSide(
  repoOwner: string | null,
  repoName: string | null,
  number: number | null,
  title: string | null,
  url: string | null,
  mergedAt: string | null,
  author: string | null,
  harness: string | null,
): DefectPrSide | null {
  if (!repoOwner || !repoName || number == null) return null
  return { repo: `${repoOwner}/${repoName}`, number, title, url, mergedAt, author, harness }
}

export function defectSummary(d: DefectListRow, jiraSite: string | null = null): DefectSummary {
  return {
    ticketKey: d.ticketKey,
    ticketTitle: d.ticketTitle,
    ticketUrl: jiraSite ? `${jiraSite.replace(/\/$/, '')}/browse/${d.ticketKey}` : null,
    priority: d.ticketPriority,
    status: d.status,
    aiIntroduced: d.aiIntroduced,
    originSource: d.originSource,
    category: d.llmInsight?.category ?? null,
    ticketCreatedAt: d.ticketCreatedAt,
    ticketClosedAt: d.ticketClosedAt,
    latentDays: d.latentDays,
    timeToFixDays: d.timeToFixDays,
    origin: prSide(
      d.originRepoOwner,
      d.originRepoName,
      d.originNumber,
      d.originTitle,
      d.originUrl,
      d.originMergedAt,
      d.originAuthor,
      d.originHarness ? harnessLabel(d.originHarness) : d.aiIntroduced ? null : NO_AGENT,
    ),
    originCommit:
      d.originKind === 'commit' && d.originCommitSha && d.originRepoOwner && d.originRepoName
        ? {
            repo: `${d.originRepoOwner}/${d.originRepoName}`,
            sha: d.originCommitSha,
            message: d.originCommitMsg,
            url: d.originUrl,
            committedAt: d.originCommitDate,
          }
        : null,
    fix: prSide(
      d.fixRepoOwner,
      d.fixRepoName,
      d.fixNumber,
      d.fixTitle,
      d.fixUrl,
      d.fixMergedAt,
      d.fixAuthor,
      d.fixHarness ? harnessLabel(d.fixHarness) : null,
    ),
  }
}

/** The pure composition: one denominator sweep and one defect list in, the whole response out. */
export function composeDefectRate(
  q: DefectRateQuery,
  denoms: DenominatorPr[],
  defects: DefectListRow[],
  jiraSite: string | null = null,
): DefectRateResponse {
  const custom = Boolean(q.from || q.to)
  const end = q.to ? new Date(q.to) : new Date(q.now)
  const now = new Date(q.now)
  const earliestMerge = () => denoms.reduce((min, p) => Math.min(min, Date.parse(p.mergedAt)), end.getTime())
  // 'all' spans back to the earliest merge, with a 90-day floor so a near-empty deployment's axis isn't a sliver.
  const days = custom
    ? Math.max(1, Math.ceil((end.getTime() - (q.from ? Date.parse(q.from) : earliestMerge())) / DAY_MS))
    : q.days === 'all'
      ? Math.max(90, Math.ceil((end.getTime() - earliestMerge()) / DAY_MS) + 1)
      : q.days
  const cutoff = custom ? (q.from ? Date.parse(q.from) : -Infinity) : end.getTime() - days * DAY_MS
  const endMs = end.getTime()
  const prevCutoff = custom
    ? q.from && q.to
      ? cutoff - (endMs - cutoff)
      : null
    : q.days === 'all'
      ? null
      : endMs - 2 * days * DAY_MS

  // Defects per origin PR, so "defective" is a fact about a PR (the distinct-PR numerator).
  const defectsByOrigin = new Map<string, DefectListRow[]>()
  for (const d of defects) {
    if (d.status !== 'linked' || !d.originRepoOwner || !d.originRepoName || d.originNumber == null) continue
    const k = prKey({ repoOwner: d.originRepoOwner, repoName: d.originRepoName, number: d.originNumber })
    const list = defectsByOrigin.get(k)
    if (list) list.push(d)
    else defectsByOrigin.set(k, [d])
  }
  const defective = (pr: DenominatorPr): boolean =>
    (defectsByOrigin.get(prKey(pr)) ?? []).some((d) => countsWithinLookback(d, q.lookback))

  const current = denoms.filter((p) => {
    const t = Date.parse(p.mergedAt)
    return t >= cutoff && (!custom || !q.to || t < endMs)
  })
  const previous =
    prevCutoff == null
      ? []
      : denoms.filter((p) => {
          const t = Date.parse(p.mergedAt)
          return t >= prevCutoff && t < cutoff
        })
  const tally = (xs: DenominatorPr[]): Kpi => {
    const num = xs.filter(defective).length
    return { rate: rateOf(num, xs.length), num, denom: xs.length }
  }

  const buckets = axis(end, days, q.bucket)
  const pointsFor = (xs: DenominatorPr[]): DefectRatePoint[] => {
    const byBucket = new Map<string, DenominatorPr[]>()
    for (const p of xs) {
      const k = defectBucketKey(p.mergedAt, q.bucket)
      const list = byBucket.get(k)
      if (list) list.push(p)
      else byBucket.set(k, [p])
    }
    return buckets.map((b) => {
      const ys = byBucket.get(b) ?? []
      const num = ys.filter(defective).length
      // Maturity keys off the YOUNGEST member: the bucket is final only once its most recent PR has had W days.
      const youngest = ys.reduce((max, p) => Math.max(max, Date.parse(p.mergedAt)), -Infinity)
      const ageDays = youngest === -Infinity ? Infinity : (now.getTime() - youngest) / DAY_MS
      const maturing = q.lookback != null && ageDays < q.lookback
      return { bucket: b, num, denom: ys.length, rate: rateOf(num, ys.length), maturing }
    })
  }
  const points = pointsFor(current)

  const breakdown: DefectRateResponse['breakdown'] = []
  const series: DefectRateResponse['series'] = []
  if (q.by) {
    const groups = new Map<string, DenominatorPr[]>()
    for (const p of current) {
      const k = dimOf(p, q.by)
      const list = groups.get(k)
      if (list) list.push(p)
      else groups.set(k, [p])
    }
    for (const [label, xs] of groups) {
      const num = xs.filter(defective).length
      breakdown.push({ label, num, denom: xs.length, rate: rateOf(num, xs.length) })
      series.push({ label, points: pointsFor(xs) })
    }
    breakdown.sort((a, b) => (b.rate ?? 0) - (a.rate ?? 0))
    const order = new Map(breakdown.map((b, i) => [b.label, i]))
    series.sort((a, b) => (order.get(a.label) ?? 0) - (order.get(b.label) ?? 0))
  }

  // The lists window on what they anchor on: a linked defect on its origin's merge (or its commit's date), an
  // unchained one on its ticket's creation. W plays no part, and All lists every one.
  const inWindow = (iso: string | null): boolean => {
    if (!custom && q.days === 'all') return true
    if (iso == null) return false
    const t = Date.parse(iso)
    return t >= cutoff && (!custom || !q.to || t < endMs)
  }
  const visible = defects.filter((d) =>
    d.status === 'linked'
      ? inWindow(d.originMergedAt ?? d.originCommitDate ?? d.ticketCreatedAt)
      : inWindow(d.ticketCreatedAt),
  )

  const counts = {
    linked: visible.filter((d) => d.status === 'linked').length,
    untraced: visible.filter((d) => d.status === 'untraced').length,
    unlinked: visible.filter((d) => d.status === 'unlinked').length,
  }

  // Each half of a defect's life, as a median over those that have it: latent (introduced → reported), and time to
  // fix (reported → fixed).
  const medianLatentDays = median(visible.map((d) => d.latentDays).filter((v): v is number => v != null))
  const medianTimeToFixDays = median(visible.map((d) => d.timeToFixDays).filter((v): v is number => v != null))

  const catCounts = new Map<string, number>()
  for (const d of visible) {
    if (d.status !== 'linked') continue
    const cat = d.llmInsight?.category ?? 'uncategorized'
    catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1)
  }
  const composition = [...catCounts].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count)

  const linked = visible
    .filter(
      (d) =>
        d.status === 'linked' && d.originMergedAt && d.originRepoOwner && d.originRepoName && d.originNumber != null,
    )
    .sort((a, b) => (a.originMergedAt! < b.originMergedAt! ? 1 : -1))
  const byOriginPr = new Map<string, DefectListRow[]>()
  for (const d of linked) {
    const k = prKey({ repoOwner: d.originRepoOwner!, repoName: d.originRepoName!, number: d.originNumber! })
    const list = byOriginPr.get(k)
    if (list) list.push(d)
    else byOriginPr.set(k, [d])
  }
  const browseUrl = (key: string) => (jiraSite ? `${jiraSite.replace(/\/$/, '')}/browse/${key}` : null)
  const artifacts: DefectArtifactRow[] = [...byOriginPr.values()].map((group) => {
    const first = group[0]!
    const bugs: DefectArtifactBug[] = group
      .slice()
      .sort((a, b) => (a.latentDays ?? Infinity) - (b.latentDays ?? Infinity) || a.ticketKey.localeCompare(b.ticketKey))
      .map((d) => ({
        ticketKey: d.ticketKey,
        ticketTitle: d.ticketTitle,
        ticketUrl: browseUrl(d.ticketKey),
        daysToDefect: d.latentDays,
      }))
    const earliest = bugs.find((b) => b.daysToDefect != null)?.daysToDefect ?? null
    return {
      kind: 'pr' as const,
      repo: `${first.originRepoOwner}/${first.originRepoName}`,
      number: first.originNumber!,
      title: first.originTitle,
      url: first.originUrl,
      author: first.originAuthor,
      complexity: first.originLines ?? 0,
      cxBand: bandOf(first.originLines ?? 0),
      harness: harnessLabel(first.originHarness),
      mergedAt: first.originMergedAt!,
      defectRef: bugs[0]!.ticketKey,
      bugs,
      category: group.find((d) => d.llmInsight?.category)?.llmInsight?.category ?? null,
      daysToDefect: earliest,
    }
  })

  return {
    lookback: q.lookback,
    kpi: {
      current: tally(current),
      previous: prevCutoff == null ? { rate: null, num: 0, denom: 0 } : tally(previous),
    },
    buckets,
    points,
    series,
    breakdown,
    composition,
    counts,
    medianLatentDays,
    medianTimeToFixDays,
    defects: visible
      .slice()
      .sort((a, b) => ((a.ticketCreatedAt ?? '') < (b.ticketCreatedAt ?? '') ? 1 : -1))
      .map((d) => defectSummary(d, jiraSite)),
    artifacts,
  }
}

// ---------------------------------------------------------------------------
// The reads
// ---------------------------------------------------------------------------

/** "This PR is in the scope's reach", over a `pull_requests` row: its artifact, by the spender rule. */
function prInScope(scope: MetricScope, p: Params, prAlias: string): string {
  return `EXISTS (SELECT 1 FROM (SELECT ${prAlias}.org_id AS org_id, ${prAlias}.artifact_id AS id) art
                   WHERE ${artifactReach(scope, p, 'art')})`
}

/**
 * Every merged PR from `from` (null: all history) to `now`, in a repo the App
 * reaches; the composition windows and buckets them, so the headline, the one
 * before it and the trend are one read.
 */
export async function defectRateDenominators(
  db: DB,
  orgId: string,
  q: { from: string | null; now: string; scope?: MetricScope; includeHarness?: boolean },
): Promise<DenominatorPr[]> {
  const p = new Params(orgId)
  const conds = [`pr.merged_at < ${p.bind(new Date(q.now))}`]
  if (q.from) conds.push(`pr.merged_at >= ${p.bind(new Date(q.from))}`)
  conds.push(prInScope(q.scope ?? ORG_SCOPE, p, 'pr'))
  const withHarness = q.includeHarness !== false
  const rows = await db.all<Omit<DenominatorPr, 'mergedAt'> & { mergedAt: Date }>(
    `SELECT pr.repo_owner AS "repoOwner", pr.repo_name AS "repoName", pr.number,
            pr.merged_at AS "mergedAt",
            COALESCE(pa.added_total + pa.removed_total, COALESCE(pr.additions, 0) + COALESCE(pr.deletions, 0))::int
              AS lines,
            ${withHarness ? 'hs.source' : 'NULL::text'} AS harness
       FROM pull_requests pr
       JOIN github_repos gr
         ON gr.org_id = pr.org_id AND lower(gr.repo_owner) = lower(pr.repo_owner)
        AND lower(gr.repo_name) = lower(pr.repo_name)
       LEFT JOIN pr_attributions pa
         ON pa.org_id = pr.org_id AND pa.repo_owner = pr.repo_owner AND pa.repo_name = pr.repo_name
        AND pa.number = pr.number
       ${
         withHarness
           ? `LEFT JOIN LATERAL (
         SELECT s.source
           FROM pr_attribution_lines l
           JOIN sessions s ON s.org_id = l.org_id AND s.session_id = l.session_id
          WHERE l.org_id = pr.org_id AND l.repo_owner = pr.repo_owner AND l.repo_name = pr.repo_name
            AND l.number = pr.number AND l.side = 'added'
          GROUP BY s.source
          ORDER BY count(*) DESC, s.source
          LIMIT 1
       ) hs ON true`
           : ''
       }
      WHERE pr.org_id = $1 AND pr.merged_at IS NOT NULL AND pr.state = 'merged'
        AND ${conds.join(' AND ')}`,
    p.values,
  )
  return rows.map((r) => ({ ...r, mergedAt: new Date(r.mergedAt).toISOString() }))
}

/**
 * Every defect, with its PRs' authors and sizes. Under a scope, the defects
 * whose origin PR (or, with none, fix PR) the scope's sessions touched; an
 * unlinked one has neither, so a scope hides it.
 */
export async function listDefectsEnriched(
  db: DB,
  orgId: string,
  scope: MetricScope = ORG_SCOPE,
  ticketKey?: string,
): Promise<DefectListRow[]> {
  const p = new Params(orgId)
  const conds = ['d.org_id = $1']
  if (ticketKey !== undefined) conds.push(`d.ticket_key = ${p.bind(ticketKey)}`)
  const reach = artifactReach(scope, p, 'art')
  const cols = ticketKey !== undefined ? DEFECT_COLUMNS : DEFECT_SUMMARY_COLUMNS
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${cols},
            opr.author_login AS "originAuthor",
            COALESCE(opa.added_total + opa.removed_total, COALESCE(opr.additions, 0) + COALESCE(opr.deletions, 0))::int
              AS "originLines",
            fpr.author_login AS "fixAuthor",
            fs.source AS "fixHarness"
       FROM defects d
       LEFT JOIN pull_requests opr
         ON opr.org_id = d.org_id AND opr.repo_owner = d.origin_repo_owner AND opr.repo_name = d.origin_repo_name
        AND opr.number = d.origin_number
       LEFT JOIN pr_attributions opa
         ON opa.org_id = d.org_id AND opa.repo_owner = d.origin_repo_owner AND opa.repo_name = d.origin_repo_name
        AND opa.number = d.origin_number
       LEFT JOIN pull_requests fpr
         ON fpr.org_id = d.org_id AND fpr.repo_owner = d.fix_repo_owner AND fpr.repo_name = d.fix_repo_name
        AND fpr.number = d.fix_number
       LEFT JOIN sessions fs ON fs.org_id = d.org_id AND fs.session_id = d.fix_session_id
       CROSS JOIN LATERAL (SELECT d.org_id AS org_id, COALESCE(opr.artifact_id, fpr.artifact_id) AS id) art
      WHERE ${conds.join(' AND ')} AND ${reach}
      ORDER BY d.ticket_created_at DESC NULLS LAST`,
    p.values,
  )
  return rows.map((r) => hydrateDefect(r) as unknown as DefectListRow)
}

function queryReadBounds(q: Pick<DefectRateQuery, 'days' | 'from' | 'to' | 'now'>): {
  from: string | null
  end: string
} {
  const custom = Boolean(q.from || q.to)
  const end = q.to ?? q.now
  if (custom) {
    if (q.from && q.to) {
      const span = Date.parse(q.to) - Date.parse(q.from)
      return { from: new Date(Date.parse(q.from) - span).toISOString(), end }
    }
    return { from: q.from ?? null, end }
  }
  const from = q.days === 'all' ? null : new Date(Date.parse(end) - 2 * q.days * DAY_MS).toISOString()
  return { from, end }
}

/** The page's read: two flat queries and the composition. */
export async function defectRate(
  db: DB,
  orgId: string,
  q: DefectRateQuery,
  jiraSite: string | null = null,
): Promise<DefectRateResponse> {
  const { from, end } = queryReadBounds(q)
  const [denoms, defects] = await Promise.all([
    defectRateDenominators(db, orgId, { from, now: end, scope: q.scope, includeHarness: q.by === 'harness' }),
    listDefectsEnriched(db, orgId, q.scope),
  ])
  return composeDefectRate(q, denoms, defects, jiraSite)
}

/**
 * Lightweight headline read for the closed Defect Rate tile: skips `listDefectsEnriched`
 * (and its JSONB/PR joins) and skips `pr_attribution_lines` lateral scans.
 */
export async function defectRateKpi(
  db: DB,
  orgId: string,
  q: Omit<DefectRateQuery, 'by' | 'bucket'>,
): Promise<{ current: Kpi; previous: Kpi; lookback: number | null }> {
  const { from, end } = queryReadBounds(q)
  const scope = q.scope ?? ORG_SCOPE
  const p = new Params(orgId)
  const reach = artifactReach(scope, p, 'art')
  const [denoms, linkedRows] = await Promise.all([
    defectRateDenominators(db, orgId, { from, now: end, scope, includeHarness: false }),
    db.all<{ repoOwner: string; repoName: string; number: number; latentDays: number | null }>(
      `SELECT d.origin_repo_owner AS "repoOwner", d.origin_repo_name AS "repoName",
              d.origin_number AS number, d.latent_days AS "latentDays"
         FROM defects d
         LEFT JOIN pull_requests opr
           ON opr.org_id = d.org_id AND opr.repo_owner = d.origin_repo_owner
          AND opr.repo_name = d.origin_repo_name AND opr.number = d.origin_number
         LEFT JOIN pull_requests fpr
           ON fpr.org_id = d.org_id AND fpr.repo_owner = d.fix_repo_owner
          AND fpr.repo_name = d.fix_repo_name AND fpr.number = d.fix_number
         CROSS JOIN LATERAL (SELECT d.org_id AS org_id, COALESCE(opr.artifact_id, fpr.artifact_id) AS id) art
        WHERE d.org_id = $1 AND d.status = 'linked'
          AND d.origin_repo_owner IS NOT NULL AND d.origin_repo_name IS NOT NULL AND d.origin_number IS NOT NULL
          AND ${reach}`,
      p.values,
    ),
  ])
  const hitSet = new Set<string>()
  for (const r of linkedRows) {
    if (r.latentDays != null && (q.lookback == null || r.latentDays <= q.lookback)) {
      hitSet.add(prKey(r))
    }
  }
  const custom = Boolean(q.from || q.to)
  const endMs = Date.parse(end)
  const cutoff = custom
    ? q.from
      ? Date.parse(q.from)
      : -Infinity
    : q.days === 'all'
      ? -Infinity
      : endMs - q.days * DAY_MS
  const prevCutoff = custom
    ? q.from && q.to
      ? cutoff - (endMs - cutoff)
      : null
    : q.days === 'all'
      ? null
      : endMs - 2 * q.days * DAY_MS
  const current = denoms.filter((pr) => {
    const t = Date.parse(pr.mergedAt)
    return t >= cutoff && (!custom || !q.to || t < endMs)
  })
  const previous =
    prevCutoff == null
      ? []
      : denoms.filter((pr) => {
          const t = Date.parse(pr.mergedAt)
          return t >= prevCutoff && t < cutoff
        })
  const tally = (xs: DenominatorPr[]): Kpi => {
    const num = xs.filter((pr) => hitSet.has(prKey(pr))).length
    return { rate: rateOf(num, xs.length), num, denom: xs.length }
  }
  return {
    current: tally(current),
    previous: prevCutoff == null ? { rate: null, num: 0, denom: 0 } : tally(previous),
    lookback: q.lookback,
  }
}
