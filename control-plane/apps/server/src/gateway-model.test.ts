/** The analysis model through the gateway, as the idle pass's ticket call asks it (docs/internal/artifacts.md §13). */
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
    // Asked again with a correction, not the identical request, which would only get the same reply.
    const asked = sent.map((s) => (s.body.messages as Array<{ content: string }>)[0]!.content)
    expect(asked[2]).toBe('the session')
    expect(asked[3]).toMatch(/^the session\n\n.*called no tool.*record_analysis/s)
  })

  it('a reply calling another tool is asked again with a correction naming the tool, and twice is a ModelError', async () => {
    const { sent, fetchImpl } = gateway([
      { status: 200, body: { content: [{ type: 'tool_use', name: 'get_pr', input: {} }], stop_reason: 'tool_use' } },
      { status: 200, body: { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' } },
    ])
    await expect(model(fetchImpl).completeStructured(request)).rejects.toThrow(
      'answered without calling record_analysis, twice',
    )
    const asked = sent.map((s) => (s.body.messages as Array<{ content: string }>)[0]!.content)
    expect(asked[1]).toMatch(/called get_pr, which is not one of your tools.*record_analysis/s)
  })

  const tools = {
    system: 'sys',
    user: 'the bug',
    tools: [
      { name: 'get_pr', description: 'Read a PR.', schema: { type: 'object', required: ['number'] } },
      { name: 'finish', description: 'Deliver the verdict.', schema: { type: 'object' } },
    ],
  }

  it('offers several tools, one call per reply, and returns the call by whatever name the model gave it', async () => {
    const { sent, fetchImpl } = gateway([
      {
        status: 200,
        body: {
          content: [
            { type: 'thinking', thinking: '' },
            { type: 'tool_use', name: 'read_file', input: { path: 'a.ts' } },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ])
    const answer = await model(fetchImpl).chooseTool(tools)
    // A name it wasn't offered is the caller's to correct: the defect agent spends a step telling the model.
    expect(answer).toMatchObject({ name: 'read_file', input: { path: 'a.ts' }, usage: { input: 10, output: 5 } })
    expect(sent[0]!.body).toMatchObject({
      tools: [
        { name: 'get_pr', description: 'Read a PR.', input_schema: { type: 'object', required: ['number'] } },
        { name: 'finish', description: 'Deliver the verdict.', input_schema: { type: 'object' } },
      ],
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      messages: [{ role: 'user', content: 'the bug' }],
      output_config: { effort: 'medium' },
    })
  })

  it("asks at the request's own effort when it names one", async () => {
    const call = { content: [{ type: 'tool_use', name: 'finish', input: {} }], stop_reason: 'tool_use' }
    const { sent, fetchImpl } = gateway([{ status: 200, body: call }])
    await model(fetchImpl).chooseTool({ ...tools, effort: 'high' })
    expect(sent[0]!.body.output_config).toEqual({ effort: 'high' })
  })

  it('a reply calling no tool is asked again with a correction listing the tools, and twice is a ModelError', async () => {
    const text = {
      status: 200,
      body: { content: [{ type: 'text', text: 'I will read #119.' }], stop_reason: 'end_turn' },
    }
    const call = { content: [{ type: 'tool_use', name: 'get_pr', input: { number: 119 } }], stop_reason: 'tool_use' }
    const once = gateway([text, { status: 200, body: call }])
    expect(await model(once.fetchImpl).chooseTool(tools)).toMatchObject({ name: 'get_pr', input: { number: 119 } })
    const asked = once.sent.map((s) => (s.body.messages as Array<{ content: string }>)[0]!.content)
    expect(asked[0]).toBe('the bug')
    expect(asked[1]).toMatch(/^the bug\n\n.*called no tool.*get_pr.*finish/s)

    const twice = gateway([text, text])
    await expect(model(twice.fetchImpl).chooseTool(tools)).rejects.toThrow('answered without calling a tool, twice')
  })

  it('a refusal it cannot retry is a ModelError', async () => {
    const { fetchImpl } = gateway([{ status: 401, body: { error: { message: 'invalid api key' } } }])
    await expect(model(fetchImpl).completeStructured(request)).rejects.toThrow(ModelError)
  })
})
