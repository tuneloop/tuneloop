import type { Draft, ProviderType, Vocabulary } from './api'
import { typeOf } from './providers'
import { usualModel } from './study-rule'

export interface BaselineResolution {
  /** `<provider>/<model>` matching the chosen sessions' usual model, or null when unserved. */
  matched: string | null
  /** Raw model id most common across chosen sessions (even when unserved), for the nudge banner. */
  originalModel: string | null
  /** Default baseline to pre-fill (`matched`, else best servable model). */
  defaultBaseline: string | null
}

export function isReplayProviderType(type: ProviderType): boolean {
  return !type.allow_client_credential && type.billing === 'metered'
}

export function defaultEnabledCatalogModels(type: ProviderType): string[] {
  if (type.custom_upstream_ids) return []
  const decisionOnly = new Set(type.decision_only_models)
  return type.models.filter((m) => !decisionOnly.has(m))
}

/**
 * Models that will be servable by `miningModels()` once the current draft is
 * published: every enabled model on a provider that holds its own credential.
 */
export function servableModelsFromDraft(draft: Draft, vocabulary: Vocabulary | null): string[] {
  const out: string[] = []
  for (const p of draft.rows.providers) {
    const t = vocabulary ? typeOf(vocabulary, p.providerType) : undefined
    if (!p.credentialSet) continue
    if (t && t.allow_client_credential && t.billing === 'subscription') continue
    const decisionOnly = new Set(t?.decision_only_models ?? [])
    for (const m of p.models) {
      if (!decisionOnly.has(m.modelId)) out.push(`${p.providerKey}/${m.modelId}`)
    }
  }
  return [...new Set(out)].sort()
}

function bareModelId(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1)
}

/**
 * Preference tier for support roles (`miningModel`, `simulator`, `environment`,
 * `grader`) and judges:
 *   0 = strong mid-tier workhorse (best quality/cost balance)
 *   1 = frontier heavyweight (high capability, higher cost)
 *   2 = uncategorised / custom model
 *   3 = lightweight / fast / flash / haiku (last resort for grading & judging)
 */
const TIER_1_PATTERNS: readonly RegExp[] = [
  /^claude-sonnet-(5|4)/,
  /^gpt-(6(\.\d+)?|5\.6)-sol$/,
  /^gemini-4-carbon$/,
  /^gemini-3\.1-pro/,
  /^deepseek-v4-pro$/,
  /^qwen3\.8-max$/,
  /^kimi-k3(\.1-pro)?$/,
  /^glm-5\.3$/,
]

const TIER_2_PATTERNS: readonly RegExp[] = [
  /^claude-fable-/,
  /^claude-opus-/,
  /^gpt-6(\.\d+)?-astra$/,
  /^gpt-5\.5$/,
  /^gemini-helium$/,
  /^gemini-4-argon$/,
  /^gemini-4-hydrogen$/,
  /^gemini-4-neon$/,
  /^muse-wonder-/,
  /^muse-spark-/,
  /^grok-4/,
  /^amazon-ergo-/,
]

const TIER_3_PATTERNS: readonly RegExp[] = [/flash/, /lite/, /mini/, /-luna$/, /^claude-haiku-/]

function supportTier(modelRef: string): { tier: number; order: number } {
  const bare = bareModelId(modelRef).toLowerCase()
  const t1 = TIER_1_PATTERNS.findIndex((re) => re.test(bare))
  if (t1 >= 0) return { tier: 0, order: t1 }
  const t2 = TIER_2_PATTERNS.findIndex((re) => re.test(bare))
  if (t2 >= 0) return { tier: 1, order: t2 }
  const t3 = TIER_3_PATTERNS.findIndex((re) => re.test(bare))
  if (t3 >= 0) return { tier: 3, order: t3 }
  return { tier: 2, order: 0 }
}

/**
 * Leading numeric version tuple from a bare model id (e.g. `claude-sonnet-5-5`
 * -> `[5, 5]`, `gpt-6.2-sol` -> `[6, 2]`, `gpt-6-sol` -> `[6]`).
 */
function modelVersion(bare: string): number[] {
  const match = bare.match(/\d+(?:[.-]\d+)*/)
  return match ? match[0].split(/[.-]/).map(Number) : []
}

