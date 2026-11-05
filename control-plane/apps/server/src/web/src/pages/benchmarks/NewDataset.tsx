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
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import { Tile, TileGrid } from '@/components/ui/tile'
import { DEFAULT_SD, SLICE_MIN, halfWidth, labelsMatch, slices, spread } from '@/lib/spread'
import { cn } from '@/lib/utils'
import { OVERSAMPLE, TableCard, TypeDot, plural, td, th, typeName, typeOrder } from './parts'

const SIZES = [30, 60, 120, 240]
const DAY = 86_400_000

type Preset = '7' | '30' | '90' | 'all' | 'custom'
const PRESETS: ReadonlyArray<{ value: Preset; label: string }> = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'All' },
  { value: 'custom', label: 'Custom' },
]

/** A `yyyy-mm-dd` date's local midnight, `days` later, as an instant. */
function midnight(date: string, days = 0): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y!, m! - 1, d! + days).toISOString()
}

/** How a signal reads in the dialog: the task type by its short names, any other as it is. */
const SIGNAL_WORDS: Record<string, { all: string; noun: string; short: string }> = {
  task_type: { all: 'All task types', noun: 'types', short: 'type' },
  complexity: { all: 'All complexities', noun: 'levels', short: 'complexity' },
}
const words = (name: string) => {
  const plain = name.replace(/_/g, ' ')
  return SIGNAL_WORDS[name] ?? { all: `Any ${plain}`, noun: 'values', short: plain }
}
const valueLabel = (signal: string, value: string) => (signal === 'task_type' ? typeName(value) : value)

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
  const [preset, setPreset] = useState<Preset>('30')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  // Presets count back from when the dialog opened, so the range holds still while it is open.
  const [opened] = useState(() => Date.now())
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

  const range = useMemo((): { since?: string; until?: string } => {
    if (preset === 'all') return {}
    if (preset === 'custom') {
      return { ...(from ? { since: midnight(from) } : {}), ...(to ? { until: midnight(to, 1) } : {}) }
    }
    return { since: new Date(opened - Number(preset) * DAY).toISOString() }
  }, [preset, from, to, opened])
  const badRange = Boolean(range.since && range.until && range.until <= range.since)

  const rangeKey = JSON.stringify(range)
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

        <Field label="Sessions started">
          <div className="flex flex-wrap items-center gap-3">
            <Seg options={PRESETS} value={preset} onChange={setPreset} />
            {preset === 'custom' ? (
              <div className="flex items-center gap-2 text-[13px] text-muted-fg">
                <Input type="date" className="w-[150px]" value={from} onChange={(e) => setFrom(e.target.value)} />
                to
                <Input type="date" className="w-[150px]" value={to} onChange={(e) => setTo(e.target.value)} />
                {!to ? <span className="text-[12px]">(open: sessions to come count too)</span> : null}
              </div>
            ) : null}
          </div>
        </Field>

        {signals.length ? (
          <div className="flex flex-wrap items-end gap-3">
            {llm.map((s) => (
              <div key={s.name} className="w-[210px]">
                <MultiSelect
                  all={words(s.name).all}
                  noun={words(s.name).noun}
                  options={s.values.map((v) => ({ value: v, label: valueLabel(s.name, v) }))}
                  value={filters[s.name] ?? []}
                  onChange={(v) => setFilter(s.name, v)}
                />
              </div>
            ))}
            {signals
              .filter((s) => s.method === 'header')
              .map((s) => (
                <div key={s.name} className="min-w-[260px] flex-1">
                  <TypedValues signal={s} values={filters[s.name] ?? []} onChange={(v) => setFilter(s.name, v)} />
                </div>
              ))}
          </div>
        ) : null}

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

/**
 * A header signal's values, typed in full: Enter adds one, Backspace on an
 * empty field takes the last back. None is any value.
 */
function TypedValues({
  signal,
  values,
  onChange,
}: {
  signal: PoolSignal
  values: string[]
  onChange: (values: string[]) => void
}) {
  const [draft, setDraft] = useState('')
  const add = () => {
    const v = draft.trim()
    if (v && !values.includes(v)) onChange([...values, v])
    setDraft('')
  }
  const plain = signal.name.replace(/_/g, ' ')
  return (
    <div
      className={cn(
        'flex min-h-9 flex-wrap items-center gap-1.5 rounded-control border bg-surface px-2 py-1',
        values.length ? 'border-primary' : 'border-border',
      )}
    >
      {values.map((v) => (
        <span
          key={v}
          className="inline-flex items-center gap-1 rounded-full border border-primary bg-tint-success px-2 py-px text-[12px] text-primary"
        >
          {v}
          <button
            type="button"
            aria-label={`Remove ${v}`}
            className="hover:text-fg"
            onClick={() => onChange(values.filter((x) => x !== v))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        aria-label={plain}
        value={draft}
        maxLength={200}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            add()
          } else if (e.key === 'Backspace' && !draft && values.length) {
            onChange(values.slice(0, -1))
          }
        }}
        onBlur={add}
        placeholder={values.length ? `another ${plain}` : `Any ${plain}: type one in full, then Enter`}
        className="h-7 min-w-[160px] flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-subtle"
      />
    </div>
  )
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
