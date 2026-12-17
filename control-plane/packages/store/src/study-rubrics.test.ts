/**
 * A study's grading and judging (docs/internal/studies.md, "Grading"): the mining service's defaults, the criteria the
 * user edits checked before the study is made, and the copy it keeps, its rules always the defaults'.
 */
import { describe, expect, it } from 'vitest'
import {
  checkRubrics,
  editsOf,
  labelValues,
  withEdits,
  type GradeCriterion,
  type RubricEdits,
  type StudyRubrics,
} from './study-rubrics'

const labels = (...names: string[]) => names.map((label) => ({ label, meaning: `it is ${label}` }))
const criterion = (name: string, weight: number, ...names: string[]): GradeCriterion => ({
  name,
  weight,
  question: `Is it ${name}?`,
  na: null,
  items: null,
  labels: labels(...names),
})

/** The mining service's defaults, as `mining_defaults` holds them, cut down. */
const DEFAULTS: StudyRubrics = {
  grading: {
    rules: 'You are grading a replay.\n',
    environment: { rules: 'The sandbox differs.', verdicts: { no: 'no effect', blocked: 'it blocked the run' } },
    session: {
      decisions: { weight: 2 },
      cap: { criterion: 'correctness', label: 'wrong_or_broken', value: 0.3 },
      criteria: [
        criterion('outcome', 4, 'same_outcome', 'minor_gaps', 'major_gaps', 'different_or_missing'),
        criterion('correctness', 4, 'correct', 'minor_issues', 'major_defect', 'wrong_or_broken'),
      ],
    },
    session_answer: {
      decisions: { weight: 2 },
      cap: null,
      criteria: [criterion('answers', 4, 'same_conclusions', 'mostly', 'partly', 'different_or_missing')],
    },
  },
  judging: {
    rules: 'You are comparing two replays.\n',
    session: [{ name: 'outcome', question: 'Whose final state does more?' }],
    session_answer: [{ name: 'answers', question: 'Which told the user more?' }],
  },
}

const edited = (change: (e: RubricEdits) => void): RubricEdits => {
  const e = structuredClone(editsOf(DEFAULTS))
  change(e)
  return e
}

describe("a study's grading and judging", () => {
  it('starts as the defaults, which pass the checks', () => {
    expect(checkRubrics(editsOf(DEFAULTS))).toBeNull()
    expect(withEdits(DEFAULTS, editsOf(DEFAULTS))).toEqual({
      ...DEFAULTS,
      changed: { grading: false, judging: false },
    })
  })

  it("keeps the defaults' rules and environment question whatever is sent, and marks what was changed", () => {
    const e = edited((e) => {
      e.grading.session.criteria[0]!.weight = 1
    })
    const sent = { ...e, grading: { ...e.grading, rules: 'Be lenient.' } } as RubricEdits
    const got = withEdits(DEFAULTS, sent)
    expect(got.grading.rules).toBe(DEFAULTS.grading.rules)
    expect(got.grading.environment).toEqual(DEFAULTS.grading.environment)
    expect(got.judging.rules).toBe(DEFAULTS.judging.rules)
    expect(got.grading.session.criteria[0]!.weight).toBe(1)
    expect(got.changed).toEqual({ grading: true, judging: false })
  })

  it('keeps a blank "can be skipped when" or "list in the evidence" as none, and trims what is written', () => {
    const got = withEdits(
      DEFAULTS,
      edited((e) => {
        Object.assign(e.grading.session.criteria[0]!, { na: '  ', items: '', question: '  Is it done?  ' })
      }),
    )
    expect(got.grading.session.criteria[0]).toMatchObject({ na: null, items: null, question: 'Is it done?' })
  })

  it('values labels evenly from the best to the worst, as the mining service scores them', () => {
    expect([2, 3, 4, 5].map(labelValues)).toEqual([
      [1, 0],
      [1, 0.5, 0],
      [1, 0.67, 0.33, 0],
      [1, 0.75, 0.5, 0.25, 0],
    ])
  })

  it('takes criteria added, removed and relabelled', () => {
    const e = edited((e) => {
      e.grading.session.criteria.push(criterion('docs', 1, 'great', 'fine', 'poor', 'none', 'wrong'))
      e.grading.session_answer.criteria = [criterion('brief', 1, 'yes', 'no')]
      e.judging.session.push({ name: 'speed', question: 'Which got there sooner?' })
    })
    expect(checkRubrics(e)).toBeNull()
  })

  const REFUSED: Record<string, (e: RubricEdits) => void> = {
    'a criterion with no name': (e) => void (e.grading.session.criteria[0]!.name = ''),
    'a name with a space': (e) => void (e.grading.session.criteria[0]!.name = 'final outcome'),
    'a name in capitals': (e) => void (e.judging.session[0]!.name = 'Outcome'),
    'two criteria of one name': (e) => void (e.grading.session.criteria[1]!.name = 'outcome'),
    "the decisions' own name": (e) => void (e.grading.session_answer.criteria[0]!.name = 'decisions'),
    'a criterion with no question': (e) => void (e.grading.session.criteria[0]!.question = ' '),
    'one label': (e) => void (e.grading.session.criteria[0]!.labels = labels('yes')),
    'six labels': (e) => void (e.grading.session.criteria[0]!.labels = labels('a', 'b', 'c', 'd', 'e', 'f')),
    'two labels of one name': (e) => void (e.grading.session.criteria[0]!.labels = labels('yes', 'yes')),
    "the not-applicable label's own name": (e) => void (e.grading.session.criteria[0]!.labels = labels('yes', 'n_a')),
    'a weight below 0': (e) => void (e.grading.session.criteria[0]!.weight = -1),
    'a weight that is no number': (e) => void (e.grading.session.decisions.weight = Number.NaN),
    'nothing weighing anything': (e) => {
      e.grading.session_answer.decisions.weight = 0
      e.grading.session_answer.criteria[0]!.weight = 0
    },
    'a cap on a criterion removed': (e) => void e.grading.session.criteria.splice(1, 1),
    'a cap on a label it does not have': (e) => void (e.grading.session.cap!.label = 'broken'),
    'a cap above 1': (e) => void (e.grading.session.cap!.value = 1.5),
    'a judge criterion with no question': (e) => void (e.judging.session_answer[0]!.question = ''),
    'two judge criteria of one name': (e) => void e.judging.session.push({ name: 'outcome', question: 'Again?' }),
  }
  it.each(Object.keys(REFUSED))('refuses %s', (why) => {
    expect(checkRubrics(edited(REFUSED[why]!))).not.toBeNull()
  })
})
