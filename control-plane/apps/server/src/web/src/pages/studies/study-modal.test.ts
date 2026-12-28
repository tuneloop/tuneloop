import { describe, expect, it } from 'vitest'
import {
  baseHasUnservedModels,
  defaultRandomSampleCount,
  filterCandidateChoices,
  formatModelChoices,
  initialMaxMessagesState,
  pruneBaselineCollision,
  remainingRandomSessions,
  resolveMaxMessages,
  suggestedStudyName,
} from './study-modal'

describe('formatModelChoices', () => {
  it('strips provider prefixes when bare model IDs are unique', () => {
    const out = formatModelChoices([
      'anthropic-api/claude-sonnet-4-6',
      'openai-api/gpt-5.4',
      'google-gemini/gemini-3.1-pro',
    ])
    expect(out).toEqual([
      {
        ref: 'anthropic-api/claude-sonnet-4-6',
        model: 'claude-sonnet-4-6',
        provider: 'anthropic-api',
        disambiguate: false,
        label: 'claude-sonnet-4-6',
      },
      {
        ref: 'openai-api/gpt-5.4',
        model: 'gpt-5.4',
        provider: 'openai-api',
        disambiguate: false,
        label: 'gpt-5.4',
      },
      {
        ref: 'google-gemini/gemini-3.1-pro',
        model: 'gemini-3.1-pro',
        provider: 'google-gemini',
        disambiguate: false,
        label: 'gemini-3.1-pro',
      },
    ])
  })

  it('disambiguates only models offered under multiple connected providers', () => {
    const out = formatModelChoices([
      'anthropic-api/claude-sonnet-4-6',
      'aws-bedrock/claude-sonnet-4-6',
      'openai-api/gpt-5.4',
    ])
    expect(out.map((c) => ({ ref: c.ref, disambiguate: c.disambiguate, label: c.label }))).toEqual([
      {
        ref: 'anthropic-api/claude-sonnet-4-6',
        disambiguate: true,
        label: 'claude-sonnet-4-6 · anthropic-api',
      },
      {
        ref: 'aws-bedrock/claude-sonnet-4-6',
        disambiguate: true,
        label: 'claude-sonnet-4-6 · aws-bedrock',
      },
      {
        ref: 'openai-api/gpt-5.4',
        disambiguate: false,
        label: 'gpt-5.4',
      },
    ])
  })
})

describe('filterCandidateChoices', () => {
  const choices = formatModelChoices([
    'anthropic-api/claude-sonnet-4-6',
    'anthropic-api/claude-opus-4-6',
    'openai-api/gpt-5.4',
    'google-gemini/gemini-3.1-pro',
  ])

  it('excludes baseline or already-running models unless currently selected', () => {
    const excluded = new Set(['anthropic-api/claude-sonnet-4-6'])
    const res = filterCandidateChoices({
      choices,
      selected: [],
      excluded,
      query: '',
    })
    expect(res.availableCount).toBe(3)
    expect(res.visible.map((c) => c.ref)).toEqual([
      'anthropic-api/claude-opus-4-6',
      'openai-api/gpt-5.4',
      'google-gemini/gemini-3.1-pro',
    ])
    expect(res.pinnedSelected).toEqual([])
  })

  it('pins already-selected models that do not match the active search query', () => {
    const res = filterCandidateChoices({
      choices,
      selected: ['openai-api/gpt-5.4', 'anthropic-api/claude-opus-4-6'],
      query: 'claude',
    })
    expect(res.visible.map((c) => c.ref)).toEqual(['anthropic-api/claude-sonnet-4-6', 'anthropic-api/claude-opus-4-6'])
    expect(res.pinnedSelected.map((c) => c.ref)).toEqual(['openai-api/gpt-5.4'])
  })
})

describe('pruneBaselineCollision', () => {
  it('drops the baseline model from candidates when efforts match, but keeps it for cross-effort comparisons', () => {
    const picked = ['anthropic-api/claude-sonnet-4-6', 'openai-api/gpt-5.4']
    expect(pruneBaselineCollision(picked, 'anthropic-api/claude-sonnet-4-6', true)).toEqual(['openai-api/gpt-5.4'])
    expect(pruneBaselineCollision(picked, 'anthropic-api/claude-sonnet-4-6', false)).toEqual(picked)
  })
})

describe('baseHasUnservedModels', () => {
  const servable = ['anthropic-api/claude-sonnet-4-6', 'openai-api/gpt-5.4']

  it('returns false when every rule and default model in base is servable', () => {
    expect(
      baseHasUnservedModels(
        {
          default: ['anthropic-api/claude-sonnet-4-6'],
          rules: [{ match: { task_type: ['coding:plan'] }, models: ['openai-api/gpt-5.4'] }],
        },
        servable,
      ),
    ).toBe(false)
  })

  it('returns true when base contains pass-through subscription or disabled models', () => {
    expect(
      baseHasUnservedModels(
        {
          default: ['claude-subscription/claude-opus-4-6'],
          rules: [{ match: { task_type: ['coding:plan'] }, models: ['openai-api/gpt-5.4'] }],
        },
        servable,
      ),
    ).toBe(true)
  })
})

