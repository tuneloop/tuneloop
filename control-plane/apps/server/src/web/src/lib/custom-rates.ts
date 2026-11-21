/**
 * A custom model's rates as its form edits them: one text box per rate.
 *
 * Every rate the gateway's compiler takes has a box, because the form saves
 * what its boxes hold: a rate with none would be dropped on every save, and
 * the compiler would then charge that write at another rate.
 */
import type { Rates } from '@/lib/api'

export const RATE_FIELDS = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'] as const
export type RateField = (typeof RATE_FIELDS)[number]

/** Saved or listed rates, as the boxes show them. */
export function ratesText(rates: Rates | null | undefined): Record<RateField, string> {
  const text = (n: number | undefined) => (n === undefined ? '' : String(n))
  return Object.fromEntries(RATE_FIELDS.map((field) => [field, text(rates?.[field])])) as Record<RateField, string>
}

/** The boxes as rates to save: null when input or output is empty, and a
 * problem naming the model for a box that holds no number. */
export function ratesFrom(
  model: string,
  text: Record<RateField, string>,
): { rates: Rates | null; problem: string | null } {
  const numbers: Partial<Record<RateField, number>> = {}
  for (const field of RATE_FIELDS) {
    const raw = text[field].trim()
    if (!raw) continue
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) return { rates: null, problem: `${model}: ${field} must be a number` }
    numbers[field] = n
  }
  if (numbers.input === undefined || numbers.output === undefined) return { rates: null, problem: null }
  return { rates: { ...numbers, input: numbers.input, output: numbers.output }, problem: null }
}
