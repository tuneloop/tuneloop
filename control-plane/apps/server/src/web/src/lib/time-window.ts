/**
 * The time window a page lists over: the Sessions page's presets and custom
 * range, shared with the Artifacts page.
 */
export type Win = '7' | '14' | '30' | '90' | 'all' | 'custom'

export const WINDOWS: ReadonlyArray<{ value: Win; label: string }> = [
  { value: '7', label: '7d' },
  { value: '14', label: '14d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: 'all', label: 'All' },
  { value: 'custom', label: 'Custom' },
]

export interface TimeWindow {
  win: Win
  /** A custom window's days, `yyyy-mm-dd`, local time. */
  from: string
  to: string
}

const DAY_MS = 24 * 60 * 60 * 1000

/** The API's window: presets count back from now, a custom range is whole local days, All is none. */
export function windowRange(w: TimeWindow, now = Date.now()): { from?: string; to?: string } {
  if (w.win === 'custom') {
    return {
      from: w.from ? new Date(`${w.from}T00:00:00`).toISOString() : undefined,
      to: w.to ? new Date(`${w.to}T23:59:59.999`).toISOString() : undefined,
    }
  }
  if (w.win === 'all') return {}
  return { from: new Date(now - Number(w.win) * DAY_MS).toISOString(), to: new Date(now).toISOString() }
}

/** A `win` read from a URL, or the page's default when it names none. */
export function readWin(raw: string | null, hasRange: boolean, fallback: Win): Win {
  const win = (raw as Win) || (hasRange ? 'custom' : fallback)
  return WINDOWS.some((w) => w.value === win) ? win : fallback
}
