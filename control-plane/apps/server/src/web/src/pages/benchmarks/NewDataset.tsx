/**
 * "+ New dataset": enterprise's builder (`client/replay/builder.ts`) in the
 * control plane's look, and one that also mines (docs/dataset-builder.md).
 *
 * A dataset is filtered by the organization's published signals and by when
 * its sessions started. The frozen tasks that match are reused, sampled across
 * their strata as enterprise samples them (`spread`); the rest of its size is
 * mined from the range's sessions, taking only the candidates its filters
 * take. The size is read as the interval it buys on a gap, as enterprise's
 * builder reads it.
 *
 * An `llm` signal is a list of its declared values. A header signal can have
 * any value, so its values are typed in full.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, datasets as datasetsApi, type DatasetPool, type PoolSignal } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Alert, Field } from '@/components/ui/misc'
import { Tile, TileGrid } from '@/components/ui/tile'
import { DEFAULT_SD, SLICE_MIN, halfWidth, labelsMatch, slices, spread } from '@/lib/spread'
import { cn } from '@/lib/utils'
import { OVERSAMPLE, TableCard, TypeDot, plural, td, th, typeOrder } from './parts'
import { SessionRangeField, useSessionRange } from './session-range'
import { SignalPicker, valueLabel, words } from './signal-picker'

const SIZES = [30, 60, 120, 240]

export function NewDataset({
  mineBlocked,
  onClose,
  onCreated,
}: {
  /** What mining needs that isn't set up ("Mining needs GitHub connected"); null when nothing. A dataset the frozen tasks fill needs neither. */
  mineBlocked: string | null
  onClose: () => void
  onCreated: (id: string) => void
}) {
  const [name, setName] = useState('')
  const sessionRange = useSessionRange()
  const { range, key: rangeKey, bad: badRange } = sessionRange
  const [filters, setFilters] = useState<Record<string, string[]>>({})
  const [size, setSize] = useState(60)
  // The last pool loaded, and the range it is for: shown while another range's loads, but only the
  // current range's can be sent, since the server holds the dataset's tasks to its own range.
  const [pool, setPool] = useState<{ range: string; data: DatasetPool } | null>(null)
  const [loading, setLoading] = useState(true)
  const [poolError, setPoolError] = useState<Error | null>(null)
  const [retries, setRetries] = useState(0)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (badRange) return
    // The range by value: a new object with the same ends is the same range, so this keys on the
    // JSON and reads the range back from it.
    const asked = JSON.parse(rangeKey) as typeof range
    let live = true
    setLoading(true)
    setPoolError(null)
    datasetsApi
      .pool(asked)
      .then((p) => live && setPool({ range: rangeKey, data: p }))
      .catch((e) => live && setPoolError(e as Error))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [rangeKey, badRange, retries])

  /** The pool loaded for the range as it stands: the only one a dataset can be made from. */
  const current = pool !== null && pool.range === rangeKey && !loading && !poolError
  const data = pool?.data ?? null
  const signals = data?.signals ?? []
  const llm = useMemo(() => (data?.signals ?? []).filter((s) => s.method === 'llm'), [data])
  const strata = useMemo(() => llm.map((s) => s.name), [llm])
  const active = useMemo(() => Object.fromEntries(Object.entries(filters).filter(([, v]) => v.length > 0)), [filters])
  const matching = useMemo(() => (data?.tasks ?? []).filter((t) => labelsMatch(t.labels, active)), [data, active])
  const sample = useMemo(() => spread(matching, Math.min(size, matching.length), strata), [matching, size, strata])
  const need = Math.max(0, size - sample.length)
  // Short of mining's setup, a size the frozen tasks fill still makes a dataset.
  const blocked =
    need > 0 && mineBlocked
      ? `${mineBlocked}${sample.length ? `; ${sample.length} or fewer tasks only reuse` : ''}.`
      : null

  async function submit() {
    if (!current) return
    setBusy(true)
    setError(null)
    try {
      const { dataset } = await datasetsApi.create({
        name: name.trim(),
        size,
        ...range,
        ...(Object.keys(active).length ? { filters: active } : {}),
        ...(sample.length ? { tasks: sample.map((t) => t.id) } : {}),
      })
      onCreated(dataset.id)
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const setFilter = (signal: string, values: string[]) => setFilters((f) => ({ ...f, [signal]: values }))
  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)
  const why = !name.trim()
    ? 'Name the dataset.'
    : badRange
      ? 'The range ends before it starts.'
      : !current
        ? poolError
          ? 'The frozen tasks for this range could not be loaded.'
          : 'Loading the frozen tasks for this range…'
        : blocked
  return (
    <Dialog
      title="New dataset"
      onClose={onClose}
      footer={
        <>
          {why ? <span className="mr-auto text-[12.5px] text-muted-fg">{why}</span> : null}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy || !current || Boolean(why)}>
            {busy ? 'Saving…' : need === 0 ? 'Create dataset' : `Create and mine ${need}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}
        <Field label="Name" error={fieldError('name')}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Plans, last month"
            autoFocus
          />
        </Field>

        <SessionRangeField state={sessionRange} />

        <SignalPicker signals={signals} value={filters} onChange={setFilter} />

        <div className="rounded-control border border-border bg-muted px-4 py-2.5 text-[13px] text-muted-fg">
          {poolError && !loading ? (
            <span className="text-danger">
              Could not load the frozen tasks: {poolError.message}.{' '}
              <button type="button" className="text-primary hover:underline" onClick={() => setRetries((n) => n + 1)}>
                Try again
              </button>
            </span>
          ) : !current ? (
            'Loading the frozen tasks…'
          ) : (
            <>
              <b className="font-mono text-fg">{matching.length}</b> frozen{' '}
              {matching.length === 1 ? 'task matches' : 'tasks match'}
              <span className="text-subtle"> · </span>
              <b className="font-mono text-fg">{data?.unmined ?? 0}</b> {data?.unmined === 1 ? 'session' : 'sessions'}{' '}
              in the range not mined yet
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Tasks</span>
          {SIZES.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setSize(n)}
              className={cn(
                'flex flex-col items-center rounded-control border px-3 py-1 leading-tight',
                n === size
                  ? 'border-primary bg-tint-success text-primary'
                  : 'border-border bg-surface hover:border-primary',
              )}
            >
              <b className="font-mono text-[13px]">{n}</b>
              <span className="font-mono text-[10.5px] text-muted-fg">±{Math.round(halfWidth(n, DEFAULT_SD))}</span>
            </button>
          ))}
          <Input
            type="number"
            min={1}
            max={1000}
            className="w-[90px] font-mono"
            value={size}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value))
              if (n >= 1 && n <= 1000) setSize(n)
            }}
          />
        </div>

        {/* Another range's numbers while this one's load: dimmed, and nothing can be created from them. */}
        <div className={cn('flex flex-col gap-5 transition-opacity', !current && 'opacity-50')}>
          <TileGrid>
            <Tile label="Tasks" value={size} sub={`${sample.length} reused · ${need} to mine`} />
            <Tile
              label="Gap interval"
              value={`±${Math.round(halfWidth(size, DEFAULT_SD))} Elo`}
              sub="95%, whole dataset"
            />
            <Tile
              label={`Slices with ${SLICE_MIN}+ tasks`}
              value={slices(sample, strata)}
              sub={`of the reused: ${sliceWords(strata)}`}
            />
            {need > 0 ? (
              <Tile
                label="To mine"
                value={`~${Math.ceil(need * OVERSAMPLE)}`}
                sub={
                  data?.unmined === 0
                    ? 'candidates; no session in the range is left to mine'
                    : `candidates, for ${plural(need, 'task')}`
                }
              />
            ) : null}
          </TileGrid>

          <Reused sample={sample} llm={llm} need={need} />
        </div>
      </div>
    </Dialog>
  )
}

/** "type, complexity, repo, type × complexity": the slices `slices` counts. */
function sliceWords(strata: string[]): string {
  const [first, ...others] = strata.map((s) => words(s).short)
  return [...(first ? [first] : []), ...others, 'repo', ...others.map((o) => `${first} × ${o}`)].join(', ')
}

/** The reused sample's make-up: task type by its second signal (complexity), with its repos and sessions. */
function Reused({
  sample,
  llm,
  need,
}: {
  sample: { labels: Record<string, string>; repo: string; sessionId: string }[]
  llm: PoolSignal[]
  need: number
}) {
  if (!sample.length) {
    return (
      <p className="text-[13px] italic text-muted-fg">
        No frozen tasks match{need ? `: all ${plural(need, 'task')} will be mined` : ''}.
      </p>
    )
  }
  const first = llm.find((s) => s.name === 'task_type') ?? llm[0]
  const second = llm.find((s) => s.name === 'complexity' && s !== first) ?? llm.find((s) => s !== first)
  const rows = [...new Set(sample.map((t) => (first ? (t.labels[first.name] ?? '') : '')))].sort(typeOrder)
  const cols = second ? second.values.filter((v) => sample.some((t) => t.labels[second.name] === v)) : []
  const count = (row: string, col?: string) =>
    sample.filter(
      (t) =>
        (first ? (t.labels[first.name] ?? '') === row : true) &&
        (col === undefined || (second && t.labels[second.name] === col)),
    ).length
  const repos = new Set(sample.map((t) => t.repo)).size
  const sessions = new Set(sample.map((t) => t.sessionId)).size
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
        Reused · {plural(repos, 'repo')} · {plural(sessions, 'session')}
      </div>
      <TableCard>
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={th}>{first ? words(first.name).short.replace(/^./, (c) => c.toUpperCase()) : 'Tasks'}</th>
              {cols.map((c) => (
                <th key={c} className={cn(th, 'text-right')}>
                  {c}
                </th>
              ))}
              <th className={cn(th, 'text-right')}>All</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row} className="[&:last-child>td]:border-b-0">
                <td className={td}>
                  <span className="inline-flex items-center gap-2">
                    {first?.name === 'task_type' ? <TypeDot type={row} /> : null}
                    {first ? valueLabel(first.name, row) || '—' : 'all'}
                  </span>
                </td>
                {cols.map((c) => {
                  const n = count(row, c)
                  return (
                    <td key={c} className={cn(td, 'text-right font-mono', n ? '' : 'text-subtle')}>
                      {n || '·'}
                    </td>
                  )
                })}
                <td className={cn(td, 'text-right font-mono')}>{count(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    </div>
  )
}
