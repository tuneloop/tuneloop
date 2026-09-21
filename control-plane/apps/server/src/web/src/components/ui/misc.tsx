import type { HTMLAttributes, LabelHTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

export function Label({ className, ...props }: LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn('text-[12px] font-semibold text-muted-fg', className)} {...props} />
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string
  hint?: string
  error?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{label}</Label>
      {children}
      {error ? (
        <p className="text-xs text-danger">{error}</p>
      ) : hint ? (
        <p className="text-xs text-muted-fg">{hint}</p>
      ) : null}
    </div>
  )
}

/**
 * Enterprise's `.badge`, with its tints.
 *
 * The tints are opaque rather than an alpha of the accent colour: alpha over the
 * warm paper ground desaturates towards grey, so `bg-primary/10` and
 * `bg-danger/10` came out as two shades of the same beige.
 *
 * `warn` (amber) is kept distinct from `danger` (red) because the two say
 * different things -- "no credential" and "invitation expired" need attention;
 * a refused config failed.
 */
export function Badge({
  tone = 'muted',
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement> & { tone?: 'muted' | 'primary' | 'warn' | 'danger' }) {
  const tones = {
    muted: 'bg-tint-neutral text-subtle',
    primary: 'bg-tint-success text-primary',
    warn: 'bg-tint-warn text-warn',
    danger: 'bg-tint-danger text-danger',
  }
  return (
    <span
      className={cn(
        'inline-block shrink-0 whitespace-nowrap rounded-full px-2 py-px text-[11px] font-semibold',
        tones[tone],
        className,
      )}
      {...props}
    />
  )
}

/**
 * Enterprise's `.notice`: paper, a thin rule, and a 3px coloured edge that
 * carries the tone. `info` is the page-level explainer -- `Routing` and
 * `Publish` both use it for something that is not an error at all.
 */
export function Alert({ tone = 'danger', children }: { tone?: 'danger' | 'info'; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        'rounded-control border border-border bg-surface px-4 py-3 text-[13px] leading-relaxed',
        tone === 'danger' ? 'border-l-[3px] border-l-danger text-fg' : 'border-l-[3px] border-l-primary text-fg',
      )}
    >
      {children}
    </div>
  )
}
