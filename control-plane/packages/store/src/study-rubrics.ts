/**
 * A study's grading and judging (docs/internal/studies.md, "Grading"): what its grader is told and asked, how a run's answer
 * is scored, and what its judge weighs. A study keeps a copy (`settings.rubrics`) of the mining service's defaults
 * (`mining_defaults`, written as its replay loop starts: `study/grade.py` and `study/judge.py` `defaults`), made
 * when the study is, with each rubric's criteria as the user edited them, and fixed from then on. The rules every
 * grader and judge is told, and the environment question, are the defaults' alone.
 *
 * The mining service reuses a run only for a study whose grading is the same as the one that made it; its judging
 * starts new comparisons when it differs (`judge.version`).
 *
 * Dependency-free, so the New study dialog checks the edits by the same code as creating the study.
 */

/** A session whose own calls changed files, and one whose calls changed none (`grade.rubric_of`). */
export type RubricName = 'session' | 'session_answer'
export const RUBRIC_NAMES: readonly RubricName[] = ['session', 'session_answer']

export interface RubricLabel {
  label: string
  meaning: string
}

/** A criterion the grader answers with one of its labels, best first, each valued by its place (`labelValues`). */
export interface GradeCriterion {
  name: string
  weight: number
  question: string
  /** When it may not apply, which allows the label `n_a`; null when it always does. */
  na: string | null
  /** What the grader lists in its evidence before choosing; null for nothing. */
  items: string | null
  labels: RubricLabel[]
}

/** The score held at `value` or below when `criterion` is labelled `label`. */
export interface GradeCap {
  criterion: string
  label: string
  value: number
}

export interface GradeRubric {
  /** The developer's decisions, each marked honoured, violated or not applicable, and counted. */
  decisions: { weight: number }
  cap: GradeCap | null
  criteria: GradeCriterion[]
}

export interface JudgeCriterion {
  name: string
  question: string
}

export interface StudyGrading {
  rules: string
  /** Asked of every run, never scored: whether the sandbox's differences decided it. */
  environment: { rules: string; verdicts: Record<string, string> }
  session: GradeRubric
  session_answer: GradeRubric
}

export interface StudyJudging {
  rules: string
  session: JudgeCriterion[]
  session_answer: JudgeCriterion[]
}

export interface StudyRubrics {
  grading: StudyGrading
  judging: StudyJudging
  /** Which the user changed from the defaults when the study was made; left out for a study made before. */
  changed?: { grading: boolean; judging: boolean }
}

/** What the user edits: each rubric's criteria, its decisions' weight and its cap, and the judge's criteria. */
export interface RubricEdits {
  grading: Record<RubricName, GradeRubric>
  judging: Record<RubricName, JudgeCriterion[]>
}

export const MIN_LABELS = 2
export const MAX_LABELS = 5
/** The label a criterion that may not apply is answered with (`rubrics.NA`). */
export const NA = 'n_a'
/** A grading rubric's row for the developer's decisions, beside its criteria (`rubrics.compose`). */
const DECISIONS = 'decisions'
const NAME = /^[a-z][a-z0-9_]{0,39}$/

/** Where each rubric shows, as its errors name it. */
export const RUBRIC_TITLES: Record<RubricName, string> = {
  session: 'Sessions that changed files',
  session_answer: 'Sessions that changed no files',
}
const JUDGE_TITLE = 'Comparing two runs'

/** The values of `n` labels, best first: evenly from 1 to 0, to two places (`rubrics.values`). */
export function labelValues(n: number): number[] {
  if (n < 2) return [1]
  return Array.from({ length: n }, (_, i) => Math.round(((n - 1 - i) / (n - 1)) * 100) / 100)
}

/** The parts of a study's rubrics the user edits. */
export function editsOf(r: StudyRubrics): RubricEdits {
  return {
    grading: { session: r.grading.session, session_answer: r.grading.session_answer },
    judging: { session: r.judging.session, session_answer: r.judging.session_answer },
  }
}

