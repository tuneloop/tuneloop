/**
 * A study's rule becoming configs (docs/internal/studies.md, "The rule becomes
 * configs"): each combination of candidates is a routing of its own, exactly
 * the rule's entries plus Everything else, whatever the base holds.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_STUDY_CONFIGS,
  MAX_STUDY_RUNS,
  checkStudyRule,
  effortLabel,
  entryName,
  expandStudy,
  meanSessionCost,
  routesBySignals,
  ruleOf,
  runsAlready,
  sameAsBaseline,
  ESTIMATE_SPREAD,
  REPLAY_FACTOR,
  estimateOf,
  configModels,
  plannedMix,
  priceRatio,
  priceRatios,
  replayFactor,
  studyEstimate,
  usualModel,
  type RoutingBlock,
  type StudyRule,
} from './study-rule'

const OPUS = 'anthropic/claude-opus-5-5'
const OPUS_BEDROCK = 'bedrock/claude-opus-5-5'
const SONNET = 'anthropic/claude-sonnet-5'
const HAIKU = 'anthropic/claude-haiku-4-5'
const SOL = 'openai/sol'
const DEEPSEEK = 'deepseek/deepseek-v4'

/** A published block: compile's output, rank prices and all. */
const BASE: RoutingBlock = {
  model_id: 'tuneloop-auto',
  default: [OPUS, OPUS_BEDROCK],
  horizon_calls: 3,
  rules: [
    { match: { task_type: ['coding:explore'] }, models: [HAIKU] },
    { match: { task_type: ['coding:plan', 'coding:debug'] }, models: [OPUS] },
    { match: { task_type: ['coding:implement'], complexity: ['trivial'] }, models: [SONNET] },
  ],
  rank_prices: { [OPUS]: 25, [OPUS_BEDROCK]: 25, [HAIKU]: 5, [SONNET]: 15 },
}

const IMPLEMENT = { task_type: ['coding:implement'] }

const rule = (r: Partial<StudyRule>): StudyRule => ({ rules: [], default: null, ...r })

