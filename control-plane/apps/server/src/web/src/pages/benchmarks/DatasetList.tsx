/**
 * The Benchmarks tab's first page: the sandbox setup, and the datasets, each
 * with how far mining got and the tasks it holds (enterprise's datasets list,
 * `replay/datasets.ts` `paintList`; routing and models come with replay).
 *
 * A dataset needs the organization's GitHub App installed and its sandboxes
 * set up (E5 "Setup"), as the server also insists. Until a sandbox setup is
 * chosen the list leads with the panel for it; after, it is a line above the
 * list, to edit. GitHub is connected in Settings.
 */
import { useEffect, useState } from 'react'
import {
  ApiError,
  datasets as datasetsApi,
  github as githubApi,
  members as membersApi,
  sandbox as sandboxApi,
  type DatasetListItem,
  type DatasetStatus,
  type GithubConnection,
  type Member,
  type SandboxShown,
} from '@/lib/api'
import { SandboxPanel } from '@/components/SandboxPanel'
import { Button } from '@/components/ui/button'
import { Input, Select } from '@/components/ui/input'
import { Alert, Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { navigate } from '@/router'
import { sliceLabel } from '@/lib/replay-rules'
import { cn } from '@/lib/utils'
import { shortNames } from './sides'
import {
  POLL_MS,
  Reconnecting,
  StatusBadge,
  TableCard,
  day,
  money,
  plural,
  td,
  th,
  transient,
  typeColor,
  typeName,
  typeOrder,
} from './parts'

const SIZES = [
  { value: 30, label: '30' },
  { value: 60, label: '60' },
  { value: 120, label: '120' },
  { value: 240, label: '240' },
] as const
type Win = '7' | '30' | '90' | 'all'
const WINDOWS: ReadonlyArray<{ value: Win; label: string }> = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'All' },
]
/** Candidates mined per task asked for (mining/src/tuneloop_mining/mine.py). */
export const OVERSAMPLE = 2.5

export const mining = (status: DatasetStatus) => status === 'queued' || status === 'running'
/** Anything still being made: mining, or a ready dataset's tasks (snapshots, drafts, verdicts), and with them its model spend. */
export const busy = (d: DatasetListItem) => mining(d.status) || d.status === 'ready'

/** How far mining got: sessions and candidates, then what was made of them. */
export function progress(d: DatasetListItem): string {
  const asked = Math.ceil(d.size * OVERSAMPLE)
  const mined = `${d.segmented}/${d.sessions} sessions · ${d.candidates} of ${asked} candidates`
  if (mining(d.status)) return mined
  return d.status === 'ready' ? `${mined} · ${d.snapshotted} snapshotted · ${d.drafted} drafted` : mined
}

/** The total spent, mining and replays, with its parts on hover. */
export function Spent({ d }: { d: DatasetListItem }) {
  return (
    <span
      title={`${money(d.spentUsd)} labelling · ${money(d.modelSpentUsd)} on the mining model · ${money(d.replay.spentUsd)} on replays`}
    >
      {money(d.spentUsd + d.modelSpentUsd + d.replay.spentUsd)}
    </span>
  )
}

/** The routing headline at the default settings (enterprise's Routing column): a rule, the closest call, or none. */
function Headline({ d }: { d: DatasetListItem }) {
  const h = d.replay.headline
  if (!h) return <span className="text-subtle">—</span>
  const names = shortNames([h.baseline, ...(h.kind === 'none' ? [] : [h.candidate])])
  if (h.kind === 'route') {
    return (
      <span title={`${sliceLabel(h.slice)} → ${h.candidate}, from ${h.baseline}`}>
        {sliceLabel(h.slice)} → <span className="font-medium">{names.get(h.candidate)}</span>{' '}
        <span className="font-mono text-primary">−{Math.round((h.savings ?? 0) * 100)}%</span>
        {h.rules > 1 ? <span className="text-muted-fg"> · {h.rules - 1} more</span> : null}
      </span>
    )
  }
  if (h.kind === 'close') return <span className="text-muted-fg">no rule · {plural(h.closeCalls, 'close call')}</span>
  return <span className="text-muted-fg">no rule</span>
}

