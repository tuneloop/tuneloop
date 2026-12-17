/**
 * Defect rate panels on the Metrics tab (docs/internal/metrics.md §6, docs/internal/metrics-ux.md):
 *
 * - Setup / analysis status callouts when GitHub, Jira, or LLM origin tracking is off
 * - Plain-language summary strip
 * - Defect rate over time (hatched bars while detection window is open)
 * - Defect rate by repository / agent / size (populated by default with inline selector)
 * - Scrollable Bugs list (inline origin PR chip, clickable session links, clean root cause)
 * - Scrollable PRs that led to defects table (deduplicated by PR, clickable bug links)
 */
import { useEffect, useState } from 'react'
import {
  metrics as metricsApi,
  type DefectDetail,
  type DefectGroupBy,
  type DefectLookback,
  type DefectRateMetric,
  type DefectSummary,
} from '@/lib/api'
import { formatDateShort, pct, RateBars, RateBreakdown, seriesColor } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { SIZE_LABELS } from '@/lib/pr-table'
import { navigate } from '@/router'
import { cn } from '@/lib/utils'

export const LOOKBACKS: ReadonlyArray<{ value: DefectLookback; label: string }> = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'none', label: 'Any time' },
]
export const DEFAULT_LOOKBACK: DefectLookback = '14'

export const DEFECT_GROUPS: ReadonlyArray<{ value: DefectGroupBy; label: string }> = [
  { value: 'repo', label: 'Repository' },
  { value: 'harness', label: 'Agent' },
  { value: 'complexity', label: 'Size' },
]

export const DEFAULT_DEFECT_GROUP: DefectGroupBy = 'repo'

function groupLabel(by: DefectGroupBy | null, label: string): string {
  return by === 'complexity' ? (SIZE_LABELS[label as keyof typeof SIZE_LABELS] ?? label) : label
}

