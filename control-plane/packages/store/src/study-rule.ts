/**
 * A study's rule, and the configs it becomes (docs/internal/studies.md, "The rule
 * becomes configs"). Dependency-free, so the New study dialog previews the same
 * configs, and the same estimate, that creating the study makes.
 *
 * A rule is entries, each a `match` and the candidate models for it, and the
 * candidates for Everything else, the default. Every combination of one
 * candidate per entry and one for Everything else is a config, and a config
 * stands alone: its rules are the entries, each with its one model, and its
 * default is Everything else's model. Nothing of the base routing's lists is
 * in it, so a turn no entry matches (a harness's title or security-monitor
 * prompt too) goes to Everything else, and nothing stands behind that: a
 * request its model can't serve fails, as it would if the config were
 * published. Only the block's settings (the EV knobs, `model_id`) are the
 * published ones.
 *
 * A rule with no entries makes configs of one model each: every turn goes to
 * Everything else's candidate. Such a config runs as that model, as a
 * one-model baseline does, with no draft, so a study of models alone needs no
 * published routing (docs/internal/local-session-import.md, piece 9).
 *
 * The baseline is never run twice: a config equal to it is left out. The base
 * routing is the baseline's alone, when the baseline is the current routing;
 * otherwise the baseline is one model.
 */
import { checkFilters, type FilterSignal } from './signal-filters'

/** Configs a study may run besides its baseline: a guard, not the deferred cost work. */
export const MAX_STUDY_CONFIGS = 8
/** Runs (sessions × configs, the baseline included), as a replay run caps its cells. */
export const MAX_STUDY_RUNS = 1000
/** Lower per-study run cap and active-study concurrency cap for non-admin creators. */
export const MAX_NON_ADMIN_STUDY_RUNS = 100
export const MAX_NON_ADMIN_ACTIVE_STUDIES = 2
/** Default and upper bound for skipping long sessions under random sampling. */
export const DEFAULT_MAX_MESSAGES = 15
export const MAX_STUDY_MESSAGES = 10_000

export interface StudyEntry {
  /** As a routing rule's `match`: signal name to values. */
  match: Record<string, string[]>
  /** One config per candidate, each a gateway model id. */
  candidates: string[]
}

export interface StudyRule {
  rules: StudyEntry[]
  /**
   * Candidates for Everything else, the default. Required unless an entry is for all signals, which is kept
   * as Everything else (`checkStudyRule`): a kept rule always has them.
   */
  default: string[] | null
}

/**
 * The reasoning efforts a config's runs may start their harness with (AL-270): every harness is given the one
 * rung, and the gateway rounds it to what each model a turn routes to declares (`rung_for`). Claude Code's own
 * ladder; null is the harness's own default.
 */
export const STUDY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type StudyEffort = (typeof STUDY_EFFORTS)[number]

/** A study's efforts: the baseline's, and the one every candidate runs at. */
export interface StudyEfforts {
  baseline: StudyEffort | null
  candidates: StudyEffort | null
}

const NO_EFFORT: StudyEfforts = { baseline: null, candidates: null }

