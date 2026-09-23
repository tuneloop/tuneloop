/**
 * What this organization's traffic did, and what it cost.
 *
 * The screen is arranged around one refusal: **it never shows a total spend.**
 * Metered credit and subscription consumption are two different facts and the
 * gateway's own schema says adding them produces "neither spend nor usage", so
 * they are two tiles with two labels. A single big number would be the most
 * useful-looking thing here and the only one that would be wrong.
 *
 * The rows are under the charts on purpose. The argument for aggregating a
 * fact table at read time instead of keeping a rollup is that you can always
 * check a figure against what it was computed from -- a claim that only holds
 * if the facts are actually reachable from the same screen.
 */
import { useCallback, useEffect, useState } from 'react'
import { usage, type UsageAuto, type UsageLatency, type UsageReport, type UsageRequest, type RequestCursor } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { Table } from '@/components/ui/table'
import { Tile, TileGrid } from '@/components/ui/tile'

/**
 * The volume view -- requests, billed, notional and tokens, and the per-day
 * chart -- is hidden until enough traffic flows through here for its figures
 * to say something. Kept rather than deleted: flip this to bring it back.
 */
const SHOW_VOLUME = false

const DAY_MS = 24 * 60 * 60 * 1000
const RANGES = [
  { label: '24 hours', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
]

/**
 * Absolute instants, computed once per range change rather than per render.
 *
 * The API takes `from` and `to` rather than a number of days so that a window
 * means the same thing when it is reloaded or linked; deriving them here is
 * where "the last 7 days" turns into a question with an answer.
 */
function windowFor(days: number): { from: string; to: string } {
  const to = new Date()
  return { from: new Date(to.getTime() - days * DAY_MS).toISOString(), to: to.toISOString() }
}

function money(usd: number): string {
  // Four decimals, because a day of cheap traffic is genuinely $0.0031 and
  // rounding it to $0.00 would report the same thing as no traffic at all.
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

/** Milliseconds, or seconds past one; an em dash when nothing qualified. */
function millis(ms: number | null): string {
  if (ms === null) return '—'
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`
}

export function Usage() {
  const [days, setDays] = useState(7)
  const [report, setReport] = useState<UsageReport | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let live = true
    setLoading(true)
    usage
      .report(windowFor(days))
      .then((r) => live && (setReport(r), setError(null)))
      .catch((e) => live && setError(e as Error))
      .finally(() => live && setLoading(false))
    // Ignoring a resolved request for a range the viewer has already moved off.
    return () => {
      live = false
    }
  }, [days])

  if (error) return <Alert>{error.message}</Alert>
  if (!report) return <div className="text-sm text-muted-fg">Loading…</div>

  const s = report.summary
  const tokens = s.tokens.input + s.tokens.output + s.tokens.cacheRead + s.tokens.cacheCreation

  return (
    <div className={`flex flex-col gap-6 ${loading ? 'opacity-60' : ''}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Seg
          options={RANGES.map((r) => ({ value: r.days, label: r.label }))}
          value={days}
          onChange={setDays}
        />
        <span className="ml-auto text-xs text-muted-fg">
          to {new Date(report.window.to).toLocaleString()}
          {SHOW_VOLUME ? ' · days are UTC' : ''}
        </span>
      </div>

      {SHOW_VOLUME ? (
        <TileGrid>
          <Tile label="Requests" value={compact(s.requests)} sub={`${s.errors} failed`} />
          <Tile
            label="Billed"
            value={money(s.billedUsd)}
            sub="metered credit — money owed"
            tone="primary"
          />
          <Tile
            label="Notional"
            value={money(s.notionalUsd)}
            sub="subscription plan consumed — nothing invoiced"
          />
          <Tile
            label="Tokens"
            value={compact(tokens)}
            sub={`${compact(s.tokens.cacheRead)} read from cache`}
          />
        </TileGrid>
      ) : null}

      <TileGrid>
        <ClassifierTile summary={s} />
        <Tile
          label="Aborted"
          value={compact(s.clientAborted)}
          sub="the client hung up — not a failure"
        />
      </TileGrid>

      <LatencyTiles latency={s.latency} />

      <AutoRouting auto={report.auto} />

      {SHOW_VOLUME ? <DayChart report={report} /> : null}

      <Card>
        <CardHeader>
          <CardTitle>By model</CardTitle>
          <CardDescription>
            The model that answered. <span className="font-medium">routed</span> is how much of it
            the router chose rather than a client naming it.
          </CardDescription>
        </CardHeader>
        <CardBody className="overflow-x-auto">
          <Table
            columns={[
              { label: 'Model' },
              { label: 'Requests', numeric: true },
              { label: 'Routed', numeric: true },
              { label: 'Errors', numeric: true },
              { label: 'Tokens', numeric: true },
              { label: 'Billed', numeric: true },
              { label: 'Notional', numeric: true },
            ]}
            rows={report.byModel.map((m) => [
              <span className="font-mono text-xs">{m.model}</span>,
              compact(m.requests),
              m.routed > 0 ? `${Math.round((m.routed / m.requests) * 100)}%` : '—',
              m.errors > 0 ? <span className="text-danger">{m.errors}</span> : '0',
              compact(m.tokens.input + m.tokens.output + m.tokens.cacheRead),
              money(m.billedUsd),
              money(m.notionalUsd),
            ])}
          />
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>By key</CardTitle>
          <CardDescription>
            A key that has been deleted still shows its traffic — the history is not deleted with
            it — under its prefix and no name.
          </CardDescription>
        </CardHeader>
        <CardBody className="overflow-x-auto">
          <Table
            columns={[
              { label: 'Key' },
              { label: 'Requests', numeric: true },
              { label: 'Tokens', numeric: true },
              { label: 'Billed', numeric: true },
              { label: 'Notional', numeric: true },
              { label: 'Last seen' },
            ]}
            rows={report.byKey.map((k) => [
              <span className="flex flex-wrap items-center gap-2">
                <span>{k.name ?? <span className="text-muted-fg">(deleted key)</span>}</span>
                <span className="font-mono text-xs text-muted-fg">{k.keyPrefix}</span>
                {k.revoked && <Badge tone="warn">revoked</Badge>}
              </span>,
              compact(k.requests),
              compact(k.tokens.input + k.tokens.output + k.tokens.cacheRead),
              money(k.billedUsd),
              money(k.notionalUsd),
              new Date(k.lastSeen).toLocaleDateString(),
            ])}
          />
        </CardBody>
      </Card>

      <RequestList days={days} />
    </div>
  )
}

/**
 * The series, as bars.
 *
 * Days with no traffic are absent from the API rather than zero-filled -- the
 * gap is the honest shape of the data -- so this fills the axis itself and
 * knows it did.
 */
/**
 * Tiers are ordinal -- cheapest up to the default -- so they take one hue,
 * light to dark, rather than categorical colours. Validated for adjacent-step
 * separation (ΔE ≥ 16, normal and CVD) against the surface; every segment is
 * also direct-labelled, so no tier is told apart by colour alone.
 */
const TIER_RAMP = ['#7cc4a2', '#23946a', '#0a4d36'] as const

function tierColor(index: number, count: number): string {
  const last = TIER_RAMP.length - 1
  const step = count <= 1 ? last : Math.round((index * last) / (count - 1))
  return TIER_RAMP[Math.min(step, last)] ?? '#0a4d36'
}

function percent(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—'
}

/**
 * What `model: auto` did, right under the KPIs: where it sent traffic, and how
 * it decided. No savings figure yet -- that needs a counterfactual the gateway
 * prices, and a number modelled here would be quoted as measured.
 */
function AutoRouting({ auto }: { auto: UsageAuto }) {
  if (auto.requests === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Auto routing</CardTitle>
          <CardDescription>No requests used model: auto in this window.</CardDescription>
        </CardHeader>
      </Card>
    )
  }
  const tiers = auto.byTier.map((t, i) => ({ ...t, color: tierColor(i, auto.byTier.length) }))
  const colorOf = new Map(tiers.map((t) => [t.tier, t.color]))
  const d = auto.decisions
  return (
    <Card>
      <CardHeader>
        <CardTitle>Auto routing</CardTitle>
        <CardDescription>
          {compact(auto.requests)} requests sent to model: auto, costing {money(auto.costUsd)} —
          billed and notional together.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-6">
        <SavingsTiles savings={auto.savings} />

        <div className="flex flex-col gap-2">
          <ShareBar label="Requests" tiers={tiers} value={(t) => t.requests} total={auto.requests} />
          <ShareBar label="Cost" tiers={tiers} value={(t) => t.costUsd} total={auto.costUsd} />
          <div className="flex flex-wrap gap-x-5 gap-y-1 pl-[72px] text-xs text-muted-fg">
            {tiers.map((t) => (
              <span key={t.tier} className="flex items-center gap-1.5">
                <span className="inline-block size-2.5 rounded-[2px]" style={{ background: t.color }} />
                <span className="font-mono text-fg">{t.tier}</span>
                {percent(t.requests, auto.requests)} of requests · {percent(t.costUsd, auto.costUsd)} of cost
              </span>
            ))}
          </div>
        </div>

        <Table
          columns={[
            { label: 'Tier' },
            { label: 'Model' },
            { label: 'Requests', numeric: true },
            { label: 'Share', numeric: true },
            { label: 'Cost', numeric: true },
            { label: 'Share', numeric: true },
          ]}
          rows={auto.byModel.map((m) => [
            <span className="flex items-center gap-1.5 font-mono text-xs">
              <span
                className="inline-block size-2.5 rounded-[2px]"
                style={{ background: colorOf.get(m.tier) }}
              />
              {m.tier}
            </span>,
            <span className="font-mono text-xs">{m.model}</span>,
            compact(m.requests),
            percent(m.requests, auto.requests),
            money(m.costUsd),
            percent(m.costUsd, auto.costUsd),
          ])}
        />

        <div>
          <div className="mb-2 text-[12px] uppercase tracking-[0.06em] text-muted-fg">How it decided</div>
          <TileGrid>
            <Tile label="Rule matched" value={compact(d.ruleMatched)} sub="a routing rule picked the tier" />
            <Tile label="No rule matched" value={compact(d.noRule)} sub="classified, sent to the default tier" />
            <Tile
              label="Inherited"
              value={compact(d.inherited)}
              sub={`${percent(d.inherited, auto.requests)} of requests reused the session's decision`}
            />
          </TileGrid>
        </div>

        {auto.signals.length > 0 ? <SignalDistribution signals={auto.signals} /> : null}
      </CardBody>
    </Card>
  )
}

