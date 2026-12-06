/**
 * Choosing a study's sessions by hand (AL-258): searchable list of runnable
 * sessions (`GET /api/sessions?runnable=1`), formatted with `HARNESS_LABEL`
 * and `formatDateShort`.
 */
import { useEffect, useState } from 'react'
import { sessions as sessionsApi, type SessionCursor, type SessionListItem } from '@/lib/api'
import { formatDateShort } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { money } from '../benchmarks/parts'
import { HARNESS_LABEL } from '../benchmarks/sides'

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

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(text.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [text])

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
              className="flex items-center gap-3 rounded-control border border-border bg-muted/50 px-3 py-1.5"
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
        <div className="flex flex-col gap-2.5 rounded-control border border-border bg-surface px-3.5 py-3">
          <div className="flex items-center gap-2">
            <Input
              aria-label="Search sessions"
              placeholder="Search session titles and prompts…"
              value={text}
              onChange={(e) => setText(e.target.value)}
              autoFocus
            />
            <span className="shrink-0 whitespace-nowrap text-[12.5px] font-medium text-muted-fg">
              {value.length} selected
            </span>
            <Button size="sm" variant="outline" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
          {error ? <Alert>Could not load sessions: {error.message}</Alert> : null}
          <div className={cn('max-h-[260px] overflow-y-auto', loading && rows && 'opacity-60')}>
            {!rows ? (
              error ? null : (
                <p className="py-2 text-[13px] text-muted-fg">Loading sessions…</p>
              )
            ) : !rows.length ? (
              <p className="py-2 text-[13px] text-muted-fg">No runnable sessions match your search.</p>
            ) : (
              <ul className="flex flex-col">
                {rows.map((s) => (
                  <li key={s.id}>
                    <label className="flex cursor-pointer items-start gap-2.5 rounded-control px-2 py-1.5 hover:bg-muted">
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
              <Button className="mt-1.5" size="sm" variant="outline" onClick={more} disabled={loading}>
                Load more
              </Button>
            ) : null}
          </div>
          <p className="text-[12px] text-muted-fg">
            Showing runnable sessions from all time. Selected sessions run across every candidate, even when a routing
            rule doesn’t re-route them.
          </p>
        </div>
      ) : (
        <div>
          <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
            {value.length ? `+ Choose more sessions (${value.length} selected)` : '+ Choose sessions'}
          </Button>
        </div>
      )}
    </div>
  )
}

function SessionLine({ s }: { s: SessionListItem }) {
  const title = (s.title ?? '').replace(/\s+/g, ' ').trim()
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate text-[13px] font-medium text-fg" title={s.firstPrompt ?? s.title ?? s.id}>
        {title || <span className="italic text-muted-fg">Untitled session</span>}
      </span>
      <span className="truncate text-[11.5px] text-muted-fg">
        {[
          HARNESS_LABEL[s.source] ?? s.source,
          s.startedAt ? formatDateShort(s.startedAt) : null,
          s.costUsd !== null ? money(s.costUsd) : null,
          s.owner ? s.owner.name || s.owner.email : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </span>
  )
}
