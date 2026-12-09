/**
 * Pure display and math helpers for `RubricsView` (`StudyPage -> Grading` tab)
 * and `RubricsEditor` (`NewStudy` / `Onboarding`).
 *
 * Kept free of runtime `@/` path aliases so Vitest can import this module
 * directly in Node.
 */
import {
  MIN_LABELS,
  MAX_LABELS,
  NA,
  labelValues,
  same,
  type GradeCriterion,
  type GradeRubric,
  type JudgeCriterion,
  type RubricEdits,
  type RubricName,
  type StudyRubrics,
} from '../../lib/study-rubrics'

const VALID_ID = /^[a-z][a-z0-9_]{0,39}$/

/** Converts snake_case rubric identifiers (`wrong_or_broken`) into human labels (`Wrong or broken`). */
export function humanizeIdentifier(key: string): string {
  const trimmed = key.trim()
  if (!trimmed) return ''
  if (trimmed === NA) return 'N/A'
  const words = trimmed.split('_').filter(Boolean)
  if (!words.length) return trimmed
  const [first, ...rest] = words
  return [first!.charAt(0).toUpperCase() + first!.slice(1), ...rest].join(' ')
}

function safeWeight(w: number): number {
  return Number.isFinite(w) && w > 0 ? w : 0
}

export interface RubricWeightBreakdown {
  totalWeight: number
  decisionsShare: number
  decisionsPct: number
  criteriaShares: number[]
  criteriaPcts: number[]
}

/** Computes live weight shares (`0..1`) and rounded `%` shares across `decisions` and `criteria`. */
export function rubricWeightShares(rubric: Pick<GradeRubric, 'decisions' | 'criteria'>): RubricWeightBreakdown {
  const dw = safeWeight(rubric.decisions.weight)
  const cw = rubric.criteria.map((c) => safeWeight(c.weight))
  const totalWeight = dw + cw.reduce((sum, w) => sum + w, 0)
  if (totalWeight <= 0) {
    return {
      totalWeight: 0,
      decisionsShare: 0,
      decisionsPct: 0,
      criteriaShares: cw.map(() => 0),
      criteriaPcts: cw.map(() => 0),
    }
  }
  const decisionsShare = dw / totalWeight
  const criteriaShares = cw.map((w) => w / totalWeight)
  return {
    totalWeight,
    decisionsShare,
    decisionsPct: Math.round(decisionsShare * 100),
    criteriaShares,
    criteriaPcts: criteriaShares.map((s) => Math.round(s * 100)),
  }
}

/** Maps a criterion's `N` ordered labels (best first) to `0..100` integer points (`[100, 67, 33, 0]`). */
export function criterionLabelPoints(labelCount: number): number[] {
  return labelValues(labelCount).map((v) => Math.round(v * 100))
}

/** Converts a `0..1` score cap (`0.3`) into its `0..100` display value (`30`), or `null` if non-finite. */
export function formatCapPoints(capValue: number): number | null {
  if (!Number.isFinite(capValue)) return null
  return Math.round(capValue * 100)
}

/** True when either grading or judging criteria for `kind` differ from `defaults`. */
export function isRubricKindCustomized(current: RubricEdits, defaults: StudyRubrics, kind: RubricName): boolean {
  return !same(current.grading[kind], defaults.grading[kind]) || !same(current.judging[kind], defaults.judging[kind])
}

/** True when a grading criterion has an incomplete or invalid field that should auto-expand in `RubricsEditor`. */
export function criterionHasValidationIssue(c: GradeCriterion): boolean {
  if (!VALID_ID.test(c.name) || c.name === 'decisions') return true
  if (!c.question.trim()) return true
  if (!Number.isFinite(c.weight) || c.weight < 0) return true
  if (c.labels.length < MIN_LABELS || c.labels.length > MAX_LABELS) return true
  const seen = new Set<string>()
  for (const l of c.labels) {
    if (!VALID_ID.test(l.label) || l.label === NA || seen.has(l.label)) return true
    seen.add(l.label)
  }
  return false
}

/** True when a judge criterion has an incomplete or invalid field that should auto-expand in `RubricsEditor`. */
export function judgeCriterionHasValidationIssue(c: JudgeCriterion): boolean {
  return !VALID_ID.test(c.name) || !c.question.trim()
}
