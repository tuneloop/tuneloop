/**
 * Signal values as a person picks them: a dataset's filters
 * (docs/dataset-builder.md) and a study's matches (docs/studies.md) are both
 * `{signal: [value]}`, checked against the published signals. Dependency-free,
 * so the browser checks with the same function.
 */

/** A published signal, as the check reads it. */
export interface FilterSignal {
  name: string
  method: 'llm' | 'header'
  values: string[]
}

/** The longest header value the gateway records (signals.md §7). */
const HEADER_VALUE_MAX = 200

/**
 * Filters as kept, or why they are refused: only published signals; for an
 * `llm` one, only its declared values; for a header one, any value typed in
 * full, under the rule the gateway records the header by (trimmed, at most
 * 200 printable ASCII characters), since no other could ever match. Each
 * signal needs at least one value.
 */
export function checkFilters(
  filters: Record<string, string[]>,
  signals: FilterSignal[],
): { filters: Record<string, string[]> | null } | { error: string } {
  const out: Record<string, string[]> = {}
  for (const [name, values] of Object.entries(filters)) {
    const signal = signals.find((s) => s.name === name)
    if (!signal) return { error: `\`${name}\` is not a signal your published configuration labels with` }
    const kept = signal.method === 'llm' ? values : values.map((v) => v.trim())
    if (kept.length === 0) return { error: `\`${name}\` needs at least one value` }
    for (const value of kept) {
      if (signal.method === 'llm' && !signal.values.includes(value)) {
        return { error: `\`${value}\` is not one of \`${name}\`'s values` }
      }
      if (signal.method === 'header' && (value.length > HEADER_VALUE_MAX || !/^[\x20-\x7e]+$/.test(value))) {
        return {
          error: `\`${name}\` values are header values: 1 to ${HEADER_VALUE_MAX} printable ASCII characters`,
        }
      }
    }
    out[name] = [...new Set(kept)]
  }
  return { filters: Object.keys(out).length > 0 ? out : null }
}
