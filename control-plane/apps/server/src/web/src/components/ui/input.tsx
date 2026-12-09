/**
 * Form controls, matching enterprise's `.auth-in` / `.filters select`.
 *
 * Focus moves the border to emerald instead of drawing a ring: a 2px ring over
 * the paper ground reads as a second border at these radii.
 */
import { useState, type ComponentProps, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { cn } from '@/lib/utils'

const base =
  'w-full rounded-control border border-border bg-bg px-3 py-2 text-[14px] text-fg ' +
  'placeholder:text-subtle focus-visible:outline-none focus-visible:border-primary ' +
  'disabled:cursor-not-allowed disabled:opacity-50'

/**
 * Attributes that keep browsers and password-manager extensions from treating
 * non-login configuration fields (provider prefixes, AWS access key IDs, model
 * endpoints) as saved usernames/emails.
 */
export const NO_AUTOFILL_PROPS = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': true,
  'data-lpignore': 'true',
  'data-form-type': 'other',
} as const

/** Takes a `ref` like the element itself: a prop of its own since React 19. */
export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn(base, 'h-9', className)} {...props} />
}

/**
 * Masked input for API keys, bearer tokens, and secrets — deliberately NOT
 * `type="password"`.
 *
 * Chromium ignores `autoComplete="off"` whenever an `<input type="password">`
 * appears on screen, auto-filling preceding text fields (like provider `Name`)
 * with the user's sign-in email and prompting "Save password?" on save. Using
 * `type="text"` with CSS disc masking (`-webkit-text-security: disc`, supported
 * across Chrome, Safari, Edge, and Firefox 114+) masks characters identically
 * while keeping browser password managers completely inert.
 */
export function SecretInput({ className, disabled, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  const [revealed, setRevealed] = useState(false)
  return (
    <div className="relative">
      <input
        {...NO_AUTOFILL_PROPS}
        {...props}
        type="text"
        disabled={disabled}
        className={cn(
          base,
          'h-9 pr-9 font-mono text-[13px]',
          !revealed && '[&:not(:placeholder-shown)]:[-webkit-text-security:disc]',
          className,
        )}
      />
      {!disabled && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={revealed ? 'Hide secret' : 'Show secret'}
          title={revealed ? 'Hide' : 'Show'}
          onClick={() => setRevealed((v) => !v)}
          className="absolute inset-y-0 right-0 grid w-9 place-items-center text-muted-fg transition-colors hover:text-fg"
        >
          {revealed ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
        </button>
      )}
    </div>
  )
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
