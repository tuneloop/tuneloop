/**
 * The session a mined task came from, inline on its task page, opened at the
 * task (enterprise's `replay/session.ts`): a few messages leading into it, the
 * task's own turns between "Task starts" and "Task ends", its first message
 * and each later user message tagged (and, where a fix rewrote one, what the
 * candidate gets instead), more either way 20 at a time, and chips that jump
 * to each tagged message. A subagent's task is its own run.
 *
 * The span names its first and last request, and a prompt carries the request
 * that first carried it (`TranscriptTurn.requestId`), so the markers come
 * straight from the transcript. Its blocks are the drawer's
 * (`transcriptBlocks`), so a session reads the same in both places.
 */
import type { SessionDetail, TranscriptTurn } from '@/lib/api'
import { transcriptBlocks, wireBlocks, type Item, type TurnMarks } from './drawer'
import { esc } from './markdown'

const PAGE = 20
/** Messages shown leading into the task, and after its end, at first. */
const LEAD = 3
const TAIL = 2

export interface TaskSpan {
  /** `main`, or the subagent whose run the task is. */
  agentId: string
  firstRequestId: string
  lastRequestId: string
  /** The later user messages the replay plays, by request id, in order. */
  followUps: string[]
  /** What the candidate gets, by request id, for the first message and each follow-up. */
  given: Map<string, string>
}

/** Where the task sits among a thread's turns (indexes into its items). */
export interface Marks {
  start: number
  /** The first turn after the task: the next prompt, or the thread's end. */
  end: number
  followUps: Array<{ k: number; n: number }>
}

const isPrompt = (t: TranscriptTurn) => t.role === 'user' && !t.abandoned

/** Compare a message as the candidate gets it with the session's: reminders and spacing aside. */
const norm = (s: string) =>
  s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * Where the task sits in its thread: from the prompt its first request carried
 * to the next prompt after its last request's (the thread's end when none),
 * with the replay's later messages among them. A subagent's task is its whole
 * run. Null when the first request is not in the transcript.
 */
export function placeTask(items: Item[], span: TaskSpan): Marks | null {
  if (span.agentId !== 'main') return items.length ? { start: 0, end: items.length, followUps: [] } : null
  const at = (id: string) => items.findIndex((x) => x.t.role === 'user' && x.t.requestId === id)
  const start = at(span.firstRequestId)
  if (start < 0) return null
  const last = Math.max(start, at(span.lastRequestId))
  let end = items.length
  for (let k = last + 1; k < items.length; k++) {
    const t = items[k]!.t
    if (t.role === 'user' && t.requestId && t.requestId !== span.lastRequestId) {
      end = k
      break
    }
  }
  const followUps = span.followUps
    .map((id) => at(id))
    .filter((k) => k > start && k < end)
    .map((k, j) => ({ k, n: j + 1 }))
  return { start, end, followUps }
}

/**
 * Draw the task's session into `box`, and its jump chips into `bar`. Returns
 * nothing to tear down: the page owns both elements.
 */
