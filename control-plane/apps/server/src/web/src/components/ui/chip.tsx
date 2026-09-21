/**
 * A selectable chip: enterprise's `.tag`, plus a selected state.
 *
 * `Providers` and `Routing` each grew their own, and the two disagreed on
 * padding (`px-2.5 py-1` against `px-2 py-0.5`), so the same control changed
 * size depending on which page you were on.
 */
import { cn } from '@/lib/utils'

export function Chip({
  selected,
  onClick,
  disabled,
  children,
  className,
}: {
  selected: boolean
  onClick: () => void
  disabled?: boolean
  children: React.ReactNode
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'rounded-full border px-2.5 py-0.5 text-[12px] transition-colors',
        'disabled:cursor-not-allowed disabled:opacity-45',
        selected
          ? 'border-primary bg-tint-success font-semibold text-primary'
          : 'border-border bg-muted text-muted-fg hover:border-primary hover:text-primary',
        className,
      )}
    >
      {children}
    </button>
  )
}
