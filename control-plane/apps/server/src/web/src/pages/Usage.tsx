/**
 * What this organization's traffic did, and what it cost.
 *
 * The screen is arranged around one refusal: **it never shows a total spend.**
 * Metered credit and subscription consumption are two different facts and the
 * gateway's own schema says adding them produces "neither spend nor usage", so
 * they are two tiles with two labels, and a third tile counts the requests
 * nobody could price at all. A single big number would be the most useful-
 * looking thing here and the only one that would be wrong.
 *
 * The rows are under the charts on purpose. The argument for aggregating a
 * fact table at read time instead of keeping a rollup is that you can always
 * check a figure against what it was computed from -- a claim that only holds
 * if the facts are actually reachable from the same screen.
 */
import { useCallback, useEffect, useState } from 'react'
import { usage, type UsageReport, type UsageRequest, type RequestCursor } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, Badge } from '@/components/ui/misc'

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
        {RANGES.map((r) => (
          <Button
            key={r.days}
            size="sm"
            variant={r.days === days ? 'primary' : 'outline'}
            onClick={() => setDays(r.days)}
          >
            {r.label}
          </Button>
        ))}
        <span className="ml-auto text-xs text-muted-fg">
          to {new Date(report.window.to).toLocaleString()} · days are UTC
        </span>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Requests" value={compact(s.requests)} note={`${s.errors} failed`} />
        <Tile
          label="Billed"
          value={money(s.billedUsd)}
          note="metered credit — money owed"
          tone="primary"
        />
        <Tile
          label="Notional"
          value={money(s.notionalUsd)}
          note="subscription plan consumed — nothing invoiced"
        />
        <Tile
          label="Tokens"
          value={compact(tokens)}
          note={`${compact(s.tokens.cacheRead)} read from cache`}
        />
      </div>

      {s.unpriced > 0 && (
        <Alert>
          <span className="font-medium">
            {s.unpriced} request{s.unpriced === 1 ? '' : 's'} carry no cost at all
          </span>{' '}
          — they are missing from both figures above rather than counted as free.{' '}
          {report.unpriced.map((u) => (
            <span key={u.reason} className="block pt-1">
              <span className="font-mono text-xs">{u.reason}</span> ({u.requests}):{' '}
              {u.models.join(', ') || '—'}
              {u.reason === 'unknown_model' && ' — add these to the gateway price table.'}
              {u.reason === 'usage_absent' && ' — the upstream reported no usage to price.'}
            </span>
          ))}
        </Alert>
      )}

      <div className="grid gap-3 sm:grid-cols-3">
        <Tile
          label="Routing decisions"
          value={money(s.classifierUsd)}
          note="what the classifier cost; counted in neither figure above"
        />
        <Tile
          label="Latency p50"
          value={s.p50DurationMs === null ? '—' : `${s.p50DurationMs} ms`}
          note={s.p95DurationMs === null ? 'no requests' : `p95 ${s.p95DurationMs} ms`}
        />
        <Tile
          label="Aborted"
          value={compact(s.clientAborted)}
          note="the client hung up — not a failure"
        />
      </div>

      <DayChart report={report} />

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
            head={['Model', 'Requests', 'Routed', 'Errors', 'Tokens', 'Billed', 'Notional']}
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
            head={['Key', 'Requests', 'Tokens', 'Billed', 'Notional', 'Last seen']}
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

function Tile({
  label,
  value,
  note,
  tone,
}: {
  label: string
  value: string
  note: string
  tone?: 'primary'
}) {
  return (
    <Card>
      <CardBody className="flex flex-col gap-0.5">
        <span className="text-xs text-muted-fg">{label}</span>
        <span className={`text-2xl font-semibold ${tone === 'primary' ? 'text-primary' : ''}`}>
          {value}
        </span>
        <span className="text-xs text-muted-fg">{note}</span>
      </CardBody>
    </Card>
  )
}

/**
 * The series, as bars.
 *
 * Days with no traffic are absent from the API rather than zero-filled -- the
 * gap is the honest shape of the data -- so this fills the axis itself and
 * knows it did.
 */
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
              className="group relative flex-1 rounded-sm bg-primary/70 transition-colors hover:bg-primary"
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
          head={['When', 'Model', 'Status', 'Tokens', 'Cost', 'Duration']}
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

function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-xs text-muted-fg">
          {head.map((h) => (
            <th key={h} className="pb-2 pr-4 font-medium">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((cells, i) => (
          <tr key={i} className="border-t border-border">
            {cells.map((cell, j) => (
              <td key={j} className="py-2 pr-4 align-middle">
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}
