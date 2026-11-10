/**
 * A range on session start, as the New dataset and New study dialogs take
 * one: presets that count back from when the dialog opened, or a custom
 * from–to of local days. Sent as `since`/`until` instants, an end left out
 * open.
 */
import { useMemo, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'

const DAY = 86_400_000

export type Preset = '7' | '30' | '90' | 'all' | 'custom'
const PRESETS: ReadonlyArray<{ value: Preset; label: string }> = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'All' },
  { value: 'custom', label: 'Custom' },
]

/** A `yyyy-mm-dd` date's local midnight, `days` later, as an instant. */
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
  /** What is sent: an end left out is open. */
  range: { since?: string; until?: string }
  /** The range by value, for keying a load on it. */
  key: string
  /** It ends before it starts. */
  bad: boolean
}

export function useSessionRange(initial: Preset = '30'): SessionRange {
  const [preset, setPreset] = useState<Preset>(initial)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  // Presets count back from when the dialog opened, so the range holds still while it is open.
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

export function SessionRangeField({ state, label = 'Sessions started' }: { state: SessionRange; label?: string }) {
  return (
    <Field label={label}>
      <div className="flex flex-wrap items-center gap-3">
        <Seg options={PRESETS} value={state.preset} onChange={state.setPreset} />
        {state.preset === 'custom' ? (
          <div className="flex items-center gap-2 text-[13px] text-muted-fg">
            <Input
              type="date"
              className="w-[150px]"
              value={state.from}
              onChange={(e) => state.setFrom(e.target.value)}
            />
            to
            <Input type="date" className="w-[150px]" value={state.to} onChange={(e) => state.setTo(e.target.value)} />
            {!state.to ? <span className="text-[12px]">(open: sessions to come count too)</span> : null}
          </div>
        ) : null}
      </div>
    </Field>
  )
}
