/**
 * How counts and times read, for the Benchmarks pages and the studies'. Apart from `parts.tsx`, which re-exports
 * them, so a module tested on its own can use them without the web's `@/` imports.
 */

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Seconds as minutes and seconds, or hours and minutes. */
export function duration(s: number | null | undefined): string {
  if (s === null || s === undefined || !isFinite(s)) return '—'
  const t = Math.round(s)
  if (t < 60) return `${t}s`
  if (t < 3600) return `${Math.floor(t / 60)}m ${String(t % 60).padStart(2, '0')}s`
  return `${Math.floor(t / 3600)}h ${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}m`
}
