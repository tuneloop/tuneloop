/**
 * Defect rate's panels on the Metrics tab (docs/metrics.md §6):
 * enterprise's AI defect rate (apps/server/src/client/metrics/defectRate.ts),
 * in React, over every merged PR rather than the AI-assisted ones.
 *
 * - The strip: the rate, the bugs chained, the median time a bug hid and the
 *   median time to fix it, and how many closed bugs couldn't be chained.
 * - The rate per bucket, PRs dated at merge, hatched while younger than W.
 * - The rate per agent, size or repository, worst first.
 * - The bugs: a row opens its chain, which enterprise shows in a drawer.
 * - The PRs that led to defects.
 *
 * Left out: the share of bugs AI-introduced and the AI / not tag on each bug,
 * the team breakdown (§1), the LLM's categories and insight (not ported
 * yet), and the drawer's session links and spend (Sessions has no link to
 * one session).
 */
import { useEffect, useState } from 'react'
import {
  metrics as metricsApi,
  type DefectDetail,
  type DefectGroupBy,
  type DefectLookback,
  type DefectRateMetric,
  type DefectSummary,
  type MetricWindow,
} from '@/lib/api'
import { pct, RateBars, RateBreakdown, seriesColor } from '@/components/charts'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/misc'
import { COMPLEXITY_LABELS } from '@/lib/pr-table'
import { cn } from '@/lib/utils'

export const LOOKBACKS: ReadonlyArray<{ value: DefectLookback; label: string }> = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'none', label: 'None' },
]
export const DEFAULT_LOOKBACK: DefectLookback = '14'

/** The breakdowns defect rate offers, as the page's "Break down by" options. */
export const DEFECT_GROUPS: ReadonlyArray<{ value: DefectGroupBy; label: string }> = [
  { value: 'harness', label: 'Agent' },
  { value: 'complexity', label: 'Size' },
  { value: 'repo', label: 'Repository' },
]

function groupLabel(by: DefectGroupBy | null, label: string): string {
  return by === 'complexity' ? (COMPLEXITY_LABELS[label as keyof typeof COMPLEXITY_LABELS] ?? label) : label
}

function windowText(win: MetricWindow): string {
  return win === 'all' ? 'all time' : `last ${win} days`
}

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '—')

export function DefectPanels({
  data,
  win,
  lookback,
  team,
}: {
  data: DefectRateMetric
  win: MetricWindow
  lookback: DefectLookback
  team: string
}) {
  return (
    <>
      <Stats data={data} />
      <TrendPanel data={data} win={win} lookback={lookback} />
      <BreakdownPanel data={data} win={win} />
      <BugsPanel data={data} win={win} team={team} />
      <PrsPanel data={data} win={win} />
      <p className="text-[12px] text-muted-fg">
        A defect is a Jira Bug closed as done. Its origin is the PR whose lines the fix removed, found by blaming the
        fix; it counts when one PR wrote at least 60% of those lines. With LLM-based defect origin tracking on, the
        model can overrule that PR, and can find an origin blame couldn't (marked "inferred"). The rate is over every
        merged PR in a repository the GitHub App reaches. Bugs are read from Jira every 10 minutes.
      </p>
    </>
  )
}

/** Enterprise's KPI strip. */
function Stats({ data }: { data: DefectRateMetric }) {
  const c = data.counts
  const missed = c.unlinked + c.untraced
  const stats: Array<[string, string, string?]> = [
    [pct(data.kpi.current.rate), 'defect rate'],
    [String(c.linked), c.linked === 1 ? 'bug chained' : 'bugs chained'],
    [
      data.medianLatentDays != null ? `${data.medianLatentDays}d` : '—',
      'median latent',
      'From merge to the bug being reported',
    ],
    [
      data.medianTimeToFixDays != null ? `${data.medianTimeToFixDays}d` : '—',
      'median time to fix',
      'From the bug being reported to its fix merging',
    ],
    [String(missed), 'not chained', 'Closed bugs with no fix PR, or whose fix pointed to no one PR'],
  ]
  return (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(130px,1fr))]">
      {stats.map(([v, l, hint]) => (
        <div key={l} className="rounded-panel border border-border bg-surface px-3.5 py-2.5" title={hint}>
          <div className="font-mono text-[18px]">{v}</div>
          <div className="text-[12px] text-muted-fg">{l}</div>
        </div>
      ))}
    </div>
  )
}

