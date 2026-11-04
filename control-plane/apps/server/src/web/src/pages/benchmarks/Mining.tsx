/**
 * A dataset page's Mining section (ours alone): each of its tasks' path
 * through the pipeline, from the server's `tr_task_progress` (migration 039).
 * How many stand at each stage, then the ones that stopped or failed, grouped
 * by why; a group opens to its tasks, each linking to its session. It is the
 * only place a drop shows without SQL.
 */
import { useState } from 'react'
import type { TaskProgress, TaskStage, TaskStatus } from '@/lib/api'
import { stages, stopped, type StopGroup } from '@/lib/mining'
import { cn } from '@/lib/utils'
import { Pill, PartHead, Section, TableCard, plural, sessionHref, typeName } from './parts'

const STAGE_NAMES: Record<TaskStage, string> = {
  snapshot: 'Snapshot',
  draft: 'Draft',
  verify: 'Verify',
  fix: 'Fix',
  freeze: 'Freeze',
  frozen: 'Frozen',
}

const STATUS_NAMES: Record<TaskStatus, string> = {
  waiting: 'waiting',
  running: 'running',
  retrying: 'failed, retrying',
  gave_up: 'gave up',
  dropped: 'dropped',
  out_of_rounds: 'out of fix rounds',
  unchanged: 'fix changed nothing',
  frozen: 'frozen',
}

const TONES: Record<TaskStatus, 'good' | 'mid' | 'bad' | 'none'> = {
  waiting: 'none',
  running: 'none',
  retrying: 'mid',
  gave_up: 'bad',
  dropped: 'bad',
  out_of_rounds: 'mid',
  unchanged: 'mid',
  frozen: 'good',
}

export function StatusPill({ status }: { status: TaskStatus }) {
  return <Pill tone={TONES[status]}>{STATUS_NAMES[status]}</Pill>
}

export function MiningSection({ progress }: { progress: TaskProgress[] }) {
  const counted = stages(progress)
  const groups = stopped(progress)
  const frozen = progress.filter((t) => t.status === 'frozen').length
  const ended = progress.filter((t) => t.ended && t.status !== 'frozen').length
  const going = progress.length - frozen - ended
  return (
    <Section
      id="bmMining"
      title="Mining"
      sub={
        progress.length
          ? `${plural(progress.length, 'task')}: ${frozen} frozen · ${ended} stopped · ${going} on the way`
          : undefined
      }
    >
      {!progress.length ? (
        <p className="text-[13px] italic text-muted-fg">No candidates yet.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
            {counted.map((s) => (
              <div
                key={s.stage}
                className={cn(
                  'rounded-panel border border-border bg-surface px-3.5 py-3 shadow-card',
                  !s.total && 'opacity-60',
                )}
              >
                <div className="text-[11.5px] uppercase tracking-[0.06em] text-muted-fg">{STAGE_NAMES[s.stage]}</div>
                <div className="mt-1 font-mono text-[22px] leading-tight">{s.total}</div>
                <div className="mt-1 flex flex-col gap-0.5 text-[12px] text-muted-fg">
                  {s.statuses.map(([status, n]) => (
                    <span key={status}>
                      {n} {STATUS_NAMES[status]}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
          {groups.length ? (
            <div className="flex flex-col gap-1.5">
              <PartHead>Why tasks stopped</PartHead>
              <TableCard>
                {groups.map((g, i) => (
                  <Group key={`${g.stage}/${g.status}/${g.label}`} group={g} last={i === groups.length - 1} />
                ))}
              </TableCard>
            </div>
          ) : null}
        </>
      )}
    </Section>
  )
}

function Group({ group, last }: { group: StopGroup; last: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={cn(!last && 'border-b border-border')}>
      <button
        type="button"
        className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-[13px] hover:bg-muted"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="w-3 shrink-0 text-[10px] text-muted-fg">{open ? '▼' : '▶'}</span>
        <span className="w-[64px] shrink-0 text-[12px] text-muted-fg">{STAGE_NAMES[group.stage]}</span>
        <span className="shrink-0">
          <StatusPill status={group.status} />
        </span>
        <span className="min-w-0 flex-1 truncate" title={group.label}>
          {group.label}
        </span>
        <span className="shrink-0 font-mono text-[12.5px]">{group.tasks.length}</span>
      </button>
      {open ? (
        <ul className="flex flex-col border-t border-border bg-bg/60 px-3 py-1.5 pl-[104px]">
          {group.tasks.map((t) => (
            <li key={t.taskKey} className="flex flex-col gap-0.5 py-1.5 text-[12.5px]">
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate" title={t.firstPrompt ?? ''}>
                  {t.firstPrompt ? (
                    t.firstPrompt
                  ) : (
                    <span className="italic text-muted-fg">
                      {t.origin === 'fix'
                        ? 'a span a fix made'
                        : t.agentId !== 'main'
                          ? 'a subagent’s run'
                          : '(no prompt)'}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-muted-fg">
                  {typeName(t.taskType)} · {t.agentId === 'main' ? plural(t.turns, 'turn') : 'subagent'}
                </span>
                <a
                  className="shrink-0 text-primary hover:underline"
                  href={sessionHref(t.sessionId)}
                  target="_blank"
                  rel="noopener"
                >
                  session ↗
                </a>
              </div>
              {t.reasons.length && t.reasons.join(' ') !== group.label ? (
                <div className="text-[12px] text-muted-fg">{t.reasons.join('; ')}</div>
              ) : null}
              {t.verdictSummary ? <div className="text-[12px] text-muted-fg">{t.verdictSummary}</div> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
