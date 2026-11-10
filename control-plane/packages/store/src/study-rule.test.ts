/**
 * A study's rule becoming configs (docs/studies.md, "The rule becomes
 * configs"): each combination of candidates is the base routing with the
 * rule's entries put in place, so configs differ from the base only where the
 * rule says.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_STUDY_CONFIGS,
  MAX_STUDY_RUNS,
  checkStudyRule,
  entryName,
  expandStudy,
  ruleOf,
  studyEstimate,
  type StudyRule,
} from './study-rule'

const OPUS = 'anthropic/claude-opus-5-5'
const OPUS_BEDROCK = 'bedrock/claude-opus-5-5'
const SONNET = 'anthropic/claude-sonnet-5'
const HAIKU = 'anthropic/claude-haiku-4-5'
const SOL = 'openai/sol'
const DEEPSEEK = 'deepseek/deepseek-v4'

/** A published block: compile's output, rank prices and all. */
const BASE = {
  model_id: 'tuneloop-auto',
  default: [OPUS, OPUS_BEDROCK],
  horizon_calls: 3,
  rules: [
    { match: { task_type: ['coding:explore'] }, models: [HAIKU] },
    { match: { task_type: ['coding:plan', 'coding:debug'] }, models: [OPUS] },
  ],
  rank_prices: { [OPUS]: 25, [OPUS_BEDROCK]: 25, [HAIKU]: 5 },
}

const rule = (r: Partial<StudyRule>): StudyRule => ({ rules: [], default: null, ...r })

describe('putting an entry in place', () => {
  it('replaces the models of the base rule with the same match, whatever order its values are in', () => {
    const { configs } = expandStudy(
      BASE,
      rule({ rules: [{ match: { task_type: ['coding:debug', 'coding:plan'] }, candidates: [SOL] }] }),
    )
    expect(configs).toHaveLength(1)
    expect(configs[0]!.routing.rules).toEqual([
      BASE.rules[0],
      { match: { task_type: ['coding:plan', 'coding:debug'] }, models: [SOL] },
    ])
  })

  it('adds a rule when the base has none with that match, and keeps everything else of the base', () => {
    const { configs } = expandStudy(
      BASE,
      rule({ rules: [{ match: { task_type: ['coding:implement'] }, candidates: [DEEPSEEK] }] }),
    )
    const { routing } = configs[0]!
    expect(routing.rules).toEqual([...BASE.rules, { match: { task_type: ['coding:implement'] }, models: [DEEPSEEK] }])
    expect(routing.default).toEqual(BASE.default)
    expect(routing.horizon_calls).toBe(3)
    expect(routing.model_id).toBe('tuneloop-auto')
  })

  it('puts the default’s candidate first, with the base’s default behind it as the safe list', () => {
    const { configs } = expandStudy(BASE, rule({ default: [SONNET, OPUS_BEDROCK] }))
    expect(configs.map((c) => c.routing.default)).toEqual([
      [SONNET, OPUS, OPUS_BEDROCK],
      // Already in the base's list: moved to the front, not named twice.
      [OPUS_BEDROCK, OPUS],
    ])
    expect(configs[0]!.routing.rules).toEqual(BASE.rules)
  })

  it('leaves the base untouched', () => {
    const before = JSON.stringify(BASE)
    expandStudy(BASE, rule({ rules: [{ match: { task_type: ['coding:plan', 'coding:debug'] }, candidates: [SOL] }] }))
    expect(JSON.stringify(BASE)).toBe(before)
  })
})

describe('combinations', () => {
  it('makes one config per combination, every entry and the default taking one candidate each', () => {
    const { configs } = expandStudy(
      BASE,
      rule({
        rules: [
          { match: { task_type: ['coding:plan', 'coding:debug'] }, candidates: [SOL, DEEPSEEK] },
          { match: { task_type: ['coding:implement'] }, candidates: [DEEPSEEK, HAIKU] },
        ],
        default: [SONNET, HAIKU],
      }),
    )
    expect(configs).toHaveLength(8)
    expect(configs.map((c) => c.choice)).toContainEqual({ rules: [DEEPSEEK, HAIKU], default: SONNET })
    expect(new Set(configs.map((c) => c.label)).size).toBe(8)
  })

  it('labels a config by what each entry took', () => {
    const { configs } = expandStudy(
      BASE,
      rule({
        rules: [{ match: { task_type: ['coding:implement'], complexity: ['trivial'] }, candidates: [DEEPSEEK] }],
        default: [SONNET],
      }),
    )
    expect(configs[0]!.label).toBe(`trivial + coding:implement: ${DEEPSEEK} · default: ${SONNET}`)
  })

  it('marks a combination whose routing is the base’s own', () => {
    const { configs } = expandStudy(
      BASE,
      rule({
        rules: [{ match: { task_type: ['coding:plan', 'coding:debug'] }, candidates: [OPUS, SOL] }],
        default: [OPUS, SONNET],
      }),
    )
    expect(configs.filter((c) => c.sameAsBase).map((c) => c.choice)).toEqual([{ rules: [OPUS], default: OPUS }])
  })
})

describe('an entry’s name', () => {
  it('is its values, signal by signal in name order', () => {
    expect(entryName({ task_type: ['coding:plan', 'coding:debug'] })).toBe('coding:plan, coding:debug')
    expect(entryName({ task_type: ['coding:plan'], complexity: ['trivial', 'simple'] })).toBe(
      'trivial, simple + coding:plan',
    )
  })
})

