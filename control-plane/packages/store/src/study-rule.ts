/**
 * A study's rule, and the configs it becomes (docs/studies.md, "The rule
 * becomes configs"). Dependency-free, so the New study dialog previews the same
 * configs, and the same estimate, that creating the study makes.
 *
 * A rule is entries, each a `match` and the candidate models for it, and
 * optionally candidates for the default. Every combination of one candidate
 * per entry (and one for the default) is a config: the base routing with the
 * entries put in place. The base is the published block when the study is
 * made, with its lists replaced by the study's own when it gives them. So
 * configs differ from the base, and from one another, only where the rule
 * says, and each is what publishing the rule over the base would serve.
 *
 * - An entry whose `match` is a base rule's (the same signals and values, in
 *   any order) takes that rule's place; any other is added. Narrowest match
 *   still wins, so a narrower base rule keeps its turns. An entry that
 *   overlaps a base rule without nesting in it is the validator's to refuse
 *   (`AmbiguousRules`).
 * - A rule's candidate is one model: its list has no fallback of its own, and
 *   a turn it can't serve goes to the default, as any rule's does.
 * - The default's candidate goes first, with the base's default behind it.
 *   The default is the safe list: it takes what no other list can serve, and
 *   when nothing in it can either, the request goes to its first model anyway
 *   (`Routing::default_route`). A lone small-window model there would break
 *   runs on the configuration rather than measure it.
 */
import { checkFilters, type FilterSignal } from './signal-filters'

/** Configs a study may run besides its baseline: a guard, not the deferred cost work. */
export const MAX_STUDY_CONFIGS = 8
/** Runs (sessions × configs, the baseline included), as a replay run caps its cells. */
export const MAX_STUDY_RUNS = 1000

export interface StudyEntry {
  /** As a routing rule's `match`: signal name to values. */
  match: Record<string, string[]>
  /** One config per candidate, each a gateway model id. */
  candidates: string[]
}

export interface StudyRule {
  rules: StudyEntry[]
  /** Candidates for the default list; null leaves the base's. */
  default: string[] | null
}

/** What a config took: a model per entry, in order, and the default's. */
export interface Choice {
  rules: string[]
  default: string | null
}

export interface RoutingRule {
  match: Record<string, string[]>
  models: string[]
}

/** A routing block, as compile writes it: what is read here, and everything else carried through. */
export type RoutingBlock = Record<string, unknown> & {
  default?: string[]
  rules?: RoutingRule[]
}

/** The lists every config of a study is built from: the published routing's, unless the study gives its own. */
export type StudyBase = {
  default: string[]
  rules: RoutingRule[]
}

export interface PlannedConfig {
  choice: Choice
  /** The base with the choice in place. */
  routing: RoutingBlock
  label: string
  /** Its routing is the base's own: every candidate is what the base already names there. */
  sameAsBase: boolean
}

/** A match as compared: stated signals only, by name, each one's values sorted and once. */
function normal(match: Record<string, string[]>): string {
  const kept = Object.keys(match)
    .filter((k) => (match[k] ?? []).length > 0)
    .sort()
    .map((k) => [k, [...new Set(match[k])].sort()])
  return JSON.stringify(kept)
}

/** An entry's name in a config's label: its values, signal by signal in name order. */
export function entryName(match: Record<string, string[]>): string {
  return Object.keys(match)
    .sort()
    .filter((k) => (match[k] ?? []).length > 0)
    .map((k) => match[k]!.join(', '))
    .join(' + ')
}

/** The base with one choice in place. */
export function placeChoice(base: RoutingBlock, rule: StudyRule, choice: Choice): RoutingBlock {
  const rules: RoutingRule[] = (base.rules ?? []).map((r) => ({ ...r }))
  rule.rules.forEach((entry, i) => {
    const model = choice.rules[i]!
    const at = rules.findIndex((r) => normal(r.match) === normal(entry.match))
    if (at >= 0) rules[at] = { ...rules[at]!, models: [model] }
    else rules.push({ match: entry.match, models: [model] })
  })
  const safe = base.default ?? []
  const fallback = choice.default ? [choice.default, ...safe.filter((m) => m !== choice.default)] : safe
  return { ...base, rules, default: fallback }
}

function sameRouting(a: RoutingBlock, b: RoutingBlock): boolean {
  const core = (r: RoutingBlock) =>
    JSON.stringify({ default: r.default ?? [], rules: (r.rules ?? []).map((x) => [normal(x.match), x.models]) })
  return core(a) === core(b)
}

function labelOf(rule: StudyRule, choice: Choice): string {
  const parts = rule.rules.map((e, i) => `${entryName(e.match)}: ${choice.rules[i]}`)
  if (choice.default) parts.push(`default: ${choice.default}`)
  return parts.join(' · ')
}

/** Every combination, in candidate order: the first entry's candidates vary slowest. */
function combinations(rule: StudyRule): Choice[] {
  let out: Choice[] = [{ rules: [], default: null }]
  for (const entry of rule.rules) {
    out = out.flatMap((c) => entry.candidates.map((m) => ({ rules: [...c.rules, m], default: null })))
  }
  if (rule.default) {
    out = out.flatMap((c) => rule.default!.map((m) => ({ ...c, default: m })))
  }
  return out
}

/** The rule's configs over this base. Which of them run is the caller's to decide by the baseline. */
export function expandStudy(base: RoutingBlock, rule: StudyRule): { configs: PlannedConfig[] } {
  return {
    configs: combinations(rule).map((choice) => {
      const routing = placeChoice(base, rule, choice)
      return { choice, routing, label: labelOf(rule, choice), sameAsBase: sameRouting(routing, base) }
    }),
  }
}

