/**
 * A dropdown of checkboxes: enterprise's `msSelect`, as its dataset builder's
 * facets use it. Nothing ticked is every value ("All task types"); the button
 * names what is ticked, or how many.
 */
import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'

export interface MultiOption {
  value: string
  label: string
}

export function MultiSelect({
  all,
  noun,
  options,
  value,
  onChange,
  className,
}: {
  /** What nothing ticked reads as: "All task types". */
  all: string
  /** What several ticked are counted as: "types". */
  noun: string
  options: MultiOption[]
  value: string[]
  onChange: (value: string[]) => void
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])

  const picked = options.filter((o) => value.includes(o.value))
  const shown =
    picked.length === 0 ? all : picked.length <= 2 ? picked.map((o) => o.label).join(', ') : `${picked.length} ${noun}`
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])

  return (
    <div ref={box} className={cn('relative', className)}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'flex h-9 w-full items-center justify-between gap-2 rounded-control border bg-surface px-3 text-left text-[13.5px]',
          picked.length ? 'border-primary text-primary' : 'border-border text-fg',
        )}
      >
        <span className="truncate">{shown}</span>
        <span className="text-[10px] text-muted-fg">{open ? '▲' : '▼'}</span>
      </button>
      {open ? (
        <div
          role="listbox"
          aria-multiselectable="true"
          className="absolute left-0 top-full z-10 mt-1 max-h-72 min-w-full overflow-y-auto rounded-control border border-border bg-surface py-1 shadow-lg"
        >
          <label className="flex cursor-pointer items-center gap-2 whitespace-nowrap border-b border-border px-3 py-1.5 text-[13.5px] hover:bg-muted">
            <input type="checkbox" checked={picked.length === 0} onChange={() => onChange([])} />
            {all}
          </label>
          {options.map((o) => (
            <label
              key={o.value}
              className="flex cursor-pointer items-center gap-2 whitespace-nowrap px-3 py-1.5 text-[13.5px] hover:bg-muted"
            >
              <input type="checkbox" checked={value.includes(o.value)} onChange={() => toggle(o.value)} />
              {o.label}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  )
}
