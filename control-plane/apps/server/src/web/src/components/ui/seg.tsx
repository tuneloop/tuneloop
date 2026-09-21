/**
 * A segmented control: enterprise's `.seg`.
 *
 * This replaces three unrelated "pick one of N" treatments that had grown up
 * separately -- a bordered strip in `CapabilityField`, a pair of Buttons in
 * `Usage`'s range picker, and a link-styled `<button>` in `Auth`'s mode switch.
 * They looked like three different controls doing one job.
 *
 * Generic over the option value so callers keep their own union types rather
 * than casting strings back.
 */
import { cn } from '@/lib/utils'

export type SegOption<T> = { value: T; label: string }

export function Seg<T extends string | number | boolean | null>({
  options,
  value,
  onChange,
  tone = 'ink',
  className,
}: {
  options: ReadonlyArray<SegOption<T>>
  value: T
  onChange: (value: T) => void
  /** `.seg` fills the active segment with ink; `.seg-primary` with emerald. */
  tone?: 'ink' | 'primary'
  className?: string
}) {
  return (
    <div className={cn('inline-flex overflow-hidden rounded-control border border-border', className)}>
      {options.map((option) => {
        const on = option.value === value
        return (
          <button
            key={String(option.value)}
            type="button"
            onClick={() => onChange(option.value)}
            className={cn(
              'bg-surface px-3 py-1.5 text-[13px] transition-colors',
              on
                ? tone === 'primary'
                  ? 'bg-primary text-primary-fg'
                  : 'bg-fg text-primary-fg'
                : 'text-muted-fg hover:text-fg',
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
