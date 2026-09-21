/**
 * A KPI tile: enterprise's `.tile`.
 *
 * The shape carries the meaning -- a small uppercase letterspaced label over a
 * large monospace numeral. Mono matters for more than texture: a column of
 * tiles showing costs and counts only lines up if the digits are the same
 * width.
 */
import { cn } from '@/lib/utils'

export function Tile({
  label,
  value,
  sub,
  tone,
  className,
}: {
  label: string
  value: React.ReactNode
  sub?: React.ReactNode
  tone?: 'primary'
  className?: string
}) {
  return (
    <div className={cn('rounded-panel border border-border bg-surface px-[18px] py-4', className)}>
      <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">{label}</div>
      <div
        className={cn(
          'mt-1.5 font-mono text-[26px] leading-tight',
          tone === 'primary' ? 'text-primary' : 'text-fg',
        )}
      >
        {value}
      </div>
      {sub ? <div className="mt-0.5 text-[12px] text-muted-fg">{sub}</div> : null}
    </div>
  )
}

/** The tile grid, so the two grids on `Usage` stop disagreeing about gaps. */
export function TileGrid({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('grid gap-3.5 [grid-template-columns:repeat(auto-fit,minmax(180px,1fr))]', className)}>
      {children}
    </div>
  )
}
