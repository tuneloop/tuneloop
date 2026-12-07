/**
 * Gateway traffic, spend, latency, and auto-routing decisions.
 *
 * Pay-as-you-go spend (`billedUsd`) and pass-through subscription usage
 * (`notionalUsd`) are deliberately kept in separate tiles and columns — never
 * summed into a single total figure (`005_cost_basis.sql`).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, KeyRound } from 'lucide-react'
import {
  usage,
  type TokenTotals,
  type UnpricedReason,
  type UsageAuto,
  type UsageKey,
  type UsageLatency,
  type UsageModel,
  type UsageReport,
} from '@/lib/api'
import { count, formatBucketLabel, formatBucketTick, formatDateShort, sharePct, usd } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { Tile, TileGrid } from '@/components/ui/tile'
import { gatewayPath } from '@/lib/gateway-route'
import { groupModels } from '@/lib/model-families'
import { navigate } from '@/router'
import { cn } from '@/lib/utils'

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_WINDOW_DAYS = 366

type UsageWin = '1' | '7' | '30' | '90' | 'custom'
const DEFAULT_WIN: UsageWin = '30'

const USAGE_WINDOWS: ReadonlyArray<{ value: UsageWin; label: string }> = [
  { value: '1', label: '24h' },
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'custom', label: 'Custom' },
]

interface WindowState {
  win: UsageWin
  from: string
  to: string
}

function isoDateLocal(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function defaultCustomRange(now = Date.now()): { from: string; to: string } {
  return {
    from: isoDateLocal(new Date(now - 30 * DAY_MS)),
    to: isoDateLocal(new Date(now)),
  }
}

function readWindowFromUrl(): WindowState {
  if (typeof window === 'undefined') return { win: DEFAULT_WIN, from: '', to: '' }
  const p = new URLSearchParams(window.location.search)
  const rawWin = p.get('win')
  const from = p.get('from') ?? ''
  const to = p.get('to') ?? ''
  if (rawWin === 'custom' || (!rawWin && (from || to))) {
    const fallback = defaultCustomRange()
    return { win: 'custom', from: from || fallback.from, to: to || fallback.to }
  }
  const match = USAGE_WINDOWS.find((w) => w.value === rawWin)
  return { win: match ? match.value : DEFAULT_WIN, from, to }
}

function writeWindowToUrl(state: WindowState): void {
  if (typeof window === 'undefined') return
  const p = new URLSearchParams(window.location.search)
  p.delete('win')
  p.delete('from')
  p.delete('to')
  if (state.win === 'custom') {
    p.set('win', 'custom')
    if (state.from) p.set('from', state.from)
    if (state.to) p.set('to', state.to)
  } else if (state.win !== DEFAULT_WIN) {
    p.set('win', state.win)
  }
  const qs = p.toString()
  const next = window.location.pathname + (qs ? `?${qs}` : '')
  if (next !== window.location.pathname + window.location.search) {
    window.history.replaceState({}, '', next)
  }
}

function resolveApiWindow(
  state: WindowState,
  anchorMs: number,
): { query: { from: string; to: string } | null; validationError: string | null; cacheKey: string } {
  if (state.win === 'custom') {
    if (!state.from || !state.to) {
      return { query: null, validationError: 'Select both start and end dates.', cacheKey: '' }
    }
    const fromDate = new Date(`${state.from}T00:00:00`)
    const toDate = new Date(`${state.to}T23:59:59.999`)
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || !(fromDate < toDate)) {
      return { query: null, validationError: 'Start date must be on or before end date.', cacheKey: '' }
    }
    if (toDate.getTime() - fromDate.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
      return {
        query: null,
        validationError: `Custom range can span at most ${MAX_WINDOW_DAYS} days.`,
        cacheKey: '',
      }
    }
    return {
      query: { from: fromDate.toISOString(), to: toDate.toISOString() },
      validationError: null,
      cacheKey: `custom:${state.from}:${state.to}`,
    }
  }
  const days = Number(state.win)
  const to = new Date(anchorMs)
  const from = new Date(anchorMs - days * DAY_MS)
  return {
    query: { from: from.toISOString(), to: to.toISOString() },
    validationError: null,
    cacheKey: `preset:${state.win}:${Math.floor(anchorMs / 60_000)}`,
  }
}

function money(amount: number): string {
  const n = Number(amount) || 0
  if (n === 0) return '$0.00'
  if (Math.abs(n) >= 1) return usd(n)
  return `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(4)}`
}

function compact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return count(n)
}

function totalTokens(t: TokenTotals): number {
  return t.input + t.output + t.cacheRead + t.cacheCreation
}

function millis(ms: number | null): string {
  if (ms === null) return '—'
  if (ms === 0) return '<1 ms'
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`
}

function humanModelLabel(raw: string): string {
  const bare = raw.slice(raw.lastIndexOf('/') + 1)
  const family = groupModels([bare])[0]
  const version = family?.versions[0]?.label
  return family && version && version !== bare ? `${family.label} ${version}` : raw
}

export function Usage() {
  const anchorRef = useRef<number>(Date.now())
  const cacheRef = useRef<Map<string, UsageReport>>(new Map())
  const [winState, setWinState] = useState<WindowState>(readWindowFromUrl)
  const [report, setReport] = useState<UsageReport | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const onPop = () => setWinState(readWindowFromUrl())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function updateWindow(patch: Partial<WindowState>) {
    setWinState((prev) => {
      const next: WindowState = { ...prev, ...patch }
      if (patch.win === 'custom' && (!next.from || !next.to)) {
        const range = defaultCustomRange(anchorRef.current)
        next.from = next.from || range.from
        next.to = next.to || range.to
      }
      writeWindowToUrl(next)
      return next
    })
  }

  const resolved = useMemo(() => resolveApiWindow(winState, anchorRef.current), [winState])

  useEffect(() => {
    if (!resolved.query) return
    const cached = cacheRef.current.get(resolved.cacheKey)
    if (cached) {
      setReport(cached)
      setError(null)
      setLoading(false)
      return
    }
    let live = true
    setLoading(true)
    usage
      .report(resolved.query)
      .then((r) => {
        if (!live) return
        cacheRef.current.set(resolved.cacheKey, r)
        setReport(r)
        setError(null)
      })
      .catch((e) => {
        if (live) setError(e as Error)
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [resolved])

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-[18px]">
          <div>
            <h1 className="text-[22px] leading-tight">Gateway usage</h1>
            <p className="mt-1 text-[13px] text-muted-fg">
              Request volume, pay-as-you-go spend, pass-through subscription usage, latency, and auto-routing decisions.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Seg options={USAGE_WINDOWS} value={winState.win} onChange={(win) => updateWindow({ win })} />
            {winState.win === 'custom' && (
              <span className="flex items-center gap-1.5 text-[13px] text-muted-fg">
                <Input
                  type="date"
                  aria-label="From date"
                  className="h-8 w-[142px] text-[12.5px]"
                  value={winState.from}
                  onChange={(e) => updateWindow({ from: e.target.value })}
                />
                <span>→</span>
                <Input
                  type="date"
                  aria-label="To date"
                  className="h-8 w-[142px] text-[12.5px]"
                  value={winState.to}
                  onChange={(e) => updateWindow({ to: e.target.value })}
                />
              </span>
            )}
          </div>
        </header>
      </Card>

      {resolved.validationError && <Alert>{resolved.validationError}</Alert>}
      {error && <Alert>{error.message}</Alert>}

      {!report && loading ? (
        <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading usage report">
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="h-24 animate-pulse rounded-panel border border-border bg-surface" />
            <div className="h-24 animate-pulse rounded-panel border border-border bg-surface" />
            <div className="h-24 animate-pulse rounded-panel border border-border bg-surface" />
            <div className="h-24 animate-pulse rounded-panel border border-border bg-surface" />
          </div>
          <div className="h-60 animate-pulse rounded-panel border border-border bg-surface" />
        </div>
      ) : report && report.summary.requests === 0 ? (
        <Card>
          <CardBody className="flex flex-col items-start gap-3 py-8">
            <div>
              <h2 className="text-[15px] font-semibold text-fg">No gateway traffic in this period</h2>
              <p className="mt-1 text-[13px] text-muted-fg">
                Once coding agents send requests through the gateway, daily volume, pay-as-you-go spend, subscription
                usage, latency, and auto-routing breakdowns will appear here.
              </p>
            </div>
            <Button variant="outline" onClick={() => navigate(gatewayPath('keys'))}>
              <KeyRound size={15} aria-hidden />
              Set up a gateway key
            </Button>
          </CardBody>
        </Card>
      ) : report ? (
        <UsagePopulated report={report} refreshing={loading} />
      ) : null}
    </div>
  )
}

function UsagePopulated({ report, refreshing }: { report: UsageReport; refreshing: boolean }) {
  const s = report.summary
  const tokens = totalTokens(s.tokens)

  return (
    <div className={cn('flex flex-col gap-6 transition-opacity', refreshing && 'opacity-70')}>
      <TileGrid>
        <Tile
          label="Requests"
          value={count(s.requests)}
          sub={s.errors > 0 ? `${count(s.errors)} failed (${sharePct(s.errors, s.requests)})` : '0 failed'}
        />
        <Tile
          label="Pay-as-you-go spend"
          value={money(s.billedUsd)}
          sub="Billed per token across API keys"
          tone="primary"
        />
        <Tile
          label="Subscription usage (est.)"
          value={money(s.notionalUsd)}
          sub="Pass-through plan usage — not invoiced"
        />
        <Tile
          label="Tokens"
          value={compact(tokens)}
          sub={`${compact(s.tokens.cacheRead)} cached · ${compact(s.tokens.output)} output`}
        />
      </TileGrid>

      {s.unpriced > 0 && <UnpricedNotice countUnpriced={s.unpriced} reasons={report.unpriced} />}

      <DailyTrafficChart report={report} />

      <TileGrid>
        <LatencyTiles latency={s.latency} />
        <ClassifierTile summary={s} />
      </TileGrid>

      <AutoRouting auto={report.auto} />

      <ByModelCard models={report.byModel} totalRequests={s.requests} />

      <ByKeyCard keys={report.byKey} totalRequests={s.requests} />
    </div>
  )
}

function UnpricedNotice({ countUnpriced, reasons }: { countUnpriced: number; reasons: UnpricedReason[] }) {
  const detail = reasons
    .slice(0, 3)
    .map((r) => `${r.models.slice(0, 2).join(', ')} (${count(r.requests)})`)
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="rounded-control border border-border bg-muted/25 px-4 py-2.5 text-[12.5px] text-muted-fg">
      <strong className="font-medium text-fg">
        {count(countUnpriced)} {countUnpriced === 1 ? 'request' : 'requests'} without token pricing
      </strong>{' '}
      — excluded from spend totals{detail ? ` (${detail})` : ''}. Configure input/output rates on custom gateway models
      to price future requests.
    </div>
  )
}

// ---- Interactive daily chart ---------------------------------------------

type ChartMetric = 'requests' | 'billed' | 'notional'

const CHART_METRICS: ReadonlyArray<{ value: ChartMetric; label: string }> = [
  { value: 'requests', label: 'Requests' },
  { value: 'billed', label: 'Pay-as-you-go ($)' },
  { value: 'notional', label: 'Subscription est. ($)' },
]

interface DayPoint {
  day: string
  requests: number
  errors: number
  billedUsd: number
  notionalUsd: number
  tokens: number
}

function niceAxisTop(maxVal: number, isUsd: boolean): number {
  if (maxVal <= 0) return isUsd ? 1 : 10
  if (isUsd && maxVal < 0.05) return Number((Math.ceil(maxVal * 1000) / 1000).toFixed(3)) || 0.01
  if (isUsd && maxVal <= 1) return Number((Math.ceil(maxVal * 10) / 10).toFixed(1)) || 1
  const exp = Math.pow(10, Math.floor(Math.log10(maxVal)))
  const frac = maxVal / exp
  const step = frac <= 1.2 ? 1.2 : frac <= 2 ? 2 : frac <= 4 ? 4 : frac <= 5 ? 5 : frac <= 8 ? 8 : 10
  const raw = step * exp
  return raw >= 10 ? Math.ceil(raw / 2) * 2 : raw
}

function formatAxisTick(v: number, top: number, isUsd: boolean): string {
  if (v === 0) return isUsd ? '$0' : '0'
  if (!isUsd) return compact(Math.round(v))
  if (top >= 20) return '$' + Math.round(v).toLocaleString('en-US')
  if (top < 0.1) return '$' + v.toFixed(3)
  return usd(v)
}

function DailyTrafficChart({ report }: { report: UsageReport }) {
  const [metric, setMetric] = useState<ChartMetric>('requests')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  const days = useMemo<DayPoint[]>(() => {
    const from = new Date(report.window.from)
    const to = new Date(report.window.to)
    const byDay = new Map(report.byDay.map((d) => [d.day, d]))
    const out: DayPoint[] = []
    for (
      let t = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
      t <= to.getTime();
      t += DAY_MS
    ) {
      const day = new Date(t).toISOString().slice(0, 10)
      const row = byDay.get(day)
      out.push({
        day,
        requests: row?.requests ?? 0,
        errors: row?.errors ?? 0,
        billedUsd: row?.billedUsd ?? 0,
        notionalUsd: row?.notionalUsd ?? 0,
        tokens: row ? totalTokens(row.tokens) : 0,
      })
    }
    return out
  }, [report])

  const isUsd = metric !== 'requests'
  const valOf = (d: DayPoint) =>
    metric === 'requests' ? d.requests : metric === 'billed' ? d.billedUsd : d.notionalUsd
  const maxRaw = Math.max(0, ...days.map(valOf))
  const top = niceAxisTop(maxRaw, isUsd)

  const W = 920
  const H = 210
  const PAD_R = 16
  const PAD_T = 16
  const PAD_B = 28
  const topLabel = formatAxisTick(top, top, isUsd)
  const padL = Math.max(48, topLabel.length * 6.5 + 12)
  const plotW = W - padL - PAD_R
  const plotH = H - PAD_T - PAD_B
  const n = Math.max(1, days.length)
  const bw = plotW / n
  const step = Math.max(1, Math.ceil(n / 8))
  const yOf = (v: number) => PAD_T + (1 - Math.min(1, v / top)) * plotH
  const base = yOf(0)

  const hovered = hoverIdx !== null ? days[hoverIdx] : undefined
  const xRatio = hoverIdx !== null ? (padL + hoverIdx * bw + bw / 2) / W : 0

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle>Daily activity</CardTitle>
          <CardDescription>UTC calendar days across the selected window.</CardDescription>
        </div>
        <Seg options={CHART_METRICS} value={metric} onChange={setMetric} />
      </CardHeader>
      <CardBody>
        <div className="relative" onMouseLeave={() => setHoverIdx(null)}>
          {hovered && (
            <div
              className="pointer-events-none absolute top-2 z-20 min-w-[195px] rounded-control border border-border bg-surface px-3 py-2 text-[12px] text-fg shadow-md"
              style={
                xRatio > 0.58
                  ? { right: `${Math.max(2, (1 - xRatio) * 100 + 2).toFixed(1)}%` }
                  : { left: `${Math.max(2, xRatio * 100 + 2).toFixed(1)}%` }
              }
            >
              <div className="mb-1 font-medium text-fg">{formatBucketLabel(hovered.day)} (UTC)</div>
              <div className="flex flex-col gap-0.5 text-muted-fg">
                <div className="flex justify-between gap-3">
                  <span>Requests</span>
                  <span className="font-mono text-fg">
                    {count(hovered.requests)}
                    {hovered.errors > 0 ? ` (${hovered.errors} err)` : ''}
                  </span>
                </div>
                <div className="flex justify-between gap-3">
                  <span>Pay-as-you-go</span>
                  <span className="font-mono text-fg">{money(hovered.billedUsd)}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span>Subscription (est.)</span>
                  <span className="font-mono text-fg">{money(hovered.notionalUsd)}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span>Tokens</span>
                  <span className="font-mono text-fg">{compact(hovered.tokens)}</span>
                </div>
              </div>
            </div>
          )}

          <svg
            viewBox={`0 0 ${W} ${H}`}
            width="100%"
            preserveAspectRatio="xMidYMid meet"
            className="fill-muted-fg text-[10px]"
          >
            {[0, 0.5, 1].map((g) => {
              const y = yOf(top * g)
              return (
                <g key={g}>
                  <line x1={padL} y1={y} x2={W - PAD_R} y2={y} stroke="var(--color-border)" />
                  <text x={padL - 6} y={y + 3} textAnchor="end">
                    {formatAxisTick(top * g, top, isUsd)}
                  </text>
                </g>
              )
            })}
            {days.map((d, i) => {
              const colX = padL + i * bw
              const x = colX + Math.min(4, bw * 0.14)
              const w = Math.max(2, bw - Math.min(8, bw * 0.28))
              const v = valOf(d)
              const y = yOf(v)
              const tickText = formatBucketTick(d.day)
              const half = tickText.length * 3.1
              const centerX = colX + bw / 2
              const anchor = centerX - half < padL ? 'start' : centerX + half > W - PAD_R ? 'end' : 'middle'
              const tx = anchor === 'start' ? padL : anchor === 'end' ? W - PAD_R : centerX
              return (
                <g key={d.day}>
                  {hoverIdx === i && (
                    <rect x={colX} y={PAD_T} width={bw} height={plotH} fill="var(--color-muted)" opacity={0.6} />
                  )}
                  {v > 0 && (
                    <rect x={x} y={y} width={w} height={Math.max(1.5, base - y)} rx={1.5} fill="var(--color-primary)" />
                  )}
                  {i % step === 0 && (
                    <text x={tx.toFixed(1)} y={H - PAD_B + 14} textAnchor={anchor}>
                      {tickText}
                    </text>
                  )}
                  <rect
                    x={colX}
                    y={PAD_T}
                    width={bw}
                    height={plotH}
                    fill="transparent"
                    onMouseEnter={() => setHoverIdx(i)}
                  />
                </g>
              )
            })}
          </svg>
        </div>
      </CardBody>
    </Card>
  )
}

// ---- Latency & classifier tiles ------------------------------------------

function ClassifierTile({ summary: s }: { summary: UsageReport['summary'] }) {
  const priced = s.classifierCalls - s.classifierUnpriced
  return (
    <Tile
      label="Signal classifier"
      value={money(s.classifierUsd)}
      sub={
        s.classifierCalls === 0
          ? 'No classifier calls'
          : `${count(s.classifierCalls)} calls` + (priced > 0 ? ` · ${money(s.classifierUsd / priced)} avg` : '')
      }
    />
  )
}

function LatencyTiles({ latency: l }: { latency: UsageLatency }) {
  const share = l.routed > 0 ? Math.round((l.classified / l.routed) * 100) : 0
  return (
    <>
      <Tile
        label="Time to first token"
        value={millis(l.ttftP50Ms)}
        sub={l.ttftP50Ms === null ? 'No streamed responses' : `p50 · p95 ${millis(l.ttftP95Ms)}`}
      />
      <Tile
        label="Gateway overhead (direct)"
        value={millis(l.namedOverheadP50Ms)}
        sub="p50 added before upstream request"
      />
      <Tile
        label="Gateway overhead (auto-routed)"
        value={millis(l.routedOverheadP50Ms)}
        sub={
          l.routed === 0 ? (
            'No auto-routed requests'
          ) : (
            <>
              p50 · p95 {millis(l.routedOverheadP95Ms)}
              <br />
              classified {share}% of turns
              {l.classified > 0 ? ` (p50 ${millis(l.classifierP50Ms)})` : ''}
            </>
          )
        }
      />
    </>
  )
}

// ---- Auto-routing --------------------------------------------------------

function AutoRouting({ auto }: { auto: UsageAuto }) {
  if (auto.requests === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Auto-routing</CardTitle>
          <CardDescription>
            No auto-routed requests in this period. Configure coding agents with{' '}
            <span className="font-mono">tuneloop-auto</span> and enable Auto-routing to track rule matches and savings.
          </CardDescription>
        </CardHeader>
      </Card>
    )
  }

  const d = auto.decisions
  return (
    <Card>
      <CardHeader>
        <CardTitle>Auto-routing</CardTitle>
        <CardDescription>
          {count(auto.requests)} auto-routed {auto.requests === 1 ? 'request' : 'requests'} ({money(auto.costUsd)}{' '}
          combined pay-as-you-go &amp; notional usage).
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-6">
        {auto.savings.requests > 0 && <SavingsTiles savings={auto.savings} />}

        <div className="max-h-[320px] overflow-auto rounded-control border border-border">
          <table className="w-full text-left text-[13px]">
            <thead className="sticky top-0 bg-surface text-[12px] text-muted-fg">
              <tr className="border-b border-border">
                <th className="px-3.5 py-2 font-medium">Selected model</th>
                <th className="px-3.5 py-2 text-right font-medium">Requests</th>
                <th className="px-3.5 py-2 text-right font-medium">Request share</th>
                <th className="px-3.5 py-2 text-right font-medium">Usage value</th>
                <th className="px-3.5 py-2 text-right font-medium">Cost share</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {auto.byModel.map((m) => (
                <tr key={m.model}>
                  <td className="px-3.5 py-2 font-mono text-xs">{m.model}</td>
                  <td className="px-3.5 py-2 text-right font-mono">{count(m.requests)}</td>
                  <td className="px-3.5 py-2 text-right font-mono text-muted-fg">
                    {sharePct(m.requests, auto.requests)}
                  </td>
                  <td className="px-3.5 py-2 text-right font-mono">{money(m.costUsd)}</td>
                  <td className="px-3.5 py-2 text-right font-mono text-muted-fg">
                    {sharePct(m.costUsd, auto.costUsd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div>
          <div className="mb-2 text-[12px] uppercase tracking-[0.06em] text-muted-fg">Routing decisions</div>
          <TileGrid>
            <Tile label="Rule matched" value={count(d.ruleMatched)} sub="Matched a configured signal or agent rule" />
            <Tile label="No rule matched" value={count(d.noRule)} sub="Classified, fell back to default models" />
            <Tile
              label="Context pending"
              value={count(d.notEnoughData)}
              sub="Early turn lacked context; used default models"
            />
            <Tile
              label="Kept session model"
              value={count(d.inherited)}
              sub={`${sharePct(d.inherited, auto.requests)} reused earlier turn decision`}
            />
          </TileGrid>
        </div>

        {auto.signals.length > 0 && <SignalDistribution signals={auto.signals} />}
      </CardBody>
    </Card>
  )
}

function SavingsTiles({ savings: v }: { savings: UsageAuto['savings'] }) {
  const saved = v.defaultUsd - v.actualUsd
  const baselineLabel = v.defaultModels.map(humanModelLabel).join(' / ') || 'Opus 5.5'
  const rawTitle = v.defaultModels.join(', ')
  return (
    <TileGrid>
      <Tile
        label="Estimated savings"
        value={money(saved)}
        tone={saved >= 0 ? 'primary' : undefined}
        sub={
          <span title={rawTitle}>
            {saved >= 0
              ? `${sharePct(saved, v.defaultUsd)} lower than sending all turns to ${baselineLabel}`
              : `Compared against ${baselineLabel} baseline`}
          </span>
        }
      />
      <Tile
        label={`Counterfactual (${baselineLabel})`}
        value={money(v.defaultUsd)}
        sub={`vs. ${money(v.actualUsd)} actual across ${count(v.requests)} priced turns`}
      />
    </TileGrid>
  )
}

function SignalDistribution({ signals }: { signals: UsageAuto['signals'] }) {
  const bySignal = new Map<string, UsageAuto['signals']>()
  for (const s of signals) bySignal.set(s.signal, [...(bySignal.get(s.signal) ?? []), s])
  return (
    <div>
      <div className="mb-2 text-[12px] uppercase tracking-[0.06em] text-muted-fg">Signal distribution</div>
      <div className="grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(260px,1fr))]">
        {[...bySignal].map(([signal, values]) => {
          const total = values.reduce((n, v) => n + v.decisions, 0)
          const peak = Math.max(1, ...values.map((v) => v.decisions))
          return (
            <div key={signal}>
              <div className="mb-1.5 font-mono text-xs font-semibold text-fg">{signal}</div>
              <div className="flex flex-col gap-1">
                {values.map((v) => (
                  <div key={v.value} className="flex items-center gap-2 text-xs" title={`${v.decisions} decisions`}>
                    <span className="w-[126px] shrink-0 truncate font-mono text-muted-fg">{v.value}</span>
                    <div className="h-2 flex-1 rounded-xs bg-muted">
                      <div
                        className="h-full rounded-xs bg-primary"
                        style={{ width: `${(v.decisions / peak) * 100}%` }}
                      />
                    </div>
                    <span className="w-[72px] shrink-0 text-right font-mono text-muted-fg">
                      {count(v.decisions)} · {sharePct(v.decisions, total)}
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

// ---- Sortable By-Model & By-Key tables -----------------------------------

function SortHeader<K extends string>({
  label,
  field,
  sortBy,
  dir,
  onSort,
  align = 'right',
}: {
  label: string
  field: K
  sortBy: K
  dir: 'asc' | 'desc'
  onSort: (field: K) => void
  align?: 'left' | 'right'
}) {
  const active = sortBy === field
  return (
    <th className={cn('px-3.5 py-2.5 font-medium', align === 'right' ? 'text-right' : 'text-left')}>
      <button
        type="button"
        onClick={() => onSort(field)}
        className={cn(
          'inline-flex items-center gap-1 transition-colors hover:text-fg',
          active ? 'font-semibold text-fg' : 'text-muted-fg',
        )}
      >
        {align === 'right' &&
          active &&
          (dir === 'desc' ? <ArrowDown size={12} aria-hidden /> : <ArrowUp size={12} aria-hidden />)}
        <span>{label}</span>
        {align === 'left' &&
          active &&
          (dir === 'desc' ? <ArrowDown size={12} aria-hidden /> : <ArrowUp size={12} aria-hidden />)}
      </button>
    </th>
  )
}

type ModelSortKey = 'requests' | 'tokens' | 'billed' | 'notional'

function ByModelCard({ models, totalRequests }: { models: UsageModel[]; totalRequests: number }) {
  const [sortBy, setSortBy] = useState<ModelSortKey>('requests')
  const [dir, setDir] = useState<'asc' | 'desc'>('desc')

  function toggleSort(next: ModelSortKey) {
    if (sortBy === next) setDir((d) => (d === 'desc' ? 'asc' : 'desc'))
    else {
      setSortBy(next)
      setDir('desc')
    }
  }

  const sorted = useMemo(() => {
    const val = (m: UsageModel) =>
      sortBy === 'requests'
        ? m.requests
        : sortBy === 'tokens'
          ? totalTokens(m.tokens)
          : sortBy === 'billed'
            ? m.billedUsd
            : m.notionalUsd
    return [...models].sort((a, b) => (dir === 'desc' ? val(b) - val(a) : val(a) - val(b)))
  }, [models, sortBy, dir])

  const maxRequests = Math.max(1, ...models.map((m) => m.requests))

  return (
    <Card>
      <CardHeader>
        <CardTitle>By model</CardTitle>
        <CardDescription>
          Models that served requests. <span className="font-medium text-fg">Auto-routed</span> shows the share selected
          by auto-routing rather than requested explicitly.
        </CardDescription>
      </CardHeader>
      <div className="max-h-[420px] overflow-auto border-t border-border">
        <table className="w-full text-left text-[13px]">
          <thead className="sticky top-0 bg-surface text-[12px] text-muted-fg">
            <tr className="border-b border-border">
              <th className="px-5 py-2.5 font-medium">Model</th>
              <SortHeader label="Requests" field="requests" sortBy={sortBy} dir={dir} onSort={toggleSort} />
              <th className="px-3.5 py-2.5 text-right font-medium">Auto-routed</th>
              <th className="px-3.5 py-2.5 text-right font-medium">Errors</th>
              <SortHeader label="Tokens" field="tokens" sortBy={sortBy} dir={dir} onSort={toggleSort} />
              <SortHeader label="Pay-as-you-go" field="billed" sortBy={sortBy} dir={dir} onSort={toggleSort} />
              <SortHeader label="Subscription (est.)" field="notional" sortBy={sortBy} dir={dir} onSort={toggleSort} />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {sorted.map((m) => (
              <tr key={m.model} className="align-middle">
                <td className="px-5 py-2.5">
                  <div className="font-mono text-xs text-fg">{m.model}</div>
                  <div className="mt-1 h-1.5 w-28 overflow-hidden rounded-xs bg-muted">
                    <div
                      className="h-full rounded-xs bg-primary/75"
                      style={{ width: `${Math.max(3, (m.requests / maxRequests) * 100)}%` }}
                    />
                  </div>
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono">
                  {count(m.requests)}{' '}
                  <span className="text-xs text-muted-fg">({sharePct(m.requests, totalRequests)})</span>
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono text-muted-fg">
                  {m.routed > 0 ? sharePct(m.routed, m.requests) : '—'}
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono">
                  {m.errors > 0 ? <span className="text-danger">{count(m.errors)}</span> : '0'}
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono">
                  {compact(totalTokens(m.tokens))}
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono">{money(m.billedUsd)}</td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono text-muted-fg">
                  {money(m.notionalUsd)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

type KeySortKey = 'requests' | 'tokens' | 'billed' | 'notional' | 'lastSeen'

function ByKeyCard({ keys, totalRequests }: { keys: UsageKey[]; totalRequests: number }) {
  const [sortBy, setSortBy] = useState<KeySortKey>('requests')
  const [dir, setDir] = useState<'asc' | 'desc'>('desc')

  function toggleSort(next: KeySortKey) {
    if (sortBy === next) setDir((d) => (d === 'desc' ? 'asc' : 'desc'))
    else {
      setSortBy(next)
      setDir('desc')
    }
  }

  const sorted = useMemo(() => {
    const val = (k: UsageKey) =>
      sortBy === 'requests'
        ? k.requests
        : sortBy === 'tokens'
          ? totalTokens(k.tokens)
          : sortBy === 'billed'
            ? k.billedUsd
            : sortBy === 'notional'
              ? k.notionalUsd
              : new Date(k.lastSeen).getTime()
    return [...keys].sort((a, b) => (dir === 'desc' ? val(b) - val(a) : val(a) - val(b)))
  }, [keys, sortBy, dir])

  const maxRequests = Math.max(1, ...keys.map((k) => k.requests))

  return (
    <Card>
      <CardHeader>
        <CardTitle>By gateway key</CardTitle>
        <CardDescription>
          Historical traffic per gateway key, including keys revoked after requests were captured.
        </CardDescription>
      </CardHeader>
      <div className="max-h-[420px] overflow-auto border-t border-border">
        <table className="w-full text-left text-[13px]">
          <thead className="sticky top-0 bg-surface text-[12px] text-muted-fg">
            <tr className="border-b border-border">
              <th className="px-5 py-2.5 font-medium">Key</th>
              <SortHeader label="Requests" field="requests" sortBy={sortBy} dir={dir} onSort={toggleSort} />
              <SortHeader label="Tokens" field="tokens" sortBy={sortBy} dir={dir} onSort={toggleSort} />
              <SortHeader label="Pay-as-you-go" field="billed" sortBy={sortBy} dir={dir} onSort={toggleSort} />
              <SortHeader label="Subscription (est.)" field="notional" sortBy={sortBy} dir={dir} onSort={toggleSort} />
              <SortHeader label="Last active" field="lastSeen" sortBy={sortBy} dir={dir} onSort={toggleSort} />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {sorted.map((k) => (
              <tr key={k.keyPrefix} className="align-middle">
                <td className="px-5 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-fg">
                      {k.name ?? <span className="text-muted-fg">Deleted key</span>}
                    </span>
                    <span className="font-mono text-xs text-muted-fg">{k.keyPrefix}…</span>
                    {k.revoked && <Badge tone="warn">Revoked</Badge>}
                  </div>
                  <div className="mt-1 h-1.5 w-28 overflow-hidden rounded-xs bg-muted">
                    <div
                      className="h-full rounded-xs bg-primary/75"
                      style={{ width: `${Math.max(3, (k.requests / maxRequests) * 100)}%` }}
                    />
                  </div>
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono">
                  {count(k.requests)}{' '}
                  <span className="text-xs text-muted-fg">({sharePct(k.requests, totalRequests)})</span>
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono">
                  {compact(totalTokens(k.tokens))}
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono">{money(k.billedUsd)}</td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono text-muted-fg">
                  {money(k.notionalUsd)}
                </td>
                <td className="whitespace-nowrap px-3.5 py-2.5 text-right text-muted-fg">
                  {formatDateShort(k.lastSeen)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}
