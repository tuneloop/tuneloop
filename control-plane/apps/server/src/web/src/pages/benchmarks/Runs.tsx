/**
 * A dataset's runs (enterprise's Runs table on its dataset page;
 * docs/task-replay.md §11): each run's label, status, harness and models, how
 * many of its cells came out ok and how many failed, what it has spent so far,
 * and when it started. A live run can be cancelled; one that ended with cells
 * left, resumed. Its failures open beneath it, each opening its result.
 */
import { useState } from 'react'
import { runs as runsApi, type ReplayRun, type RunStatus } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { HARNESS_NAMES } from './RunDialog'
import { Pill, TableCard, day, money, plural, td, th } from './parts'

const TONE: Record<RunStatus, 'good' | 'mid' | 'bad' | 'none'> = {
  queued: 'none',
  running: 'mid',
  judging: 'mid',
  done: 'good',
  failed: 'bad',
  cancelled: 'none',
}

export const liveRun = (r: ReplayRun) => r.status === 'queued' || r.status === 'running' || r.status === 'judging'
/** Whether resuming would run anything: it isn't live, and not every cell came out ok, or not every pair was judged. */
const resumable = (r: ReplayRun) => !liveRun(r) && (r.done < r.cells || r.unjudged > 0)

export function RunsTable({
  runs,
  onChanged,
  onOpenResult,
}: {
  runs: ReplayRun[]
  onChanged: () => void
  onOpenResult: (cell: string, task: string) => void
}) {
  const [acting, setActing] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  const act = async (run: ReplayRun, action: 'cancel' | 'resume') => {
    setActing(run.id)
    setFailure(null)
    try {
      await runsApi[action](run.id)
      onChanged()
    } catch (e) {
      setFailure((e as Error).message)
    } finally {
      setActing(null)
    }
  }

  if (!runs.length) return <p className="text-[13px] italic text-muted-fg">No runs yet.</p>
  return (
    <div className="flex flex-col gap-2">
      {failure ? <Alert>{failure}</Alert> : null}
      <TableCard>
        <table className="w-full border-collapse text-[13.5px]">
          <thead>
            <tr>
              <th className={th}>Label</th>
              <th className={th}>Status</th>
              <th className={th}>Harness</th>
              <th className={th}>Models</th>
              <th className={cn(th, 'text-right')}>Cells</th>
              <th className={cn(th, 'text-right')}>Failed</th>
              <th className={cn(th, 'text-right')}>Spent</th>
              <th className={th}>Started</th>
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id} className="align-top [&:last-child>td]:border-b-0">
                <td className={cn(td, 'max-w-[220px]')}>
                  <div className="font-medium">{r.label}</div>
                  {r.error ? <div className="mt-0.5 text-[12px] text-danger">{r.error}</div> : null}
                  {r.unjudged && !liveRun(r) ? (
                    <div className="mt-0.5 text-[12px] text-muted-fg">
                      {plural(r.unjudged, 'comparison')} not judged
                    </div>
                  ) : null}
                  {r.failures.length ? (
                    <details className="mt-1 text-[12px]">
                      <summary className="cursor-pointer text-danger">{r.failures.length} failed</summary>
                      <ul className="mt-1 flex flex-col gap-1">
                        {r.failures.map((f) => (
                          <li key={f.cellId} className="text-muted-fg">
                            <button
                              type="button"
                              className="text-left hover:text-primary"
                              onClick={() => onOpenResult(f.cellId, f.taskId)}
                            >
                              <span className="font-mono">{f.model}</span> · {f.title}
                            </button>
                            <div className="text-subtle">{f.reason.slice(0, 200)}</div>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </td>
                <td className={td}>
                  <Pill tone={TONE[r.status]}>{r.status}</Pill>
                </td>
                <td className={cn(td, 'whitespace-nowrap text-[12.5px]')}>{HARNESS_NAMES[r.harness]}</td>
                <td className={cn(td, 'max-w-[260px] text-[12px] text-muted-fg')}>
                  <span className="font-mono">{r.models.join(', ')}</span>
                </td>
                <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>
                  {r.done} / {r.cells}
                </td>
                <td className={cn(td, 'text-right font-mono', r.failed ? 'text-danger' : 'text-subtle')}>
                  {r.failed || ''}
                </td>
                <td className={cn(td, 'text-right font-mono')}>{money(r.spentUsd)}</td>
                <td className={cn(td, 'whitespace-nowrap text-[12.5px] text-muted-fg')}>
                  {day(r.startedAt ?? r.createdAt)}
                </td>
                <td className={cn(td, 'text-right')}>
                  {liveRun(r) ? (
                    <Button size="sm" variant="danger" disabled={acting === r.id} onClick={() => act(r, 'cancel')}>
                      Cancel
                    </Button>
                  ) : resumable(r) ? (
                    <Button size="sm" variant="outline" disabled={acting === r.id} onClick={() => act(r, 'resume')}>
                      Resume
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    </div>
  )
}
