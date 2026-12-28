/**
 * Pure state and formatting helpers for the study creation / modification
 * modals (`NewStudy`, `AddConfigs`, `AddSessions`).
 *
 * Kept free of runtime `@/` path aliases so Vitest can import this module
 * directly in Node.
 */
import { DEFAULT_MAX_MESSAGES, MAX_STUDY_MESSAGES, unservedModels, type StudyBase } from '../../lib/study-rule'

export interface FormattedModelOption {
  /** Full `<provider>/<model>` reference sent to the API. */
  ref: string
  /** Bare model ID (`claude-sonnet-4-6`). */
  model: string
  /** Provider prefix (`anthropic-api`), or null if unprefixed. */
  provider: string | null
  /** True when >= 2 offered models share the same bare `model` ID. */
  disambiguate: boolean
  /** Compact human-scannable label (`claude-sonnet-4-6`, or `claude-sonnet-4-6 · bedrock` when ambiguous). */
  label: string
}

export function splitModelRef(ref: string): { provider: string | null; model: string } {
  const slash = ref.indexOf('/')
  if (slash < 0) return { provider: null, model: ref }
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) }
}

function bareOf(ref: string): string {
  return splitModelRef(ref).model
}

/**
 * Strips redundant `<provider>/` prefixes when each bare model ID is unique,
 * while retaining `· <provider>` whenever two connected providers offer the
 * same bare model ID.
 */
export function formatModelChoices(models: readonly string[]): FormattedModelOption[] {
  const counts = new Map<string, number>()
  for (const ref of models) {
    const { model } = splitModelRef(ref)
    counts.set(model, (counts.get(model) ?? 0) + 1)
  }
  return models.map((ref) => {
    const { provider, model } = splitModelRef(ref)
    const disambiguate = Boolean(provider && (counts.get(model) ?? 0) > 1)
    return {
      ref,
      model,
      provider,
      disambiguate,
      label: disambiguate ? `${model} · ${provider}` : model,
    }
  })
}

/**
 * Filters candidate model choices while keeping any already-selected models
 * that no longer match the active filter query visible in a separate strip so
 * selections never disappear out of view.
 */
export function filterCandidateChoices(params: {
  choices: readonly FormattedModelOption[]
  selected: readonly string[]
  excluded?: ReadonlySet<string>
  query: string
}): {
  visible: FormattedModelOption[]
  pinnedSelected: FormattedModelOption[]
  availableCount: number
} {
  const { choices, selected, excluded, query } = params
  const selectedSet = new Set(selected)
  const pool = choices.filter((c) => !excluded?.has(c.ref) || selectedSet.has(c.ref))
  const q = query.trim().toLowerCase()
  if (!q) {
    return { visible: pool, pinnedSelected: [], availableCount: pool.length }
  }
  const matches = (c: FormattedModelOption) => c.ref.toLowerCase().includes(q) || c.label.toLowerCase().includes(q)
  const visible = pool.filter(matches)
  const visibleRefs = new Set(visible.map((c) => c.ref))
  const pinnedSelected = pool.filter((c) => selectedSet.has(c.ref) && !visibleRefs.has(c.ref))
  return { visible, pinnedSelected, availableCount: pool.length }
}

/**
 * Removes `baselineModel` from `candidates` when baseline and candidates share
 * the same reasoning effort in model-comparison mode, preventing accidental
 * self-comparison errors when the baseline auto-matches selected sessions.
 */
export function pruneBaselineCollision(
  candidates: readonly string[],
  baselineModel: string,
  sameEffort: boolean,
): string[] {
  if (!sameEffort || !baselineModel) return [...candidates]
  if (!candidates.includes(baselineModel)) return [...candidates]
  return candidates.filter((m) => m !== baselineModel)
}

/**
 * Auto-generated study name until the user edits the name input:
 * - 1 hand-picked session: names the session task (`Fix OAuth redirect · Dec 9`)
 * - Model comparison with candidates picked: names the matchup (`gpt-5.4 vs claude-sonnet-4-6 · Dec 9`
 *   or `gpt-5.4 +2 vs claude-sonnet-4-6 · Dec 9`)
 * - Otherwise falls back to `Model comparison · Dec 9` / `Routing study · Dec 9`.
 */