describe('a candidate', () => {
  it('is exactly the rule’s entries and Everything else as its default, whatever the base holds', () => {
    const { configs } = expandStudy(
      BASE,
      rule({ rules: [{ match: IMPLEMENT, candidates: [SONNET] }], default: [OPUS] }),
    )
    expect(configs).toHaveLength(1)
    const { routing } = configs[0]!
    // None of the base's rules, the narrower implement one included, and nothing behind Everything else.
    expect(routing.rules).toEqual([{ match: IMPLEMENT, models: [SONNET] }])
    expect(routing.default).toEqual([OPUS])
  })

  it('takes an entry whose match is a base rule’s as its own rule, the rest of the base’s left out', () => {
    const { configs } = expandStudy(
      BASE,
      rule({ rules: [{ match: { task_type: ['coding:debug', 'coding:plan'] }, candidates: [SOL] }], default: [OPUS] }),
    )
    expect(configs[0]!.routing.rules).toEqual([
      { match: { task_type: ['coding:debug', 'coding:plan'] }, models: [SOL] },
    ])
  })

  it('keeps the settings of the block it is made from', () => {
    const { routing } = expandStudy(BASE, rule({ default: [DEEPSEEK] })).configs[0]!
    expect(routing).toMatchObject({ model_id: 'tuneloop-auto', horizon_calls: 3, rules: [], default: [DEEPSEEK] })
  })

  it('leaves the base untouched', () => {
    const before = JSON.stringify(BASE)
    expandStudy(
      BASE,
      rule({ rules: [{ match: { task_type: ['coding:plan', 'coding:debug'] }, candidates: [SOL] }], default: [OPUS] }),
    )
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

  it('marks a combination whose routing, standing alone, is the base’s own, its rules in any order', () => {
    const base = {
      default: [OPUS],
      rules: [
        { match: { task_type: ['coding:plan', 'coding:debug'] }, models: [OPUS] },
        { match: { task_type: ['coding:explore'] }, models: [HAIKU] },
      ],
    }
    const { configs } = expandStudy(
      base,
      rule({
        rules: [
          { match: { task_type: ['coding:explore'] }, candidates: [HAIKU] },
          { match: { task_type: ['coding:debug', 'coding:plan'] }, candidates: [OPUS, SOL] },
        ],
        default: [OPUS, SONNET],
      }),
    )
    expect(configs.filter((c) => c.sameAsBase).map((c) => c.choice)).toEqual([{ rules: [HAIKU, OPUS], default: OPUS }])
  })

  it('never marks a combination that leaves out a rule of the base, or a model of its default', () => {
    const { configs } = expandStudy(
      BASE,
      rule({ rules: [{ match: { task_type: ['coding:explore'] }, candidates: [HAIKU] }], default: [OPUS] }),
    )
    expect(configs[0]!.sameAsBase).toBe(false)
  })
})

describe('effort (AL-270)', () => {
  const ALONE = { default: [OPUS], rules: [] }

  it('gives every candidate the candidates’ effort, in its label too, and makes no config of its own', () => {
    const { configs } = expandStudy(
      BASE,
      rule({ rules: [{ match: IMPLEMENT, candidates: [SONNET, HAIKU] }], default: [OPUS] }),
      { baseline: 'medium', candidates: 'max' },
    )
    expect(configs.map((c) => [c.effort, c.label])).toEqual([
      ['max', `coding:implement: ${SONNET} · default: ${OPUS} · effort max`],
      ['max', `coding:implement: ${HAIKU} · default: ${OPUS} · effort max`],
    ])
  })

  it('is the harness’s own when none is given: no effort, and the label as before', () => {
    const [config] = expandStudy(BASE, rule({ default: [SONNET] })).configs
    expect(config).toMatchObject({ effort: null, label: SONNET })
  })

  it('marks a combination the base only when its effort is the baseline’s too', () => {
    expect(
      expandStudy(ALONE, rule({ default: [OPUS] }), { baseline: 'high', candidates: 'high' }).configs[0]!.sameAsBase,
    ).toBe(true)
    expect(
      expandStudy(ALONE, rule({ default: [OPUS] }), { baseline: 'high', candidates: 'max' }).configs[0]!.sameAsBase,
    ).toBe(false)
    expect(
      expandStudy(ALONE, rule({ default: [OPUS] }), { baseline: null, candidates: 'high' }).configs[0]!.sameAsBase,
    ).toBe(false)
  })

  it('labels the baseline with its effort, when it has one', () => {
    expect(effortLabel('Base routing', 'high')).toBe('Base routing · effort high')
    expect(effortLabel(OPUS, null)).toBe(OPUS)
  })
})

describe('a study of models alone (docs/internal/local-session-import.md, piece 9)', () => {
  const alone: StudyRule = { rules: [], default: [SONNET, SOL] }

  it('makes a config of each model it tries, which runs as that model, with nothing published to route by', () => {
    for (const base of [null, BASE]) {
      const { configs } = expandStudy(base, alone)
      expect(configs.map((c) => [c.label, c.model])).toEqual([
        [SONNET, SONNET],
        [SOL, SOL],
      ])
    }
    expect(
      expandStudy(BASE, { rules: [{ match: IMPLEMENT, candidates: [SONNET] }], default: [OPUS] }).configs[0]!.model,
    ).toBeNull()
  })

  it('leaves out the baseline’s own model, as a config equal to the base routing is left out', () => {
    const [sonnet, sol] = expandStudy(null, alone).configs
    expect([sameAsBaseline(sonnet!, { model: SONNET }), sameAsBaseline(sol!, { model: SONNET })]).toEqual([true, false])
    const same = expandStudy({ ...BASE, default: [SONNET], rules: [] }, alone).configs[0]!
    expect([sameAsBaseline(same, { routing: true }), sameAsBaseline(same, { model: OPUS })]).toEqual([true, false])
  })

  it('keeps the baseline’s own model at another effort than the baseline’s (AL-270)', () => {
    const [sonnet] = expandStudy(null, alone, { baseline: 'high', candidates: 'max' }).configs
    expect(sonnet!.label).toBe(`${SONNET} · effort max`)
    expect(sameAsBaseline(sonnet!, { model: SONNET }, 'high')).toBe(false)
    const [same] = expandStudy(null, alone, { baseline: 'high', candidates: 'high' }).configs
    expect(sameAsBaseline(same!, { model: SONNET }, 'high')).toBe(true)
  })

  it('routes by signals only with an entry that names one, or the current routing as its baseline', () => {
    expect(routesBySignals(alone, { model: OPUS })).toBe(false)
    expect(routesBySignals({ rules: [{ match: {}, candidates: [SONNET] }], default: null }, { model: OPUS })).toBe(
      false,
    )
    expect(
      routesBySignals({ rules: [{ match: { task_type: [] }, candidates: [SONNET] }], default: null }, { model: OPUS }),
    ).toBe(false)
    expect(routesBySignals(alone, { routing: true })).toBe(true)
    expect(
      routesBySignals({ rules: [{ match: IMPLEMENT, candidates: [SONNET] }], default: [OPUS] }, { model: OPUS }),
    ).toBe(true)
  })
})

describe('the model chosen sessions ran on', () => {
  const offered = [OPUS, OPUS_BEDROCK, SOL, SONNET]

  it('is the offered model most of them first replied with, named as its provider serves it', () => {
    const sessions = [
      { models: ['claude-opus-5-5', 'claude-haiku-4-5'] },
      { models: ['sol'] },
      { models: ['bedrock/claude-opus-5-5'] },
    ]
    expect(usualModel(sessions, offered)).toBe(OPUS)
  })

  it('is the first chosen session’s on a tie, and none when no session names a model offered', () => {
    expect(usualModel([{ models: ['sol'] }, { models: ['claude-sonnet-5'] }], offered)).toBe(SOL)
    expect(usualModel([{ models: ['big-pickle'] }, { models: [] }], offered)).toBeNull()
    expect(usualModel([], offered)).toBeNull()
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
        default: [OPUS],
      }),
    ).toMatchObject({ error: expect.stringMatching(/64 configs/) })
    // One more than the cap passes the count: a combination equal to the base is dropped when that is the baseline.
    expect(
      check({
        rules: [
          { match: { task_type: ['coding:plan'] }, candidates: [OPUS, SONNET, SOL] },
          { match: { task_type: ['coding:debug'] }, candidates: [OPUS, SONNET, SOL] },
        ],
        default: [OPUS],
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

  it('needs Everything else, since nothing stands behind it', () => {
    expect(
      check({ rules: [{ match: { task_type: ['coding:plan'] }, candidates: [SOL] }], default: null }),
    ).toMatchObject({ error: expect.stringMatching(/Everything else/) })
    expect(check({ rules: [], default: null })).toMatchObject({ error: expect.stringMatching(/Everything else/) })
    expect(check({ rules: [], default: [] })).toMatchObject({ error: expect.stringMatching(/Everything else/) })
  })

  it('needs no entry: Everything else alone is a routing of one model', () => {
    expect(check({ rules: [], default: [SONNET, OPUS] })).toEqual({ rule: { rules: [], default: [SONNET, OPUS] } })
  })

  it('takes an entry for all signals as Everything else, which then needs nothing of its own (AL-253)', () => {
    // Every session on another model: the one entry matches every turn, so it is the default.
    expect(check({ rules: [{ match: {}, candidates: [SOL, OPUS, SOL] }], default: null })).toEqual({
      rule: { rules: [], default: [SOL, OPUS] },
    })
    // Beside a narrower entry, it is every turn that one doesn't match: Everything else again.
    expect(
      check({
        rules: [
          { match: {}, candidates: [SOL] },
          { match: { task_type: ['coding:plan'] }, candidates: [SONNET] },
        ],
        default: [],
      }),
    ).toEqual({ rule: { rules: [{ match: { task_type: ['coding:plan'] }, candidates: [SONNET] }], default: [SOL] } })
  })

  it('refuses an entry for all signals beside Everything else’s own candidates, another such entry, or none', () => {
    expect(check({ rules: [{ match: {}, candidates: [SOL] }], default: [OPUS] })).toMatchObject({
      error: expect.stringMatching(/entry 1 is for all signals.*Everything else/),
    })
    expect(
      check({
        rules: [
          { match: {}, candidates: [SOL] },
          { match: {}, candidates: [OPUS] },
        ],
        default: null,
      }),
    ).toMatchObject({ error: expect.stringMatching(/entries 1 and 2 are both for all signals/) })
    expect(check({ rules: [{ match: {}, candidates: [] }], default: null })).toMatchObject({
      error: expect.stringMatching(/entry 1 needs at least one candidate/),
    })
  })

  it('refuses a match on a signal or value the published configuration does not have', () => {
    expect(check({ rules: [{ match: { mood: ['happy'] }, candidates: [SOL] }] })).toMatchObject({
      error: expect.stringMatching(/mood/),
    })
    expect(check({ rules: [{ match: { task_type: ['writing:doc'] }, candidates: [SOL] }] })).toMatchObject({
      error: expect.stringMatching(/writing:doc/),
    })
  })

  it('refuses an entry with no candidates', () => {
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
  const EACH = { meanSessionUsd: 2, sessions: 10, replayFactor: 0.25, gradeUsd: 0.5, replayUsd: 0.25 }

  it('is a session’s cost at each config’s prices, scaled to a replay, and the support agents’ means per run', () => {
    // 10 sessions at $2: $20 a config at the original's prices, $10 at half of them, a quarter of each in replay.
    expect(studyEstimate({ ...EACH, priceRatios: [1, 0.5, 0.5] })).toEqual({
      runs: 30,
      agentsUsd: 10,
      supportUsd: 22.5,
      totalUsd: 32.5,
      lowUsd: 10 / ESTIMATE_SPREAD + 22.5,
      highUsd: 10 * ESTIMATE_SPREAD + 22.5,
    })
  })

  it('leaves out what it has no mean for, and totals what it has', () => {
    const none = { ...EACH, priceRatios: [1, 1, 1], gradeUsd: null, replayUsd: null }
    expect(studyEstimate({ ...none, meanSessionUsd: null })).toEqual({
      runs: 30,
      agentsUsd: null,
      supportUsd: null,
      totalUsd: null,
      lowUsd: null,
      highUsd: null,
    })
    // No replay yet to take the support agents' means from: the agents' cost is the estimate.
    expect(studyEstimate(none)).toMatchObject({ runs: 30, agentsUsd: 15, supportUsd: null, totalUsd: 15 })
  })

  it('takes what finished runs cost as spent, and estimates the rest', () => {
    const got = estimateOf({
      spent: { runs: 4, agentsUsd: 8, supportUsd: 3, otherUsd: 1 },
      rest: { runs: 2, originalUsd: 20 },
      replayFactor: 0.25,
      gradeUsd: 0.5,
      replayUsd: 0.25,
    })
    expect(got).toMatchObject({ runs: 6, agentsUsd: 13, supportUsd: 4.5, totalUsd: 18.5 })
    expect(got.lowUsd).toBeCloseTo(13.5 + 5 / ESTIMATE_SPREAD)
    expect(got.highUsd).toBeCloseTo(13.5 + 5 * ESTIMATE_SPREAD)
  })

  it('is what was spent once nothing is left to run', () => {
    const spent = { runs: 4, agentsUsd: 8, supportUsd: 3, otherUsd: 1 }
    const rest = { runs: 0, originalUsd: null }
    expect(estimateOf({ spent, rest, replayFactor: 0.3, gradeUsd: 1, replayUsd: 1 })).toMatchObject({
      totalUsd: 12,
      lowUsd: 12,
      highUsd: 12,
    })
  })
})

describe('what a replay costs of its original', () => {
  it('is the default with no runs to learn from, and nears theirs as they add up', () => {
    expect(replayFactor({ runs: 0, spentUsd: 0, originalUsd: 0 })).toBe(REPLAY_FACTOR)
    const of = (runs: number) => replayFactor({ runs, spentUsd: runs * 5, originalUsd: runs * 10 }, 0.3)
    expect(of(1)).toBeCloseTo((5 + 0.3 * 100) / 110)
    expect(of(10)).toBeCloseTo(0.4)
    expect(of(1000)).toBeCloseTo(0.5, 2)
  })
})

describe('a config’s prices beside the original’s', () => {
  const RATIOS = { a: 0.5, b: 1.5 }
  it('is its one model’s, or the mean of its lists’ first models', () => {
    expect(priceRatio(configModels('a', null), RATIOS)).toBe(0.5)
    const lists = { default: ['a', 'x'], rules: [{ match: {}, models: ['b', 'a'] }] }
    expect(priceRatio(configModels(null, lists), RATIOS)).toBe(1)
  })

  it('leaves out a model with no price, and takes the original’s when none has one', () => {
    expect(priceRatio(['a', 'unpriced'], RATIOS)).toBe(0.5)
    expect(priceRatio(['unpriced'], RATIOS)).toBe(1)
    expect(priceRatio([], RATIOS)).toBe(1)
  })
})

describe('limits', () => {
  it('are a guard on configs and runs', () => {
    expect(MAX_STUDY_CONFIGS).toBe(8)
    expect(MAX_STUDY_RUNS).toBe(1000)
  })
})

describe("a study's mean session cost before it keeps any (AL-258)", () => {
  it('weighs the chosen sessions at their own costs and the random ones at the range’s mean', () => {
    expect(meanSessionCost({ chosenUsd: [9, 3], atRandom: 2, rangeMeanUsd: 1.5 })).toBe(3.75)
    expect(meanSessionCost({ chosenUsd: [], atRandom: 4, rangeMeanUsd: 2 })).toBe(2)
    expect(meanSessionCost({ chosenUsd: [9], atRandom: 0, rangeMeanUsd: 2 })).toBe(9)
  })

  it('leaves out a cost it does not know, and is null only when it knows none', () => {
    expect(meanSessionCost({ chosenUsd: [null, 4], atRandom: 1, rangeMeanUsd: null })).toBe(4)
    expect(meanSessionCost({ chosenUsd: [null], atRandom: 3, rangeMeanUsd: null })).toBeNull()
  })
})

describe('a config a study runs already (AL-286)', () => {
  const PLAN = { task_type: ['coding:plan'] }
  const EXPLORE = { task_type: ['coding:explore'] }
  const two = {
    rules: [
      { match: PLAN, candidates: [SONNET] },
      { match: EXPLORE, candidates: [HAIKU] },
    ],
    default: [OPUS],
  }
  const [planned] = expandStudy(BASE, two, { baseline: null, candidates: 'high' }).configs
  const lists = {
    default: [OPUS],
    rules: [
      { match: { task_type: ['coding:explore'] }, models: [HAIKU] },
      { match: PLAN, models: [SONNET] },
    ],
  }

  it('routes the same way at the same effort: by its lists, in any rule order, or as the one model', () => {
    expect(runsAlready(planned!, [{ model: null, lists, effort: 'high' }])).toBe(true)
    expect(runsAlready(planned!, [{ model: null, lists, effort: 'max' }])).toBe(false)
    expect(runsAlready(planned!, [{ model: null, lists: { ...lists, default: [SONNET] }, effort: 'high' }])).toBe(false)
    const [model] = expandStudy(null, { rules: [], default: [SOL] }, { baseline: null, candidates: null }).configs
    expect(runsAlready(model!, [{ model: SOL, lists: null, effort: null }])).toBe(true)
    // A draft that sends every turn to Sol is not Sol run as itself: their identities differ.
    expect(runsAlready(model!, [{ model: null, lists: { default: [SOL], rules: [] }, effort: null }])).toBe(false)
  })
})

describe('plannedMix and priceRatios', () => {
  const NONE = { input: 0, output: 0, cacheRead: 0, cacheCreate5m: 0, cacheCreate1h: 0 }
  // A range of ten sessions: $20, all output.
  const range = { rangeMeanUsd: 2, rangeMix: { usd: 20, tokens: { ...NONE, output: 1000 } } }
  const prices = { cheap: { ...NONE, input: 0.01, output: 0.004 } }

  it('weighs chosen sessions at their own tokens and random ones at the range’s, as the mean cost does', () => {
    const chosen = [
      { costUsd: 6, tokens: { ...NONE, input: 300 } },
      { costUsd: null, tokens: { ...NONE, input: 999 } },
    ]
    const mix = plannedMix({ chosen, atRandom: 2, ...range })
    expect(mix).toEqual({ usd: 10, tokens: { ...NONE, input: 300, output: 200 } })
    expect(priceRatios(mix, prices).cheap).toBeCloseTo((300 * 0.01 + 200 * 0.004) / 10)
  })

  it('leaves the range out with none at random, and has no ratio without a cost or tokens', () => {
    const own = { costUsd: 6, tokens: { ...NONE, input: 300 } }
    expect(plannedMix({ chosen: [own], atRandom: 0, ...range })).toEqual({ usd: 6, tokens: own.tokens })
    expect(priceRatios(plannedMix({ chosen: [], atRandom: 0, ...range }), prices)).toEqual({})
    expect(priceRatios({ usd: 6, tokens: NONE }, prices)).toEqual({})
  })
})