/**
 * Why configs can't run on the Mining key, or null: each model in their lists
 * that is not `offered`, with where it sits (`default`, `rule coding:review`).
 * `offered` is `miningModels`, the models of providers with a credential of
 * their own. A provider that only passes each caller's own through (a
 * subscription) serves the Mining key nothing, so a run would be refused
 * every turn routed there.
 */
export function unservedModels(blocks: RoutingBlock[], offered: string[]): string | null {
  const served = new Set(offered)
  const places = new Map<string, Set<string>>()
  const note = (models: string[] | undefined, where: string) => {
    for (const m of models ?? []) {
      if (!served.has(m)) places.set(m, (places.get(m) ?? new Set()).add(where))
    }
  }
  for (const block of blocks) {
    note(block.default, 'default')
    for (const r of block.rules ?? []) note(r.models, `rule ${entryName(r.match)}`)
  }
  if (places.size === 0) return null
  const named = [...places].map(([m, where]) => `${m} (${[...where].join(', ')})`).join('; ')
  return `the Mining key can’t be served ${places.size === 1 ? 'this model' : 'these models'}, so its runs would be refused: ${named}`
}

/**
 * A rule as kept, or why it is refused: at least one entry or a default; each
 * entry's match checked as a dataset's filters are (`checkFilters`) and
 * stating something; no two entries with the same match; every candidate a
 * model the organization serves, each named once.
 */
export function checkStudyRule(
  rule: StudyRule,
  signals: FilterSignal[],
  offered: string[],
): { rule: StudyRule } | { error: string } {
  const served = new Set(offered)
  const candidatesOf = (models: string[], where: string): string[] | { error: string } => {
    if (models.length === 0) return { error: `${where} needs at least one candidate` }
    const unserved = models.filter((m) => !served.has(m))
    if (unserved.length) {
      return { error: `not a model this organization’s published configuration serves: ${unserved.join(', ')}` }
    }
    return [...new Set(models)]
  }
  const rules: StudyEntry[] = []
  const seen = new Set<string>()
  for (const [i, entry] of rule.rules.entries()) {
    const checked = checkFilters(entry.match, signals)
    if ('error' in checked) return checked
    if (!checked.filters) return { error: `entry ${i + 1} matches nothing: give it a signal value` }
    const key = normal(checked.filters)
    if (seen.has(key)) return { error: `entries ${entryName(checked.filters)} have the same match` }
    seen.add(key)
    const candidates = candidatesOf(entry.candidates, `entry ${i + 1}`)
    if (!Array.isArray(candidates)) return candidates
    rules.push({ match: checked.filters, candidates })
  }
  let fallback: string[] | null = null
  if (rule.default !== null) {
    const candidates = candidatesOf(rule.default, 'the default')
    if (!Array.isArray(candidates)) return candidates
    fallback = candidates
  }
  if (rules.length === 0 && !fallback) return { error: 'a study needs an entry, or candidates for the default' }
  // Counted, never made: the product grows as candidates to the power of entries, and making them first is
  // what a request of eight entries can run a process out of memory with. One more than the cap is let
  // through, since a combination equal to the base is dropped when that is the baseline.
  const count = rules.reduce((n, e) => n * e.candidates.length, fallback?.length ?? 1)
  if (count > MAX_STUDY_CONFIGS + 1) {
    return { error: `${count} configs: a study runs at most ${MAX_STUDY_CONFIGS} besides its baseline` }
  }
  return { rule: { rules, default: fallback } }
}

/**
 * The rule the New study dialog's rows make: an entry with nothing picked at
 * all is left out, so a study can set the default alone; any other is kept,
 * its unpicked signals dropped, for `checkStudyRule` to judge.
 */
export function ruleOf(entries: StudyEntry[], fallback: string[]): StudyRule {
  const rules = entries
    .map((e) => ({
      match: Object.fromEntries(Object.entries(e.match).filter(([, values]) => values.length > 0)),
      candidates: e.candidates,
    }))
    .filter((e) => Object.keys(e.match).length > 0 || e.candidates.length > 0)
  return { rules, default: fallback.length ? fallback : null }
}

export interface StudyEstimate {
  runs: number
  /** The candidates' own calls: a mean session's cost for every run. */
  agentsUsd: number | null
  /** The simulated user, the environment agent and grading: replay's means per cell, for every run. */
  supportUsd: number | null
  totalUsd: number | null
}

/**
 * What a study will cost, before it runs: every run (sessions × configs, the
 * baseline included) costs a mean session's own, plus replay's support agents
 * and grading per cell. A part with no mean is left out of the total, which
 * is null only with neither: before any replay, the sessions' own cost is the
 * estimate.
 */
export function studyEstimate(input: {
  meanSessionUsd: number | null
  sessions: number
  /** The baseline included. */
  configs: number
  gradeUsd: number | null
  replayUsd: number | null
}): StudyEstimate {
  const runs = input.sessions * input.configs
  const agentsUsd = input.meanSessionUsd === null ? null : input.meanSessionUsd * runs
  const perRun =
    input.gradeUsd === null && input.replayUsd === null ? null : (input.gradeUsd ?? 0) + (input.replayUsd ?? 0)
  const supportUsd = perRun === null ? null : perRun * runs
  const totalUsd = agentsUsd === null && supportUsd === null ? null : (agentsUsd ?? 0) + (supportUsd ?? 0)
  return { runs, agentsUsd, supportUsd, totalUsd }
}
