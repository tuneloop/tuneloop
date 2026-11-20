/**
 * A select whose list opens with a search field (AL-301): one pick from a list
 * as long as the models, which a native select can only jump through by first
 * letters. It looks like `Select`, and its list opens on the current pick.
 */
import { useId, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { NoMatch, SearchBox, useDismiss, useSearch, type Option } from './dropdown'
import { cn } from '@/lib/utils'

interface Props {
  options: Option[]
  value: string
  onChange: (value: string) => void
  /** The button's text while nothing is picked: "Pick a model". */
  placeholder: string
  /** The search field's placeholder: "Search models". */
  search: string
  /** What the rows are, for when none match: "models". */
  noun: string
}

export function SearchSelect({
  id,
  className,
  disabled,
  'aria-label': ariaLabel,
  ...props
}: Props & { id?: string; className?: string; disabled?: boolean; 'aria-label'?: string }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const close = (focus: boolean) => {
    setOpen(false)
    if (focus) button.current?.focus()
  }
  useDismiss(open, box, (by) => close(by === 'escape'))
  const label = props.options.find((o) => o.value === props.value)?.label ?? props.value

  return (
    <div ref={box} className={cn('relative', className)}>
      <button
        ref={button}
        id={id}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'flex h-9 w-full items-center justify-between gap-2 rounded-control border bg-bg px-3 text-left text-[14px] text-fg',
          'focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
          open ? 'border-primary' : 'border-border focus-visible:border-primary',
        )}
      >
        <span className={cn('truncate', !label && 'text-subtle')}>{label || props.placeholder}</span>
        <ChevronDown size={14} aria-hidden className="flex-none text-subtle" />
      </button>
      {open ? (
        <Rows
          {...props}
          onChange={(v) => {
            props.onChange(v)
            close(true)
          }}
        />
      ) : null}
    </div>
  )
}

/** The open list. Mounted on opening, so each opening starts with nothing typed. */
function Rows({ options, value, onChange, search, noun }: Props) {
  const listId = useId()
  const rows = useRef<HTMLDivElement>(null)
  const list = useSearch({ options, current: value, rows, pick: (o) => onChange(o.value) })
  const rowId = (i: number) => `${listId}-${i}`

  return (
    <div className="absolute left-0 top-full z-10 mt-1 min-w-full rounded-control border border-border bg-surface shadow-lg">
      <SearchBox
        placeholder={search}
        value={list.query}
        onChange={list.setQuery}
        onKeyDown={list.onKeyDown}
        listId={listId}
        activeId={list.index >= 0 ? rowId(list.index) : undefined}
      />
      <div ref={rows} id={listId} role="listbox" className="relative max-h-72 overflow-y-auto py-1">
        {list.shown.map((o, i) => (
          <div
            key={o.value}
            id={rowId(i)}
            role="option"
            aria-selected={o.value === value}
            data-active={i === list.index || undefined}
            className={cn(
              'flex cursor-pointer items-center gap-2 whitespace-nowrap px-3 py-1.5 text-[13.5px]',
              i === list.index && 'bg-muted',
            )}
            // Keeps focus in the search field until the pick closes the list.
            onMouseDown={(e) => e.preventDefault()}
            onMouseMove={() => list.hover(o.value)}
            onClick={() => onChange(o.value)}
          >
            <Check size={14} aria-hidden className={cn('flex-none text-primary', o.value !== value && 'invisible')} />
            {o.label}
          </div>
        ))}
        {list.shown.length === 0 ? <NoMatch noun={noun} query={list.query} /> : null}
      </div>
    </div>
  )
}
