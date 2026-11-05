/**
 * One dataset (enterprise's `replay/datasets.ts` `paintDataset`, in the
 * control plane's look): its header with "Run models" and, once sides are
 * rated, the verdict beneath; then Routing, Quality vs. cost and the
 * Leaderboard (docs/task-replay.md §11); Composition and Tasks over its frozen
 * tasks, the Tasks table a heatmap with a score column per side; its Runs; then
 * Mining, ours alone. The page is read again while mining or a run is live.
 *
 * A complexity filter in the header keeps the chart, the leaderboard,
 * Composition and Tasks to one complexity; a chip in Composition keeps Tasks to
 * one type, or one type and complexity. Routing and Mining are every task's.
 */
import { useEffect, useState } from 'react'
import { ApiError, datasets as datasetsApi, type DatasetDetail, type DatasetReplay, type DatasetTask } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { Alert } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { cn } from '@/lib/utils'
import { Spent, busy, mining, progress } from './DatasetList'
import {
  Leaderboard,
  QualityCost,
  RoutingSection,
  Verdict,
  heat,
  judged,
  view,
  type RouteSettings,
  type View,
} from './Judging'
import { shortNames } from './sides'
import { MiningSection } from './Mining'
import { RunDialog } from './RunDialog'
import { RunsTable, liveRun } from './Runs'
import {
  FilterChips,
  OnThisPage,
  POLL_MS,
  PageHead,
  Pill,
  Reconnecting,
  Section,
  StatusBadge,
  TableCard,
  Tag,
  TypeChip,
  TypeDot,
  complexityOrder,
  day,
  jumpTo,
  plural,
  rangeText,
  td,
  th,
  transient,
  typeName,
  typeOrder,
} from './parts'

/** The Tasks table's filter, from a Composition chip: a type, or a type and a complexity. */
interface Filter {
  type: string
  cx: string
}
const NONE: Filter = { type: '', cx: '' }

