/**
 * Read-only copyable URL or token field with visual "Copied" feedback and
 * keyboard-selection fallback when the Clipboard API is unavailable (e.g.
 * non-HTTPS local hosts).
 */
import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export function CopyField({ value, className, ariaLabel }: { value: string; className?: string; ariaLabel?: string }) {
  const [copied, setCopied] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(timer.current), [])

  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(value)
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      field.current?.focus()
      field.current?.select()
    }
  }

  return (
    <div className={cn('flex max-w-[600px] items-center gap-2', className)}>
      <Input
        ref={field}
        readOnly
        aria-label={ariaLabel}
        value={value}
        className="font-mono text-[12.5px]"
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button type="button" size="sm" variant="outline" onClick={() => void copy()}>
        {copied ? <Check size={14} aria-hidden className="text-primary" /> : <Copy size={14} aria-hidden />}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  )
}
