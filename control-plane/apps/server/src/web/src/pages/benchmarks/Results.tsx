/**
 * A task's results (enterprise's `replay/taskpage.ts` `results`;
 * docs/task-replay.md §11): every cell that started on it, in any run, newest
 * first: the model and its harness, the score, the verdict, the candidate's
 * cost, the time it took, its run and when. A row opens its result.
 */
import type { CellStatus, TaskResult } from '@/lib/api'
import { cn } from '@/lib/utils'
import { HARNESS_NAMES } from './RunDialog'
import { Pill, ScoreBar, TableCard, day, duration, money, td, th } from './parts'

const STATUS_TONE: Record<CellStatus, 'good' | 'mid' | 'bad' | 'none'> = {
  queued: 'none',
  running: 'mid',
  ok: 'good',
  error: 'bad',
  cancelled: 'none',
}

export function ResultsTable({ results, onOpen }: { results: TaskResult[]; onOpen: (r: TaskResult) => void }) {
  if (!results.length) return <p className="text-[13px] italic text-muted-fg">Not run yet.</p>
  return (
    <TableCard>
      <table className="w-full border-collapse text-[13.5px]">
        <thead>
          <tr>
            <th className={th}>Model</th>
            <th className={th}>Score</th>
            <th className={th}>Verdict</th>
            <th className={cn(th, 'text-right')}>Agent cost</th>
            <th className={cn(th, 'text-right')}>Time</th>
            <th className={th}>Run</th>
            <th className={th}>When</th>
          </tr>
        </thead>
        <tbody>
          {results.map((r) => (
            <tr
              key={r.cellId}
              className="cursor-pointer hover:bg-muted [&:last-child>td]:border-b-0"
              onClick={() => onOpen(r)}
              title={r.reason ?? undefined}
            >
              <td className={td}>
                <div className="font-mono text-[12.5px]">{r.model}</div>
                <div className="text-[12px] text-muted-fg">{HARNESS_NAMES[r.harness]}</div>
              </td>
              <td className={td}>
                {r.status === 'ok' ? (
                  <ScoreBar score={r.score} />
                ) : (
                  <Pill tone={STATUS_TONE[r.status]}>{r.status}</Pill>
                )}
              </td>
              <td className={cn(td, 'text-[12.5px]')}>{r.verdict ?? ''}</td>
              <td className={cn(td, 'text-right font-mono')}>{money(r.costs.agent)}</td>
              <td className={cn(td, 'whitespace-nowrap text-right font-mono text-[12.5px]')}>{duration(r.seconds)}</td>
              <td className={cn(td, 'max-w-[200px] truncate text-[12.5px]')}>{r.runLabel}</td>
              <td className={cn(td, 'whitespace-nowrap text-[12.5px] text-muted-fg')}>
                {day(r.finishedAt ?? r.startedAt)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableCard>
  )
}