/** A thin bar of the frozen tasks' types (enterprise's `mixBar`). */
function MixBar({ byType }: { byType: Record<string, number> }) {
  const types = Object.keys(byType).sort(typeOrder)
  const total = types.reduce((a, t) => a + byType[t]!, 0)
  if (!total) return null
  return (
    <div className="mt-1 flex h-[5px] w-[120px] overflow-hidden rounded-full bg-muted">
      {types.map((t) => (
        <span
          key={t}
          title={`${typeName(t)}: ${byType[t]} tasks`}
          style={{ width: `${(byType[t]! / total) * 100}%`, background: typeColor(t) }}
        />
      ))}
    </div>
  )
}

/**
 * What still stands between the organization and a dataset, as the server
 * judges it: GitHub counts once the App is installed. Null while either is
 * still loading.
 */
function stillNeeded(github: GithubConnection | null | undefined, sandbox: SandboxShown | undefined) {
  if (github === undefined || sandbox === undefined) return null
  return { github: !github?.installed, githubRegistered: Boolean(github), sandbox: !sandbox.setup }
}

/** Why a dataset cannot be created yet, with the way to each fix. */
function NotReady({ need }: { need: NonNullable<ReturnType<typeof stillNeeded>> }) {
  const settings = (
    <button type="button" className="text-primary hover:underline" onClick={() => navigate('/settings')}>
      {need.githubRegistered ? 'install your GitHub App' : 'connect GitHub'}
    </button>
  )
  return (
    <span className="text-right text-[12.5px] text-muted-fg">
      To create a dataset, {need.github ? <>{settings} in Settings</> : null}
      {need.github && need.sandbox ? ' and ' : null}
      {need.sandbox ? 'choose how sandboxes run below' : null}.
    </span>
  )
}