export function suggestedStudyName(params: {
  sessions: ReadonlyArray<{ title?: string | null; firstPrompt?: string | null }>
  bySignals: boolean
  candidates?: readonly string[]
  baselineModel?: string | null
  dayLabel?: string
}): string {
  const day = params.dayLabel ?? new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

  if (params.sessions.length === 1) {
    const raw = (params.sessions[0]!.title ?? params.sessions[0]!.firstPrompt ?? '').replace(/\s+/g, ' ').trim()
    if (raw) {
      const clipped = raw.length > 44 ? `${raw.slice(0, 44)}…` : raw
      return `${clipped} · ${day}`
    }
  }

  if (!params.bySignals) {
    const base = params.baselineModel?.trim() || null
    const distinct = (params.candidates ?? []).filter((m) => m && m !== base)
    if (distinct.length >= 1) {
      const head = bareOf(distinct[0]!)
      const lhs = distinct.length === 1 ? head : `${head} +${distinct.length - 1}`
      return base ? `${lhs} vs ${bareOf(base)} · ${day}` : `${lhs} · ${day}`
    }
  }

  return `${params.bySignals ? 'Routing study' : 'Model comparison'} · ${day}`
}

/**
 * True when the published baseline routing references pass-through subscription
 * or disabled models that organization API keys cannot serve during replay.
 */
export function baseHasUnservedModels(base: StudyBase | null, servableModels: readonly string[]): boolean {
  if (!base) return false
  return unservedModels([base], [...servableModels]) !== null
}

/** Sensible initial random session count when opening `+ Sample random sessions`. */
export function defaultRandomSampleCount(pickable: number | null | undefined): number {
  if (pickable != null && pickable > 0) return Math.min(5, pickable)
  return 5
}

/**
 * Initial checkbox and number input state for `"Skip sessions longer than [15] messages"`:
 * checked at 15 by default for new studies and existing studies that only had hand-chosen
 * sessions so far; otherwise mirrors the study's active random-sampling setting.
 */
export function initialMaxMessagesState(study?: {
  sessionsWanted: number
  sessionsChosen: number
  maxMessages: number | null
}): { skipLong: boolean; maxMessages: string } {
  if (!study || study.sessionsWanted <= study.sessionsChosen) {
    return { skipLong: true, maxMessages: String(DEFAULT_MAX_MESSAGES) }
  }
  return {
    skipLong: study.maxMessages !== null,
    maxMessages: String(study.maxMessages ?? DEFAULT_MAX_MESSAGES),
  }
}

/**
 * Parses the message cap to send on study creation or add-sessions:
 * `null` when random sampling or `skipLong` is off, `{ value: n }` for an integer
 * in `[1, MAX_STUDY_MESSAGES]`, or `{ invalid: true }` otherwise.
 */
export function resolveMaxMessages(params: {
  randomCount: number
  skipLong: boolean
  rawMaxMessages: string
}): { value: number | null } | { invalid: true } {
  if (params.randomCount <= 0 || !params.skipLong) return { value: null }
  const trimmed = params.rawMaxMessages.trim()
  if (!/^\d+$/.test(trimmed)) return { invalid: true }
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < 1 || n > MAX_STUDY_MESSAGES) return { invalid: true }
  return { value: n }
}

/**
 * Remaining sessions available to sample at random under `maxMessages`: uninspected
 * sessions in range (`sessionsLeft`) plus any sessions previously skipped solely for
 * length (`tooLongTurns`) that now fit within `maxMessages` (or all of them when `null`).
 */
export function remainingRandomSessions(params: {
  sessionsLeft: number
  tooLongTurns?: readonly number[]
  maxMessages: number | null
}): number {
  const turns = params.tooLongTurns ?? []
  const reopened = params.maxMessages === null ? turns.length : turns.filter((t) => t <= params.maxMessages!).length
  return params.sessionsLeft + reopened
}