describe('defaultRandomSampleCount', () => {
  it('clamps to eligible count when positive and under 5, defaulting to 5 otherwise', () => {
    expect(defaultRandomSampleCount(2)).toBe(2)
    expect(defaultRandomSampleCount(12)).toBe(5)
    expect(defaultRandomSampleCount(0)).toBe(5)
    expect(defaultRandomSampleCount(null)).toBe(5)
  })
})

describe('suggestedStudyName', () => {
  it('uses the session title on single-session studies and model matchup on multi-session model studies', () => {
    expect(
      suggestedStudyName({
        sessions: [{ title: 'Fix OAuth callback redirect', firstPrompt: null }],
        bySignals: false,
        candidates: ['openai-api/gpt-5.4'],
        baselineModel: 'anthropic-api/claude-sonnet-4-6',
        dayLabel: 'Dec 9',
      }),
    ).toBe('Fix OAuth callback redirect · Dec 9')

    expect(
      suggestedStudyName({
        sessions: [
          { title: 'Session A', firstPrompt: null },
          { title: 'Session B', firstPrompt: null },
        ],
        bySignals: false,
        candidates: ['openai-api/gpt-5.4'],
        baselineModel: 'anthropic-api/claude-sonnet-4-6',
        dayLabel: 'Dec 9',
      }),
    ).toBe('gpt-5.4 vs claude-sonnet-4-6 · Dec 9')

    expect(
      suggestedStudyName({
        sessions: [],
        bySignals: false,
        candidates: ['openai-api/gpt-5.4', 'anthropic-api/claude-opus-4-6', 'google-gemini/gemini-3.1-pro'],
        baselineModel: 'anthropic-api/claude-sonnet-4-6',
        dayLabel: 'Dec 9',
      }),
    ).toBe('gpt-5.4 +2 vs claude-sonnet-4-6 · Dec 9')
  })
})

describe('maxMessages modal state helpers', () => {
  it('defaults to checked at 15 for new studies and chosen-only existing studies, and preserves an existing random sampling setting', () => {
    expect(initialMaxMessagesState()).toEqual({ skipLong: true, maxMessages: '15' })
    expect(initialMaxMessagesState({ sessionsWanted: 2, sessionsChosen: 2, maxMessages: null })).toEqual({
      skipLong: true,
      maxMessages: '15',
    })
    expect(initialMaxMessagesState({ sessionsWanted: 6, sessionsChosen: 1, maxMessages: 25 })).toEqual({
      skipLong: true,
      maxMessages: '25',
    })
    expect(initialMaxMessagesState({ sessionsWanted: 5, sessionsChosen: 0, maxMessages: null })).toEqual({
      skipLong: false,
      maxMessages: '15',
    })
  })

  it('resolves maxMessages only when random sampling and skipLong are active, flagging invalid thresholds', () => {
    expect(resolveMaxMessages({ randomCount: 0, skipLong: true, rawMaxMessages: '' })).toEqual({ value: null })
    expect(resolveMaxMessages({ randomCount: 5, skipLong: false, rawMaxMessages: 'abc' })).toEqual({ value: null })
    expect(resolveMaxMessages({ randomCount: 5, skipLong: true, rawMaxMessages: '15' })).toEqual({ value: 15 })
    expect(resolveMaxMessages({ randomCount: 5, skipLong: true, rawMaxMessages: ' 20 ' })).toEqual({ value: 20 })
    expect(resolveMaxMessages({ randomCount: 5, skipLong: true, rawMaxMessages: '0' })).toEqual({ invalid: true })
    expect(resolveMaxMessages({ randomCount: 5, skipLong: true, rawMaxMessages: '-3' })).toEqual({ invalid: true })
    expect(resolveMaxMessages({ randomCount: 5, skipLong: true, rawMaxMessages: '1.5' })).toEqual({ invalid: true })
    expect(resolveMaxMessages({ randomCount: 5, skipLong: true, rawMaxMessages: '' })).toEqual({ invalid: true })
  })

  it('counts previously skipped too_long sessions back into remaining capacity when raised or unchecked', () => {
    const base = { sessionsLeft: 1, tooLongTurns: [18, 24, 40] }
    expect(remainingRandomSessions({ ...base, maxMessages: 15 })).toBe(1)
    expect(remainingRandomSessions({ ...base, maxMessages: 24 })).toBe(3)
    expect(remainingRandomSessions({ ...base, maxMessages: null })).toBe(4)
  })
})