/** A config's label with its effort, when it has one. */
export function effortLabel(label: string, effort: StudyEffort | null): string {
  return effort ? `${label} · effort ${effort}` : label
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

/** The base routing a current-routing baseline runs: the published lists, unless the study gives its own. */
export type StudyBase = {
  default: string[]
  rules: RoutingRule[]
}

/** What a study's configs are compared with: the current routing, or one model for the whole session. */
export type Baseline = { routing: true } | { model: string }

export interface PlannedConfig {
  choice: Choice
  /** The choice as a routing of its own, with the settings of the block it was made from. */
  routing: RoutingBlock
  /** Its one model, when the rule has no entries: it runs as that model, with no draft. Null for a draft. */
  model: string | null
  /** The candidates' effort; null is the harness's own. */
  effort: StudyEffort | null
  label: string
  /**
   * It runs as the base does: the same rules, in any order, the same default, and the baseline's effort. A
   * config at another effort than the baseline's is never the base, whatever it routes by.
   */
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

/** One choice as a routing of its own: its entries and its default, and the block's settings. */
export function placeChoice(block: RoutingBlock, rule: StudyRule, choice: Choice): RoutingBlock {
  const rules: RoutingRule[] = rule.rules.map((entry, i) => ({ match: entry.match, models: [choice.rules[i]!] }))
  return { ...block, rules, default: choice.default ? [choice.default] : [] }
}

/** The same routing: the same default, and the same rules whatever their order, since the narrowest match wins. */
function sameRouting(a: RoutingBlock, b: RoutingBlock): boolean {
  const core = (r: RoutingBlock) =>
    JSON.stringify({
      default: r.default ?? [],
      rules: (r.rules ?? []).map((x) => JSON.stringify([normal(x.match), x.models])).sort(),
    })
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

/**
 * The rule's configs, each with the settings of `base`, at the candidates'
 * effort, and compared with its lists and the baseline's effort; `base` is
 * null when nothing is published that routes, which a rule with no entries
 * doesn't need. Efforts make no configs of their own. Which of them run is the
 * caller's to decide by the baseline (`sameAsBaseline`).
 */
export function expandStudy(
  base: RoutingBlock | null,
  rule: StudyRule,
  efforts: StudyEfforts = NO_EFFORT,
): { configs: PlannedConfig[] } {
  const effort = efforts.candidates
  return {
    configs: combinations(rule).map((choice) => {
      const routing = placeChoice(base ?? {}, rule, choice)
      const model = rule.rules.length === 0 ? choice.default : null
      return {
        choice,
        routing,
        model,
        effort,
        label: effortLabel(model ?? labelOf(rule, choice), effort),
        sameAsBase: base !== null && effort === efforts.baseline && sameRouting(routing, base),
      }
    }),
  }
}

/**
 * A config that is its baseline, so it isn't run twice: the base routing's own, or the baseline's one model, at the
 * baseline's effort. The baseline's model at another effort is a config of its own.
 */
export function sameAsBaseline(
  config: PlannedConfig,
  baseline: Baseline,
  baselineEffort: StudyEffort | null = null,
): boolean {
  return 'model' in baseline ? config.model === baseline.model && config.effort === baselineEffort : config.sameAsBase
}

/**
 * Whether a study runs a config already (AL-286), as its Add configs dialog
 * previews what it adds: one of its configs routes the same way at the same
 * effort, a model run as itself, a draft by its lists, its rules in any order.
 * The server leaves one out by its identity (`configIdentity`), which also
 * takes in what compiling adds.
 */
export function runsAlready(
  config: PlannedConfig,
  existing: ReadonlyArray<{ model: string | null; lists: StudyBase | null; effort: StudyEffort | null }>,
): boolean {
  return existing.some(
    (c) =>
      c.effort === config.effort &&
      (config.model ? c.model === config.model : c.lists !== null && sameRouting(config.routing, c.lists)),
  )
}

/**
 * Whether a study is routing, made into drafts from the published block and
 * its sessions picked by labelling their turns with the classifier: an entry
 * that names a signal, or the current routing as its baseline. A study of
 * models alone is neither, so it needs no published routing or classifier.
 */
export function routesBySignals(rule: StudyRule, baseline: Baseline): boolean {
  return 'routing' in baseline || rule.rules.some((e) => Object.values(e.match).some((values) => values.length > 0))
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
  return `organization API keys can’t serve ${places.size === 1 ? 'this model' : 'these models'}, so replay runs would fail: ${named}`
}

/**
 * A rule as kept, or why it is refused: candidates for Everything else, since
 * a config has nothing behind it; each entry's match checked against the
 * published signals (`checkFilters`); no two entries with the same match; every
 * candidate a model the organization serves, each named once. Entries may be
 * none: Everything else alone routes every turn to one model.
 *
 * An entry for all signals (a match stating nothing) takes every turn no other
 * entry matches, which is what Everything else is (AL-253): it is kept as
 * Everything else, so Everything else is then given no candidates of its own.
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
  // The entry for all signals, by its number, and its candidates.
  let forAll: { n: number; candidates: string[] } | null = null
  for (const [i, entry] of rule.rules.entries()) {
    const checked = checkFilters(entry.match, signals)
    if ('error' in checked) return checked
    const candidates = candidatesOf(entry.candidates, `entry ${i + 1}`)
    if (!Array.isArray(candidates)) return candidates
    if (!checked.filters) {
      if (forAll) return { error: `entries ${forAll.n} and ${i + 1} are both for all signals` }
      forAll = { n: i + 1, candidates }
      continue
    }
    const key = normal(checked.filters)
    if (seen.has(key)) return { error: `entries ${entryName(checked.filters)} have the same match` }
    seen.add(key)
    rules.push({ match: checked.filters, candidates })
  }
  if (forAll && rule.default?.length) {
    return {
      error: `entry ${forAll.n} is for all signals, which is Everything else: pick its models in one of the two`,
    }
  }
  const fallback = forAll ? forAll.candidates : candidatesOf(rule.default ?? [], 'Everything else')
  if (!Array.isArray(fallback)) return fallback
  // Counted, never made: the product grows as candidates to the power of entries, and making them first is
  // what a request of eight entries can run a process out of memory with. One more than the cap is let
  // through, since a combination equal to the base is dropped when that is the baseline.
  const count = rules.reduce((n, e) => n * e.candidates.length, fallback.length)
  if (count > MAX_STUDY_CONFIGS + 1) {
    return { error: `${count} configs: a study runs at most ${MAX_STUDY_CONFIGS} besides its baseline` }
  }
  return { rule: { rules, default: fallback } }
}

/**
 * The rule the New study dialog's rows make: an entry with nothing picked at
 * all is left out, so a study can set Everything else alone; any other is
 * kept, its unpicked signals dropped, for `checkStudyRule` to judge.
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

/**
 * The baseline a study of models alone starts on: the model its chosen
 * sessions ran on, so its verdict reads as against what was used. Each
 * session's first model to reply (a session's `models` are in the order they
 * first replied), as the first offered model (`provider/model`) that names it:
 * the one most sessions name, the earliest chosen's on a tie. Null when none
 * names a model offered.
 */
export function usualModel(sessions: ReadonlyArray<{ models: string[] }>, offered: string[]): string | null {
  const bare = (id: string) => id.slice(id.lastIndexOf('/') + 1)
  const counts = new Map<string, number>()
  for (const s of sessions) {
    const first = s.models[0]
    const match = first === undefined ? undefined : offered.find((o) => o === first || bare(o) === bare(first))
    if (match) counts.set(match, (counts.get(match) ?? 0) + 1)
  }
  let best: string | null = null
  for (const [model, n] of counts) if (best === null || n > counts.get(best)!) best = model
  return best
}

/**
 * What a replay's agent costs beside the session it replays, at the same prices, before an organization has runs
 * to learn it from (`replayFactor`). Under 1: the simulated user leaves out messages that no longer apply, a run's
 * context stays smaller, and it has none of the breaks that let a session's cache lapse. Set on the high side: a
 * study that costs more than it said is worse than one that costs less.
 */
export const REPLAY_FACTOR = 0.5
/** How far the runs still to make may cost from their estimate, either way: one session's replay varies widely. */
export const ESTIMATE_SPREAD = 1.5
/** How many runs' worth of say the factor it starts from has against the runs seen. */
const FACTOR_PRIOR_RUNS = 10

/**
 * The replay factor, from runs seen: what they cost over what their sessions did, at the runs' models' prices.
 * `prior` holds against a few runs and gives way to many.
 */
export function replayFactor(
  seen: { runs: number; spentUsd: number; originalUsd: number },
  prior: number = REPLAY_FACTOR,
): number {
  if (!(seen.runs > 0 && seen.originalUsd > 0)) return prior
  const held = (seen.originalUsd / seen.runs) * FACTOR_PRIOR_RUNS
  return (seen.spentUsd + prior * held) / (seen.originalUsd + held)
}

/** What a config is priced at (`priceRatio`): its one model, or the model each of its lists tries first. */
export function configModels(model: string | null, lists: { default?: string[]; rules?: RoutingRule[] } | null) {
  if (model) return [model]
  if (!lists) return []
  return [lists.default?.[0], ...(lists.rules ?? []).map((r) => r.models[0])].filter((m) => m !== undefined)
}

/**
 * What a config's models charge for a session's tokens beside what it cost: the mean of theirs in `ratios` (which
 * list a turn takes isn't known before it runs), or 1, the original's own cost, when none has a price.
 */
export function priceRatio(models: string[], ratios: Record<string, number>): number {
  const known = models.map((m) => ratios[m]).filter((r) => r !== undefined)
  return known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1
}

/** Tokens by the kinds a model prices apart: a count of each, or what one of each costs. */
export interface TokenKinds {
  input: number
  output: number
  cacheRead: number
  cacheCreate5m: number
  cacheCreate1h: number
}

/** The tokens of some sessions whose cost is known, and that cost. */
export interface TokenMix {
  usd: number
  tokens: TokenKinds
}

/**
 * The tokens behind `meanSessionCost`, each session weighed as it is there: those given by hand at their own, and
 * the random ones at the range's, scaled to how many there are. A session whose cost isn't known is left out.
 */
export function plannedMix(input: {
  chosen: ReadonlyArray<{ costUsd: number | null; tokens: TokenKinds }>
  atRandom: number
  rangeMeanUsd: number | null
  rangeMix: TokenMix | null
}): TokenMix {
  const parts = input.chosen.flatMap((s) => (s.costUsd === null ? [] : [{ usd: s.costUsd, tokens: s.tokens, of: 1 }]))
  const { rangeMix, rangeMeanUsd } = input
  if (rangeMix && rangeMeanUsd !== null && rangeMix.usd > 0) {
    parts.push({ ...rangeMix, of: (input.atRandom * rangeMeanUsd) / rangeMix.usd })
  }
  const sum = (of: (p: (typeof parts)[number]) => number) => parts.reduce((n, p) => n + of(p) * p.of, 0)
  return {
    usd: sum((p) => p.usd),
    tokens: {
      input: sum((p) => p.tokens.input),
      output: sum((p) => p.tokens.output),
      cacheRead: sum((p) => p.tokens.cacheRead),
      cacheCreate5m: sum((p) => p.tokens.cacheCreate5m),
      cacheCreate1h: sum((p) => p.tokens.cacheCreate1h),
    },
  }
}

/**
 * What each model charges for a mix's tokens beside what they cost (`priceRatio`), from `prices`, what it charges
 * for one token of each kind. None when the mix has no cost or no tokens to go by.
 */
export function priceRatios(mix: TokenMix, prices: Record<string, TokenKinds>): Record<string, number> {
  const kinds = Object.keys(mix.tokens) as Array<keyof TokenKinds>
  if (!(mix.usd > 0 && kinds.some((k) => mix.tokens[k] > 0))) return {}
  return Object.fromEntries(
    Object.entries(prices).map(([model, price]) => [
      model,
      kinds.reduce((usd, k) => usd + mix.tokens[k] * price[k], 0) / mix.usd,
    ]),
  )
}

export interface StudyEstimate {
  /** Every run it makes, those done included. */
  runs: number
  /** The configs' own calls. */
  agentsUsd: number | null
  /** The simulated user, the environment agent and grading. */
  supportUsd: number | null
  /** With what else was spent. */
  totalUsd: number | null
  /** The total with the agents' runs still to make costing `ESTIMATE_SPREAD` times less, and more. */
  lowUsd: number | null
  highUsd: number | null
}

/**
 * What a study will cost: what it has spent, and for the runs still to make, their sessions' own costs at their
 * configs' prices (`originalUsd`), scaled to a replay's, plus replay's support agents and grading at their means
 * per run. A part with no mean is left out of the total, which is null only with neither. Judging counts once
 * spent; it is not estimated.
 */
export function estimateOf(input: {
  spent: { runs: number; agentsUsd: number; supportUsd: number; otherUsd: number }
  rest: { runs: number; originalUsd: number | null }
  replayFactor: number
  gradeUsd: number | null
  replayUsd: number | null
}): StudyEstimate {
  const { spent, rest } = input
  const unknown = input.gradeUsd === null && input.replayUsd === null
  const agents = rest.runs === 0 ? 0 : rest.originalUsd === null ? null : rest.originalUsd * input.replayFactor
  const support = rest.runs === 0 ? 0 : unknown ? null : ((input.gradeUsd ?? 0) + (input.replayUsd ?? 0)) * rest.runs
  const sure = spent.agentsUsd + spent.supportUsd + spent.otherUsd + (support ?? 0)
  const total = (more: number) => (agents === null && support === null ? null : sure + more)
  return {
    runs: spent.runs + rest.runs,
    agentsUsd: agents === null ? null : spent.agentsUsd + agents,
    supportUsd: support === null ? null : spent.supportUsd + support,
    totalUsd: total(agents ?? 0),
    lowUsd: total((agents ?? 0) / ESTIMATE_SPREAD),
    highUsd: total((agents ?? 0) * ESTIMATE_SPREAD),
  }
}

/** What a study's runs will cost before any is made: every one of `sessions` on each config, one `priceRatios` each. */
export function studyEstimate(input: {
  meanSessionUsd: number | null
  /**
   * How many sessions. Which of their runs another study's stand in for (AL-245) is known only once they are kept,
   * so this is of every run it could make.
   */
  sessions: number
  /** Each config's `priceRatio`, the baseline's included. */
  priceRatios: number[]
  replayFactor: number
  gradeUsd: number | null
  replayUsd: number | null
}): StudyEstimate {
  const each = input.priceRatios.reduce((a, b) => a + b, 0)
  return estimateOf({
    ...input,
    spent: { runs: 0, agentsUsd: 0, supportUsd: 0, otherUsd: 0 },
    rest: {
      runs: input.sessions * input.priceRatios.length,
      originalUsd: input.meanSessionUsd === null ? null : input.meanSessionUsd * input.sessions * each,
    },
  })
}

/**
 * A study's mean session cost before it has kept any (AL-258): the sessions it
 * was given by hand at their own costs, and those it picks at random at its
 * range's mean. A cost not known is left out, so this is null only when none
 * is.
 */
export function meanSessionCost(input: {
  chosenUsd: ReadonlyArray<number | null>
  atRandom: number
  rangeMeanUsd: number | null
}): number | null {
  const known = input.chosenUsd.filter((c): c is number => c !== null)
  let total = known.reduce((a, b) => a + b, 0)
  let n = known.length
  if (input.atRandom > 0 && input.rangeMeanUsd !== null) {
    total += input.rangeMeanUsd * input.atRandom
    n += input.atRandom
  }
  return n ? total / n : null
}
