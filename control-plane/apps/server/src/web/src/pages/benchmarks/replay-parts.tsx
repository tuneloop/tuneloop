/**
 * What the replay pages share: a run's replay as one timeline (each message
 * the user sent, what the candidate did, where the environment answered a
 * call, the simulated user's decision after each run), its changes, and its
 * agent runs and settings. A task replay's cell (`ResultPage`) and a study's
 * session run (`studies/RunPage`) are both a cell (`replay/cell.py`), kept
 * the same way and read through their own routes.
 */
import { useEffect, useRef, useState } from 'react'
import type { Harness, SubagentInfo, TaskBlob, TranscriptTurn } from '@/lib/api'
import { transcriptBlocks, wireBlocks, type TurnMarks } from '@/sessions/drawer'
import { decisionHtml, envBadges, replayTimeline, type EnvEntry, type SimDecision } from '@/sessions/replay-timeline'
import '@/sessions/sessions.css'
import { cn } from '@/lib/utils'
import { DiffView } from './DiffView'
import { HARNESS_NAMES } from './RunDialog'
import { TableCard, duration, plural, td, th } from './parts'

type Any = Record<string, unknown>
const obj = (x: unknown): Any => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Any) : {})
const arr = (x: unknown): Any[] => (Array.isArray(x) ? (x.filter((v) => v && typeof v === 'object') as Any[]) : [])
const str = (x: unknown) => (typeof x === 'string' ? x : '')
const words = (s: string) => s.replace(/_/g, ' ')

/** A run as these sections read it. Keep it stable across renders (`useMemo`): a new one reads its blobs again. */
export interface ReplayRun {
  /** What the run kept: runs, simulator, environment, settings, history. */
  detail: Any
  /** The names of its blobs. */
  blobs: string[]
  harness: Harness | string
  /** The model id its calls named. */
  model: string
  blob: (name: string) => Promise<TaskBlob>
  transcript: () => Promise<{ turns: TranscriptTurn[]; subagents: SubagentInfo[] }>
}

const count = (xs: Any[], key: string, v: string) => xs.filter((x) => x[key] === v).length

export function replaySub(d: Any): string {
  const sim = arr(d.simulator)
  const sent = count(sim, 'action', 'send') + count(sim, 'action', 'rewrite') + count(sim, 'action', 'answer')
  return [plural(arr(d.runs).length, 'agent run'), sent ? plural(sent, 'message') + ' sent' : '', ...replayTail(d)]
    .filter(Boolean)
    .join(' · ')
}

/** What the replay's simulated user skipped and its environment did with the calls it was asked: after its counts. */
export function replayTail(d: Any): string[] {
  const sim = arr(d.simulator)
  const env = arr(d.environment)
  return [
    count(sim, 'action', 'skip') ? `${count(sim, 'action', 'skip')} skipped` : '',
    count(env, 'decision', 'respond') ? `${plural(count(env, 'decision', 'respond'), 'call')} played back` : '',
    count(env, 'decision', 'related') ? `${count(env, 'decision', 'related')} related` : '',
    count(env, 'decision', 'no_access') ? `${count(env, 'decision', 'no_access')} refused` : '',
  ].filter(Boolean)
}

/** A blob of the run's, read when asked for. */
function useRunBlob(run: ReplayRun, name: string, wanted = true) {
  const [state, setState] = useState<TaskBlob | { error: string } | null>(null)
  const has = run.blobs.includes(name)
  useEffect(() => {
    if (!has || !wanted || state) return
    let live = true
    run
      .blob(name)
      .then((b) => live && setState(b))
      .catch((e) => live && setState({ error: (e as Error).message }))
    return () => {
      live = false
    }
  }, [run, name, has, wanted, state])
  return has ? state : { error: 'not kept' }
}

