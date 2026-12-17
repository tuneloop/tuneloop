/**
 * The organization's analysis model, asked through the gateway, for the idle
 * pass's ticket call (docs/internal/artifacts.md §13): mining's `llm.py` `structured`, as
 * much of it as one call needs.
 *
 * The model is the one picked under Settings → Analysis for the switch asking
 * (`org_analysis.model`), asked on the gateway's Messages endpoint with the key
 * the control plane minted when that switch was turned on ("Analysis" for
 * enrichment, "Defect tracking" for defect origin tracking). The gateway resolves the model,
 * holds the provider's credential, translates to its wire, and prices and
 * records the call. It says it isn't developer work
 * (`x-tuneloop-synthetic: analysis`), so the session the gateway rebuilds from it
 * is never analysed, studied or costed as the organization's own.
 *
 * The answer is a tool call whose input is the result, with `tool_choice` auto
 * (a model that thinks refuses a forced tool). The defect agent's turn is a
 * choice among several tools instead (`chooseTool`), one call per reply. A
 * reply with no call is asked once more, with a line after the user's message
 * saying what it called and what to call: the identical request would only get
 * the identical reply. Not streamed: the answer is a few block ranges. A model
 * that takes no effort is asked again without it, and a busy gateway or model is
 * asked again with backoff, as mining's calls are.
 */
import type {
  JsonSchema,
  LlmClient,
  LlmResult,
  StructuredRequest,
} from '@tuneloop/cp-analysis/enterprise/core/processor'
import type { TokenUsage } from '@tuneloop/cp-analysis/enterprise/core/model'

const RETRIED = new Set([408, 409, 429, 500, 502, 503, 504, 529])
const BACKOFF_CAP_MS = 60_000

