/**
 * An inset panel, styled as enterprise's `.notice`.
 *
 * Four copies of this had been written by hand -- the reveal-once secret in
 * `Keys` and `Members`, the old paste box's import result, and the old Publish
 * page's refusal block. They drifted: three used `bg-muted`, one used `bg-danger/5`, and
 * only one set a text size.
 *
 * `title` is optional because the import result leads with a badge row rather
 * than a heading.
 */
import { cn } from '@/lib/utils'

export function Panel({
  title,
  caption,
  tone = 'primary',
  className,
  children,
}: {
  title?: string
  caption?: string
  tone?: 'primary' | 'danger'
  className?: string
  children?: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'rounded-control border border-border border-l-[3px] bg-surface px-4 py-3',
        tone === 'danger' ? 'border-l-danger' : 'border-l-primary',
        className,
      )}
    >
      {title ? <p className="text-[13px] font-semibold text-fg">{title}</p> : null}
      {caption ? <p className="mt-0.5 text-xs text-muted-fg">{caption}</p> : null}
      {children}
    </div>
  )
}
