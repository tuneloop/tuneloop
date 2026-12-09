/**
 * Time-window range picker for random session sampling in `NewStudy`, aligned
 * visually with `<WindowPicker>` (`7d | 14d | 30d | 90d | All | Custom` + `→`).
 */
import { useMemo, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'

const DAY = 86_400_000

export type Preset = '7' | '14' | '30' | '90' | 'all' | 'custom'
const PRESETS: ReadonlyArray<{ value: Preset; label: string }> = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'All' },
  { value: 'custom', label: 'Custom' },
]

function midnight(date: string, days = 0): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y!, m! - 1, d! + days).toISOString()
}

export interface SessionRange {
  preset: Preset
  setPreset: (p: Preset) => void
  from: string
  setFrom: (d: string) => void
  to: string
  setTo: (d: string) => void
  range: { since?: string; until?: string }
  key: string
  bad: boolean
}

export function useSessionRange(initial: Preset = '30'): SessionRange {
  const [preset, setPreset] = useState<Preset>(initial)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [opened] = useState(() => Date.now())
  const range = useMemo((): { since?: string; until?: string } => {
    if (preset === 'all') return {}
    if (preset === 'custom') {
      return { ...(from ? { since: midnight(from) } : {}), ...(to ? { until: midnight(to, 1) } : {}) }
    }
    return { since: new Date(opened - Number(preset) * DAY).toISOString() }
  }, [preset, from, to, opened])
  return {
    preset,
    setPreset,
    from,
    setFrom,
    to,
    setTo,
    range,
    key: JSON.stringify(range),
    bad: Boolean(range.since && range.until && range.until <= range.since),
  }
}

export function SessionRangeControls({ state }: { state: SessionRange }) {
  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <Seg options={PRESETS} value={state.preset} onChange={state.setPreset} />
      {state.preset === 'custom' ? (
        <div className="flex items-center gap-1.5 text-[13px] text-muted-fg">
          <Input
            type="date"
            className="h-8 w-[142px] text-[12.5px]"
            value={state.from}
            onChange={(e) => state.setFrom(e.target.value)}
          />
          →
          <Input
            type="date"
            className="h-8 w-[142px] text-[12.5px]"
            value={state.to}
            onChange={(e) => state.setTo(e.target.value)}
          />
          {!state.to ? <span className="text-[12px]">(open-ended)</span> : null}
        </div>
      ) : null}
    </div>
  )
}

export function SessionRangeField({ state, label = 'Time window' }: { state: SessionRange; label?: string }) {
  return (
    <Field label={label}>
      <SessionRangeControls state={state} />
    </Field>
  )
}
