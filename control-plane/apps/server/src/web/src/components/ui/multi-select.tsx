/**
 * A dropdown of checkboxes: enterprise's `msSelect`, as its dataset builder's
 * facets use it. Nothing ticked is every value ("All task types"); the button
 * names what is ticked, or how many. Given `search`, it opens with a field
 * that narrows the rows (AL-301), for a list as long as the models.
 */
import { useId, useRef, useState } from 'react'
import { NoMatch, SearchBox, useDismiss, useSearch, type Option } from './dropdown'
import { cn } from '@/lib/utils'

export type MultiOption = Option

interface Props {
  /** What nothing ticked reads as: "All task types". */
  all: string
  /** What several ticked are counted as: "types". */
  noun: string
  options: MultiOption[]
  value: string[]
  onChange: (value: string[]) => void
  /** The search field's placeholder: "Search models". None, no field. */
  search?: string
}

export function MultiSelect({ className, ...props }: Props & { className?: string }) {
  const { all, noun, options, value } = props
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useDismiss(open, box, (by) => {
    setOpen(false)
    if (by === 'escape') button.current?.focus()
  })

  const picked = options.filter((o) => value.includes(o.value))
  const named =
    picked.length === 0 ? all : picked.length <= 2 ? picked.map((o) => o.label).join(', ') : `${picked.length} ${noun}`

  return (
    <div ref={box} className={cn('relative', className)}>
      <button
        ref={button}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'flex h-9 w-full items-center justify-between gap-2 rounded-control border bg-surface px-3 text-left text-[13.5px]',
          picked.length ? 'border-primary text-primary' : 'border-border text-fg',
        )}
      >
        <span className="truncate">{named}</span>
        <span className="text-[10px] text-muted-fg">{open ? '▲' : '▼'}</span>
      </button>
      {open ? <Rows {...props} picked={picked.length} /> : null}
    </div>
  )
}

/** The "nothing ticked" row's value: never an option's. */
const ALL = '\u0000all'

/** The open list. Mounted on opening, so each opening starts with nothing typed. */
function Rows({ all, noun, options, value, onChange, search, picked }: Props & { picked: number }) {
  const listId = useId()
  const rows = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])
  const list = useSearch({
    options,
    head: { value: ALL, label: all },
    rows,
    pick: (o) => (o.value === ALL ? onChange([]) : toggle(o.value)),
  })
  const rowId = (i: number) => `${listId}-${i}`

  return (
    <div className="absolute left-0 top-full z-10 mt-1 min-w-full rounded-control border border-border bg-surface shadow-lg">
      {search ? (
        <SearchBox
          ref={field}
          placeholder={search}
          value={list.query}
          onChange={list.setQuery}
          onKeyDown={list.onKeyDown}
          listId={listId}
          activeId={list.index >= 0 ? rowId(list.index) : undefined}
        />
      ) : null}
      <div
        ref={rows}
        id={listId}
        role="listbox"
        aria-multiselectable="true"
        className="relative max-h-72 overflow-y-auto py-1"
      >
        {list.shown.map((o, i) => {
          const head = o.value === ALL
          return (
            <label
              key={o.value}
              data-active={i === list.index || undefined}
              className={cn(
                'flex cursor-pointer items-center gap-2 whitespace-nowrap px-3 py-1.5 text-[13.5px]',
                head && 'border-b border-border',
                // With a search field the keys light a row too, and the pointer takes their place.
                search ? i === list.index && 'bg-muted' : 'hover:bg-muted',
              )}
              // Keeps focus in the search field, so typing goes on narrowing the rows.
              onMouseDown={search ? (e) => e.preventDefault() : undefined}
              onMouseMove={search ? () => list.hover(o.value) : undefined}
            >
              <input
                id={rowId(i)}
                type="checkbox"
                // With a search field the keys work the rows from it, so the boxes leave the tab order, and a
                // click's tick, which moves focus to its box, hands it back.
                tabIndex={search ? -1 : undefined}
                checked={head ? picked === 0 : value.includes(o.value)}
                onChange={() => {
                  if (head) onChange([])
                  else toggle(o.value)
                  field.current?.focus()
                }}
              />
              {o.label}
            </label>
          )
        })}
        {list.shown.length === 0 ? <NoMatch noun={noun} query={list.query} /> : null}
      </div>
    </div>
  )
}
