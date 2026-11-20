/**
 * Completing a `provider/model` id from the models an organization has enabled.
 *
 * A list's models are one comma-separated line, so what is completed is the
 * entry under the caret, not the whole value; the classifier's model is a line
 * with one entry, and the same rules hold. Pure, so `ModelInput` is only keys
 * and focus.
 */

export interface ModelChoice {
  /** `provider/model`: what picking it writes. */
  ref: string
  /** Said beside it, quieter: `in t2`. */
  note?: string
  /** Its provider cannot serve traffic yet. */
  blocked?: boolean
}

/** One entry of a comma-separated value: where it sits, and what it says. */
export interface Entry {
  /** Just after the comma before it, or 0. */
  start: number
  /** The comma after it, or the end. */
  end: number
  /** The entry, trimmed. */
  text: string
  /** Every other non-empty entry, trimmed: what the list already names. */
  others: string[]
}

export function entryAt(value: string, caret: number): Entry {
  const start = value.lastIndexOf(',', caret - 1) + 1
  const comma = value.indexOf(',', caret)
  const end = comma < 0 ? value.length : comma
  const others = [value.slice(0, start), value.slice(end)]
    .flatMap((side) => side.split(','))
    .map((s) => s.trim())
    .filter(Boolean)
  return { start, end, text: value.slice(start, end).trim(), others }
}

/** A list's models field, as the ids it names. */
export function modelList(models: string): string[] {
  return models
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
}

/**
 * `ref` in place of the entry under the caret, and where the caret goes after.
 * In a list, completing the last entry adds the separator, so the next model
 * can be typed straight away; anywhere else the neighbours are left as they
 * are.
 */
export function complete(value: string, caret: number, ref: string, list: boolean): { value: string; caret: number } {
  if (!list) return { value: ref, caret: ref.length }
  const { start, end } = entryAt(value, caret)
  const before = value.slice(0, start) + (start > 0 ? ' ' : '') + ref
  const after = end < value.length ? value.slice(end) : ', '
  return { value: before + after, caret: before.length + (end < value.length ? 0 : after.length) }
}

/** `.`, `-` and `_` read as one, so `opus 5.5` finds `claude-opus-5-5`. */
const fold = (s: string) => s.toLowerCase().replace(/[._-]/g, '-')

/**
 * Every word of `text` appears in `id`, in any order: how a typed model is
 * found, here and in the pickers' search (AL-301).
 */
export function matches(id: string, text: string): boolean {
  const folded = fold(id)
  return fold(text)
    .split(/\s+/)
    .every((w) => folded.includes(w))
}

/**
 * The choices that complete `text`, in the order given. `taken` -- the list's
 * other entries -- is left out, since a list naming a model twice is refused.
 */
export function suggest(choices: ModelChoice[], text: string, taken: string[]): ModelChoice[] {
  const skip = new Set(taken)
  return choices.filter((c) => !skip.has(c.ref) && matches(c.ref, text))
}
