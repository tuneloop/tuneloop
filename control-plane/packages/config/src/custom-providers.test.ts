/**
 * Reading custom gateways' model lists. The fixtures are the shapes LiteLLM's
 * `/model/info` and OpenRouter's `/models` answered on 2026-11-20, cut down.
 */
import { describe, expect, it } from 'vitest'
import {
  listModels,
  presetForAddress,
  readModelInfo,
  readOpenAiModels,
  readOpenRouter,
  type FetchedList,
} from './custom-providers'

describe("LiteLLM's /model/info", () => {
  const info = {
    data: [
      {
        model_name: 'gpt-6-luna',
        litellm_params: { model: 'gpt-6-luna' },
        model_info: {
          input_cost_per_token: 1e-7,
          output_cost_per_token: 5e-7,
          cache_creation_input_token_cost: 1.25e-7,
          cache_read_input_token_cost: 1e-8,
          max_input_tokens: 400000,
        },
      },
      {
        model_name: 'opus',
        litellm_params: { model: 'anthropic/claude-opus-4-7' },
        model_info: { input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5, max_input_tokens: 1000000 },
      },
      {
        model_name: 'opus',
        litellm_params: { model: 'bedrock/us.anthropic.claude-opus-4-7' },
        model_info: { input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5, max_input_tokens: 1000000 },
      },
      { model_name: 'unpriced', litellm_params: { model: 'openai/unpriced' }, model_info: {} },
    ],
  }

  it('offers each alias once, with its rates per million and its window', () => {
    const [luna] = readModelInfo(info)!
    expect(luna).toEqual({
      id: 'gpt-6-luna',
      note: null,
      rates: { input: 0.1, output: 0.5, cache_write_5m: 0.125, cache_read: 0.01 },
      context1m: false,
    })
  })

  it('offers each deployment behind a load-balanced alias, which is how one is pinned', () => {
    const ids = readModelInfo(info)!.map((m) => [m.id, m.note])
    expect(ids).toEqual([
      ['gpt-6-luna', null],
      ['opus', null],
      ['anthropic/claude-opus-4-7', 'one deployment behind opus'],
      ['bedrock/us.anthropic.claude-opus-4-7', 'one deployment behind opus'],
      ['unpriced', 'openai/unpriced'],
    ])
    expect(readModelInfo(info)!.find((m) => m.id === 'opus')!.context1m).toBe(true)
  })

  it('leaves a model with no price unpriced rather than free', () => {
    expect(readModelInfo(info)!.find((m) => m.id === 'unpriced')!.rates).toBeNull()
  })

  it('reads nothing from a body that is not a list', () => {
    expect(readModelInfo({ error: 'no' })).toBeNull()
  })
})

describe("OpenRouter's model list", () => {
  const list = {
    data: [
      {
        id: 'anthropic/claude-haiku-5.5',
        name: 'Anthropic: Claude Haiku 5.5',
        context_length: 200000,
        endpoints: ['/api/v1/chat/completions', '/api/v1/messages', '/api/v1/responses'],
        pricing: {
          prompt: '0.0000001',
          completion: '0.0000005',
          input_cache_read: '0.00000001',
          input_cache_write: '0.000000125',
          input_cache_write_1h: '0.0000002',
        },
      },
      {
        id: 'anthropic/claude-haiku-5.5:batch',
        endpoints: ['/api/v1/batches'],
        pricing: { prompt: '0.00000005', completion: '0.00000025' },
      },
      { id: 'openrouter/auto', context_length: 2000000, pricing: { prompt: '-1', completion: '-1' } },
    ],
  }

  it('reads string prices per token into rates per million, cache writes included', () => {
    expect(readOpenRouter(list)![0]).toEqual({
      id: 'anthropic/claude-haiku-5.5',
      note: 'Anthropic: Claude Haiku 5.5',
      rates: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write_5m: 0.125, cache_write_1h: 0.2 },
      context1m: false,
    })
  })

  it('leaves out a model served only in batch, and does not price a router', () => {
    const models = readOpenRouter(list)!
    expect(models.map((m) => m.id)).toEqual(['anthropic/claude-haiku-5.5', 'openrouter/auto'])
    expect(models[1]!.rates).toBeNull()
    expect(models[1]!.context1m).toBe(true)
  })
})

describe('an OpenAI-shaped /v1/models', () => {
  it('gives ids and nothing else', () => {
    expect(readOpenAiModels({ object: 'list', data: [{ id: 'm', owned_by: 'openai' }] })).toEqual([
      { id: 'm', note: null, rates: null, context1m: false },
    ])
  })
})

describe('listing a preset', () => {
  const lists = (answers: Record<string, FetchedList>) => {
    const asked: string[] = []
    return {
      asked,
      fetch: async (path: string) => {
        asked.push(path)
        return answers[path] ?? { status: 404, body: null, problem: null }
      },
    }
  }

  it('falls back to /v1/models when /model/info is refused, and says so', async () => {
    const { asked, fetch } = lists({
      '/model/info': { status: 403, body: { error: 'admin only' }, problem: null },
      '/v1/models': { status: 200, body: { data: [{ id: 'gpt-6-luna' }] }, problem: null },
    })
    const listing = await listModels('litellm', fetch)
    expect(asked).toEqual(['/model/info', '/v1/models'])
    expect(listing.source).toBe('/v1/models')
    expect(listing.models.map((m) => m.id)).toEqual(['gpt-6-luna'])
    expect(listing.problems).toEqual(['/model/info answered 403'])
  })

  it('stops at an address the gateway would not reach', async () => {
    const { asked, fetch } = lists({
      '/v1/models/user': { status: null, body: null, problem: 'not a public address' },
    })
    const listing = await listModels('openrouter', fetch)
    expect(asked).toEqual(['/v1/models/user'])
    expect(listing).toEqual({ models: [], source: null, problems: ['not a public address'] })
  })

  it('ends with no models, and every reason, when nothing answers a list', async () => {
    const listing = await listModels('other', lists({}).fetch)
    expect(listing).toEqual({ models: [], source: null, problems: ['/v1/models answered 404'] })
  })
})

describe('the preset an address suggests', () => {
  it('is OpenRouter by its host, and otherwise none', () => {
    expect(presetForAddress('https://openrouter.ai/api')).toBe('openrouter')
    expect(presetForAddress('http://localhost:4000')).toBeNull()
    expect(presetForAddress('not a url')).toBeNull()
  })
})