export interface GatewayModelOptions {
  /** The gateway's base URL (`TUNELOOP_GATEWAY_URL`). */
  gatewayUrl: string
  /** The organization's Analysis key, opened. */
  key: string
  /** A gateway model id. */
  model: string
  effort?: 'low' | 'medium' | 'high'
  /** How many times a busy or unreachable gateway is asked again. */
  retries?: number
  backoffMs?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

/** Why the model gave no answer. */
export class ModelError extends Error {}

/** A tool the model may call. */
export interface ToolSpec {
  name: string
  description: string
  schema: JsonSchema
}

export interface ToolRequest {
  system: string
  user: string
  tools: ToolSpec[]
  maxTokens?: number
  /** Send the system prompt as a cacheable block, for a caller that repeats it. */
  cacheSystem?: boolean
  /** This request's effort, over the model's own (medium by default). */
  effort?: GatewayModelOptions['effort']
}

/** The call the model made: a name it may not have been offered, and its input unchecked. */
export interface ToolChoice {
  name: string
  input: Record<string, unknown>
  usage: TokenUsage
}

/** The analysis model: one structured answer, or, for the defect agent's turn, one call among several tools. */
export interface AnalysisModel extends LlmClient {
  chooseTool(req: ToolRequest): Promise<ToolChoice>
}

type Block = { type: string; name?: string; input?: unknown }

interface Reply {
  content?: Block[]
  stop_reason?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
}

const isCall = (b: Block): b is Block & { name: string; input: Record<string, unknown> } =>
  b.type === 'tool_use' && typeof b.name === 'string' && !!b.input && typeof b.input === 'object'

export function gatewayModel(o: GatewayModelOptions): AnalysisModel {
  const fetchImpl = o.fetchImpl ?? fetch
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const retries = o.retries ?? 5
  const backoffMs = o.backoffMs ?? 2000
  const url = o.gatewayUrl.replace(/\/+$/, '') + '/v1/messages'
  const headers = {
    'x-tuneloop-synthetic': 'analysis',
    'x-api-key': o.key,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  }

  async function ask(body: Record<string, unknown>): Promise<Reply> {
    let last = ''
    for (let attempt = 0; attempt <= retries; attempt++) {
      let response: Response
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(o.timeoutMs ?? 600_000),
        })
      } catch (error) {
        last = `the gateway did not answer: ${error instanceof Error ? error.message : String(error)}`
        if (attempt < retries)
          await sleep(Math.min(BACKOFF_CAP_MS, backoffMs * 2 ** attempt) * (0.5 + Math.random() / 2))
        continue
      }
      if (response.ok) return (await response.json()) as Reply
      const message = await errorMessage(response)
      if (response.status === 400 && /effort/.test(message) && 'output_config' in body) {
        // A model that takes no effort: asked again without it, as mining does.
        delete body.output_config
        attempt--
        continue
      }
      if (!RETRIED.has(response.status)) throw new ModelError(`the gateway answered ${response.status}: ${message}`)
      last = `the gateway answered ${response.status}: ${message}`
      if (attempt < retries) await sleep(Math.min(BACKOFF_CAP_MS, backoffMs * 2 ** attempt) * (0.5 + Math.random() / 2))
    }
    throw new ModelError(last)
  }

  /**
   * Asks until a reply carries a call `pick` takes. A reply without one is asked once more with `correction(reply)`
   * after the user's message; a second miss is a ModelError saying it answered without calling `wanted`.
   */
  async function called(
    body: Record<string, unknown>,
    user: string,
    pick: (blocks: Block[]) => (Block & { name: string; input: Record<string, unknown> }) | undefined,
    correction: (blocks: Block[]) => string,
    wanted: string,
  ): Promise<ToolChoice> {
    let missed = 0
    let grown = false
    for (;;) {
      const reply = await ask(body)
      if (reply.stop_reason === 'refusal') throw new ModelError(`${o.model} declined the request`)
      const call = pick(reply.content ?? [])
      if (call) {
        const u = reply.usage ?? {}
        return {
          name: call.name,
          input: call.input,
          usage: {
            input: u.input_tokens ?? 0,
            output: u.output_tokens ?? 0,
            cacheCreate5m: u.cache_creation_input_tokens ?? 0,
            cacheCreate1h: 0,
            cacheRead: u.cache_read_input_tokens ?? 0,
          },
        }
      }
      if (reply.stop_reason === 'max_tokens' && !grown) {
        // Thinking counts against the limit.
        body.max_tokens = (body.max_tokens as number) * 2
        grown = true
        continue
      }
      if (++missed === 2) throw new ModelError(`${o.model} answered without calling ${wanted}, twice`)
      body.messages = [{ role: 'user', content: `${user}\n\n${correction(reply.content ?? [])}` }]
    }
  }

  const request = (req: { system: string; user: string; maxTokens?: number; cacheSystem?: boolean }) => ({
    model: o.model,
    max_tokens: req.maxTokens ?? 16_000,
    system: req.cacheSystem ? [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }] : req.system,
    messages: [{ role: 'user', content: req.user }],
  })

  /** What a reply that missed called instead, for the correction. */
  const instead = (blocks: Block[]): string => {
    const names = blocks.filter(isCall).map((b) => b.name)
    return names.length
      ? `Your previous reply called ${names.join(', ')}, which is not one of your tools.`
      : 'Your previous reply called no tool.'
  }

  return {
    provider: 'gateway',
    model: o.model,
    async completeStructured(req: StructuredRequest): Promise<LlmResult> {
      const body: Record<string, unknown> = {
        ...request(req),
        tools: [{ name: req.toolName, description: 'Record the analysis.', input_schema: req.schema }],
        tool_choice: { type: 'auto' },
        output_config: { effort: o.effort ?? 'medium' },
      }
      const call = await called(
        body,
        req.user,
        (blocks) => blocks.filter(isCall).find((b) => b.name === req.toolName),
        (blocks) => `${instead(blocks)} Answer by calling the ${req.toolName} tool.`,
        req.toolName,
      )
      return { data: call.input, usage: call.usage }
    },
    async chooseTool(req: ToolRequest): Promise<ToolChoice> {
      const body: Record<string, unknown> = {
        ...request(req),
        tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })),
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        output_config: { effort: req.effort ?? o.effort ?? 'medium' },
      }
      const names = req.tools.map((t) => t.name).join(', ')
      return called(
        body,
        req.user,
        // Any call, even to a tool it wasn't offered: the caller tells the model what went wrong.
        (blocks) => blocks.find(isCall),
        () => `Your previous reply called no tool. Answer by calling one of your tools: ${names}.`,
        'a tool',
      )
    },
  }
}

async function errorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '')
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } }
    return parsed.error?.message ?? text.slice(0, 500)
  } catch {
    return text.slice(0, 500)
  }
}
