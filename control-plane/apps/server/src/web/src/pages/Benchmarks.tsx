/**
 * Benchmarks: task-mining datasets (docs/session-analytics.md, E7).
 *
 * Creating a dataset queues it. `router mine` picks sessions from its window,
 * labels their turns with the organization's own classifier and segments them
 * into candidate tasks; the mining service then makes tasks of them until the
 * dataset holds as many as it asked for (`done`). The list shows how far it
 * got, and a dataset's page its candidates, by type and complexity. Replay
 * comes later.
 *
 * Owners and admins only, which the server decides: a dataset is mined from
 * everyone's sessions. The URL carries the open dataset (`?dataset=`), and
 * opening one pushes a history entry, so Back returns to the list.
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
  type DatasetCandidate,
  type DatasetListItem,
  type DatasetStatus,
  type GithubConnection,
  type Member,
  type SandboxShown,
} from '@/lib/api'
import { SandboxPanel } from '@/components/SandboxPanel'
import { Button } from '@/components/ui/button'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { navigate, queryParam } from '@/router'
import { cn } from '@/lib/utils'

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
/** How often a dataset still being mined is read again. */
const POLL_MS = 4000
/** Candidates mined per task asked for (crates/cli/src/mine.rs). */
const OVERSAMPLE = 2.5

const th = 'border-b border-border px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg'
const td = 'border-b border-border px-2.5 py-2.5 align-middle'

const mining = (status: DatasetStatus) => status === 'queued' || status === 'running'
/** Anything still being made: mining, or a ready dataset's tasks (snapshots, drafts, verdicts), and with them its model spend. */
const busy = (d: DatasetListItem) => mining(d.status) || d.status === 'ready'

/**
 * A failure worth trying again: the server unreachable or failing, as across a
 * deploy, rather than refusing. A refusal (signed out, not permitted) will say
 * the same thing next time.
 */
const transient = (e: unknown) => !(e instanceof ApiError) || e.status >= 500

/** Shown beside what the page last read while it tries again. */
function Reconnecting() {
  return <span className="text-[12px] italic text-muted-fg">reconnecting…</span>
}

function StatusBadge({ status }: { status: DatasetStatus }) {
  const tone = { queued: 'muted', running: 'warn', ready: 'warn', done: 'primary', failed: 'danger' } as const
  return <Badge tone={tone[status]}>{status}</Badge>
}

