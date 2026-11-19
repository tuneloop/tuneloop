/**
 * A running run's live call list (AL-297; `live-calls.ts`), in a box of its own height that keeps the newest in view
 * as rows come, unless the reader has scrolled up to older ones. It shows what the worker last wrote, every 30
 * seconds, so a call can read as answered a beat after it has ended.
 */
import { useLayoutEffect, useRef } from 'react'
import type { StudyRunCall } from '@/lib/api'
import { cn } from '@/lib/utils'
import { duration, plural } from '../benchmarks/parts'
import { callRows, olderCalls, type CallRow } from './live-calls'

/** How near the box's bottom, in pixels, still counts as at it: there, new rows keep it at the bottom. */
const NEAR_BOTTOM = 24

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

const took = (s: number) => (s < 60 ? `${s.toFixed(1)}s` : duration(s))

/** Each row's key, the same from one read to the next: when its call came, and which of those that came then. */
function rowKeys(rows: CallRow[]): string[] {
  const seen = new Map<string, number>()
  return rows.map((r) => {
    const n = seen.get(r.at) ?? 0
    seen.set(r.at, n + 1)
    return `${r.at}#${n}`
  })
}

function Asked({ row }: { row: CallRow }) {
  if (row.state === 'answering') return <span className="text-warn">answering since {clock(row.at)}</span>
  if (row.state === 'refused') {
    return <span className="text-danger">refused by the gateway{row.status ? ` (${row.status})` : ''}</span>
  }
  const what = row.tools.length ? (
    <span className="flex flex-wrap gap-x-3 gap-y-0.5">
      {row.tools.map((t, i) => (
        <span key={i} className="min-w-0">
          <span className="font-mono font-semibold">{t.name}</span>
          {t.input ? <span className="break-all font-mono text-muted-fg"> {t.input}</span> : null}
        </span>
      ))}
    </span>
  ) : row.text ? (
    <span className="text-muted-fg">“{row.text}”</span>
  ) : (
    <span className="text-muted-fg">—</span>
  )
  return (
    <>
      {what}
      {row.state === 'broke' ? <span className="text-danger">broke off: {row.error}</span> : null}
    </>
  )
}

export function LiveCalls({ calls, total }: { calls: StudyRunCall[]; total: number | null }) {
  const box = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  // The row at the top of the box while the reader is up among older ones, and how far into it they are: the oldest
  // rows drop off as new ones come, so the box is kept on that row rather than on its scroll offset.
  const anchor = useRef<{ key: string; into: number } | null>(null)
  const rows = callRows(calls)
  const keys = rowKeys(rows)
  const older = olderCalls(total, calls)

  const mark = (el: HTMLDivElement) => {
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM
    const top = [...el.children].find(
      (r): r is HTMLElement => r instanceof HTMLElement && r.offsetTop + r.offsetHeight > el.scrollTop,
    )
    anchor.current = top?.dataset.key ? { key: top.dataset.key, into: el.scrollTop - top.offsetTop } : null
  }

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (follow.current) {
      el.scrollTop = el.scrollHeight
      return
    }
    const kept = anchor.current && el.querySelector<HTMLElement>(`[data-key="${anchor.current.key}"]`)
    if (kept && anchor.current) el.scrollTop = kept.offsetTop + anchor.current.into
  }, [calls])

  if (!rows.length) return <div className="text-[13px] text-muted-fg">No model calls yet.</div>
  return (
    <div className="flex flex-col gap-1.5">
      {older ? (
        <div className="text-[12px] text-muted-fg">
          Showing the latest {rows.length} of {plural(total ?? rows.length, 'model call')}.
        </div>
      ) : null}
      <div
        ref={box}
        onScroll={(e) => mark(e.currentTarget)}
        className="max-h-[420px] overflow-y-auto rounded-panel border border-border"
      >
        {rows.map((row, i) => (
          <div
            key={keys[i]}
            data-key={keys[i]}
            className={cn(
              'grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 border-b border-border px-3 py-1.5 text-[12.5px] last:border-b-0 sm:grid-cols-[64px_84px_170px_1fr]',
              row.state === 'answering' && 'bg-muted',
            )}
          >
            <span className="font-mono text-muted-fg">{clock(row.at)}</span>
            <span className="text-muted-fg">
              {row.grader ? 'grading' : row.message ? `message ${row.message}` : ''}
            </span>
            <span className="whitespace-nowrap text-muted-fg">
              {row.seconds !== null
                ? [took(row.seconds), row.outputTokens !== null ? `${row.outputTokens} tokens out` : null]
                    .filter(Boolean)
                    .join(' · ')
                : null}
            </span>
            <span className="col-span-2 flex min-w-0 flex-col gap-0.5 sm:col-span-1">
              <Asked row={row} />
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