export function Replay({ run }: { run: ReplayRun }) {
  const box = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const history = useRunBlob(run, 'history', showHistory)

  useEffect(() => {
    let live = true
    if (!run.blobs.includes('transcript')) {
      setError("The candidate's session was not kept.")
      return
    }
    run
      .transcript()
      .then((tx) => {
        if (!live || !box.current) return
        const d = run.detail
        const sent = arr(d.runs).map((r) => str(r.message))
        const t = replayTimeline(tx.turns, sent, arr(d.simulator) as unknown as SimDecision[])
        const blocks = transcriptBlocks(tx.subagents, envBadges(arr(d.environment) as unknown as EnvEntry[]))
        const marks: TurnMarks = {
          before: (gi) => t.before(gi).map(decisionHtml).join(''),
          tag: t.tag,
        }
        box.current.innerHTML = t.items.length
          ? blocks.scope(t.items, false, null, marks).blocksHtml + t.tail.map(decisionHtml).join('')
          : '<div class="empty">The session has no transcript.</div>'
        wireBlocks(box.current)
      })
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [run])

  return (
    <div className="flex flex-col gap-2">
      {run.blobs.includes('history') ? (
        <div className="flex flex-col gap-1.5">
          <button
            type="button"
            className="self-start text-[12.5px] text-muted-fg hover:text-primary"
            onClick={() => setShowHistory((s) => !s)}
          >
            {showHistory ? '▾ Hide' : '▸ Show'} the conversation before the task, as the candidate got it
          </button>
          {showHistory ? (
            !history ? (
              <span className="text-[12.5px] italic text-muted-fg">Loading the history…</span>
            ) : 'error' in history ? (
              <span className="text-[12.5px] italic text-muted-fg">The history could not be read: {history.error}</span>
            ) : (
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-panel border border-border bg-surface px-3 py-2 font-mono text-[12px]">
                {history.text}
              </pre>
            )
          ) : null}
        </div>
      ) : null}
      <div className="tl-sx">
        {error ? (
          <p className="text-[13px] italic text-muted-fg">{error}</p>
        ) : (
          <div ref={box} className="tx-task-box">
            <div className="empty">Loading the replay…</div>
          </div>
        )}
      </div>
    </div>
  )
}

/** One place the candidate changed, as the verifier phase labels it (`changes.py pick`). */
export interface PlacePatch {
  /** Its repo, `owner/name` (a study's run has every repo its session used); absent on an older run. */
  repo?: string | null
  /** The worktree; null for a branch no worktree has. */
  checkout: string | null
  branch: string | null
  /**
   * `start`: diffed from where it stood when the run started; `made`: from the commit it was made at;
   * `upstream`: from a commit from origin it took in later (a merge, a pull or a rebase).
   */
  from: 'start' | 'made' | 'upstream'
  base: string | null
  files: string[]
  /** Its patch, `verifier/patches/<file>` among the run's blobs. */
  file: string
}

/** The places a run's candidate changed, each labelled: none on a run from before they were kept. */
export function placesOf(d: Any): PlacePatch[] {
  return arr(obj(d.verifier).patches).filter((p) => typeof p.file === 'string') as unknown as PlacePatch[]
}

/**
 * The candidate's changes: a patch per worktree or branch it changed, each
 * with where it is and what it was diffed from. A run from before those were
 * kept shows the one patch it kept, of the place with the most files.
 */
export function Changes({ run }: { run: ReplayRun }) {
  const places = placesOf(run.detail)
  if (!places.length) return <OnePatch run={run} name="verifier/agent.patch" />
  return (
    <div className="flex flex-col gap-4">
      {places.map((p) => (
        <div key={p.file} className="flex flex-col gap-1.5">
          <PlaceHead place={p} byRepo={new Set(places.map((q) => q.repo).filter(Boolean)).size > 1} />
          <OnePatch run={run} name={`verifier/patches/${p.file}`} />
        </div>
      ))}
    </div>
  )
}

function PlaceHead({ place: p, byRepo }: { place: PlacePatch; byRepo: boolean }) {
  const base = p.base ? p.base.slice(0, 9) : 'an unknown commit'
  const what = p.branch ? 'a branch' : 'a worktree'
  const from =
    p.from === 'made'
      ? `${what} made at ${base}`
      : p.from === 'upstream'
        ? `from ${base}, the newest commit from origin it took in`
        : `from where it stood when the run started, at ${base}`
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[13px]">
      {byRepo && p.repo ? <span className="font-mono text-[12px] text-muted-fg">{p.repo}</span> : null}
      <span className="font-mono text-[12.5px] font-medium">{p.checkout ?? `branch ${p.branch ?? '?'}`}</span>
      <span className="text-muted-fg">
        {p.checkout !== null ? (
          p.branch ? (
            <>
              on <span className="font-mono text-[12px]">{p.branch}</span> ·{' '}
            </>
          ) : (
            'detached · '
          )
        ) : (
          'no worktree · '
        )}
        {from} · {plural(p.files.length, 'file')}
      </span>
    </div>
  )
}