export function DefectPanels({
  data,
  windowDesc,
  lookback,
  team,
  admin,
  by,
  onBy,
}: {
  data: DefectRateMetric
  windowDesc: string
  lookback: DefectLookback
  team: string
  admin: boolean
  by: DefectGroupBy
  onBy: (next: DefectGroupBy) => void
}) {
  const [openBug, setOpenBug] = useState<string | null>(null)
  const [splitChart, setSplitChart] = useState(false)
  const canSplit = data.series.length > 1

  function focusBug(ticketKey: string) {
    setOpenBug(ticketKey)
    requestAnimationFrame(() => {
      document.getElementById(`bug-row-${ticketKey}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  }

  return (
    <>
      <StatusCallouts data={data} admin={admin} />
      <Stats data={data} />
      <TrendPanel
        data={data}
        windowDesc={windowDesc}
        lookback={lookback}
        splitChart={splitChart && canSplit}
        canSplit={canSplit}
        onToggleSplit={() => setSplitChart((s) => !s)}
      />
      <BreakdownPanel data={data} windowDesc={windowDesc} by={by} onBy={onBy} />
      <BugsPanel data={data} windowDesc={windowDesc} team={team} openBug={openBug} onOpenBug={setOpenBug} />
      <PrsPanel data={data} windowDesc={windowDesc} onSelectBug={focusBug} />
    </>
  )
}

function StatusCallouts({ data, admin }: { data: DefectRateMetric; admin: boolean }) {
  if (!data.githubConnected || !data.jiraConnected) {
    const missing =
      !data.githubConnected && !data.jiraConnected ? 'GitHub and Jira' : !data.githubConnected ? 'GitHub' : 'Jira'
    return (
      <Alert tone="info">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {missing} {!data.githubConnected && !data.jiraConnected ? 'are' : 'is'} not connected yet. Defect rate links
            resolved Jira bugs to merged GitHub pull requests.
          </span>
          {admin ? (
            <Button variant="outline" size="sm" onClick={() => navigate('/settings/integrations')}>
              Open Integrations →
            </Button>
          ) : null}
        </div>
      </Alert>
    )
  }
  if (admin && !data.llmDefectsEnabled && data.counts.untraced > 0) {
    return (
      <Alert tone="info">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {data.counts.untraced} resolved {data.counts.untraced === 1 ? 'bug' : 'bugs'} could not be linked from git
            history alone. Enable AI defect origin tracking in Settings → Analysis to analyze complex or additive fixes.
          </span>
          <Button variant="outline" size="sm" onClick={() => navigate('/settings/analysis')}>
            Configure →
          </Button>
        </div>
      </Alert>
    )
  }
  return null
}

function Stats({ data }: { data: DefectRateMetric }) {
  const c = data.counts
  const unattributed = c.unlinked + c.untraced
  const stats: Array<[string, string, string?]> = [
    [pct(data.kpi.current.rate), 'Defect rate'],
    [String(c.linked), 'Linked to a PR'],
    [
      data.medianLatentDays != null ? `${data.medianLatentDays}d` : '—',
      'Median time to detect',
      'Days from PR merge to Jira bug creation',
    ],
    [
      data.medianTimeToFixDays != null ? `${data.medianTimeToFixDays}d` : '—',
      'Median time to fix',
      'Days from Jira bug creation to fix PR merge',
    ],
    [String(unattributed), 'Unattributed bugs', 'Resolved Jira bugs with no linked fix PR or no single introducing PR'],
  ]
  return (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(140px,1fr))]">
      {stats.map(([v, l, hint]) => (
        <div key={l} className="rounded-panel border border-border bg-surface px-3.5 py-2.5" title={hint}>
          <div className="font-mono text-[18px]">{v}</div>
          <div className="text-[12px] text-muted-fg">{l}</div>
        </div>
      ))}
    </div>
  )
}

function TrendPanel({
  data,
  windowDesc,
  lookback,
  splitChart,
  canSplit,
  onToggleSplit,
}: {
  data: DefectRateMetric
  windowDesc: string
  lookback: DefectLookback
  splitChart: boolean
  canSplit: boolean
  onToggleSplit: () => void
}) {
  const series = splitChart && data.by ? data.series.map((s) => ({ ...s, label: groupLabel(data.by, s.label) })) : []
  const off = lookback === 'none'
  const cur = data.kpi.current
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>Defect rate over time</CardTitle>
          <CardDescription>
            {windowDesc}
            {cur.denom > 0
              ? ` · ${cur.num} of ${cur.denom} PRs (${pct(cur.rate)})${off ? '' : ` within ${lookback}d`}`
              : ''}
          </CardDescription>
        </div>
        {canSplit ? (
          <button
            type="button"
            onClick={onToggleSplit}
            aria-pressed={splitChart}
            className={cn(
              'rounded-control border px-2.5 py-1 text-[12px] transition-colors',
              splitChart ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-fg hover:text-fg',
            )}
          >
            {splitChart ? 'Grouped bars' : 'Split by group'}
          </button>
        ) : null}
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <RateBars buckets={data.buckets} points={data.points} series={series} />
        <div className="flex flex-wrap gap-4 text-[12px] text-muted-fg">
          {series.length ? (
            series.map((s, i) => (
              <span key={s.label} className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ background: seriesColor(i) }} />
                {s.label}
              </span>
            ))
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-danger" />
              Defect rate
            </span>
          )}
          {off ? null : (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-danger/20 ring-1 ring-danger/50" />
              {`Window still open (< ${lookback}d since merge)`}
            </span>
          )}
        </div>
      </CardBody>
    </Card>
  )
}

function BreakdownPanel({
  data,
  windowDesc,
  by,
  onBy,
}: {
  data: DefectRateMetric
  windowDesc: string
  by: DefectGroupBy
  onBy: (next: DefectGroupBy) => void
}) {
  const activeBy = data.by ?? by
  const option = DEFECT_GROUPS.find((o) => o.value === activeBy) ?? DEFECT_GROUPS[0]!
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle>{`Defect rate by ${option.label.toLowerCase()}`}</CardTitle>
          <CardDescription>{windowDesc}</CardDescription>
        </div>
        <label className="flex items-center gap-2 text-[13px] text-muted-fg">
          By
          <Select className="w-[150px]" value={by} onChange={(e) => onBy(e.target.value as DefectGroupBy)}>
            {DEFECT_GROUPS.map((g) => (
              <option key={g.value} value={g.value}>
                {g.label}
              </option>
            ))}
          </Select>
        </label>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <RateBreakdown
          rows={data.breakdown.map((r) => ({ ...r, label: groupLabel(activeBy, r.label) }))}
          overall={data.kpi.current.rate}
          hints={{ 'No agent': 'PRs with no recorded AI session lines' }}
        />
        {data.kpi.current.rate != null && data.breakdown.length > 0 ? (
          <p className="text-[12px] text-muted-fg">{`Dashed line: overall rate (${pct(data.kpi.current.rate)})`}</p>
        ) : null}
      </CardBody>
    </Card>
  )
}

function rowOriginBadge(b: DefectSummary) {
  if (b.status === 'linked') {
    if (b.origin) {
      return <Badge tone="primary">{`${b.origin.repo}#${b.origin.number}`}</Badge>
    }
    if (b.originCommit) {
      return <Badge tone="primary">{b.originCommit.sha.slice(0, 7)}</Badge>
    }
    return <Badge tone="primary">Linked</Badge>
  }
  if (b.status === 'unlinked') return <Badge tone="warn">No fix PR</Badge>
  return <Badge>Unattributed</Badge>
}

function BugsPanel({
  data,
  windowDesc,
  team,
  openBug,
  onOpenBug,
}: {
  data: DefectRateMetric
  windowDesc: string
  team: string
  openBug: string | null
  onOpenBug: (key: string | null) => void
}) {
  const bugs = data.defects
  return (
    <Card>
      <CardHeader>
        <CardTitle>Bugs</CardTitle>
        <CardDescription>
          {windowDesc} · {bugs.length} resolved {bugs.length === 1 ? 'bug' : 'bugs'}
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-2">
        {!bugs.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">No resolved bugs in this time range.</p>
        ) : (
          <div className="max-h-[420px] overflow-y-auto">
            {bugs.map((b) => {
              const isOpen = openBug === b.ticketKey
              return (
                <div key={b.ticketKey} id={`bug-row-${b.ticketKey}`} className="border-b border-border last:border-b-0">
                  <button
                    type="button"
                    onClick={() => onOpenBug(isOpen ? null : b.ticketKey)}
                    className="grid w-full grid-cols-[96px_1fr_auto_110px_96px_16px] items-center gap-3 px-1.5 py-2 text-left text-[13.5px] hover:bg-muted"
                    aria-expanded={isOpen}
                  >
                    <span className="font-mono text-[12.5px] font-semibold">{b.ticketKey}</span>
                    <span className="truncate" title={b.ticketTitle ?? ''}>
                      {b.ticketTitle ?? '(untitled)'}
                    </span>
                    <span>{rowOriginBadge(b)}</span>
                    <span className="text-right font-mono text-[12px] text-muted-fg">
                      {b.latentDays != null ? `detected in ${b.latentDays}d` : ''}
                    </span>
                    <span className="text-right font-mono text-[12px] text-muted-fg">
                      {b.timeToFixDays != null ? `fixed in ${b.timeToFixDays}d` : ''}
                    </span>
                    <span className="text-muted-fg">{isOpen ? '▾' : '›'}</span>
                  </button>
                  {isOpen ? <BugChain bug={b} team={team} /> : null}
                </div>
              )
            })}
          </div>
        )}
      </CardBody>
    </Card>
  )
}

function PrLink({ side }: { side: { repo: string; number: number; url: string | null; title: string | null } }) {
  const label = `${side.repo}#${side.number}`
  return (
    <>
      {side.url ? (
        <a href={side.url} target="_blank" rel="noopener" className="font-semibold text-primary hover:underline">
          {label}
        </a>
      ) : (
        <span className="font-semibold">{label}</span>
      )}
      {side.title ? <span className="ml-2 text-muted-fg">{side.title}</span> : null}
    </>
  )
}

function SessionAttribution({
  harness,
  sessionId,
  openable,
}: {
  harness: string | null
  sessionId: string | null
  openable: boolean
}) {
  const agent = harness && harness !== 'No agent' ? harness : 'AI session'
  if (sessionId && openable) {
    return (
      <div className="mt-1 text-[12px] text-muted-fg">
        <span>{agent} · </span>
        <button
          type="button"
          className="text-primary hover:underline"
          onClick={() => navigate(`/sessions?win=all&session=${encodeURIComponent(sessionId)}`)}
        >
          View session →
        </button>
      </div>
    )
  }
  return <div className="mt-1 text-[12px] text-muted-fg">{`Authored with ${agent}`}</div>
}

function BugChain({ bug, team }: { bug: DefectSummary; team: string }) {
  const [detail, setDetail] = useState<DefectDetail | null | 'loading'>('loading')
  useEffect(() => {
    let live = true
    metricsApi
      .defect(bug.ticketKey, team || undefined)
      .then((r) => live && setDetail(r.defect))
      .catch(() => live && setDetail(null))
    return () => {
      live = false
    }
  }, [bug.ticketKey, team])

  const resolvedDetail = detail && detail !== 'loading' ? detail : null

  return (
    <div className="flex flex-col gap-3 bg-muted/40 px-3 py-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {bug.ticketUrl ? (
          <a href={bug.ticketUrl} target="_blank" rel="noopener" className="text-primary hover:underline">
            {bug.ticketKey} in Jira ↗
          </a>
        ) : null}
        <span className="text-muted-fg">
          Reported {formatDateShort(bug.ticketCreatedAt)} · Closed {formatDateShort(bug.ticketClosedAt)}
        </span>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <div className="mb-1 text-[11.5px] uppercase tracking-[0.05em] text-muted-fg">Introduced by</div>
          {bug.origin ? (
            <>
              <PrLink side={bug.origin} />
              <div className="text-[12px] text-muted-fg">
                {[bug.origin.author, bug.origin.mergedAt ? `merged ${formatDateShort(bug.origin.mergedAt)}` : null]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </>
          ) : bug.originCommit ? (
            <>
              {bug.originCommit.url ? (
                <a
                  href={bug.originCommit.url}
                  target="_blank"
                  rel="noopener"
                  className="font-semibold text-primary hover:underline"
                >
                  {bug.originCommit.repo}@{bug.originCommit.sha.slice(0, 7)}
                </a>
              ) : (
                <span className="font-semibold">
                  {bug.originCommit.repo}@{bug.originCommit.sha.slice(0, 7)}
                </span>
              )}
              {bug.originCommit.message ? <span className="ml-2 text-muted-fg">{bug.originCommit.message}</span> : null}
              <div className="text-[12px] text-muted-fg">
                Direct commit · {formatDateShort(bug.originCommit.committedAt)}
              </div>
            </>
          ) : (
            <div className="text-muted-fg">
              {bug.status === 'unlinked'
                ? 'No fixing PR linked to this bug.'
                : 'Could not confidently link this fix to a single introducing PR.'}
            </div>
          )}
          {bug.status === 'linked' && bug.aiIntroduced ? (
            <SessionAttribution
              harness={bug.origin?.harness ?? null}
              sessionId={resolvedDetail?.originSessionId ?? null}
              openable={Boolean(resolvedDetail?.originSessionOpenable)}
            />
          ) : null}
          {bug.status === 'linked' && bug.originSource === 'inferred' && resolvedDetail?.llmVerdict?.rationale ? (
            <div className="mt-1 text-[12px] text-muted-fg">{resolvedDetail.llmVerdict.rationale}</div>
          ) : null}
        </div>
        <div>
          <div className="mb-1 text-[11.5px] uppercase tracking-[0.05em] text-muted-fg">Fixed by</div>
          {bug.fix ? (
            <>
              <PrLink side={bug.fix} />
              <div className="text-[12px] text-muted-fg">
                {[bug.fix.author, bug.fix.mergedAt ? `merged ${formatDateShort(bug.fix.mergedAt)}` : null]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {resolvedDetail?.fixSessionId || bug.fix.harness ? (
                <SessionAttribution
                  harness={bug.fix.harness}
                  sessionId={resolvedDetail?.fixSessionId ?? null}
                  openable={Boolean(resolvedDetail?.fixSessionOpenable)}
                />
              ) : null}
            </>
          ) : (
            <div className="text-muted-fg">No fixing PR linked.</div>
          )}
        </div>
      </div>
      {detail === 'loading' ? <div className="h-5 w-32 animate-pulse rounded bg-muted" /> : null}
      {resolvedDetail?.llmInsight?.rootCause ? (
        <div className="flex flex-col gap-1">
          <div className="text-[11.5px] uppercase tracking-[0.05em] text-muted-fg">Root cause</div>
          <div>{resolvedDetail.llmInsight.rootCause}</div>
          {resolvedDetail.llmInsight.preventability ? (
            <div className="text-[12px] text-muted-fg">
              What would have caught it: {resolvedDetail.llmInsight.preventability}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function PrsPanel({
  data,
  windowDesc,
  onSelectBug,
}: {
  data: DefectRateMetric
  windowDesc: string
  onSelectBug: (ticketKey: string) => void
}) {
  const rows = data.artifacts
  const totalBugs = rows.reduce((sum, r) => sum + (r.bugs?.length || 1), 0)
  const th =
    'sticky top-0 z-10 border-b border-border bg-surface px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
  const td = 'border-b border-border px-2.5 py-2 align-middle'
  return (
    <Card>
      <CardHeader>
        <CardTitle>PRs that led to defects</CardTitle>
        <CardDescription>
          {windowDesc}
          {rows.length > 0
            ? ` · ${rows.length} ${rows.length === 1 ? 'PR' : 'PRs'} · ${totalBugs} ${totalBugs === 1 ? 'bug' : 'bugs'}`
            : ''}
        </CardDescription>
      </CardHeader>
      <CardBody>
        {!rows.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">No PRs linked to bugs in this time range.</p>
        ) : (
          <div className="max-h-[420px] overflow-auto">
            <table className="w-full border-collapse text-[13.5px]">
              <thead>
                <tr>
                  <th className={cn(th, 'text-left')}>Pull request</th>
                  <th className={cn(th, 'text-left')}>Author</th>
                  <th className={cn(th, 'text-left')}>Size</th>
                  <th className={cn(th, 'text-left')}>Agent</th>
                  <th className={cn(th, 'text-right')}>Merged</th>
                  <th className={cn(th, 'text-left')}>Bugs</th>
                  <th className={cn(th, 'text-right')}>Time to detect</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const bugs = r.bugs?.length
                    ? r.bugs
                    : [{ ticketKey: r.defectRef, ticketTitle: null, ticketUrl: null, daysToDefect: r.daysToDefect }]
                  return (
                    <tr key={`${r.repo}#${r.number}`} className="hover:bg-muted">
                      <td className={td}>
                        <PrLink side={r} />
                      </td>
                      <td className={cn(td, 'text-muted-fg')}>{r.author ?? '—'}</td>
                      <td className={td}>
                        <Badge>{SIZE_LABELS[r.cxBand]}</Badge>
                        <span className="ml-1.5 text-[12px] text-muted-fg">{r.complexity} lines</span>
                      </td>
                      <td className={td}>{r.harness}</td>
                      <td className={cn(td, 'text-right font-mono text-[12px]')}>{formatDateShort(r.mergedAt)}</td>
                      <td className={td}>
                        <div className="flex flex-wrap items-center gap-2">
                          {bugs.map((b) => (
                            <span key={b.ticketKey} className="inline-flex items-center gap-1 font-mono text-[12.5px]">
                              <button
                                type="button"
                                onClick={() => onSelectBug(b.ticketKey)}
                                className="font-semibold text-primary hover:underline"
                                title={
                                  b.ticketTitle
                                    ? `${b.ticketTitle} (click to view details above)`
                                    : 'View details above'
                                }
                              >
                                {b.ticketKey}
                              </button>
                              {b.ticketUrl ? (
                                <a
                                  href={b.ticketUrl}
                                  target="_blank"
                                  rel="noopener"
                                  className="text-[11px] text-muted-fg hover:text-primary"
                                  title={`Open ${b.ticketKey} in Jira`}
                                >
                                  ↗
                                </a>
                              ) : null}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className={cn(td, 'text-right font-mono text-[12px]')}>
                        {r.daysToDefect != null ? `${r.daysToDefect}d` : '—'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
    </Card>
  )
}
