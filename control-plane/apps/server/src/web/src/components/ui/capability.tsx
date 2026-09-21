/**
 * A capability, as three states rather than a checkbox.
 *
 * This component exists because a checkbox would be wrong in a way that costs
 * real traffic. A capability has three meanings -- **not stated** (no known
 * restriction, and the default), **supported**, and **not supported** -- and a
 * two-state control collapses the first two. The recorded incident is exactly
 * that collapse: one of two entries for the same model omitted what the other
 * declared, `Routing::pick` preferred the entry that claimed to serve the
 * request as sent, and the upstream refused it. **An omission does worse than
 * fail to protect -- it attracts the request.**
 *
 * So "Not stated" is a labelled choice a person picks on purpose, and the help
 * text says what it means rather than leaving it to be inferred from an empty
 * box.
 */
import { cn } from '@/lib/utils'
import type { Capability } from '@/lib/api'

const CHOICES: Array<{ value: Capability; label: string; hint: string }> = [
  { value: null, label: 'Not stated', hint: 'No known restriction — this model is offered every request.' },
  { value: true, label: 'Supported', hint: 'Declared supported.' },
  { value: false, label: 'Not supported', hint: 'Requests needing this are routed elsewhere.' },
]

export function CapabilityField({
  label,
  value,
  onChange,
}: {
  label: string
  value: Capability
  onChange: (value: Capability) => void
}) {
  const active = CHOICES.find((c) => c.value === value) ?? CHOICES[0]!
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium">{label}</span>
      <div className="inline-flex rounded-md border border-border p-0.5">
        {CHOICES.map((choice) => (
          <button
            key={String(choice.value)}
            type="button"
            onClick={() => onChange(choice.value)}
            className={cn(
              'flex-1 rounded px-2 py-1 text-xs font-medium transition-colors',
              choice.value === value
                ? 'bg-primary text-primary-fg'
                : 'text-muted-fg hover:text-fg',
            )}
          >
            {choice.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-muted-fg">{active.hint}</p>
    </div>
  )
}
