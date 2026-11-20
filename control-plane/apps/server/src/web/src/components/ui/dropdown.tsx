/**
 * What the pickers share: an open list that closes on a press outside it or on
 * Escape, and the search field a list of models opens with (AL-301). What is
 * typed narrows the rows to those with every word in them, as the routing
 * page's model fields do, and the arrow keys and Enter work the rows from it.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref, type RefObject } from 'react'
import { Search } from 'lucide-react'
import { matches } from '@/lib/model-suggest'

export interface Option {
  value: string
  label: string
}

/**
 * Closes an open list on a press outside `box`, or on Escape: the list's, not a
 * dialog's around it, since `Dialog` closes on any Escape that reaches the window.
 */
export function useDismiss(open: boolean, box: RefObject<HTMLElement | null>, close: (by: 'away' | 'escape') => void) {
  const latest = useRef(close)
  latest.current = close
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) latest.current('away')
    }
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        latest.current('escape')
      }
    }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open, box])
}

/**
 * An open list's rows for what is typed, and the one the keys are on. Used by
 * the list itself, which mounts on opening, so each opening starts with nothing
 * typed. With nothing typed, `head` leads the rows and the keys start from
 * `current`, as a select's do; once something is, from the first match.
 */
export function useSearch({
  options,
  head,
  current,
  pick,
  rows,
}: {
  options: Option[]
  head?: Option
  current?: string
  pick: (option: Option) => void
  /** The rows' scrolling box: the row the keys move to is kept in view in it. */
  rows: RefObject<HTMLElement | null>
}) {
  const [query, setQuery] = useState('')
  const [moved, setMoved] = useState<string | null>(null)
  const typed = query.trim() !== ''
  const shown = typed ? options.filter((o) => matches(o.label, query)) : head ? [head, ...options] : options
  const at = shown.findIndex((o) => o.value === moved)
  const index = at >= 0 ? at : typed ? (shown.length ? 0 : -1) : shown.findIndex((o) => o.value === current)

  // Scrolling the list alone: `scrollIntoView` would scroll the dialog under it too.
  useLayoutEffect(() => {
    const box = rows.current
    const row = box?.querySelector('[data-active]')
    if (!box || !(row instanceof HTMLElement)) return
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight
  }, [rows, index, query])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!shown.length) return
      const by = e.key === 'ArrowDown' ? 1 : -1
      const next = index < 0 ? (by > 0 ? 0 : shown.length - 1) : (index + by + shown.length) % shown.length
      setMoved(shown[next]!.value)
    } else if (e.key === 'Enter') {
      // Never the form's: Enter here picks a row or does nothing.
      e.preventDefault()
      if (index >= 0) pick(shown[index]!)
    }
  }

  return {
    query,
    setQuery: (text: string) => {
      setQuery(text)
      setMoved(null)
    },
    shown,
    index,
    /** The pointer moving onto a row takes the keys' place, so only one row is ever lit. */
    hover: (value: string) => setMoved(value),
    onKeyDown,
  }
}

/** The field at the top of an open list, focused as it opens. */
export function SearchBox({
  ref,
  placeholder,
  value,
  onChange,
  onKeyDown,
  listId,
  activeId,
}: {
  ref?: Ref<HTMLInputElement>
  placeholder: string
  value: string
  onChange: (value: string) => void
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void
  listId: string
  activeId?: string
}) {
  return (
    <div className="flex items-center gap-2 border-b border-border px-3">
      <Search size={14} aria-hidden className="flex-none text-subtle" />
      <input
        ref={ref}
        autoFocus
        role="combobox"
        aria-label={placeholder}
        aria-autocomplete="list"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={activeId}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        className="h-9 w-full min-w-0 bg-transparent text-[13.5px] text-fg placeholder:text-subtle focus-visible:outline-none"
      />
    </div>
  )
}

/** The row in place of the rows when nothing matches what is typed. */
export function NoMatch({ noun, query }: { noun: string; query: string }) {
  return (
    <div className="whitespace-nowrap px-3 py-1.5 text-[13.5px] text-muted-fg">
      No {noun} match &ldquo;{query.trim()}&rdquo;.
    </div>
  )
}
