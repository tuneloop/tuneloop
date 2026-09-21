/**
 * Enterprise's `.btn` for the quiet variants, and `.auth-btn` for `primary`.
 *
 * The quiet variants sit on paper with a thin rule and go emerald -- border and
 * text together -- on hover, rather than filling. That keeps a row of controls
 * calm at rest, which is what the row of actions beside a list row wants.
 */
import { cva, type VariantProps } from 'class-variance-authority'
import type { ButtonHTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

const button = cva(
  'inline-flex items-center justify-center gap-2 rounded-btn font-medium transition-colors ' +
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ' +
    'focus-visible:ring-offset-bg disabled:pointer-events-none disabled:opacity-45 whitespace-nowrap',
  {
    variants: {
      variant: {
        primary: 'bg-primary text-primary-fg font-semibold hover:opacity-90',
        outline: 'border border-border bg-surface text-fg hover:border-primary hover:text-primary',
        ghost: 'text-muted-fg hover:text-primary',
        danger: 'border border-border bg-surface text-fg hover:border-danger hover:text-danger',
      },
      size: {
        sm: 'h-8 px-3 text-[12px]',
        md: 'h-9 px-4 text-[13px]',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
)

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button>

export function Button({ className, variant, size, ...props }: ButtonProps) {
  return <button className={cn(button({ variant, size }), className)} {...props} />
}