describe('checking a rule', () => {
  const SIGNALS = [
    { name: 'task_type', method: 'llm' as const, values: ['coding:plan', 'coding:debug', 'coding:implement'] },
    { name: 'complexity', method: 'llm' as const, values: ['trivial', 'simple'] },
    { name: 'repo', method: 'header' as const, values: [] },
  ]
  const OFFERED = [OPUS, SONNET, SOL, DEEPSEEK]
  const check = (r: unknown) => checkStudyRule(r as StudyRule, SIGNALS, OFFERED)

  it('refuses more combinations than a study runs by counting them, before any is made', () => {
    // 4 × 4 × 4: refused by its count. Eight entries of five each, and a default of five, would be about two
    // million combinations, and making them first ran the control plane out of memory.
    const all = [OPUS, SONNET, SOL, DEEPSEEK]
    expect(
      check({
        rules: [
          { match: { task_type: ['coding:plan'] }, candidates: all },
          { match: { task_type: ['coding:debug'] }, candidates: all },
          { match: { task_type: ['coding:implement'] }, candidates: all },
        ],
        default: null,
      }),
    ).toMatchObject({ error: expect.stringMatching(/64 configs/) })
    // One more than the cap passes the count: a combination equal to the base is dropped when that is the baseline.
    expect(
      check({
        rules: [
          { match: { task_type: ['coding:plan'] }, candidates: [OPUS, SONNET, SOL] },
          { match: { task_type: ['coding:debug'] }, candidates: [OPUS, SONNET, SOL] },
        ],
        default: null,
      }),
    ).toHaveProperty('rule')
  })

  it('keeps a good rule, its candidates deduplicated in order', () => {
    expect(
      check({
        rules: [{ match: { task_type: ['coding:plan'] }, candidates: [SOL, OPUS, SOL] }],
        default: [SONNET],
      }),
    ).toEqual({
      rule: { rules: [{ match: { task_type: ['coding:plan'] }, candidates: [SOL, OPUS] }], default: [SONNET] },
    })
  })

  it('needs an entry or the default', () => {
    expect(check({ rules: [], default: null })).toMatchObject({ error: expect.stringMatching(/entry|default/) })
    expect(check({ rules: [], default: [] })).toMatchObject({ error: expect.any(String) })
  })

  it('refuses a match on a signal or value the published configuration does not have', () => {
    expect(check({ rules: [{ match: { mood: ['happy'] }, candidates: [SOL] }] })).toMatchObject({
      error: expect.stringMatching(/mood/),
    })
    expect(check({ rules: [{ match: { task_type: ['writing:doc'] }, candidates: [SOL] }] })).toMatchObject({
      error: expect.stringMatching(/writing:doc/),
    })
  })

  it('refuses an entry that matches nothing, or has no candidates', () => {
    expect(check({ rules: [{ match: {}, candidates: [SOL] }] })).toMatchObject({ error: expect.any(String) })
    expect(check({ rules: [{ match: { task_type: ['coding:plan'] }, candidates: [] }] })).toMatchObject({
      error: expect.any(String),
    })
  })

  it('refuses a model the organization does not serve', () => {
    expect(check({ rules: [{ match: { task_type: ['coding:plan'] }, candidates: ['acme/nope'] }] })).toMatchObject({
      error: expect.stringMatching(/acme\/nope/),
    })
    expect(check({ rules: [], default: ['acme/nope'] })).toMatchObject({ error: expect.stringMatching(/acme\/nope/) })
  })

  it('refuses two entries with the same match', () => {
    expect(
      check({
        rules: [
          { match: { task_type: ['coding:plan', 'coding:debug'] }, candidates: [SOL] },
          { match: { task_type: ['coding:debug', 'coding:plan'] }, candidates: [OPUS] },
        ],
      }),
    ).toMatchObject({ error: expect.stringMatching(/same/) })
  })
})

describe('a rule as the dialog makes one', () => {
  it('leaves out an entry with nothing picked, so a study can change the default alone', () => {
    expect(ruleOf([{ match: { task_type: [], complexity: [] }, candidates: [] }], [SONNET])).toEqual({
      rules: [],
      default: [SONNET],
    })
  })

  it('keeps an entry with anything picked, its unpicked signals left out, for the check to judge', () => {
    expect(
      ruleOf(
        [
          { match: { task_type: ['coding:plan'], complexity: [] }, candidates: [] },
          { match: {}, candidates: [SOL] },
        ],
        [],
      ),
    ).toEqual({
      rules: [
        { match: { task_type: ['coding:plan'] }, candidates: [] },
        { match: {}, candidates: [SOL] },
      ],
      default: null,
    })
  })
})

describe('the estimate', () => {
  it('is the mean session’s cost for every run, and the support agents’ means per run', () => {
    expect(studyEstimate({ meanSessionUsd: 2, sessions: 10, configs: 3, gradeUsd: 0.5, replayUsd: 0.25 })).toEqual({
      runs: 30,
      agentsUsd: 60,
      supportUsd: 22.5,
      totalUsd: 82.5,
    })
  })

  it('leaves out what it has no mean for, and totals what it has', () => {
    expect(studyEstimate({ meanSessionUsd: null, sessions: 10, configs: 3, gradeUsd: null, replayUsd: null })).toEqual({
      runs: 30,
      agentsUsd: null,
      supportUsd: null,
      totalUsd: null,
    })
    // No replay yet to take the support agents' means from: the sessions' own cost is the estimate.
    expect(studyEstimate({ meanSessionUsd: 2, sessions: 10, configs: 3, gradeUsd: null, replayUsd: null })).toEqual({
      runs: 30,
      agentsUsd: 60,
      supportUsd: null,
      totalUsd: 60,
    })
  })
})

describe('limits', () => {
  it('are a guard on configs and runs', () => {
    expect(MAX_STUDY_CONFIGS).toBe(8)
    expect(MAX_STUDY_RUNS).toBe(1000)
  })
})
