/**
 * Picking values of the organization's published signals: a dataset's
 * filters and a study's matches are both `{signal: [value]}`. An `llm` signal
 * is a list of its declared values; a header signal can have any value, so
 * its values are typed in full.
 */
import { useState } from 'react'
import type { PoolSignal } from '@/lib/api'
import { MultiSelect } from '@/components/ui/multi-select'
import { cn } from '@/lib/utils'
import { typeName } from './parts'

/** How a signal reads: the task type by its short names, any other as it is. */
const SIGNAL_WORDS: Record<string, { all: string; noun: string; short: string }> = {
  task_type: { all: 'All task types', noun: 'types', short: 'type' },
  complexity: { all: 'All complexities', noun: 'levels', short: 'complexity' },
}

export const words = (name: string) => {
  const plain = name.replace(/_/g, ' ')
  return SIGNAL_WORDS[name] ?? { all: `Any ${plain}`, noun: 'values', short: plain }
}

export const valueLabel = (signal: string, value: string) => (signal === 'task_type' ? typeName(value) : value)

/** A multi-select per `llm` signal, then a typed field per header signal. None picked is any value. */
export function SignalPicker({
  signals,
  value,
  onChange,
}: {
  signals: PoolSignal[]
  value: Record<string, string[]>
  onChange: (signal: string, values: string[]) => void
}) {
  if (!signals.length) return null
  return (
    <div className="flex flex-wrap items-end gap-3">
      {signals
        .filter((s) => s.method === 'llm')
        .map((s) => (
          <div key={s.name} className="w-[210px]">
            <MultiSelect
              all={words(s.name).all}
              noun={words(s.name).noun}
              options={s.values.map((v) => ({ value: v, label: valueLabel(s.name, v) }))}
              value={value[s.name] ?? []}
              onChange={(v) => onChange(s.name, v)}
            />
          </div>
        ))}
      {signals
        .filter((s) => s.method === 'header')
        .map((s) => (
          <div key={s.name} className="min-w-[260px] flex-1">
            <TypedValues signal={s} values={value[s.name] ?? []} onChange={(v) => onChange(s.name, v)} />
          </div>
        ))}
    </div>
  )
}

/**
 * A header signal's values, typed in full: Enter adds one, Backspace on an
 * empty field takes the last back. None is any value.
 */
export function TypedValues({
  signal,
  values,
  onChange,
}: {
  signal: PoolSignal
  values: string[]
  onChange: (values: string[]) => void
}) {
  const [draft, setDraft] = useState('')
  const add = () => {
    const v = draft.trim()
    if (v && !values.includes(v)) onChange([...values, v])
    setDraft('')
  }
  const plain = signal.name.replace(/_/g, ' ')
  return (
    <div
      className={cn(
        'flex min-h-9 flex-wrap items-center gap-1.5 rounded-control border bg-surface px-2 py-1',
        values.length ? 'border-primary' : 'border-border',
      )}
    >
      {values.map((v) => (
        <span
          key={v}
          className="inline-flex items-center gap-1 rounded-full border border-primary bg-tint-success px-2 py-px text-[12px] text-primary"
        >
          {v}
          <button
            type="button"
            aria-label={`Remove ${v}`}
            className="hover:text-fg"
            onClick={() => onChange(values.filter((x) => x !== v))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        aria-label={plain}
        value={draft}
        maxLength={200}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            add()
          } else if (e.key === 'Backspace' && !draft && values.length) {
            onChange(values.slice(0, -1))
          }
        }}
        onBlur={add}
        placeholder={values.length ? `another ${plain}` : `Any ${plain}: type one in full, then Enter`}
        className="h-7 min-w-[160px] flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-subtle"
      />
    </div>
  )
}