export function DatasetPage({
  id,
  at,
  onBack,
  onOpenTask,
  onOpenResult,
}: {
  id: string
  /** A section to open the page at (`bmTasks`, from a task page's breadcrumb). */
  at?: string | null
  onBack: () => void
  onOpenTask: (task: DatasetTask) => void
  /** Open a cell's result: a run's failure. */
  onOpenResult: (cell: string, task: string) => void
}) {
  const [detail, setDetail] = useState<DatasetDetail | null>(null)
  const [missing, setMissing] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const [cx, setCx] = useState('')
  const [filter, setFilter] = useState<Filter>(NONE)
  const [running, setRunning] = useState(false)
  const [route, setRoute] = useState<Partial<RouteSettings>>({})
  // Bumped to read the page again now, after a run is started, cancelled or resumed.
  const [reads, setReads] = useState(0)

  useEffect(() => {
    let live = true
    let timer: number | undefined
    const load = () =>
      datasetsApi
        .get(id)
        .then((d) => {
          if (!live) return
          setDetail(d)
          setFailure(null)
          if (busy(d.dataset) || d.runs.some(liveRun)) timer = window.setTimeout(load, POLL_MS)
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
  }, [id, reads])

  // A different dataset starts from nothing.
  useEffect(() => {
    setDetail(null)
    setMissing(false)
    setFailure(null)
    setCx('')
    setFilter(NONE)
  }, [id])

  // Open at a section once the page is there to scroll in.
  const loaded = detail !== null
  useEffect(() => {
    if (loaded && at) window.setTimeout(() => jumpTo(at), 0)
  }, [loaded, at])

  const trail = [{ label: 'Benchmarks', go: onBack }]
  if (missing || !detail) {
    return (
      <div className="flex flex-col gap-4">
        <PageHead trail={trail} title={missing ? 'No such dataset' : 'Loading…'} />
        {failure ? (
          <Alert>
            {failure.message}
            {transient(failure) ? ' — trying again…' : ''}
          </Alert>
        ) : null}
      </div>
    )
  }

  const { dataset: d, tasks, progress: standing, runs, replay } = detail
  const v = view(replay, cx)
  const rated = v.sides.length > 0
  const names = sideNames(replay)
  const liveRuns = runs.filter(liveRun)
  const levels = [...new Set(tasks.map((t) => t.complexity).filter((c): c is string => Boolean(c)))].sort(
    complexityOrder,
  )
  const inCx = cx ? tasks.filter((t) => t.complexity === cx) : tasks
  const shown = inCx.filter(
    (t) => (!filter.type || t.taskType === filter.type) && (!filter.cx || t.complexity === filter.cx),
  )
  const by = d.createdBy?.name || d.createdBy?.email
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={d.name}
          chips={
            <>
              <StatusBadge status={d.status} />
              <FilterChips filters={d.filters} />
            </>
          }
          actions={
            <Button size="sm" disabled={!tasks.length} onClick={() => setRunning(true)}>
              Run models
            </Button>
          }
          facts={[
            `${d.tasks} of ${d.size} tasks frozen`,
            d.reused ? `${d.reused} reused` : null,
            rangeText(d.since, d.until),
            d.sessions || mining(d.status) ? plural(d.sessions, 'session') : null,
            d.round > 1 ? `round ${d.round}` : null,
            liveRuns.length ? (
              <button type="button" className="text-primary hover:underline" onClick={() => jumpTo('bmRuns')}>
                {plural(liveRuns.length, 'run')} live · {liveRuns.reduce((n, r) => n + r.done, 0)}/
                {liveRuns.reduce((n, r) => n + r.cells, 0)} cells
              </button>
            ) : null,
            rated ? plural(v.sides.length, 'model') : null,
            <>
              <Spent d={d} /> spent
            </>,
            `created ${day(d.createdAt)}${by ? ` by ${by}` : ''}`,
            failure && transient(failure) ? <Reconnecting /> : null,
          ]}
        />
        {mining(d.status) ? <div className="text-[12.5px] text-muted-fg">{progress(d)}</div> : null}
        {rated ? <Verdict rows={replay.routing} settings={route} names={names} /> : null}
        <OnThisPage
          sections={[
            ...(rated
              ? ([
                  ['bmRouting', 'Routing'],
                  ['bmQuality', 'Quality vs. cost'],
                  ['bmLeaderboard', 'Leaderboard'],
                ] as Array<[string, string]>)
              : []),
            ['bmComposition', 'Composition'],
            ['bmTasks', 'Tasks'],
            ['bmRuns', 'Runs'],
            ['bmMining', 'Mining'],
          ]}
          right={
            levels.length > 1 ? (
              <>
                <span className="text-[12.5px] text-muted-fg">Complexity</span>
                <Seg
                  options={[
                    { value: '', label: `all ${tasks.length}` },
                    ...levels.map((c) => ({
                      value: c,
                      label: `${c} ${tasks.filter((t) => t.complexity === c).length}`,
                    })),
                  ]}
                  value={cx}
                  onChange={(c) => {
                    setCx(c)
                    setFilter(NONE)
                  }}
                />
              </>
            ) : null
          }
        />
      </div>
      {failure && !transient(failure) ? <Alert>{failure.message}</Alert> : null}
      {d.error ? <Alert>{d.status === 'failed' ? d.error : `Retrying after: ${d.error}`}</Alert> : null}
      {d.shortReason ? (
        <Alert tone="info">
          Done with {plural(d.tasks, 'task')} of {d.size}: {d.shortReason}.
        </Alert>
      ) : null}

      {rated ? (
        <>
          <Section
            id="bmRouting"
            title="Routing"
            sub={replay.routing.length ? plural(judged(replay.routing, route).routes.length, 'rule') : undefined}
          >
            <RoutingSection rows={replay.routing} settings={route} onSettings={setRoute} names={names} />
          </Section>
          <Section id="bmQuality" title="Quality vs. cost" sub="up and left is better">
            <QualityCost v={v} />
          </Section>
          <Section id="bmLeaderboard" title="Leaderboard" sub="sortable · click a header">
            <Leaderboard v={v} />
          </Section>
        </>
      ) : null}

      <Section
        id="bmComposition"
        title="Composition"
        sub={tasks.length ? 'frozen tasks, by type and complexity' : undefined}
      >
        {inCx.length ? (
          <Composition tasks={inCx} filter={filter} onFilter={setFilter} />
        ) : (
          <p className="text-[13px] italic text-muted-fg">
            {mining(d.status) ? 'No tasks yet: mining is still picking candidates.' : 'No tasks frozen yet.'}
          </p>
        )}
      </Section>

      <Section
        id="bmTasks"
        title="Tasks"
        sub={
          filter.type ? (
            <>
              {shown.length} of {inCx.length} · {[typeName(filter.type), filter.cx].filter(Boolean).join(' · ')} ·{' '}
              <button type="button" className="text-primary hover:underline" onClick={() => setFilter(NONE)}>
                all tasks
              </button>
            </>
          ) : inCx.length ? (
            rated ? (
              'each side’s own score · click one to open it'
            ) : (
              'frozen, oldest first'
            )
          ) : undefined
        }
      >
        {shown.length ? (
          <TaskTable tasks={shown} onOpen={onOpenTask} v={v} scores={replay.scores} onResult={onOpenResult} />
        ) : null}
      </Section>

      <Section id="bmRuns" title="Runs" sub={runs.length ? 'newest first' : undefined}>
        <RunsTable runs={runs} onChanged={() => setReads((n) => n + 1)} onOpenResult={onOpenResult} />
      </Section>

      <MiningSection progress={standing} />
      {running ? (
        <RunDialog
          datasetId={d.id}
          datasetName={d.name}
          tasks={tasks}
          onClose={() => setRunning(false)}
          onStarted={() => {
            setRunning(false)
            setReads((n) => n + 1)
            window.setTimeout(() => jumpTo('bmRuns'), 300)
          }}
        />
      ) : null}
    </div>
  )
}

/** Each type's count, then its complexities': a chip filters the Tasks table, and again clears it. */
function Composition({
  tasks,
  filter,
  onFilter,
}: {
  tasks: DatasetTask[]
  filter: Filter
  onFilter: (f: Filter) => void
}) {
  const types = [...new Set(tasks.map((t) => t.taskType))].sort(typeOrder)
  const levels = [...new Set(tasks.map((t) => t.complexity ?? '').filter(Boolean))].sort(complexityOrder)
  const pick = (type: string, cx: string) => onFilter(filter.type === type && filter.cx === cx ? NONE : { type, cx })
  return (
    <div className="flex flex-col gap-1.5">
      {types.map((type) => {
        const mine = tasks.filter((t) => t.taskType === type)
        return (
          <div key={type} className="flex flex-wrap items-center gap-1.5">
            <Chip
              selected={filter.type === type && !filter.cx}
              onClick={() => pick(type, '')}
              className="inline-flex items-center gap-1.5 font-medium text-fg"
            >
              <TypeDot type={type} />
              {typeName(type)} <span className="font-mono">{mine.length}</span>
            </Chip>
            {levels.map((c) => {
              const n = mine.filter((t) => t.complexity === c).length
              return n ? (
                <Chip key={c} selected={filter.type === type && filter.cx === c} onClick={() => pick(type, c)}>
                  {c} <span className="font-mono">{n}</span>
                </Chip>
              ) : null
            })}
          </div>
        )
      })}
    </div>
  )
}

/** Each side's short name, for the verdict and the rules: the model's own, and its harness where one model runs in two. */
function sideNames(replay: DatasetReplay): Map<string, string> {
  const keys = [...new Set(replay.routing.flatMap((r) => [r.baseline, r.candidate]))]
  return shortNames(keys)
}

/**
 * One row per frozen task; a row opens it. Once sides are rated, a score
 * column per side on the right (enterprise's heatmap): its latest graded cell's
 * own score, the best in the row boxed, and a click opens that result.
 */
function TaskTable({
  tasks,
  onOpen,
  v,
  scores,
  onResult,
}: {
  tasks: DatasetTask[]
  onOpen: (t: DatasetTask) => void
  v: View
  scores: DatasetReplay['scores']
  onResult: (cell: string, task: string) => void
}) {
  const names = shortNames(v.sides)
  // A heatmap keeps to the task and its scores; the rest of a task is on its page.
  const heatmap = v.sides.length > 0
  return (
    <TableCard>
      <table className="w-full border-collapse text-[13.5px]">
        <thead>
          <tr>
            <th className={th}>Task</th>
            <th className={th}>Type</th>
            <th className={th}>Complexity</th>
            {heatmap ? null : (
              <>
                <th className={th}>Repo</th>
                <th className={th}>Span</th>
                <th className={th}>Verdict</th>
                <th className={th}>Frozen</th>
              </>
            )}
            {v.sides.map((s) => (
              <th key={s} className={cn(th, 'text-center')} title={s}>
                <span className="inline-flex items-center gap-1 normal-case tracking-normal">
                  <span className="inline-block h-2 w-2 rounded-full" style={{ background: v.colors.get(s) }} />
                  {names.get(s)}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tasks.map((t) => (
            <tr
              key={t.id}
              className="cursor-pointer hover:bg-muted [&:last-child>td]:border-b-0"
              tabIndex={0}
              onClick={() => onOpen(t)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onOpen(t)
              }}
            >
              <td className={cn(td, 'max-w-[440px]')}>
                <span className="block truncate font-medium" title={t.title}>
                  {t.title}
                </span>
              </td>
              <td className={td}>
                <TypeChip type={t.taskType} />
              </td>
              <td className={td}>
                {t.complexity ? <Tag>{t.complexity}</Tag> : <span className="text-subtle">—</span>}
              </td>
              {heatmap ? null : (
                <>
                  <td className={cn(td, 'whitespace-nowrap text-[12.5px] text-muted-fg')}>{t.repo}</td>
                  <td className={cn(td, 'whitespace-nowrap text-[12.5px] text-muted-fg')}>
                    {t.agentId !== 'main' ? 'a subagent’s run' : t.turns !== null ? plural(t.turns, 'turn') : '—'}
                  </td>
                  <td className={td}>
                    {t.verdict ? <Pill tone={t.verdict === 'pass' ? 'good' : 'mid'}>{t.verdict}</Pill> : null}
                  </td>
                  <td className={cn(td, 'whitespace-nowrap text-[12.5px] text-muted-fg')}>{day(t.frozenAt)}</td>
                </>
              )}
              {v.sides.map((s) => {
                const got = scores[t.id]?.[s]
                const best = Math.max(...v.sides.map((x) => scores[t.id]?.[x]?.score ?? -1))
                return (
                  <td
                    key={s}
                    className={cn(td, 'text-center font-mono text-[12.5px]', got && 'hover:underline')}
                    style={got ? { background: heat(got.score) } : undefined}
                    onClick={(e) => {
                      if (!got) return
                      e.stopPropagation()
                      onResult(got.cellId, t.id)
                    }}
                  >
                    {got ? (
                      <span
                        className={cn('inline-block min-w-[30px] rounded px-1', got.score === best && 'ring-1 ring-fg')}
                      >
                        {Math.round(got.score * 100)}
                      </span>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </TableCard>
  )
}
