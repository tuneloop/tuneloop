/**
 * The time picker: the presets as a segmented control, and two dates for a
 * custom range. Lifted out of the Sessions page, which the Artifacts page
 * shares it with.
 */
import { Input } from '@/components/ui/input'
import { Seg } from '@/components/ui/seg'
import { WINDOWS, type TimeWindow } from '@/lib/time-window'

export function WindowPicker({
  value,
  onChange,
}: {
  value: TimeWindow
  onChange: (change: Partial<TimeWindow>) => void
}) {
  return (
    <>
      <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Time</span>
      <Seg options={WINDOWS} value={value.win} onChange={(win) => onChange({ win })} />
      {value.win === 'custom' ? (
        <span className="flex items-center gap-1.5 text-[13px] text-muted-fg">
          <Input
            type="date"
            className="w-[150px]"
            value={value.from}
            onChange={(e) => onChange({ from: e.target.value })}
          />
          →
          <Input
            type="date"
            className="w-[150px]"
            value={value.to}
            onChange={(e) => onChange({ to: e.target.value })}
          />
        </span>
      ) : null}
    </>
  )
}
