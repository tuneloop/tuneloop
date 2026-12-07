/**
 * A text input that completes `provider/model` ids from the models enabled
 * here: a list's comma-separated models, and the classifier's one.
 *
 * It stays a text input. Anything can be typed, and the gateway's validator
 * decides at publish what is valid, as it does for every other field; the list
 * only saves typing an id exactly, and says when what is typed matches nothing
 * enabled.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { complete, entryAt, suggest, type ModelChoice } from '@/lib/model-suggest'
import { cn } from '@/lib/utils'

export function ModelInput({
  value,
  onChange,
  onPick,
  choices,
  list = false,
  disabled,
  placeholder,
}: {
  value: string
  onChange: (value: string) => void
  /** Optional callback fired when an entry is chosen from the completion menu. */
  onPick?: (ref: string) => void
  choices: ModelChoice[]
  /** Comma separated: complete the entry under the caret, not the whole value. */
  list?: boolean
  disabled?: boolean
  placeholder?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()
  const [caret, setCaret] = useState(value.length)
  // Opened by typing, what is typed filters the list. Opened by the arrow key,
  // the chevron or focusing an empty field, it shows everything, as a select
  // would.
  const [open, setOpen] = useState<'filter' | 'all' | null>(null)
  const [active, setActive] = useState<string | null>(null)
  // Where the caret goes once a pick has rendered.
  const placeCaret = useRef<number | null>(null)

  const entry = entryAt(value, caret)
  const shown = open ? suggest(choices, open === 'filter' ? entry.text : '', entry.others) : []
  // The highlighted row: the one the keys or the mouse moved to; failing that,
  // the top match for what is typed, or the model already there. None when
  // nothing matches, so Enter leaves what was typed alone.
  const moved = shown.findIndex((c) => c.ref === active)
  const index =
    shown.length === 0
      ? -1
      : moved >= 0
        ? moved
        : open === 'filter' && entry.text
          ? 0
          : shown.findIndex((c) => c.ref === entry.text)
  const optionId = (i: number) => `${listId}-${i}`
  // Nothing matching is worth saying only of what was typed.
  const listed = open !== null && (shown.length > 0 || (open === 'filter' && entry.text !== ''))

  useLayoutEffect(() => {
    if (placeCaret.current === null) return
    input.current?.setSelectionRange(placeCaret.current, placeCaret.current)
    placeCaret.current = null
  })

  // The highlighted row kept in view by scrolling the list alone:
  // `scrollIntoView` would scroll the page under it too.
  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    const list = listRef.current
    const row = index >= 0 ? list?.children[index] : undefined
    if (!list || !(row instanceof HTMLElement)) return
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
  }, [index, listed])

  const show = (mode: 'filter' | 'all') => {
    setOpen(mode)
    setActive(null)
  }
  const close = () => {
    setOpen(null)
    setActive(null)
  }
  const pick = (ref: string) => {
    if (onPick) {
      onPick(ref)
      close()
      return
    }
    const next = complete(value, caret, ref, list)
    placeCaret.current = next.caret
    setCaret(next.caret)
    onChange(next.value)
    close()
  }
  const move = (by: 1 | -1) => {
    if (!open) return show('all')
    if (shown.length === 0) return
    const next = index < 0 ? (by > 0 ? 0 : shown.length - 1) : (index + by + shown.length) % shown.length
    setActive(shown[next]!.ref)
  }

  return (
    <div className="relative">
      <Input
        ref={input}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={listed}
        aria-controls={listId}
        aria-activedescendant={listed && index >= 0 ? optionId(index) : undefined}
        autoComplete="off"
        spellCheck={false}
        className="pr-8"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => {
          setCaret(e.target.selectionStart ?? e.target.value.length)
          onChange(e.target.value)
          show('filter')
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
        onFocus={() => {
          if (!value.trim()) show('all')
        }}
        onBlur={() => {
          close()
          // The separator a pick leaves for the next model, once there is none.
          const tidy = list ? value.replace(/[\s,]+$/, '') : value
          if (tidy !== value) onChange(tidy)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            move(e.key === 'ArrowDown' ? 1 : -1)
          } else if (e.key === 'Enter' && open && index >= 0) {
            e.preventDefault()
            pick(shown[index]!.ref)
          } else if (e.key === 'Escape' && open) {
            e.preventDefault()
            // The list's, not a dialog's around it: `Dialog` closes on any Escape that reaches the window.
            e.stopPropagation()
            close()
          }
        }}
      />
      {!disabled && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Show models"
          className="absolute inset-y-0 right-0 grid w-8 place-items-center text-subtle hover:text-fg"
          // Keeps focus in the input, so the list it opens does not close on blur.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            input.current?.focus()
            if (open) close()
            else show('all')
          }}
        >
          <ChevronDown size={14} aria-hidden />
        </button>
      )}
      {listed && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-control border border-border bg-surface py-1 shadow-lg"
        >
          {shown.map((choice, i) => {
            const slash = choice.ref.indexOf('/') + 1
            const note = [choice.note, choice.blocked && 'needs a credential'].filter(Boolean).join(' · ')
            return (
              <li
                key={choice.ref}
                id={optionId(i)}
                role="option"
                aria-selected={i === index}
                className={cn(
                  'flex cursor-pointer items-center gap-2 px-3 py-1.5 text-[13px]',
                  i === index && 'bg-muted',
                )}
                // Down, not click: a click lands after the input's blur has closed the list.
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick(choice.ref)
                }}
                // Move, not enter: a list opening under a resting pointer
                // keeps the row the keys chose.
                onMouseMove={() => {
                  if (i !== index) setActive(choice.ref)
                }}
              >
                <span
                  aria-hidden
                  className={cn('size-[6px] flex-none rounded-full', choice.blocked ? 'bg-warn' : 'bg-primary')}
                />
                <span className="min-w-0 flex-1 truncate font-mono">
                  <span className="text-muted-fg">{choice.ref.slice(0, slash)}</span>
                  {choice.ref.slice(slash)}
                </span>
                {note && <span className="flex-none text-[11.5px] text-subtle">{note}</span>}
              </li>
            )
          })}
          {shown.length === 0 && (
            <li className="px-3 py-1.5 text-[13px] text-muted-fg">
              No enabled model matches <span className="font-mono">{entry.text}</span>.
            </li>
          )}
        </ul>
      )}
    </div>
  )
}
