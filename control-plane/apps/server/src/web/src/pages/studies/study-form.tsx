/**
 * Shared controls across `NewStudy`, `AddConfigs`, and `AddSessions`:
 * - `CandidateModelPicker`: 1-click `<Chip>` model selector (with search filter when >8 models)
 * - `RuleModelPicker`: compact `<MultiSelect>` + visible removable model chips for signal rules
 * - `EntriesEditor`: signal-routing rule builder
 * - `StudyEstimateBar`: single-line scope & cost summary strip
 */
import { useMemo, useState } from 'react'
import type { PoolSignal } from '@/lib/api'
import { MAX_STUDY_CONFIGS, MAX_STUDY_MESSAGES, type StudyEntry, type StudyEstimate } from '@/lib/study-rule'
import { Chip } from '@/components/ui/chip'
import { Input } from '@/components/ui/input'
import { MultiSelect } from '@/components/ui/multi-select'
import { moneyRange, plural } from '../benchmarks/parts'
import { SignalPicker } from '../benchmarks/signal-picker'
import { studyUnitPlural } from './parts'
import { filterCandidateChoices, formatModelChoices } from './study-modal'

export const EMPTY_ENTRY: StudyEntry = { match: {}, candidates: [] }

export const sentence = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`

const FILTER_THRESHOLD = 8

export function CandidateModelPicker({
  models,
  value,
  onChange,
  excluded,
  max = MAX_STUDY_CONFIGS,
  emptyMessage,
}: {
  models: string[]
  value: string[]
  onChange: (next: string[]) => void
  excluded?: ReadonlySet<string>
  max?: number
  emptyMessage?: React.ReactNode
}) {
  const [query, setQuery] = useState('')
  const formatted = useMemo(() => formatModelChoices(models), [models])
  const { visible, pinnedSelected, availableCount } = useMemo(
    () => filterCandidateChoices({ choices: formatted, selected: value, excluded, query }),
    [formatted, value, excluded, query],
  )

  const toggle = (ref: string) => {
    onChange(value.includes(ref) ? value.filter((m) => m !== ref) : [...value, ref])
  }

  if (availableCount === 0) {
    return (
      <div className="rounded-control border border-border bg-muted/20 px-3 py-2.5 text-[12.5px] text-muted-fg">
        {emptyMessage ?? 'No candidate models available.'}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {availableCount > FILTER_THRESHOLD ? (
        <div className="relative">
          <Input
            aria-label="Filter models to try"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter connected models…"
            className={query ? 'h-8 pr-14 text-[13px]' : 'h-8 text-[13px]'}
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11.5px] text-muted-fg hover:text-fg"
            >
              Clear
            </button>
          ) : null}
        </div>
      ) : null}

      {pinnedSelected.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted-fg">
          <span>Selected:</span>
          {pinnedSelected.map((c) => (
            <Chip key={c.ref} selected onClick={() => toggle(c.ref)} className="font-mono">
              ✓ {c.model}
              {c.disambiguate && c.provider ? (
                <span className="font-sans font-normal opacity-75"> · {c.provider}</span>
              ) : null}
            </Chip>
          ))}
        </div>
      ) : null}

      {visible.length === 0 ? (
        <p className="rounded-control border border-border bg-muted/20 px-3 py-2.5 text-[12.5px] text-muted-fg">
          No connected models match “{query}”.{' '}
          <button type="button" onClick={() => setQuery('')} className="font-medium text-primary hover:underline">
            Clear filter
          </button>
        </p>
      ) : (
        <div className="flex max-h-[136px] flex-wrap gap-1.5 overflow-y-auto rounded-control border border-border bg-muted/20 p-2.5">
          {visible.map((c) => {
            const isSelected = value.includes(c.ref)
            const atCap = !isSelected && value.length >= max
            return (
              <Chip
                key={c.ref}
                selected={isSelected}
                disabled={atCap}
                onClick={() => toggle(c.ref)}
                className="font-mono"
              >
                <span title={atCap ? `Select at most ${max} models` : c.ref}>
                  {isSelected ? '✓ ' : ''}
                  {c.model}
                  {c.disambiguate && c.provider ? (
                    <span className="font-sans font-normal opacity-75"> · {c.provider}</span>
                  ) : null}
                </span>
              </Chip>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function RuleModelPicker({
  models,
  value,
  onChange,
  placeholder = 'Pick candidate models',
}: {
  models: string[]
  value: string[]
  onChange: (next: string[]) => void
  placeholder?: string
}) {
  const formatted = useMemo(() => formatModelChoices(models), [models])
  const byRef = useMemo(() => new Map(formatted.map((c) => [c.ref, c])), [formatted])
  const options = useMemo(() => formatted.map((c) => ({ value: c.ref, label: c.label })), [formatted])

  return (
    <div className="flex flex-col gap-1.5">
      <MultiSelect
        all={placeholder}
        noun="models"
        search="Search models"
        options={options}
        value={value}
        onChange={onChange}
      />
      {value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {value.map((ref) => {
            const info = byRef.get(ref)
            return (
              <Chip key={ref} selected onClick={() => onChange(value.filter((v) => v !== ref))} className="font-mono">
                <span title={`Remove ${ref}`}>{info ? info.label : ref} ×</span>
              </Chip>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export function EntriesEditor({
  entries,
  onChange,
  signals,
  models,
}: {
  entries: StudyEntry[]
  onChange: (entries: StudyEntry[]) => void
  signals: PoolSignal[]
  models: string[]
}) {
  const setEntry = (i: number, next: StudyEntry) => onChange(entries.map((e, j) => (j === i ? next : e)))
  return (
    <>
      {entries.map((entry, i) => {
        const hasValues = Object.values(entry.match).some((vs) => vs.length > 0) || entry.candidates.length > 0
        return (
          <div key={i} className="flex flex-col gap-2 rounded-control border border-border bg-muted/35 px-3 py-2.5">
            <div className="flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
              When signal matches
              {entries.length > 1 ? (
                <button
                  type="button"
                  className="ml-auto text-[12px] font-normal normal-case tracking-normal text-muted-fg hover:text-danger"
                  onClick={() => onChange(entries.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              ) : hasValues ? (
                <button
                  type="button"
                  className="ml-auto text-[12px] font-normal normal-case tracking-normal text-muted-fg hover:text-danger"
                  onClick={() => onChange([EMPTY_ENTRY])}
                >
                  Clear
                </button>
              ) : null}
            </div>
            <SignalPicker
              signals={signals}
              value={entry.match}
              onChange={(signal, values) => setEntry(i, { ...entry, match: { ...entry.match, [signal]: values } })}
            />
            <div className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Route to</div>
            <RuleModelPicker
              models={models}
              value={entry.candidates}
              onChange={(candidates) => setEntry(i, { ...entry, candidates })}
            />
          </div>
        )
      })}
      <button
        type="button"
        className="self-start text-[13px] font-medium text-primary hover:underline"
        onClick={() => onChange([...entries, EMPTY_ENTRY])}
      >
        + Add routing rule
      </button>
    </>
  )
}

export function SkipLongSessionsRow({
  skipLong,
  onSkipLongChange,
  maxMessages,
  onMaxMessagesChange,
}: {
  skipLong: boolean
  onSkipLongChange: (next: boolean) => void
  maxMessages: string
  onMaxMessagesChange: (next: string) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted-fg">
      <label className="inline-flex cursor-pointer items-center gap-2">
        <input type="checkbox" checked={skipLong} onChange={(e) => onSkipLongChange(e.target.checked)} />
        <span>Skip sessions longer than</span>
      </label>
      <Input
        aria-label="Maximum messages per random session"
        type="number"
        min={1}
        max={MAX_STUDY_MESSAGES}
        disabled={!skipLong}
        className="h-7 w-[68px] px-2 font-mono text-[12.5px]"
        value={maxMessages}
        onChange={(e) => onMaxMessagesChange(e.target.value)}
      />
      <span>messages</span>
    </div>
  )
}

export function StudyEstimateBar({
  estimate,
  sessions,
  configs,
  force,
  bySignals = false,
}: {
  estimate: StudyEstimate | null
  sessions: number
  configs: number
  force: boolean
  bySignals?: boolean
}) {
  if (!estimate || estimate.runs <= 0 || sessions <= 0 || configs <= 0) return null
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-control border border-border bg-muted/30 px-3.5 py-2.5 text-[12.5px]">
      <div className="text-muted-fg">
        <span className="font-semibold text-fg">
          {force ? '' : 'Up to '}
          <span className="font-mono">{estimate.runs}</span> {estimate.runs === 1 ? 'run' : 'runs'}
        </span>
        {' · '}
        {plural(sessions, 'session')} × {studyUnitPlural(bySignals, configs)}
        {!force ? <span className="text-subtle"> (reuses matching runs)</span> : null}
      </div>
      {estimate.lowUsd != null && estimate.highUsd != null ? (
        <div className="text-muted-fg">
          Est.{' '}
          <span className="font-mono font-semibold text-primary">{moneyRange(estimate.lowUsd, estimate.highUsd)}</span>
          {estimate.agentsUsd != null && estimate.supportUsd == null ? (
            <span className="ml-1 text-[12px] text-subtle">(agent calls; eval est. after 1st study)</span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
