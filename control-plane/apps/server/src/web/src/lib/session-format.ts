/**
 * Shared formatting helpers for `Sessions.tsx` and `sessions/drawer.ts`.
 *
 * Kept free of `@/` path aliases so `sessions/drawer.test.ts` can import
 * `drawer.ts` directly in Node Vitest.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/**
 * Formats a session's USD spend:
 * - `null` / `undefined` → `'—'` (spend not recorded)
 * - `(0, 0.01)` → `'<$0.01'` (sub-cent spend)
 * - otherwise `$X,XXX.XX` with thousands separators
 */
export function formatSessionSpend(costUsd: number | null | undefined): string {
  if (costUsd == null) return '—'
  const n = Number(costUsd)
  if (!Number.isFinite(n)) return '—'
  if (n > 0 && n < 0.01) return '<$0.01'
  return (
    '$' +
    n.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  )
}

/** Human-readable elapsed duration between `startedAt` and `endedAt` (`45s`, `14m`, `1h 20m`), or `null`. */
export function formatSessionDuration(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
): string | null {
  if (!startedAt || !endedAt) return null
  const ms = new Date(endedAt).getTime() - new Date(startedAt).getTime()
  if (!Number.isFinite(ms) || ms < 0) return null
  const sec = Math.round(ms / 1000)
  if (sec < 60) return sec <= 0 ? '<1s' : `${sec}s`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}m`
  const hrs = Math.floor(min / 60)
  const remMin = min % 60
  if (hrs < 24) return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`
  const days = Math.floor(hrs / 24)
  const remHrs = hrs % 24
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`
}

/** Local calendar date + time (`Dec 5, 2:40 PM`, or `Dec 5, 2025, 2:40 PM` for prior years). */
export function formatSessionStarted(iso: string | null | undefined, nowYear = new Date().getFullYear()): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10)
  const mon = MONTHS[d.getMonth()]
  const day = d.getDate()
  const yr = d.getFullYear()
  const h24 = d.getHours()
  const h12 = h24 % 12 || 12
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ampm = h24 < 12 ? 'AM' : 'PM'
  const datePart = yr === nowYear ? `${mon} ${day}` : `${mon} ${day}, ${yr}`
  return `${datePart}, ${h12}:${mm} ${ampm}`
}

/** Full local timestamp (`Dec 5, 2026, 2:40:12 PM`) for tooltips and the Summary tab. */
export function formatSessionStartedFull(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const mon = MONTHS[d.getMonth()]
  const day = d.getDate()
  const yr = d.getFullYear()
  const h24 = d.getHours()
  const h12 = h24 % 12 || 12
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const ampm = h24 < 12 ? 'AM' : 'PM'
  return `${mon} ${day}, ${yr}, ${h12}:${mm}:${ss} ${ampm}`
}

/** Compact tail of a local working directory when no git remote repo was recorded. */
export function shortWorkingDir(cwd: string | null | undefined): string | null {
  if (!cwd) return null
  const parts = cwd.replace(/\\/g, '/').split('/').filter(Boolean)
  if (!parts.length) return null
  return parts.slice(-2).join('/')
}
