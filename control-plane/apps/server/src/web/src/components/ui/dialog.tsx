/**
 * A modal dialog: enterprise's `.tr-modal`, in the control plane's look.
 *
 * A backdrop over the page and the panel above it, its body scrolling between
 * a fixed head and foot. Escape and a press on the backdrop close it, and the
 * page behind does not scroll while it is open.
 */
import { useEffect } from 'react'
import { cn } from '@/lib/utils'

export function Dialog({
  title,
  onClose,
  footer,
  children,
  className,
}: {
  title: string
  onClose: () => void
  footer?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
    }
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-fg/40 px-4 py-6 sm:py-10"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          'flex max-h-full w-full max-w-[900px] flex-col rounded-panel border border-border bg-surface shadow-xl',
          className,
        )}
      >
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <h2 className="font-heading text-[19px] font-semibold">{title}</h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="rounded-control px-1.5 text-[15px] text-muted-fg hover:text-fg"
          >
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{children}</div>
        {footer ? (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-bg px-6 py-3">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  )
}
