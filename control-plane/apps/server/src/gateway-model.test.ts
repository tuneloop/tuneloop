/** The analysis model through the gateway, as the idle pass's ticket call asks it (docs/artifacts.md §13). */
import { describe, expect, it } from 'vitest'
import { gatewayModel, ModelError } from './gateway-model'

interface Sent {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** A gateway answering each call with the next of `answers`: a status and a body. */
function gateway(answers: Array<{ status: number; body: unknown }>) {
  const sent: Sent[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
    const next = answers.shift()!
    return new Response(JSON.stringify(next.body), { status: next.status })
  }) as unknown as typeof fetch
  return { sent, fetchImpl }
}

const toolReply = (input: unknown) => ({
  content: [{ type: 'tool_use', name: 'record_analysis', input }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 10, output_tokens: 5 },
})

const request = { system: 'sys', user: 'the session', schema: { type: 'object' }, toolName: 'record_analysis' }

const model = (fetchImpl: typeof fetch) =>
  gatewayModel({
    gatewayUrl: 'http://gateway:4318/',
    key: 'tl_sk_analysis',
    model: 'anthropic/claude-sonnet-5-5',
    fetchImpl,
    sleep: async () => {},
  })

describe('gatewayModel', () => {
  it("asks the gateway's Messages endpoint on the Analysis key, marked synthetic, and returns the tool's input", async () => {
    const { sent, fetchImpl } = gateway([{ status: 200, body: toolReply({ ticket_runs: [] }) }])
    const answer = await model(fetchImpl).completeStructured(request)
    expect(answer.data).toEqual({ ticket_runs: [] })
    expect(answer.usage).toMatchObject({ input: 10, output: 5 })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe('http://gateway:4318/v1/messages')
    expect(sent[0]!.headers).toMatchObject({ 'x-api-key': 'tl_sk_analysis', 'x-tuneloop-synthetic': 'analysis' })
    expect(sent[0]!.body).toMatchObject({
      model: 'anthropic/claude-sonnet-5-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'the session' }],
      tools: [{ name: 'record_analysis', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto' },
      output_config: { effort: 'medium' },
    })
  })

  it('marks the system prompt cacheable when asked, as the defect agent asks it every turn', async () => {
    const { sent, fetchImpl } = gateway([{ status: 200, body: toolReply({}) }])
    await model(fetchImpl).completeStructured({ ...request, cacheSystem: true })
    expect(sent[0]!.body.system).toEqual([{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }])
  })

  it('asks again when busy, without effort for a model that takes none, and once more when the reply has no tool call', async () => {
    const { sent, fetchImpl } = gateway([
      { status: 529, body: { error: { message: 'Overloaded' } } },
      { status: 400, body: { error: { message: 'output_config.effort: not supported by this model' } } },
      { status: 200, body: { content: [{ type: 'text', text: 'Sure.' }], stop_reason: 'end_turn' } },
      { status: 200, body: toolReply({ ticket_runs: [{ from: 0, to: 0, ticket: 0 }] }) },
    ])
    const answer = await model(fetchImpl).completeStructured(request)
    expect(answer.data).toEqual({ ticket_runs: [{ from: 0, to: 0, ticket: 0 }] })
    expect(sent.map((s) => 'output_config' in s.body)).toEqual([true, true, false, false])
  })

  it('a refusal it cannot retry is a ModelError', async () => {
    const { fetchImpl } = gateway([{ status: 401, body: { error: { message: 'invalid api key' } } }])
    await expect(model(fetchImpl).completeStructured(request)).rejects.toThrow(ModelError)
  })
})