function compareVersionDesc(a: string, b: string): number {
  const va = modelVersion(bareModelId(a))
  const vb = modelVersion(bareModelId(b))
  const len = Math.max(va.length, vb.length)
  for (let i = 0; i < len; i++) {
    const diff = (vb[i] ?? 0) - (va[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function compareForSupport(a: string, b: string): number {
  const ra = supportTier(a)
  const rb = supportTier(b)
  if (ra.tier !== rb.tier) return ra.tier - rb.tier
  if (ra.order !== rb.order) return ra.order - rb.order
  const ver = compareVersionDesc(a, b)
  if (ver !== 0) return ver
  return a.localeCompare(b)
}

function familyOf(modelRef: string): string {
  const bare = bareModelId(modelRef).toLowerCase()
  if (bare.startsWith('claude-')) return 'claude'
  if (bare.startsWith('gpt-') || bare.startsWith('o1') || bare.startsWith('o3') || bare.startsWith('o4')) return 'gpt'
  if (bare.startsWith('gemini-')) return 'gemini'
  if (bare.startsWith('deepseek-')) return 'deepseek'
  if (bare.startsWith('qwen')) return 'qwen'
  if (bare.startsWith('kimi-')) return 'kimi'
  if (bare.startsWith('glm-')) return 'glm'
  if (bare.startsWith('grok-')) return 'grok'
  if (bare.startsWith('minimax-')) return 'minimax'
  if (bare.startsWith('muse-')) return 'muse'
  return modelRef.split('/')[0] ?? 'other'
}

export function resolveBaseline(sessions: ReadonlyArray<{ models: string[] }>, servable: string[]): BaselineResolution {
  const rawCounts = new Map<string, number>()
  for (const s of sessions) {
    const first = s.models[0]
    if (first) rawCounts.set(first, (rawCounts.get(first) ?? 0) + 1)
  }
  let originalModel: string | null = null
  for (const [m, n] of rawCounts) {
    if (originalModel === null || n > rawCounts.get(originalModel)!) originalModel = m
  }

  const matched =
    originalModel === null
      ? null
      : (servable.find((o) => o === originalModel || bareModelId(o) === bareModelId(originalModel)) ?? null)
  const anySessionMatch = usualModel(sessions, servable)
  const ranked = [...servable].sort(compareForSupport)
  return {
    matched,
    originalModel,
    defaultBaseline: matched ?? anySessionMatch ?? ranked[0] ?? null,
  }
}

export function pickSupportAndJudgeModels(servable: string[]): { miningModel: string; judges: string[] } {
  if (servable.length === 0) return { miningModel: '', judges: [] }
  const ranked = [...servable].sort(compareForSupport)
  const miningModel = ranked[0]!

  // Build a cross-family judge panel from capable (non-Tier-3) models when ≥2 families exist.
  const judgePool = ranked.filter((m) => supportTier(m).tier <= 2)
  const byFamily = new Map<string, string>()
  for (const m of judgePool) {
    const fam = familyOf(m)
    if (!byFamily.has(fam)) byFamily.set(fam, m)
  }
  const judges = byFamily.size >= 2 ? [...byFamily.values()].slice(0, 3) : []
  return { miningModel, judges }
}

export function searchUnconfiguredCatalogModels(
  query: string,
  vocabulary: Vocabulary | null,
  connectedTypeIds: ReadonlySet<string>,
  replayOnly: boolean,
): Array<{ model: string; providerTypes: ProviderType[] }> {
  const q = query.trim().toLowerCase()
  if (!q || !vocabulary) return []

  const map = new Map<string, ProviderType[]>()
  for (const t of vocabulary.provider_type) {
    if (replayOnly && !isReplayProviderType(t)) continue
    if (connectedTypeIds.has(t.id)) continue
    const decisionOnly = new Set(t.decision_only_models)
    for (const m of t.models) {
      if (decisionOnly.has(m)) continue
      if (m.toLowerCase().includes(q) || t.id.toLowerCase().includes(q)) {
        map.set(m, [...(map.get(m) ?? []), t])
      }
    }
  }
  return [...map.entries()].slice(0, 8).map(([model, providerTypes]) => ({ model, providerTypes }))
}

/**
 * Append catalog model(s) the user searched for when connecting a provider to
 * `candidates`, skipping any model that isn't servable, becomes the baseline /
 * sole servable model, is already selected, or would exceed `maxCandidates`.
 */
export function applyAutoSelectedModels(params: {
  providerKey: string
  modelIds: readonly string[]
  servableSet: ReadonlySet<string>
  baseline: string
  candidates: readonly string[]
  maxCandidates: number
}): string[] {
  const { providerKey, modelIds, servableSet, baseline, candidates, maxCandidates } = params
  if (servableSet.size <= 1) return [...candidates]

  const next = [...candidates]
  let distinctCount = next.filter((m) => m !== baseline).length

  for (const modelId of modelIds) {
    const ref = `${providerKey}/${modelId}`
    if (!servableSet.has(ref)) continue
    if (ref === baseline) continue
    if (next.includes(ref)) continue
    if (distinctCount >= maxCandidates) break
    next.push(ref)
    distinctCount += 1
  }
  return next
}
