/**
 * What a dataset page's Mining section shows of `tr_task_progress` (migration
 * 039): how many tasks stand at each stage, and the ones that stopped or
 * failed, grouped by why. Where a task stands is the server's; this only
 * counts and groups it.
 */
import type { TaskProgress, TaskStage, TaskStatus } from './api'

export const STAGES: ReadonlyArray<TaskStage> = ['snapshot', 'draft', 'verify', 'fix', 'freeze', 'frozen']

/** Statuses a group lists: stopped for good, or failed with tries left. */
const STOPPED: ReadonlyArray<TaskStatus> = ['dropped', 'gave_up', 'out_of_rounds', 'unchanged', 'retrying']

/**
 * A reason with what names one task taken out (a path, an id, a count), so
 * that the same reason from many tasks reads as one: any word holding a digit
 * or a slash.
 */
export function reasonKey(reason: string): string {
  return reason.replace(/[^\s,()'"?]*[\d/][^\s,()'"]*/g, '…')
}

/** Why a task stopped, in words, word for word. */
function why(t: TaskProgress): string {
  if (t.droppedBy?.length) {
    return (
      'did not pass: ' +
      [...t.droppedBy]
        .sort()
        .map((c) => c.replace(/_/g, ' '))
        .join(', ')
    )
  }
  if (t.reasons.length) return t.reasons[0]!
  if (t.status === 'out_of_rounds') return 'judged fix again after every fix round'
  if (t.status === 'unchanged') return 'a fix applied nothing'
  return t.status === 'dropped' ? 'dropped, with no reason given' : 'failed, with no reason given'
}

export interface StopGroup {
  stage: TaskStage
  status: TaskStatus
  label: string
  tasks: TaskProgress[]
}

/**
 * The tasks that stopped or failed, grouped by stage, status and reason, with
 * what names one task taken out of the reason (`reasonKey`); a group whose
 * tasks all gave the same reason is headed by it word for word. The largest
 * group first.
 */
export function stopped(progress: ReadonlyArray<TaskProgress>): StopGroup[] {
  const groups = new Map<string, StopGroup & { said: Set<string> }>()
  for (const t of progress) {
    if (!STOPPED.includes(t.status)) continue
    const said = why(t)
    const key = [t.stage, t.status, reasonKey(said)].join('\n')
    const group = groups.get(key) ?? { stage: t.stage, status: t.status, label: '', tasks: [], said: new Set() }
    group.tasks.push(t)
    group.said.add(said)
    groups.set(key, group)
  }
  return [...groups.values()]
    .map(({ said, ...g }) => ({ ...g, label: said.size === 1 ? [...said][0]! : reasonKey([...said][0]!) }))
    .sort((a, b) => b.tasks.length - a.tasks.length || STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage))
}

export interface StageCount {
  stage: TaskStage
  total: number
  /** By status, the most first. */
  statuses: Array<[TaskStatus, number]>
}

/** How many tasks stand at each stage, in pipeline order, and what came of them there. */
export function stages(progress: ReadonlyArray<TaskProgress>): StageCount[] {
  return STAGES.map((stage) => {
    const here = progress.filter((t) => t.stage === stage)
    const by = new Map<TaskStatus, number>()
    for (const t of here) by.set(t.status, (by.get(t.status) ?? 0) + 1)
    return {
      stage,
      total: here.length,
      statuses: [...by.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    }
  })
}