function OnePatch({ run, name }: { run: ReplayRun; name: string }) {
  const patch = useRunBlob(run, name)
  if (!patch) return <p className="text-[13px] italic text-muted-fg">Loading the changes…</p>
  if ('error' in patch) {
    return (
      <p className="text-[13px] italic text-muted-fg">
        {patch.error === 'not kept' ? 'No changes.' : `The changes could not be read: ${patch.error}`}
      </p>
    )
  }
  if (!patch.text.trim()) return <p className="text-[13px] italic text-muted-fg">No changes.</p>
  return (
    <div className="flex flex-col gap-1.5">
      <DiffView patch={patch.text} />
      {patch.truncated ? (
        <p className="text-[12.5px] italic text-muted-fg">The patch is cut at a million characters.</p>
      ) : null}
    </div>
  )
}

export function Settings({ run }: { run: ReplayRun }) {
  const runs = arr(run.detail.runs)
  return (
    <div className="flex flex-col gap-3">
      {runs.length ? (
        <TableCard>
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={th}>Run</th>
                <th className={cn(th, 'text-right')}>Time</th>
                <th className={cn(th, 'text-right')}>API calls</th>
                <th className={th}>Result</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run, i) => (
                <tr key={i} className="align-top [&:last-child>td]:border-b-0">
                  <td className={cn(td, 'font-mono')}>{i + 1}</td>
                  <td className={cn(td, 'text-right font-mono')}>{duration(Number(run.seconds))}</td>
                  <td className={cn(td, 'text-right font-mono')}>
                    {typeof run.api_calls === 'number' ? run.api_calls : '—'}
                  </td>
                  <td className={cn(td, 'max-w-[520px] text-[12.5px]', run.ok === false && 'text-danger')}>
                    {run.ok === false ? str(run.error) || 'error' : str(run.reply).slice(0, 300)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      ) : (
        <p className="text-[13px] italic text-muted-fg">No agent run.</p>
      )}
      <SettingsFacts run={run} />
    </div>
  )
}

/** A run's settings, as a line of facts: its harness, model id, window, effort, history, tests and support models. */
export function SettingsFacts({ run }: { run: ReplayRun }) {
  const d = run.detail
  const s = obj(d.settings)
  const hist = obj(d.history)
  const cut = Number(hist.results_cut ?? 0) + Number(hist.items_left_out ?? 0) + Number(hist.inputs_cut ?? 0)
  const facts: Array<[string, string]> = [
    ['Harness', HARNESS_NAMES[run.harness as Harness] ?? run.harness],
    ['Model id', str(s.model_id) || run.model],
    ['Window', s.window ? `${Number(s.window).toLocaleString('en-US')} tokens` : '—'],
    ['Effort', str(s.effort) || 'default'],
    ['History', !Object.keys(hist).length ? 'none' : cut ? 'text, cut to fit' : 'text, whole'],
    ['Test baseline', s.baseline ? 'yes' : 'no'],
    // a test command per project (`workdir` empty for the root); a cell from before had one, `test_cmd`
    ...(str(s.test_cmd) ? ([['Tests', str(s.test_cmd)]] as Array<[string, string]>) : []),
    ...arr(s.tests).map(
      (t) => ['Tests', str(t.workdir) ? `${str(t.workdir)}: ${str(t.command)}` : str(t.command)] as [string, string],
    ),
    ...Object.entries(obj(s.support_models)).map(([k, v]) => [words(k), String(v)] as [string, string]),
  ]
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px]">
      {facts.map(([k, v]) => (
        <span key={k}>
          <span className="text-muted-fg">{k}</span> <span className="font-mono text-[12px]">{v}</span>
        </span>
      ))}
    </div>
  )
}
