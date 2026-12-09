/**
 * Choosing a study's sessions by hand (AL-258): inline searchable list of
 * runnable sessions (`GET /api/sessions?runnable=1`), with 1-click `Latest 1` /
 * `Latest 3` quick-picks, repo + original-model metadata, `In study` guards for
 * `AddSessions`, and a compact collapsed summary when pre-populated from `/sessions`.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { sessions as sessionsApi, type SessionCursor, type SessionListItem } from '@/lib/api'
import { pickPresetSessions } from '@/lib/onboarding-sessions'
import { formatSessionSpend } from '@/lib/session-format'
import { formatDateShort } from '@/components/charts'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { HARNESS_LABEL } from '../benchmarks/sides'
import { shortModel } from './parts'

const COLLAPSED_PREVIEW_LIMIT = 3

export function SessionChooser({
  value,
  onChange,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  excludedIds,
}: {
  value: SessionListItem[]
  onChange: (next: SessionListItem[]) => void
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (next: boolean) => void
  /** Session IDs already present in an existing study (`AddSessions`), shown disabled as `In study`. */
  excludedIds?: ReadonlySet<string>
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const [showAllChosen, setShowAllChosen] = useState(false)
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [rows, setRows] = useState<SessionListItem[] | null>(null)
  const [cursor, setCursor] = useState<SessionCursor | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)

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

  function openAndFocus() {
    setOpen(true)
    window.requestAnimationFrame(() => searchRef.current?.focus())
  }

  const chosen = new Set(value.map((s) => s.id))
  const toggle = (s: SessionListItem) => {
    if (excludedIds?.has(s.id)) return
    onChange(chosen.has(s.id) ? value.filter((v) => v.id !== s.id) : [...value, s])
  }

  const availableRows = useMemo(
    () => (rows ? (excludedIds ? rows.filter((r) => !excludedIds.has(r.id)) : rows) : null),
    [rows, excludedIds],
  )
  const shownChosen = showAllChosen ? value : value.slice(0, COLLAPSED_PREVIEW_LIMIT)
  const hiddenChosenCount = Math.max(0, value.length - shownChosen.length)
  const canQuickPick = !q && availableRows && availableRows.length > 0

  return (
    <div className="flex flex-col gap-2">
      {value.length > 0 && !open ? (
        <ul className="flex flex-col gap-1.5">
          {shownChosen.map((s) => (
            <li
              key={s.id}
              className="flex items-center gap-3 rounded-control border border-border bg-muted/35 px-3 py-1.5"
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
        <div className="flex flex-col gap-2 rounded-control border border-border bg-surface px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Input
                ref={searchRef}
                aria-label="Search sessions"
                placeholder="Search by title, prompt, or repo…"
                value={text}
                onChange={(e) => setText(e.target.value)}
                className={cn('h-8 text-[13px]', text && 'pr-12')}
              />
              {text ? (
                <button
                  type="button"
                  onClick={() => setText('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11.5px] text-muted-fg hover:text-fg"
                >
                  Clear
                </button>
              ) : null}
            </div>
            {canQuickPick ? (
              <div className="flex items-center gap-1 text-[12px]">
                <button
                  type="button"
                  onClick={() => onChange(pickPresetSessions(availableRows, 1))}
                  className="rounded-control border border-border bg-muted/40 px-2 py-1 font-medium text-muted-fg transition-colors hover:border-primary hover:text-primary"
                >
                  Latest 1
                </button>
                {availableRows.length >= 2 ? (
                  <button
                    type="button"
                    onClick={() => onChange(pickPresetSessions(availableRows, 3))}
                    className="rounded-control border border-border bg-muted/40 px-2 py-1 font-medium text-muted-fg transition-colors hover:border-primary hover:text-primary"
                  >
                    Latest 3
                  </button>
                ) : null}
              </div>
            ) : null}
            {value.length > 0 ? (
              <button
                type="button"
                onClick={() => onChange([])}
                className="text-[12px] text-muted-fg hover:text-danger"
              >
                Clear
              </button>
            ) : null}
            {value.length > 0 ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>
                Done ({value.length})
              </Button>
            ) : null}
          </div>

          {error ? <Alert>Could not load sessions: {error.message}</Alert> : null}

          <div className={cn('max-h-[188px] overflow-y-auto', loading && rows && 'opacity-60')}>
            {!rows ? (
              error ? null : (
                <div className="flex flex-col gap-1.5 py-1" aria-busy="true" aria-label="Loading runnable sessions">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="h-10 animate-pulse rounded-control bg-muted/60" />
                  ))}
                </div>
              )
            ) : !rows.length ? (
              <p className="py-3 text-[13px] text-muted-fg">
                {q ? 'No runnable sessions match your search.' : 'No runnable sessions available yet.'}
              </p>
            ) : (
              <ul className="flex flex-col">
                {rows.map((s) => {
                  const inStudy = Boolean(excludedIds?.has(s.id))
                  if (inStudy) {
                    return (
                      <li key={s.id}>
                        <div className="flex cursor-not-allowed items-start gap-2.5 rounded-control px-2 py-1.5 opacity-60">
                          <input type="checkbox" className="mt-1 shrink-0" checked={false} disabled readOnly />
                          <SessionLine s={s} />
                          <Badge className="ml-auto mt-0.5 shrink-0">In study</Badge>
                        </div>
                      </li>
                    )
                  }
                  return (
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
                  )
                })}
              </ul>
            )}
            {rows && cursor ? (
              <Button type="button" className="mt-1.5" size="sm" variant="outline" onClick={more} disabled={loading}>
                Load more
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" size="sm" variant="outline" onClick={openAndFocus}>
            {value.length ? '+ Choose more sessions' : '+ Choose sessions'}
          </Button>
          {value.length > COLLAPSED_PREVIEW_LIMIT ? (
            <button
              type="button"
              onClick={() => setShowAllChosen((v) => !v)}
              className="text-[12px] font-medium text-primary hover:underline"
            >
              {showAllChosen ? 'Show fewer' : `Show all ${value.length} selected (+${hiddenChosenCount} more)`}
            </button>
          ) : null}
          {value.length > 1 ? (
            <button
              type="button"
              onClick={() => onChange([])}
              className="ml-auto text-[12px] text-muted-fg hover:text-danger"
            >
              Clear all
            </button>
          ) : null}
        </div>
      )}
    </div>
  )
}

function SessionLine({ s }: { s: SessionListItem }) {
  const title = (s.title ?? s.firstPrompt ?? '').replace(/\s+/g, ' ').trim()
  const primaryModel = s.models[0] ? shortModel(s.models[0]) : null
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate text-[13px] font-medium text-fg" title={s.firstPrompt ?? s.title ?? s.id}>
        {title || <span className="italic text-muted-fg">Untitled session</span>}
      </span>
      <span className="truncate text-[11.5px] text-muted-fg">
        {[
          s.repo,
          HARNESS_LABEL[s.source] ?? s.source,
          primaryModel,
          s.startedAt ? formatDateShort(s.startedAt) : null,
          s.costUsd !== null ? formatSessionSpend(s.costUsd) : null,
          s.owner ? s.owner.name || s.owner.email : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </span>
  )
}