/**
 * The saving against sending every routed request to the default model.
 * Labelled an estimate everywhere it appears: with no holdout arm the
 * counterfactual is modelled, and a figure quoted without that word would be
 * read as measured.
 */
function SavingsTiles({ savings: v }: { savings: UsageAuto['savings'] }) {
  const saved = v.defaultUsd - v.actualUsd
  return (
    <TileGrid>
      <Tile
        label="Estimated saving"
        value={money(saved)}
        tone="primary"
        sub={`${percent(saved, v.defaultUsd)} less than all on ${v.defaultModel}`}
      />
      <Tile
        label={`If all on ${v.defaultModel}`}
        value={money(v.defaultUsd)}
        sub={`against ${money(v.actualUsd)} actual, over ${compact(v.requests)} priced requests`}
      />
    </TileGrid>
  )
}

/**
 * One 100% bar, a segment per tier, with a 2px surface gap between segments.
 * Requests and cost sit on two bars of the same length rather than one axis:
 * the point is that a tier's share of one differs from its share of the other.
 */
function ShareBar<T extends { tier: string; color: string }>({
  label,
  tiers,
  value,
  total,
}: {
  label: string
  tiers: T[]
  value: (t: T) => number
  total: number
}) {
  return (
    <div className="flex items-center gap-3">
      <span className="w-[60px] shrink-0 text-xs text-muted-fg">{label}</span>
      <div className="flex h-5 flex-1 gap-[2px] overflow-hidden rounded-[4px] bg-muted">
        {total > 0
          ? tiers
              .filter((t) => value(t) > 0)
              .map((t) => (
                <div
                  key={t.tier}
                  className="h-full transition-opacity hover:opacity-85"
                  style={{ width: `${(value(t) / total) * 100}%`, background: t.color }}
                  title={`${t.tier} · ${percent(value(t), total)} of ${label.toLowerCase()}`}
                />
              ))
          : null}
      </div>
    </div>
  )
}

