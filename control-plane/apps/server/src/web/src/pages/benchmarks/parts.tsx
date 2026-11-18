/**
 * What the Session Replay pages share: a page's header (where it sits, its
 * name, chips and facts, its actions) and the row of links to its sections, a
 * section, and how dates and money read. Enterprise's `replay/head.ts`,
 * `crumbs.ts` and `fmt.ts`, in the control plane's look.
 */
import { ApiError } from '@/lib/api'
import { cn } from '@/lib/utils'

/** How often a page whose study is still running is read again. */
export const POLL_MS = 4000

/**
 * A failure worth trying again: the server unreachable or failing, as across a
 * deploy, rather than refusing. A refusal (signed out, not permitted) will say
 * the same thing next time.
 */
export const transient = (e: unknown) => !(e instanceof ApiError) || e.status >= 500

/** Shown beside what the page last read while it tries again. */
export function Reconnecting() {
  return <span className="text-[12px] italic text-muted-fg">reconnecting…</span>
}

/** Task types, with a short name (enterprise's). */
const TYPES: ReadonlyArray<[string, string]> = [
  ['coding:explore', 'Explore'],
  ['coding:plan', 'Plan'],
  ['coding:implement', 'Implement'],
  ['coding:debug', 'Debug'],
  ['coding:review', 'Review'],
  ['coding:testing', 'Testing'],
  ['writing:doc', 'Doc'],
  ['writing:email', 'Email'],
  ['writing:summary', 'Summary'],
  ['strategy', 'Strategy'],
  ['model_training', 'Model training'],
  ['other', 'Other'],
]
export const typeName = (type: string) => TYPES.find((t) => t[0] === type)?.[1] ?? type

/** A plain chip: a complexity, a kind. */
export function Tag({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        'inline-block whitespace-nowrap rounded-full border border-border bg-muted px-2 py-px text-[12px] text-muted-fg',
        className,
      )}
    >
      {children}
    </span>
  )
}

export function day(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

/**
 * When a study's sessions started, in words. `until` is exclusive, so the
 * last day named is the one before it.
 */
export function rangeText(since: string | null, until: string | null): string {
  const last = until ? day(new Date(Date.parse(until) - 1).toISOString()) : ''
  if (since && until) return `sessions from ${day(since)} to ${last}`
  if (since) return `sessions from ${day(since)}`
  if (until) return `sessions to ${last}`
  return 'sessions from any time'
}

export const money = (x: number) => (x > 0 && x < 0.01 ? '<$0.01' : `$${x.toFixed(2)}`)

export { duration, plural } from './fmt'

/** A step above this page: its name, and how to open it. */
export interface Crumb {
  label: string
  go: () => void
}

/**
 * A page's header: the pages above it, its name, what kind of thing it is
 * (chips), the details, quieter, and its actions.
 */
export function PageHead({
  trail,
  title,
  chips,
  facts,
  actions,
}: {
  trail: Crumb[]
  title: React.ReactNode
  chips?: React.ReactNode
  facts?: React.ReactNode[]
  actions?: React.ReactNode
}) {
  const shown = (facts ?? []).filter((f) => f !== null && f !== undefined && f !== false && f !== '')
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] text-muted-fg">
          {trail.map((c, i) => (
            <span key={i} className="flex items-center gap-1.5">
              <button
                type="button"
                className="max-w-[320px] truncate hover:text-primary"
                title={c.label}
                onClick={c.go}
              >
                {c.label}
              </button>
              <span className="text-subtle">/</span>
            </span>
          ))}
        </nav>
        {actions ? <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div> : null}
      </div>
      <h2 className="font-heading text-[21px] font-semibold leading-snug">{title}</h2>
      {chips || shown.length ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-fg">
          {chips}
          {shown.map((f, i) => (
            <span key={i} className="flex items-center gap-2">
              {i > 0 || chips ? <span className="text-subtle">·</span> : null}
              <span>{f}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** Scroll to one of the page's sections. */
export const jumpTo = (id: string) =>
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })

/** Links to the page's sections, under its header; `right`, at the row's end (the page's filter). */
export function OnThisPage({
  sections,
  right,
}: {
  sections: Array<[id: string, label: string]>
  right?: React.ReactNode
}) {
  return (
    <nav
      aria-label="On this page"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-border py-2 text-[13px]"
    >
      {sections.map(([id, label]) => (
        <button key={id} type="button" className="text-muted-fg hover:text-primary" onClick={() => jumpTo(id)}>
          {label}
        </button>
      ))}
      {right ? <span className="ml-auto flex items-center gap-2">{right}</span> : null}
    </nav>
  )
}

/** One section of a page: a heading, a quieter note beside it, and its body. */
export function Section({
  id,
  title,
  sub,
  right,
  children,
}: {
  id?: string
  title: string
  sub?: React.ReactNode
  right?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section id={id} className="flex scroll-mt-4 flex-col gap-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h3 className="font-heading text-[16px] font-semibold">{title}</h3>
        {sub ? <span className="text-[12.5px] text-muted-fg">{sub}</span> : null}
        {right ? <span className="ml-auto">{right}</span> : null}
      </div>
      {children}
    </section>
  )
}

/** A small heading inside a section. */
export function PartHead({ children }: { children: React.ReactNode }) {
  return <div className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-muted-fg">{children}</div>
}

/** A white card around a table, so its rules sit inside a frame. */
export function TableCard({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('overflow-x-auto rounded-panel border border-border bg-surface shadow-card', className)}>
      {children}
    </div>
  )
}

export const th =
  'border-b border-border px-3 py-2 text-left text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg whitespace-nowrap'
export const td = 'border-b border-border px-3 py-2.5 align-middle'

/** A pill for a state: good, middling, bad or none. */
export function Pill({ tone, children }: { tone: 'good' | 'mid' | 'bad' | 'none'; children: React.ReactNode }) {
  const tones = {
    good: 'bg-tint-success text-primary',
    mid: 'bg-tint-warn text-warn',
    bad: 'bg-tint-danger text-danger',
    none: 'bg-tint-neutral text-muted-fg',
  }
  return (
    <span
      className={cn('inline-block whitespace-nowrap rounded-full px-2 py-px text-[11px] font-semibold', tones[tone])}
    >
      {children}
    </span>
  )
}

/** A score's tone, by the verdict's thresholds (resolved from 0.8, partial from 0.4). */
export const scoreTone = (score: number): 'good' | 'mid' | 'bad' =>
  score >= 0.8 ? 'good' : score >= 0.4 ? 'mid' : 'bad'

const BAR = { good: 'bg-primary', mid: 'bg-warn', bad: 'bg-danger' }

/** A score from 0 to 1, as a bar and its value out of 100; a dash when ungraded. */
export function ScoreBar({ score }: { score: number | null }) {
  if (score === null) return <span className="text-[12.5px] italic text-muted-fg">ungraded</span>
  return (
    <span className="inline-flex items-center gap-2">
      <span className="relative inline-block h-1.5 w-16 overflow-hidden rounded-full bg-muted">
        <span
          className={cn('absolute inset-y-0 left-0', BAR[scoreTone(score)])}
          style={{ width: `${Math.round(score * 100)}%` }}
        />
      </span>
      <span className="font-mono text-[12.5px]">{Math.round(score * 100)}</span>
    </span>
  )
}

/** Open a session in the Sessions view, in a new tab. */
export const sessionHref = (id: string) => `/sessions?session=${encodeURIComponent(id)}`