function TrendPanel({ data, win, lookback }: { data: DefectRateMetric; win: MetricWindow; lookback: DefectLookback }) {
  const series = data.by ? data.series.map((s) => ({ ...s, label: groupLabel(data.by, s.label) })) : []
  const cur = data.kpi.current
  const off = lookback === 'none'
  const shortWindow = !off && win !== 'all' && Number(win) <= Number(lookback)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Defect rate over time</CardTitle>
        <CardDescription>{windowText(win)} · PRs dated when they merged</CardDescription>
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
              defect rate
            </span>
          )}
          {off ? null : (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-danger/20 ring-1 ring-danger/50" />
              still maturing: younger than the lookback
            </span>
          )}
        </div>
        <p className="text-[12px] text-muted-fg">
          {cur.num} of {cur.denom} PRs merged in the {windowText(win)} led to a bug
          {off ? ' at any time' : ` reported within ${lookback} days`}: <strong>{pct(cur.rate)}</strong>.
          {off
            ? ' Every chained bug counts, however late it was reported, so nothing is still maturing.'
            : ' Hatched buckets are younger than the lookback: their bugs may still be coming, so read those rates as a floor.'}
          {shortWindow
            ? ` The window is no longer than the lookback, so nothing in it is old enough for the lookback to leave out. Widen the window past ${lookback} days to see it apply.`
            : ''}
        </p>
      </CardBody>
    </Card>
  )
}

function BreakdownPanel({ data, win }: { data: DefectRateMetric; win: MetricWindow }) {
  const option = DEFECT_GROUPS.find((o) => o.value === data.by)
  return (
    <Card>
      <CardHeader>
        <CardTitle>{option ? `Defect rate by ${option.label.toLowerCase()}` : 'Defect rate by group'}</CardTitle>
        {option ? <CardDescription>{windowText(win)} · worst first</CardDescription> : null}
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {!option ? (
          <p className="text-[13px] text-muted-fg">
            Pick a <strong>Break down by</strong> above to split the rate by agent, size or repository. The chart above
            splits with it.
          </p>
        ) : (
          <>
            <RateBreakdown
              rows={data.breakdown.map((r) => ({ ...r, label: groupLabel(data.by, r.label) }))}
              overall={data.kpi.current.rate}
            />
            <p className="text-[12px] text-muted-fg">
              {data.kpi.current.rate != null
                ? `Dashed line: the window's overall rate (${pct(data.kpi.current.rate)}).`
                : ''}
              {data.by === 'complexity' ? " Size is the PR's changed lines, in the size filter's buckets." : ''}
              {data.by === 'harness'
                ? ' A PR counts under the agent that wrote most of its lines; "No agent" means no session did.'
                : ''}
            </p>
          </>
        )}
      </CardBody>
    </Card>
  )
}

function statusBadge(b: DefectSummary) {
  if (b.status === 'unlinked') return <Badge tone="warn">no fix PR</Badge>
  if (b.status === 'untraced') return <Badge tone="warn">untraced</Badge>
  // Linked by the model where blame alone couldn't say.
  if (b.originSource === 'inferred') return <Badge>inferred</Badge>
  return <Badge>traced</Badge>
}

