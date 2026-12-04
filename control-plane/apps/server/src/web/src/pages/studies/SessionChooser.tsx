/**
 * Choosing a study's sessions by hand (AL-258): a search of the sessions a
 * study can run (`GET /api/sessions?runnable=1`: rebuilt, a developer's, in a
 * harness replay runs), by title and first prompt and from any time, each
 * ticked in or out; those chosen are listed once it is closed, so ticking one
 * never moves the rows under the pointer. A chosen session runs
 * under every config whether or not the rule touches it, so it is kept here
 * whole, for its cost in the estimate.
 */
import { useEffect, useState } from 'react'
import { sessions as sessionsApi, type SessionCursor, type SessionListItem } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { money } from '../benchmarks/parts'

export function SessionChooser({
  value,
  onChange,
  defaultOpen = false,
}: {
  value: SessionListItem[]
  onChange: (next: SessionListItem[]) => void
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [rows, setRows] = useState<SessionListItem[] | null>(null)
  const [cursor, setCursor] = useState<SessionCursor | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)

  // Search is debounced, as the Sessions page's is.
  useEffect(() => {
    const timer = window.setTimeout(() => setQ(text.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [text])

  // The first page for this search. A response for a search since replaced is dropped.
  useEffect(() => {
    if (!open) return
    let live = true
    setLoading(true)
    setError(null)
    sessionsApi
      .list({ q: q || undefined, runnable: '1' })
      .then((res) => {
        if (!live) return
        setRows(res.sessions)
        setCursor(res.nextCursor)
      })
      .catch((e: unknown) => live && setError(e as Error))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [open, q])

  function more() {
    if (!cursor) return
    setLoading(true)
    sessionsApi
      .list({ q: q || undefined, runnable: '1' }, cursor)
      .then((res) => {
        setRows((prev) => [...(prev ?? []), ...res.sessions])
        setCursor(res.nextCursor)
      })
      .catch((e: unknown) => setError(e as Error))
      .finally(() => setLoading(false))
  }

  const chosen = new Set(value.map((s) => s.id))
  const toggle = (s: SessionListItem) => onChange(chosen.has(s.id) ? value.filter((v) => v.id !== s.id) : [...value, s])

  return (
    <div className="flex flex-col gap-2">
      {value.length && !open ? (
        <ul className="flex flex-col gap-1">
          {value.map((s) => (
            <li
              key={s.id}
              className="flex items-center gap-3 rounded-control border border-border bg-muted px-2.5 py-1.5"
            >
              <SessionLine s={s} />
              <button
                type="button"
                className="ml-auto shrink-0 text-[12px] text-muted-fg hover:text-danger"
                onClick={() => toggle(s)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {open ? (
        <div className="flex flex-col gap-2 rounded-control border border-border px-3 py-3">
          <div className="flex items-center gap-2">
            <Input
              aria-label="Search sessions"
              placeholder="search titles and prompts"
              value={text}
              onChange={(e) => setText(e.target.value)}
              autoFocus
            />
            <span className="shrink-0 whitespace-nowrap text-[12.5px] text-muted-fg">{value.length} chosen</span>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
          {error ? <Alert>Could not load sessions: {error.message}</Alert> : null}
          <div className={cn('max-h-[260px] overflow-y-auto', loading && rows && 'opacity-60')}>
            {!rows ? (
              error ? null : (
                <p className="py-2 text-[13px] text-muted-fg">Loading…</p>
              )
            ) : !rows.length ? (
              <p className="py-2 text-[13px] italic text-muted-fg">No sessions match.</p>
            ) : (
              <ul className="flex flex-col">
                {rows.map((s) => (
                  <li key={s.id}>
                    <label className="flex cursor-pointer items-start gap-2.5 rounded-control px-1.5 py-1.5 hover:bg-muted">
                      <input
                        type="checkbox"
                        className="mt-1 shrink-0"
                        checked={chosen.has(s.id)}
                        onChange={() => toggle(s)}
                      />
                      <SessionLine s={s} />
                    </label>
                  </li>
                ))}
              </ul>
            )}
            {rows && cursor ? (
              <Button className="mt-1" size="sm" variant="outline" onClick={more} disabled={loading}>
                Load more
              </Button>
            ) : null}
          </div>
          <p className="text-[12px] text-muted-fg">
            Sessions from any time that a study can run. Each one you choose runs under every config, whether or not the
            rule touches it.
          </p>
        </div>
      ) : (
        <button
          type="button"
          className="self-start text-[13px] text-primary hover:underline"
          onClick={() => setOpen(true)}
        >
          + Choose sessions
        </button>
      )}
    </div>
  )
}

/** A session as the chooser shows it: its title, then its harness, day, cost and owner. */
function SessionLine({ s }: { s: SessionListItem }) {
  const title = (s.title ?? '').replace(/\s+/g, ' ').trim()
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate text-[13px]" title={s.firstPrompt ?? s.title ?? s.id}>
        {title || <span className="italic text-muted-fg">(untitled)</span>}
      </span>
      <span className="truncate text-[11.5px] text-muted-fg">
        {[
          s.source,
          s.startedAt ? s.startedAt.slice(0, 10) : null,
          s.costUsd !== null ? money(s.costUsd) : null,
          s.owner ? s.owner.name || s.owner.email : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </span>
  )
}