function progress(d: DatasetListItem): string {
  const asked = Math.ceil(d.size * OVERSAMPLE)
  const mined = `${d.segmented}/${d.sessions} sessions · ${d.candidates} of ${asked} candidates`
  if (mining(d.status)) return mined
  const tasks = `${d.tasks} of ${d.size} tasks`
  return d.status === 'ready' ? `${mined} · ${d.snapshotted} snapshotted · ${d.drafted} drafted · ${tasks}` : `${mined} · ${tasks}`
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

export function Benchmarks() {
  const [open, setOpen] = useState<string | null>(() => queryParam('dataset'))

  useEffect(() => {
    const onPop = () => setOpen(new URLSearchParams(window.location.search).get('dataset'))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function openDataset(id: string) {
    setOpen(id)
    window.history.pushState({}, '', `/benchmarks?dataset=${encodeURIComponent(id)}`)
  }

  function back() {
    setOpen(null)
    window.history.pushState({}, '', '/benchmarks')
  }

  return open ? <DatasetPage id={open} onBack={back} /> : <DatasetList onOpen={openDataset} />
}

function DatasetList({ onOpen }: { onOpen: (id: string) => void }) {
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
        <table className="w-full border-collapse text-[13.5px]">
          <thead>
            <tr>
              <th className={cn(th, 'text-left')}>Dataset</th>
              <th className={cn(th, 'text-left')}>Status</th>
              <th className={cn(th, 'text-left')}>Mined</th>
              <th className={cn(th, 'text-left')}>Created</th>
              <th className={cn(th, 'text-right')}>Spent</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id} className="cursor-pointer hover:bg-muted" onClick={() => onOpen(d.id)}>
                <td className={td}>
                  {d.name} <span className="text-muted-fg">· {d.size} tasks</span>
                </td>
                <td className={td}>
                  <StatusBadge status={d.status} />
                </td>
                <td className={cn(td, 'text-[12.5px] text-muted-fg')}>{progress(d)}</td>
                <td className={cn(td, 'text-[12.5px]')}>
                  <span className="font-mono text-[12px]">{d.createdAt.slice(0, 10)}</span>
                  <span className="text-muted-fg"> · {d.createdBy?.name || d.createdBy?.email || '—'}</span>
                </td>
                <td
                  className={cn(td, 'text-right font-mono text-[12px]')}
                  title={`$${d.spentUsd.toFixed(2)} labelling · $${d.modelSpentUsd.toFixed(2)} on the mining model`}
                >
                  ${(d.spentUsd + d.modelSpentUsd).toFixed(2)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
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

function DatasetPage({ id, onBack }: { id: string; onBack: () => void }) {
  const [detail, setDetail] = useState<{ dataset: DatasetListItem; candidates: DatasetCandidate[] } | null>(null)
  const [missing, setMissing] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)

  useEffect(() => {
    let live = true
    let timer: number | undefined
    setDetail(null)
    setMissing(false)
    setFailure(null)
    const load = () =>
      datasetsApi
        .get(id)
        .then((d) => {
          if (!live) return
          setDetail(d)
          setFailure(null)
          if (busy(d.dataset)) timer = window.setTimeout(load, POLL_MS)
        })
        .catch((e) => {
          if (!live) return
          if (e instanceof ApiError && e.status === 404) return setMissing(true)
          setFailure(e as Error)
          if (transient(e)) timer = window.setTimeout(load, POLL_MS)
        })
    void load()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [id])

  const head = (
    <button type="button" className="self-start text-[13px] text-muted-fg hover:text-primary" onClick={onBack}>
      ← Datasets
    </button>
  )
  if (missing || !detail) {
    return (
      <div className="flex flex-col gap-4">
        {head}
        {missing ? (
          <div className="text-sm text-muted-fg">No such dataset.</div>
        ) : failure ? (
          <Alert>
            {failure.message}
            {transient(failure) ? ' — trying again…' : ''}
          </Alert>
        ) : (
          <div className="text-sm text-muted-fg">Loading…</div>
        )}
      </div>
    )
  }
  const { dataset: d, candidates } = detail
  return (
    <div className="flex flex-col gap-4">
      {head}
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 className="font-heading text-[19px] font-semibold">{d.name}</h2>
        <StatusBadge status={d.status} />
        <span className="text-[13px] text-muted-fg">
          {d.size} tasks · {progress(d)} · ${d.spentUsd.toFixed(2)} labelling · ${d.modelSpentUsd.toFixed(2)} on the
          mining model
        </span>
        {failure && transient(failure) ? <Reconnecting /> : null}
      </div>
      {failure && !transient(failure) ? <Alert>{failure.message}</Alert> : null}
      {d.error ? <Alert>{d.status === 'failed' ? d.error : `Retrying after: ${d.error}`}</Alert> : null}
      {candidates.length ? (
        <>
          <Breakdown candidates={candidates} />
          <CandidateTable candidates={candidates} />
        </>
      ) : (
        <p className="py-6 text-center text-sm italic text-muted-fg">
          {mining(d.status) ? 'No candidates yet.' : 'No candidates: no sessions matched, or none had a labelled turn.'}
        </p>
      )}
    </div>
  )
}

/** Candidates counted by type, and by complexity when the organization has one. */
function Breakdown({ candidates }: { candidates: DatasetCandidate[] }) {
  const levels = [...new Set(candidates.map((c) => c.labels.complexity).filter((x): x is string => Boolean(x)))]
  const types = [...new Set(candidates.map((c) => c.taskType))].sort()
  const count = (type: string, level?: string) =>
    candidates.filter((c) => c.taskType === type && (level === undefined || c.labels.complexity === level)).length
  return (
    <table className="w-auto border-collapse text-[13px]">
      <thead>
        <tr>
          <th className={cn(th, 'text-left')}>Type</th>
          {levels.map((level) => (
            <th key={level} className={cn(th, 'text-right')}>
              {level}
            </th>
          ))}
          <th className={cn(th, 'text-right')}>All</th>
        </tr>
      </thead>
      <tbody>
        {types.map((type) => (
          <tr key={type}>
            <td className={cn(td, 'py-1.5')}>{type}</td>
            {levels.map((level) => (
              <td key={level} className={cn(td, 'py-1.5 text-right font-mono text-[12px]')}>
                {count(type, level) || '·'}
              </td>
            ))}
            <td className={cn(td, 'py-1.5 text-right font-mono text-[12px]')}>{count(type)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function CandidateTable({ candidates }: { candidates: DatasetCandidate[] }) {
  return (
    <table className="w-full border-collapse text-[13.5px]">
      <thead>
        <tr>
          <th className={cn(th, 'text-left')}>Task</th>
          <th className={cn(th, 'text-left')}>Type</th>
          <th className={cn(th, 'text-left')}>Complexity</th>
          <th className={cn(th, 'text-right')}>Turns</th>
        </tr>
      </thead>
      <tbody>
        {candidates.map((c) => (
          <tr
            key={`${c.sessionId}/${c.agentId}/${c.firstRequestId}`}
            className="cursor-pointer hover:bg-muted"
            title="Open its session"
            onClick={() => navigate(`/sessions?session=${encodeURIComponent(c.sessionId)}`)}
          >
            <td className={td}>
              <span className="block max-w-[520px] truncate" title={c.firstPrompt ?? ''}>
                {c.firstPrompt || <span className="italic text-muted-fg">(no prompt)</span>}
              </span>
              {c.agentId !== 'main' ? <span className="text-[12px] text-muted-fg">subagent run</span> : null}
            </td>
            <td className={td}>{c.taskType}</td>
            <td className={td}>{c.labels.complexity ?? '—'}</td>
            <td className={cn(td, 'text-right font-mono text-[12px]')}>{c.turns}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