export function renderTaskSession(box: HTMLElement, bar: HTMLElement, detail: SessionDetail, span: TaskSpan): void {
  const turns = detail.transcript.turns
  const items: Item[] = []
  // The task's thread, as the drawer keys threads: a subagent's by its id, the rest main.
  turns.forEach((t, gi) => {
    if ((t.agentId || 'main') === span.agentId) items.push({ gi, t })
  })
  const blocks = transcriptBlocks(detail.transcript.subagents)
  const marks = placeTask(items, span)
  if (!items.length) {
    box.innerHTML = '<div class="empty">This session has no transcript stored.</div>'
    return
  }

  let from = marks ? Math.max(0, marks.start - LEAD) : 0
  let to = marks ? Math.min(items.length, Math.max(marks.end + TAIL, marks.start + 1)) : Math.min(items.length, PAGE)
  const follow = new Map(marks?.followUps.map((f) => [items[f.k]!.gi, f.n]) ?? [])
  const startGi = marks ? items[marks.start]!.gi : -1
  const endGi = marks && marks.end < items.length ? items[marks.end]!.gi : -1
  const inTask = (gi: number) => {
    if (!marks) return true
    const k = items.findIndex((x) => x.gi === gi)
    return k >= marks.start && k < marks.end
  }
  const givenAt = (gi: number): string | null => {
    const t = turns[gi]
    if (!t?.requestId || (gi !== startGi && !follow.has(gi))) return null
    const instead = span.given.get(t.requestId)
    return instead !== undefined && norm(instead) !== norm(t.text) ? instead : null
  }

  const sep = (id: string, text: string, end = false) =>
    '<div class="tx-task-sep' + (end ? ' end' : '') + '" id="' + id + '"><span>' + esc(text) + '</span></div>'

  function paint(keep: 'task' | 'top' | 'bottom') {
    const fromBottom = box.scrollHeight - box.scrollTop
    const shown = items.slice(from, to)
    const turnMarks: TurnMarks = {
      before: (gi) =>
        gi === startGi ? sep('bmSessStart', 'Task starts') : gi === endGi ? sep('bmSessEnd', 'Task ends', true) : '',
      tag: (gi) => (gi === startGi ? 'first message' : follow.has(gi) ? 'follow-up ' + follow.get(gi) : ''),
      cls: (gi) => (inTask(gi) ? 'tx-in-task' : 'tx-out-task'),
      after: (gi) => {
        const instead = givenAt(gi)
        return instead ? '<div class="tx-given"><span>The candidate gets</span>' + esc(instead) + '</div>' : ''
      },
      promptsBefore: items.slice(0, from).filter((x) => isPrompt(x.t)).length,
    }
    let html = ''
    if (from > 0) {
      html +=
        '<div class="tx-task-more"><button type="button" class="btn" data-more="up">Load ' +
        Math.min(PAGE, from) +
        ' earlier</button><span>' +
        from +
        ' earlier message' +
        (from === 1 ? '' : 's') +
        '</span></div>'
    }
    html += blocks.scope(shown, span.agentId !== 'main', null, turnMarks).blocksHtml
    if (marks && to === marks.end && to < items.length) html += sep('bmSessEnd', 'Task ends', true)
    if (to < items.length) {
      html +=
        '<div class="tx-task-more"><button type="button" class="btn" data-more="down">Load ' +
        Math.min(PAGE, items.length - to) +
        ' more</button><span>' +
        (items.length - to) +
        ' later message' +
        (items.length - to === 1 ? '' : 's') +
        '</span></div>'
    }
    box.innerHTML = html
    wireBlocks(box)
    if (keep === 'task') {
      const start = box.querySelector<HTMLElement>('#bmSessStart')
      box.scrollTop = start ? Math.max(0, start.offsetTop - box.offsetTop - 80) : 0
    } else if (keep === 'top') {
      box.scrollTop = box.scrollHeight - fromBottom
    }
    for (const b of Array.from(box.querySelectorAll<HTMLElement>('[data-more]'))) {
      b.onclick = () => {
        if (b.getAttribute('data-more') === 'up') {
          from = Math.max(0, from - PAGE)
          paint('top')
        } else {
          to = Math.min(items.length, to + PAGE)
          paint('bottom')
        }
      }
    }
  }

  /** Scroll the box to item `k`, loading up to it first when it is outside what is shown. */
  function jump(k: number, id?: string) {
    if (k < from) {
      from = Math.max(0, k - 1)
      paint('bottom')
    } else if (k >= to) {
      to = Math.min(items.length, k + TAIL + 1)
      paint('bottom')
    }
    const el = box.querySelector<HTMLElement>(id ? '#' + id : '#txt-' + items[k]!.gi)
    if (el) box.scrollTo({ top: el.offsetTop - box.offsetTop - 12, behavior: 'smooth' })
  }

  paint('task')
  if (!marks) {
    box.insertAdjacentHTML(
      'afterbegin',
      '<div class="tx-task-note">The task’s first request is not in this session’s transcript, so it is not marked.</div>',
    )
    bar.innerHTML = ''
    return
  }
  const chips: Array<[string, () => void]> = [['First message', () => jump(marks.start, 'bmSessStart')]]
  for (const f of marks.followUps) {
    const n = items.slice(0, f.k).filter((x) => isPrompt(x.t)).length + 1
    chips.push([`Follow-up ${f.n} · prompt #${n}`, () => jump(f.k)])
  }
  if (marks.end < items.length) chips.push(['Task ends', () => jump(marks.end, 'bmSessEnd')])
  bar.innerHTML =
    chips.length > 1
      ? chips
          .map(
            ([label], i) =>
              '<button type="button" class="tx-jump-chip" data-jump="' + i + '">' + esc(label) + '</button>',
          )
          .join('')
      : ''
  for (const b of Array.from(bar.querySelectorAll<HTMLElement>('[data-jump]'))) {
    b.onclick = () => chips[Number(b.getAttribute('data-jump'))]![1]()
  }
}
