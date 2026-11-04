/**
 * Sizing a dataset and sampling what it reuses: enterprise's builder
 * (`apps/server/src/shared/replay.ts`: `spread`, `halfWidth`, `tasksFor`, and
 * `builder.ts`'s slice count), over an organization's own signals rather than
 * a fixed type and complexity (docs/dataset-builder.md, "The dialog").
 */

/** One-sided 95%: the question a dataset answers is how far behind a cheaper model could be. */
export const PLAN_Z = 1.645
/** The spread of a per-task gap, in Elo, to plan with before replays give evidence of their own. */
export const DEFAULT_SD = 140
/** The tasks a slice needs before routing weighs it (enterprise's `replay/routing.py` `MIN_TASKS`). */
export const SLICE_MIN = 10

/** The half-width of a gap's interval after `tasks` tasks: z · sd / √tasks (halving it takes four times the tasks). */
export const halfWidth = (tasks: number, sd: number): number => (tasks > 0 ? (PLAN_Z * sd) / Math.sqrt(tasks) : Infinity)
/** The tasks a half-width asks for. */
export const tasksFor = (half: number, sd: number): number => Math.ceil(((PLAN_Z * sd) / half) ** 2)

/** What the sampler reads of a frozen task. */
export interface Sampled {
  id: string
  /** Every signal's value for the task, as it was frozen. */
  labels: Record<string, string>
  repo: string
  sessionId: string
}

/**
 * Whether a task's labels pass a dataset's filters: every signal named has
 * one of its values, and a task with no label for one does not pass. The
 * gateway's `tr_labels_match` (migration 042) is the one the server holds
 * reused tasks by; this is the dialog's preview of it.
 */
export function labelsMatch(labels: Record<string, string>, filters: Record<string, string[]>): boolean {
  return Object.entries(filters).every(([name, values]) => {
    const label = labels[name]
    return label !== undefined && values.includes(label)
  })
}

/** FNV-1a: a fixed order for the sampler, so the same filters give the same sample. */
function order(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0
  return h
}

/**
 * Up to `n` tasks spread across strata -- each combination of the `signals`'
 * values and the repo -- one from each stratum in turn, at most `perSession`
 * from any one session (raised a step at a time only when nothing else is
 * left), each stratum in a fixed order.
 */
export function spread<T extends Sampled>(pool: T[], n: number, signals: string[], perSession = 2): T[] {
  const strata = new Map<string, T[]>()
  for (const t of [...pool].sort((a, b) => order(a.id) - order(b.id) || a.id.localeCompare(b.id))) {
    const key = [...signals.map((s) => t.labels[s] ?? ''), t.repo].join('\n')
    strata.set(key, [...(strata.get(key) ?? []), t])
  }
  const queues = [...strata.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map((e) => e[1])
  const taken: T[] = []
  const per = new Map<string, number>()
  for (let cap = perSession; taken.length < n && queues.some((q) => q.length); cap++) {
    for (let moved = true; moved && taken.length < n; ) {
      moved = false
      for (const q of queues) {
        const i = q.findIndex((t) => (per.get(t.sessionId) ?? 0) < cap)
        if (i < 0) continue
        const t = q.splice(i, 1)[0]!
        per.set(t.sessionId, (per.get(t.sessionId) ?? 0) + 1)
        taken.push(t)
        moved = true
        if (taken.length >= n) break
      }
    }
  }
  return taken
}

/**
 * How many slices a rule could be read on, with `SLICE_MIN` tasks each: each
 * value of each signal, each repo, and the first signal (the task type) by
 * each other one's values. For the seeded signals that is enterprise's type,
 * complexity, repo, and type × complexity.
 */
export function slices(sample: Sampled[], signals: string[]): number {
  const n = new Map<string, number>()
  const add = (k: string) => n.set(k, (n.get(k) ?? 0) + 1)
  const [first, ...others] = signals
  for (const t of sample) {
    for (const s of signals) if (t.labels[s] !== undefined) add(`${s}:${t.labels[s]}`)
    add(`repo:${t.repo}`)
    if (first === undefined || t.labels[first] === undefined) continue
    for (const s of others) if (t.labels[s] !== undefined) add(`${first}:${t.labels[first]}|${s}:${t.labels[s]}`)
  }
  return [...n.values()].filter((v) => v >= SLICE_MIN).length
}