/** The bugs, newest first; a row opens its chain. */
function BugsPanel({ data, win, team }: { data: DefectRateMetric; win: MetricWindow; team: string }) {
  const [open, setOpen] = useState<string | null>(null)
  const bugs = data.defects
  const c = data.counts
  return (
    <Card>
      <CardHeader>
        <CardTitle>Bugs</CardTitle>
        <CardDescription>
          {windowText(win)} · {bugs.length} closed {bugs.length === 1 ? 'bug' : 'bugs'}
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-2">
        {!bugs.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">
            No closed bugs in this window. Bugs are read from Jira every 10 minutes, the first time going back 30 days.
          </p>
        ) : (
          <div className="flex flex-col">
            {bugs.map((b) => (
              <div key={b.ticketKey} className="border-b border-border last:border-b-0">
                <button
                  type="button"
                  onClick={() => setOpen(open === b.ticketKey ? null : b.ticketKey)}
                  className="grid w-full grid-cols-[90px_1fr_auto_80px_80px_16px] items-center gap-3 px-1 py-2 text-left text-[13.5px] hover:bg-muted"
                  aria-expanded={open === b.ticketKey}
                >
                  <span className="font-mono text-[12.5px] font-semibold">{b.ticketKey}</span>
                  <span className="truncate" title={b.ticketTitle ?? ''}>
                    {b.ticketTitle ?? '(no title)'}
                  </span>
                  <span>{statusBadge(b)}</span>
                  <span className="text-right font-mono text-[12px] text-muted-fg" title="Days from merge to report">
                    {b.latentDays != null ? `${b.latentDays}d latent` : ''}
                  </span>
                  <span className="text-right font-mono text-[12px] text-muted-fg" title="Days from report to fix">
                    {b.timeToFixDays != null ? `${b.timeToFixDays}d to fix` : ''}
                  </span>
                  <span className="text-muted-fg">{open === b.ticketKey ? '▾' : '›'}</span>
                </button>
                {open === b.ticketKey ? <BugChain bug={b} team={team} /> : null}
              </div>
            ))}
          </div>
        )}
        {c.unlinked || c.untraced ? (
          <p className="text-[12px] text-muted-fg">
            Of these, {c.unlinked ? `${c.unlinked} had no fix PR that could be found` : ''}
            {c.unlinked && c.untraced ? ' and ' : ''}
            {c.untraced ? `${c.untraced} had a fix whose removed lines pointed to no one PR` : ''}: they're listed, and
            never guessed into the rate.
          </p>
        ) : null}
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

/** One bug's chain: what introduced it, what fixed it, and the code it lived in. */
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
  const cand = detail && detail !== 'loading' ? detail.originCandidates[0] : undefined
  return (
    <div className="flex flex-col gap-3 bg-muted/40 px-3 py-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {bug.ticketUrl ? (
          <a href={bug.ticketUrl} target="_blank" rel="noopener" className="text-primary hover:underline">
            {bug.ticketKey} in Jira ↗
          </a>
        ) : null}
        <span className="text-muted-fg">
          reported {day(bug.ticketCreatedAt)} · closed {day(bug.ticketClosedAt)}
        </span>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <div className="mb-1 text-[11.5px] uppercase tracking-[0.05em] text-muted-fg">Introduced by</div>
          {bug.origin ? (
            <>
              <PrLink side={bug.origin} />
              <div className="text-[12px] text-muted-fg">
                {[bug.origin.author, `merged ${day(bug.origin.mergedAt)}`].filter(Boolean).join(' · ')}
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
                a commit no PR carried · {day(bug.originCommit.committedAt)}
              </div>
            </>
          ) : (
            <div className="text-muted-fg">
              {bug.status === 'unlinked'
                ? 'Not traced: no merged PR could be found that fixed it.'
                : "Not traced: the fix's removed lines didn't point to one PR clearly enough."}
            </div>
          )}
          {bug.status === 'linked' ? (
            <div className="mt-1 text-[12px] text-muted-fg">
              {bug.aiIntroduced
                ? `Written by a session${bug.origin?.harness ? ` (${bug.origin.harness})` : ''}`
                : 'No session wrote these lines'}
              {detail && detail !== 'loading' && bug.originSource !== 'inferred'
                ? ` · ${detail.tracedLines} of the fix's removed lines blame to it`
                : ''}
            </div>
          ) : null}
          {bug.status === 'linked' && bug.originSource === 'inferred' && detail && detail !== 'loading' ? (
            <div className="mt-1 text-[12px] text-muted-fg">
              Found by the model, since blame alone couldn't say
              {detail.llmVerdict?.rationale ? `: ${detail.llmVerdict.rationale}` : '.'}
            </div>
          ) : null}
        </div>
        <div>
          <div className="mb-1 text-[11.5px] uppercase tracking-[0.05em] text-muted-fg">Fixed by</div>
          {bug.fix ? (
            <>
              <PrLink side={bug.fix} />
              <div className="text-[12px] text-muted-fg">
                {[bug.fix.author, bug.fix.harness, `merged ${day(bug.fix.mergedAt)}`].filter(Boolean).join(' · ')}
              </div>
            </>
          ) : (
            <div className="text-muted-fg">No fix PR found.</div>
          )}
        </div>
      </div>
      {detail === 'loading' ? <div className="text-muted-fg">Loading…</div> : null}
      {detail && detail !== 'loading' && detail.llmInsight?.rootCause ? (
        <div className="flex flex-col gap-1">
          <div className="text-[11.5px] uppercase tracking-[0.05em] text-muted-fg">
            Root cause, as the model read it
          </div>
          <div>{detail.llmInsight.rootCause}</div>
          {detail.llmInsight.preventability ? (
            <div className="text-[12px] text-muted-fg">
              What would have caught it: {detail.llmInsight.preventability}
            </div>
          ) : null}
        </div>
      ) : null}
      {cand?.culpritBlocks?.length ? (
        <div className="flex flex-col gap-2">
          <div className="text-[11.5px] uppercase tracking-[0.05em] text-muted-fg">Where it lived, before the fix</div>
          {cand.culpritBlocks.map((block) => (
            <div
              key={`${block.path}:${block.startLine}`}
              className="overflow-x-auto rounded-control border border-border bg-surface"
            >
              <div className="border-b border-border px-2 py-1 font-mono text-[11.5px] text-muted-fg">
                {block.path}:{block.startLine}–{block.endLine}
                {block.why ? <span className="font-sans"> · {block.why}</span> : null}
              </div>
              <pre className="m-0 px-0 py-1 font-mono text-[12px] leading-[1.45]">
                {block.lines.map((l) => (
                  <div key={l.no} className={cn('flex px-2', l.traced && 'bg-danger/10')}>
                    <span className="w-10 shrink-0 select-none pr-2 text-right text-muted-fg">{l.no}</span>
                    <span className="whitespace-pre">{l.text}</span>
                  </div>
                ))}
              </pre>
            </div>
          ))}
          {cand.culpritBlocks.some((b) => b.lines.some((l) => l.traced)) ? (
            <div className="text-[12px] text-muted-fg">
              Highlighted: the lines the fix removed that this origin wrote.
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** The origin PRs, newest merge first (enterprise's "PRs that led to defects"). */
function PrsPanel({ data, win }: { data: DefectRateMetric; win: MetricWindow }) {
  const rows = data.artifacts
  const th = 'border-b border-border px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
  const td = 'border-b border-border px-2.5 py-2 align-middle'
  return (
    <Card>
      <CardHeader>
        <CardTitle>PRs that led to defects</CardTitle>
        <CardDescription>
          {windowText(win)} · {rows.length} with a chained bug
        </CardDescription>
      </CardHeader>
      <CardBody>
        {!rows.length ? (
          <p className="py-4 text-center text-sm italic text-muted-fg">
            No bugs traced to a PR in this window. Try a longer lookback or a wider window.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13.5px]">
              <thead>
                <tr>
                  <th className={cn(th, 'text-left')}>Pull request</th>
                  <th className={cn(th, 'text-left')}>Author</th>
                  <th className={cn(th, 'text-left')}>Size</th>
                  <th className={cn(th, 'text-left')}>Agent</th>
                  <th className={cn(th, 'text-right')}>Merged</th>
                  <th className={cn(th, 'text-left')}>Bug</th>
                  <th className={cn(th, 'text-right')}>Days to bug</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.repo}#${r.number}:${r.defectRef}`} className="hover:bg-muted">
                    <td className={td}>
                      <PrLink side={r} />
                    </td>
                    <td className={cn(td, 'text-muted-fg')}>{r.author ?? '—'}</td>
                    <td className={td}>
                      {COMPLEXITY_LABELS[r.cxBand]}
                      <span className="ml-1.5 text-[12px] text-muted-fg">{r.complexity} lines</span>
                    </td>
                    <td className={td}>{r.harness}</td>
                    <td className={cn(td, 'text-right font-mono text-[12px]')}>{day(r.mergedAt)}</td>
                    <td className={cn(td, 'font-mono text-[12.5px]')}>{r.defectRef}</td>
                    <td className={cn(td, 'text-right font-mono text-[12px]')}>
                      {r.daysToDefect != null ? `${r.daysToDefect}d` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
    </Card>
  )
}
