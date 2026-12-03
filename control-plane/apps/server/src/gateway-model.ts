/**
 * The organization's analysis model, asked through the gateway, for the idle
 * pass's ticket call (docs/artifacts.md §13): mining's `llm.py` `structured`, as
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
 * (a model that thinks refuses a forced tool), asked once more when a reply has
 * none. Not streamed: the answer is a few block ranges. A model that takes no
 * effort is asked again without it, and a busy gateway or model is asked again
 * with backoff, as mining's calls are.
 */
import type { LlmClient, LlmResult, StructuredRequest } from '@tuneloop/cp-analysis/enterprise/core/processor'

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

interface Reply {
  content?: Array<{ type: string; name?: string; input?: unknown }>
  stop_reason?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
}

export function gatewayModel(o: GatewayModelOptions): LlmClient {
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

  return {
    provider: 'gateway',
    model: o.model,
    async completeStructured(req: StructuredRequest): Promise<LlmResult> {
      const body: Record<string, unknown> = {
        model: o.model,
        max_tokens: req.maxTokens ?? 16_000,
        system: req.cacheSystem
          ? [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }]
          : req.system,
        messages: [{ role: 'user', content: req.user }],
        tools: [{ name: req.toolName, description: 'Record the analysis.', input_schema: req.schema }],
        tool_choice: { type: 'auto' },
        output_config: { effort: o.effort ?? 'medium' },
      }
      let missed = 0
      let grown = false
      for (;;) {
        const reply = await ask(body)
        if (reply.stop_reason === 'refusal') throw new ModelError(`${o.model} declined the request`)
        const call = reply.content?.find((b) => b.type === 'tool_use' && b.name === req.toolName)
        if (call && call.input && typeof call.input === 'object') {
          const u = reply.usage ?? {}
          return {
            data: call.input as Record<string, unknown>,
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
        if (++missed === 2) throw new ModelError(`${o.model} answered without calling ${req.toolName}, twice`)
      }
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