/** Why the edits can't be a study's grading and judging, or null. */
export function checkRubrics(e: RubricEdits): string | null {
  for (const name of RUBRIC_NAMES) {
    const why = checkGrading(e.grading[name])
    if (why) return `${RUBRIC_TITLES[name]}: ${why}`
  }
  for (const name of RUBRIC_NAMES) {
    const why = checkNames(e.judging[name], []) ?? checkQuestions(e.judging[name])
    if (why) return `${JUDGE_TITLE}, ${RUBRIC_TITLES[name].toLowerCase()}: ${why}`
  }
  return null
}

function checkGrading(r: GradeRubric): string | null {
  const why = checkNames(r.criteria, [DECISIONS]) ?? checkQuestions(r.criteria)
  if (why) return why
  for (const c of r.criteria) {
    if (c.labels.length < MIN_LABELS || c.labels.length > MAX_LABELS) {
      return `A criterion needs ${MIN_LABELS} to ${MAX_LABELS} labels.`
    }
    const labels = c.labels.map((l) => l.label)
    if (labels.some((l) => !NAME.test(l))) return 'Names use lowercase letters, digits and _.'
    if (new Set(labels).size < labels.length || labels.includes(NA)) {
      return 'Two labels of a criterion can’t share a name.'
    }
  }
  const weights = [r.decisions.weight, ...r.criteria.map((c) => c.weight)]
  if (weights.some((w) => !Number.isFinite(w) || w < 0) || !weights.some((w) => w > 0)) {
    return 'Weights must be 0 or more, with at least one above 0.'
  }
  if (r.cap) {
    const on = r.criteria.find((c) => c.name === r.cap!.criterion)
    const value = r.cap.value
    if (!on || !on.labels.some((l) => l.label === r.cap!.label) || !(value >= 0 && value <= 1)) {
      return 'The cap needs one of the criteria, one of its labels, and a score from 0 to 1.'
    }
  }
  return null
}

function checkNames(criteria: Array<{ name: string }>, taken: string[]): string | null {
  const names = criteria.map((c) => c.name)
  if (names.some((n) => !n)) return 'Each criterion needs a name.'
  if (names.some((n) => !NAME.test(n))) return 'Names use lowercase letters, digits and _.'
  if (new Set(names).size < names.length || names.some((n) => taken.includes(n))) {
    return 'Two criteria can’t share a name.'
  }
  return null
}

function checkQuestions(criteria: Array<{ question: string }>): string | null {
  return criteria.some((c) => !c.question.trim()) ? 'Each criterion needs a question.' : null
}

/** The study's copy: the defaults' rules and environment question, the edits' criteria, tidied, and which changed. */
export function withEdits(defaults: StudyRubrics, e: RubricEdits): StudyRubrics {
  const grading: StudyGrading = {
    rules: defaults.grading.rules,
    environment: defaults.grading.environment,
    session: tidyGrading(e.grading.session),
    session_answer: tidyGrading(e.grading.session_answer),
  }
  const judging: StudyJudging = {
    rules: defaults.judging.rules,
    session: e.judging.session.map(tidyJudge),
    session_answer: e.judging.session_answer.map(tidyJudge),
  }
  const was = editsOf(defaults)
  const mine = editsOf({ grading, judging })
  return {
    grading,
    judging,
    changed: { grading: !same(was.grading, mine.grading), judging: !same(was.judging, mine.judging) },
  }
}

const text = (s: string | null): string | null => (s && s.trim() ? s.trim() : null)

function tidyGrading(r: GradeRubric): GradeRubric {
  return {
    decisions: { weight: r.decisions.weight },
    cap: r.cap ? { criterion: r.cap.criterion, label: r.cap.label, value: r.cap.value } : null,
    criteria: r.criteria.map((c) => ({
      name: c.name,
      weight: c.weight,
      question: c.question.trim(),
      na: text(c.na),
      items: text(c.items),
      labels: c.labels.map((l) => ({ label: l.label, meaning: l.meaning.trim() })),
    })),
  }
}

const tidyJudge = (c: JudgeCriterion): JudgeCriterion => ({ name: c.name, question: c.question.trim() })

/** Whether two JSON values hold the same, whatever their keys' order. */
export function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v ?? null)
}
