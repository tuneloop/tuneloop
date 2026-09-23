/**
 * A destructive action that asks again in place rather than acting on the
 * first click: the first click arms it ("Remove?"), the second does it, and it
 * disarms itself after a few seconds. In place of a modal, so the question is
 * asked next to the thing it is about.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** How long an armed destructive button waits for its second click. */
const CONFIRM_MS = 4000

export function ConfirmButton({
  idle,
  armed,
  onConfirm,
  disabled,
  title,
  danger,
}: {
  idle: ReactNode
  armed: string
  onConfirm: () => void
  disabled?: boolean
  title?: string
  /** Red even before it is armed, for the action a form's footer leads with. */
  danger?: boolean
}) {
  const [isArmed, setArmed] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  return (
    <Button
      type="button"
      size="sm"
      variant={isArmed ? 'danger' : 'ghost'}
      disabled={disabled}
      title={title}
      aria-label={isArmed ? armed : title}
      className={cn(isArmed && 'border-danger text-danger', danger && !isArmed && 'text-danger hover:text-danger')}
      onClick={() => {
        clearTimeout(timer.current)
        if (isArmed) {
          setArmed(false)
          onConfirm()
          return
        }
        setArmed(true)
        timer.current = setTimeout(() => setArmed(false), CONFIRM_MS)
      }}
    >
      {isArmed ? armed : idle}
    </Button>
  )
}
