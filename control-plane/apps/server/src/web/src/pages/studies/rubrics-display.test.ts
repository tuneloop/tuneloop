import { describe, expect, it } from 'vitest'
import { editsOf, type GradeCriterion, type StudyRubrics } from '../../lib/study-rubrics'
import {
  criterionHasValidationIssue,
  criterionLabelPoints,
  formatCapPoints,
  humanizeIdentifier,
  isRubricKindCustomized,
  judgeCriterionHasValidationIssue,
  rubricWeightShares,
} from './rubrics-display'

const SAMPLE_CRITERION: GradeCriterion = {
  name: 'correctness',
  weight: 4,
  question: 'Does what it implements work?',
  na: null,
  items: null,
  labels: [
    { label: 'correct', meaning: 'Works with no defects' },
    { label: 'minor_issues', meaning: 'Works on main path' },
    { label: 'major_defect', meaning: 'Main path bug' },
    { label: 'wrong_or_broken', meaning: 'Does not run' },
  ],
}

const SAMPLE_DEFAULTS: StudyRubrics = {
  grading: {
    rules: 'Base grading rules',
    environment: { rules: 'Env rules', verdicts: { no: 'Unaffected' } },
    session: {
      decisions: { weight: 2 },
      cap: { criterion: 'correctness', label: 'wrong_or_broken', value: 0.3 },
      criteria: [
        { ...SAMPLE_CRITERION, name: 'outcome', weight: 4 },
        SAMPLE_CRITERION,
        {
          name: 'tests',
          weight: 1,
          question: 'Are tests meaningful?',
          na: 'none asked',
          items: null,
          labels: [
            { label: 'meaningful', meaning: 'Pins behavior' },
            { label: 'shallow', meaning: 'Weak' },
            { label: 'missing', meaning: 'None' },
          ],
        },
        { ...SAMPLE_CRITERION, name: 'scope', weight: 1 },
      ],
    },
    session_answer: {
      decisions: { weight: 2 },
      cap: null,
      criteria: [{ ...SAMPLE_CRITERION, name: 'answers', weight: 4 }],
    },
  },
  judging: {
    rules: 'Base judge rules',
    session: [{ name: 'outcome', question: 'Whose outcome is better?' }],
    session_answer: [{ name: 'answers', question: 'Which answered better?' }],
  },
}

describe('humanizeIdentifier', () => {
  it('converts snake_case identifiers and n_a cleanly', () => {
    expect(humanizeIdentifier('wrong_or_broken')).toBe('Wrong or broken')
    expect(humanizeIdentifier('same_outcome')).toBe('Same outcome')
    expect(humanizeIdentifier('n_a')).toBe('N/A')
    expect(humanizeIdentifier('')).toBe('')
  })
})

describe('rubricWeightShares', () => {
  it('computes percentage shares across developer decisions and criteria', () => {
    const shares = rubricWeightShares(SAMPLE_DEFAULTS.grading.session)
    expect(shares.totalWeight).toBe(12)
    expect(shares.decisionsPct).toBe(17)
    expect(shares.criteriaPcts).toEqual([33, 33, 8, 8])
  })

  it('handles zero or non-finite weights without NaN', () => {
    const shares = rubricWeightShares({
      decisions: { weight: 0 },
      criteria: [{ ...SAMPLE_CRITERION, weight: Number.NaN }],
    })
    expect(shares.totalWeight).toBe(0)
    expect(shares.decisionsPct).toBe(0)
    expect(shares.criteriaPcts).toEqual([0])
  })
})

describe('criterionLabelPoints and formatCapPoints', () => {
  it('maps ordered labels and caps onto the 0-100 scale', () => {
    expect(criterionLabelPoints(4)).toEqual([100, 67, 33, 0])
    expect(criterionLabelPoints(3)).toEqual([100, 50, 0])
    expect(criterionLabelPoints(2)).toEqual([100, 0])
    expect(formatCapPoints(0.3)).toBe(30)
    expect(formatCapPoints(Number.NaN)).toBeNull()
  })
})

describe('isRubricKindCustomized and validation issue detection', () => {
  it('detects edits per session kind independently', () => {
    const edits = structuredClone(editsOf(SAMPLE_DEFAULTS))
    expect(isRubricKindCustomized(edits, SAMPLE_DEFAULTS, 'session')).toBe(false)
    expect(isRubricKindCustomized(edits, SAMPLE_DEFAULTS, 'session_answer')).toBe(false)

    edits.grading.session_answer.decisions.weight = 5
    expect(isRubricKindCustomized(edits, SAMPLE_DEFAULTS, 'session')).toBe(false)
    expect(isRubricKindCustomized(edits, SAMPLE_DEFAULTS, 'session_answer')).toBe(true)
  })

  it('flags incomplete or invalid criteria so RubricsEditor keeps them expanded', () => {
    expect(criterionHasValidationIssue(SAMPLE_CRITERION)).toBe(false)
    expect(criterionHasValidationIssue({ ...SAMPLE_CRITERION, name: '' })).toBe(true)
    expect(criterionHasValidationIssue({ ...SAMPLE_CRITERION, name: 'decisions' })).toBe(true)
    expect(
      criterionHasValidationIssue({
        ...SAMPLE_CRITERION,
        labels: [
          { label: 'dup', meaning: 'A' },
          { label: 'dup', meaning: 'B' },
        ],
      }),
    ).toBe(true)

    expect(judgeCriterionHasValidationIssue({ name: 'outcome', question: 'Which is better?' })).toBe(false)
    expect(judgeCriterionHasValidationIssue({ name: 'BadName', question: 'Which is better?' })).toBe(true)
    expect(judgeCriterionHasValidationIssue({ name: 'outcome', question: '   ' })).toBe(true)
  })
})