export function DatasetList({ onOpen }: { onOpen: (id: string) => void }) {
  const [rows, setRows] = useState<DatasetListItem[] | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [creating, setCreating] = useState(false)
  /** Undefined while loading; GitHub's null is no App connected. */
  const [github, setGithub] = useState<GithubConnection | null | undefined>(undefined)
  const [sandbox, setSandbox] = useState<SandboxShown | undefined>(undefined)
  const [setupError, setSetupError] = useState<Error | null>(null)

  useEffect(() => {
    githubApi
      .get()
      .then((res) => setGithub(res.github))
      .catch((e) => setSetupError(e as Error))
    sandboxApi
      .get()
      .then(setSandbox)
      .catch((e) => setSetupError(e as Error))
  }, [])

  const need = stillNeeded(github, sandbox)
  const ready = need !== null && !need.github && !need.sandbox

  useEffect(() => {
    let live = true
    let timer: number | undefined
    const load = () =>
      datasetsApi
        .list()
        .then((res) => {
          if (!live) return
          setRows(res.datasets)
          setError(null)
          if (res.datasets.some(busy)) timer = window.setTimeout(load, POLL_MS)
        })
        .catch((e) => {
          if (!live) return
          setError(e as Error)
          if (transient(e)) timer = window.setTimeout(load, POLL_MS)
        })
    void load()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [])

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-y-2">
        <h2 className="font-heading text-[19px] font-semibold">Benchmarks</h2>
        {rows && error && transient(error) ? (
          <span className="ml-3">
            <Reconnecting />
          </span>
        ) : null}
        {!(creating && ready) ? (
          <div className="ml-auto flex items-center gap-3">
            {need && !ready ? <NotReady need={need} /> : null}
            <Button size="sm" onClick={() => setCreating(true)} disabled={!ready}>
              New dataset
            </Button>
          </div>
        ) : null}
      </div>
      {setupError ? <Alert>{setupError.message}</Alert> : null}
      {sandbox ? <SandboxPanel shown={sandbox} onChange={setSandbox} /> : null}
      {creating && ready ? <NewDataset onCancel={() => setCreating(false)} onCreated={onOpen} /> : null}
      {error && !(rows && transient(error)) ? (
        <Alert>
          {error.message}
          {transient(error) ? ' — trying again…' : ''}
        </Alert>
      ) : null}
      {!rows ? (
        error ? null : <div className="text-sm text-muted-fg">Loading…</div>
      ) : !rows.length ? (
        <p className="py-6 text-center text-sm italic text-muted-fg">No datasets yet.</p>
      ) : (
        <TableCard>
          <table className="w-full border-collapse text-[13.5px]">
            <thead>
              <tr>
                <th className={th}>Dataset</th>
                <th className={th}>Status</th>
                <th className={th}>Tasks</th>
                <th className={th}>Routing</th>
                <th className={th}>Models</th>
                <th className={cn(th, 'text-right')}>Spent</th>
                <th className={th}>Created</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr
                  key={d.id}
                  className="cursor-pointer hover:bg-muted [&:last-child>td]:border-b-0"
                  tabIndex={0}
                  onClick={() => onOpen(d.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') onOpen(d.id)
                  }}
                >
                  <td className={cn(td, 'font-medium')}>
                    {d.name} <span className="text-muted-fg">→</span>
                  </td>
                  <td className={td}>
                    <StatusBadge status={d.status} />
                    <div className="mt-0.5 text-[12px] text-muted-fg">{progress(d)}</div>
                  </td>
                  <td className={td}>
                    <span className="font-mono text-[12.5px]">{d.tasks}</span>
                    <span className="text-[12.5px] text-muted-fg"> of {d.size} tasks</span>
                    <MixBar byType={d.byType} />
                  </td>
                  <td className={cn(td, 'text-[12.5px]')}>
                    <Headline d={d} />
                  </td>
                  <td className={cn(td, 'max-w-[240px] text-[12.5px]')}>
                    {d.replay.sides.length ? (
                      <span className="block truncate font-mono text-[12px] text-muted-fg" title={d.replay.sides.join('\n')}>
                        {[...shortNames(d.replay.sides).values()].join(', ')}
                      </span>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </td>
                  <td className={cn(td, 'text-right font-mono text-[12.5px]')}>
                    <Spent d={d} />
                  </td>
                  <td className={cn(td, 'whitespace-nowrap text-[12.5px]')}>
                    {day(d.createdAt)}
                    <div className="text-[12px] text-muted-fg">{d.createdBy?.name || d.createdBy?.email || '—'}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      )}
    </div>
  )
}

function NewDataset({ onCancel, onCreated }: { onCancel: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState('')
  const [size, setSize] = useState<number>(60)
  const [win, setWin] = useState<Win>('30')
  const [owner, setOwner] = useState('')
  const [people, setPeople] = useState<Member[]>([])
  const [error, setError] = useState<ApiError | Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    membersApi
      .list()
      .then((res) => setPeople(res.members.filter((m) => m.status === 'active')))
      .catch(() => setPeople([]))
  }, [])

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      const { dataset } = await datasetsApi.create({
        name: name.trim(),
        size,
        ...(win === 'all' ? {} : { days: Number(win) }),
        ...(owner ? { owners: [owner] } : {}),
      })
      onCreated(dataset.id)
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)
  return (
    <div className="flex flex-col gap-4 rounded-control border border-border bg-surface p-4">
      <Field label="Name" error={fieldError('name')}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. October, everyone" />
      </Field>
      <div className="flex flex-wrap gap-6">
        <Field label="Tasks" hint={`Mines about ${Math.ceil(size * OVERSAMPLE)} candidates to draft them from.`}>
          <Seg options={SIZES} value={size} onChange={setSize} />
        </Field>
        <Field label="Sessions from">
          <Seg options={WINDOWS} value={win} onChange={setWin} />
        </Field>
        <Field label="Whose">
          <Select className="w-[220px]" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Everyone</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || p.email}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}
      <div className="flex gap-2">
        <Button size="sm" onClick={() => void submit()} disabled={busy || !name.trim()}>
          Create and mine
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
