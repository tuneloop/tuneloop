import { describe, expect, it } from 'vitest'
import { defaultAnalysisModel } from './analysis-setup'

describe('the analysis model offered by default', () => {
  it('is the first of ours served, in our order', () => {
    expect(defaultAnalysisModel(['bedrock/gpt-6-luna', 'anthropic/claude-sonnet-5-5'])).toBe(
      'anthropic/claude-sonnet-5-5',
    )
    expect(defaultAnalysisModel(['together/deepseek-v4.1-flash', 'bedrock/gpt-6-luna'])).toBe('bedrock/gpt-6-luna')
    expect(defaultAnalysisModel(['gemini/gemini-4-neon', 'zai/glm-5.3', 'together/deepseek-v4.1-flash'])).toBe(
      'together/deepseek-v4.1-flash',
    )
    expect(defaultAnalysisModel(['gemini/gemini-4-neon', 'zai/glm-5.3'])).toBe('zai/glm-5.3')
    expect(defaultAnalysisModel(['gemini/gemini-4-neon', 'zai/glm-5.3-flash'])).toBe('gemini/gemini-4-neon')
  })

  it('Sonnet 5.6 over 5.5, which stays for a configuration published before 5.6', () => {
    expect(defaultAnalysisModel(['bedrock/claude-sonnet-5-5', 'bedrock/claude-sonnet-5-6'])).toBe(
      'bedrock/claude-sonnet-5-6',
    )
  })

  it('older Sonnets and Lunas are not offered', () => {
    expect(
      defaultAnalysisModel(['bedrock/claude-sonnet-5', 'bedrock/gpt-5.6-luna', 'bedrock/claude-sonnet-4-6']),
    ).toBeNull()
    expect(defaultAnalysisModel(['bedrock/claude-sonnet-5', 'gemini/gemini-4-neon'])).toBe('gemini/gemini-4-neon')
  })

  it('deepseek-v4.1 is any of its variants; between providers, the first listed', () => {
    expect(defaultAnalysisModel(['deepseek/deepseek-v4.1-flash-1214', 'fireworks/deepseek-v4.1-flash'])).toBe(
      'deepseek/deepseek-v4.1-flash-1214',
    )
    expect(defaultAnalysisModel(['together/deepseek-v4-pro'])).toBeNull()
  })

  it('a model is named by what follows its provider: a custom provider’s counts', () => {
    expect(defaultAnalysisModel(['my-proxy/claude-sonnet-5-5'])).toBe('my-proxy/claude-sonnet-5-5')
  })

  it('none of ours served: none, and the admin chooses', () => {
    expect(defaultAnalysisModel(['bedrock/claude-opus-5-5'])).toBeNull()
    expect(defaultAnalysisModel([])).toBeNull()
  })
})
