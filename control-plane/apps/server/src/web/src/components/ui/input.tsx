/**
 * Form controls, matching enterprise's `.auth-in` / `.filters select`.
 *
 * Focus moves the border to emerald instead of drawing a ring: a 2px ring over
 * the paper ground reads as a second border at these radii.
 */
import type { ComponentProps, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

const base =
  'w-full rounded-control border border-border bg-bg px-3 py-2 text-[14px] text-fg ' +
  'placeholder:text-subtle focus-visible:outline-none focus-visible:border-primary ' +
  'disabled:cursor-not-allowed disabled:opacity-50'

/** Takes a `ref` like the element itself: a prop of its own since React 19. */
export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn(base, 'h-9', className)} {...props} />
}

export function Select({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(base, 'h-9 pr-8', className)} {...props} />
}

/**
 * Multi-line input. This exists because the old paste box was re-deriving
 * `base` by hand, which is how it ended up as the only control in the app
 * carrying a shadow.
 */
export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(base, 'font-mono text-xs', className)} {...props} />
}