/**
 * Labels on the requests that made a decision, one block per signal. Counted
 * over decisions: an inherited turn made none, so counting it would weigh a
 * long session's one decision by its length.
 */
function SignalDistribution({ signals }: { signals: UsageAuto['signals'] }) {
  const bySignal = new Map<string, UsageAuto['signals']>()
  for (const s of signals) bySignal.set(s.signal, [...(bySignal.get(s.signal) ?? []), s])
  return (
    <div>
      <div className="mb-2 text-[12px] uppercase tracking-[0.06em] text-muted-fg">
        Signals, over decisions made
      </div>
      <div className="grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(260px,1fr))]">
        {[...bySignal].map(([signal, values]) => {
          const total = values.reduce((n, v) => n + v.decisions, 0)
          const peak = Math.max(...values.map((v) => v.decisions))
          return (
            <div key={signal}>
              <div className="mb-1.5 font-mono text-xs text-fg">{signal}</div>
              <div className="flex flex-col gap-1">
                {values.map((v) => (
                  <div key={v.value} className="flex items-center gap-2 text-xs" title={`${v.decisions} decisions`}>
                    <span className="w-[120px] shrink-0 truncate font-mono text-muted-fg">{v.value}</span>
                    <div className="h-2 flex-1">
                      <div
                        className="h-full rounded-r-[4px] bg-primary"
                        style={{ width: `${(v.decisions / peak) * 100}%` }}
                      />
                    </div>
                    <span className="w-[64px] shrink-0 text-right font-mono text-muted-fg">
                      {v.decisions} · {percent(v.decisions, total)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/**
 * What classification cost, how many calls that was, and what one costs.
 *
 * Every call, not only routing decisions: the signals worker labels named
 * traffic off the request path and bills the same column. The off-path count
 * is what separates this tile's calls from the latency tile's blocked ones.
 * The per-call figure divides by priced calls only -- a timeout's missing cost
 * is not a cost of zero.
 */
function ClassifierTile({ summary: s }: { summary: UsageReport['summary'] }) {
  const priced = s.classifierCalls - s.classifierUnpriced
  const offPath = s.classifierCalls - s.latency.classified
  return (
    <Tile
      label="Classifier"
      value={money(s.classifierUsd)}
      sub={
        s.classifierCalls === 0 ? (
          'no calls; counted in neither figure above'
        ) : (
          <>
            {compact(s.classifierCalls)} calls
            {priced > 0 ? ` · ${money(s.classifierUsd / priced)} each` : ''}
            {s.classifierUnpriced > 0 ? ` · ${s.classifierUnpriced} unpriced` : ''}
            <br />
            {compact(offPath)} off the request path · in neither figure above
          </>
        )
      }
    />
  )
}

/**
 * When the answer starts, and how much of the wait before it was ours.
 *
 * No total duration: on a streamed turn that is mostly how long the reply was.
 * Overhead is split by routing because routing is the only thing that makes it
 * more than a few milliseconds -- and the routed tile leads with its tail and
 * the classifier line, because most routed requests reuse the session's
 * decision and the median alone would say routing is free.
 */
function LatencyTiles({ latency: l }: { latency: UsageLatency }) {
  const share = l.routed > 0 ? Math.round((l.classified / l.routed) * 100) : 0
  return (
    <TileGrid>
      <Tile
        label="Time to first token"
        value={millis(l.ttftP50Ms)}
        sub={l.ttftP50Ms === null ? 'no streamed answers' : `p50 · p95 ${millis(l.ttftP95Ms)}`}
      />
      <Tile
        label="Gateway overhead · named"
        value={millis(l.namedOverheadP50Ms)}
        sub="p50, before the upstream saw the request"
      />
      <Tile
        label="Gateway overhead · auto"
        value={millis(l.routedOverheadP50Ms)}
        sub={
          l.routed === 0 ? (
            'no routed requests'
          ) : (
            <>
              p50 · p95 {millis(l.routedOverheadP95Ms)}
              <br />
              classifier ran on {share}% of routed
              {l.classified > 0 ? `, p50 ${millis(l.classifierP50Ms)}` : ''}
            </>
          )
        }
      />
    </TileGrid>
  )
}

function DayChart({ report }: { report: UsageReport }) {
  const from = new Date(report.window.from)
  const to = new Date(report.window.to)
  const byDay = new Map(report.byDay.map((d) => [d.day, d]))
  const days: Array<{ day: string; requests: number; billedUsd: number }> = []
  for (let t = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()); t < to.getTime(); t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10)
    const row = byDay.get(day)
    days.push({ day, requests: row?.requests ?? 0, billedUsd: row?.billedUsd ?? 0 })
  }
  const peak = Math.max(1, ...days.map((d) => d.requests))

  return (
    <Card>
      <CardHeader>
        <CardTitle>Requests per day</CardTitle>
        <CardDescription>UTC days. An empty day is a day with no traffic, not a gap.</CardDescription>
      </CardHeader>
      <CardBody>
        <div className="flex h-28 items-end gap-1">
          {days.map((d) => (
            <div
              key={d.day}
              className="flex-1 rounded-[2px] bg-primary transition-opacity hover:opacity-85"
              style={{ height: `${Math.max(2, (d.requests / peak) * 100)}%` }}
              title={`${d.day} · ${d.requests} requests · ${money(d.billedUsd)} billed`}
            />
          ))}
        </div>
        <div className="flex justify-between pt-2 text-xs text-muted-fg">
          <span>{days[0]?.day}</span>
          <span>peak {peak}/day</span>
          <span>{days.at(-1)?.day}</span>
        </div>
      </CardBody>
    </Card>
  )
}

/**
 * The rows themselves.
 *
 * Paged with the server's keyset cursor rather than an offset, because the
 * table is being appended to while somebody reads page four.
 */
function RequestList({ days }: { days: number }) {
  const [rows, setRows] = useState<UsageRequest[]>([])
  const [cursor, setCursor] = useState<RequestCursor | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(
    async (next: RequestCursor | null) => {
      setBusy(true)
      try {
        const page = await usage.requests(windowFor(days), next)
        setRows((prev) => (next ? [...prev, ...page.requests] : page.requests))
        setCursor(page.nextCursor)
      } finally {
        setBusy(false)
      }
    },
    [days],
  )

  useEffect(() => {
    void load(null)
  }, [load])

  return (
    <Card>
      <CardHeader>
        <CardTitle>Requests</CardTitle>
        <CardDescription>
          The rows the figures above are computed from. Newest first.
        </CardDescription>
      </CardHeader>
      <CardBody className="overflow-x-auto">
        <Table
          columns={[
            { label: 'When' },
            { label: 'Model' },
            { label: 'Status' },
            { label: 'Tokens', numeric: true },
            { label: 'Cost', numeric: true },
            { label: 'Duration', numeric: true },
          ]}
          rows={rows.map((r) => [
            <span className="whitespace-nowrap text-xs text-muted-fg">
              {new Date(r.receivedAt).toLocaleString()}
            </span>,
            <span className="flex flex-wrap items-center gap-1">
              <span className="font-mono text-xs">{r.model ?? '—'}</span>
              {r.routeTier && <Badge tone="primary">{r.routeTier}</Badge>}
              {r.taskType && <Badge>{r.taskType}</Badge>}
            </span>,
            r.clientAborted ? (
              <Badge>aborted</Badge>
            ) : r.status >= 400 ? (
              <Badge tone="warn">
                {r.status} {r.errorKind ?? ''}
              </Badge>
            ) : (
              String(r.status)
            ),
            compact(r.inputTokens + r.outputTokens),
            r.costUsd === null ? (
              // The whole point of the column: not "$0.00".
              <span className="text-muted-fg" title={r.costAbsent ?? 'unrecorded'}>
                unpriced
              </span>
            ) : (
              <span title={r.costBasis ?? ''}>
                {money(r.costUsd)}
                {r.costBasis === 'notional' && <span className="text-muted-fg"> (plan)</span>}
              </span>
            ),
            `${r.durationMs} ms`,
          ])}
        />
        {rows.length === 0 && !busy && (
          <p className="py-6 text-center text-sm text-muted-fg">
            No requests in this window. A gateway key that has never been used leaves no rows.
          </p>
        )}
        {cursor && (
          <div className="pt-3">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void load(cursor)}>
              {busy ? 'Loading…' : 'Load more'}
            </Button>
          </div>
        )}
      </CardBody>
    </Card>
  )
}
