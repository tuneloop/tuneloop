/**
 * Custom providers' model lists (docs/internal/custom-providers.md).
 *
 * **A preset fills fields, and the form does that.** The address, wires and
 * fixed headers a preset suggests live in the provider form, which writes them
 * as plain fields; what is published is the fields alone, so the gateway never
 * branches on which gateway it is talking to. What is left for the server is
 * which of a gateway's lists to read, and how.
 *
 * The lists are read through the gateway (`Validator.fetchCustom`), which
 * holds a custom address to the same network rule a request is held to. The
 * reading is here: pure functions of the JSON that came back.
 */
import type { Rates } from './rows'

export type PresetId = 'litellm' | 'openrouter' | 'other'

/** Each preset's lists, best first; the first that answers a list wins. */
export const PRESET_LISTS: Record<PresetId, string[]> = {
  // `/model/info` takes a plain virtual key and lists only its models, with
  // the backend behind each alias and its rates.
  litellm: ['/model/info', '/v1/models'],
  // `/models/user` is filtered by the account's provider and privacy
  // settings; the plain list needs no key at all.
  openrouter: ['/v1/models/user', '/v1/models'],
  other: ['/v1/models'],
}

/** A suggestion for the form, which the person can change: OpenRouter by its
 * host. LiteLLM has no address of its own to tell it by. */
export function presetForAddress(address: string): PresetId | null {
  try {
    return new URL(address).hostname === 'openrouter.ai' ? 'openrouter' : null
  } catch {
    return null
  }
}

/** One model a gateway's list offered. */
export interface ListedModel {
  /** What the gateway calls it: the `upstream_id` it would be sent as. */
  id: string
  /** Something the list says about it worth showing beside it. */
  note: string | null
  rates: Rates | null
  /** Its context window is 1M tokens or more. */
  context1m: boolean
}

/** What reading a gateway's lists came to. */
export interface ModelListing {
  models: ListedModel[]
  /** The path that answered, or null when none did. */
  source: string | null
  /** Why no list was read, or why a better one was not, for the form. */
  problems: string[]
}

/** What `fetchCustom` hands back for one path. */
export interface FetchedList {
  status: number | null
  body: unknown
  problem: string | null
}

const WINDOW_1M = 1_000_000

/** USD per token, as a number or a numeric string, to USD per million; null
 * for anything else, and for the negative figure OpenRouter gives a router
 * whose price depends on what it picks. */
function perMillion(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null
  // Per token is a tiny float; scale and round off the binary noise.
  return Math.round(n * 1e6 * 1e9) / 1e9
}

function rates(
  input: unknown,
  output: unknown,
  cacheRead?: unknown,
  cacheWrite?: unknown,
  cacheWrite1h?: unknown,
): Rates | null {
  const i = perMillion(input)
  const o = perMillion(output)
  if (i === null || o === null) return null
  const out: Rates = { input: i, output: o }
  const read = perMillion(cacheRead)
  const write = perMillion(cacheWrite)
  const write1h = perMillion(cacheWrite1h)
  if (read !== null) out.cache_read = read
  if (write !== null) out.cache_write_5m = write
  if (write1h !== null) out.cache_write_1h = write1h
  return out
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const dataOf = (body: unknown): unknown[] | null => (isObject(body) && Array.isArray(body.data) ? body.data : null)

/**
 * LiteLLM's `/model/info`, which a plain virtual key may read and which lists
 * only that key's models: each deployment's alias (`model_name`), the backend
 * behind it (`litellm_params.model`) and its rates.
 *
 * An alias load-balanced over several deployments is offered once, and each
 * of its backends besides: naming a backend string reaches that deployment
 * alone, which is how one is pinned.
 */
export function readModelInfo(body: unknown): ListedModel[] | null {
  const data = dataOf(body)
  if (!data) return null
  const byAlias = new Map<string, Array<Record<string, unknown>>>()
  for (const entry of data) {
    if (!isObject(entry) || typeof entry.model_name !== 'string') continue
    byAlias.set(entry.model_name, [...(byAlias.get(entry.model_name) ?? []), entry])
  }
  const out: ListedModel[] = []
  for (const [alias, deployments] of byAlias) {
    const facts = (entry: Record<string, unknown>) => {
      const info = isObject(entry.model_info) ? entry.model_info : {}
      return {
        rates: rates(
          info.input_cost_per_token,
          info.output_cost_per_token,
          info.cache_read_input_token_cost,
          info.cache_creation_input_token_cost,
          info.cache_creation_input_token_cost_above_1hr,
        ),
        context1m: typeof info.max_input_tokens === 'number' && info.max_input_tokens >= WINDOW_1M,
      }
    }
    const backends = deployments
      .map((d) => (isObject(d.litellm_params) ? d.litellm_params.model : null))
      .filter((b): b is string => typeof b === 'string')
    out.push({
      id: alias,
      note: backends.length === 1 && backends[0] !== alias ? backends[0]! : null,
      ...facts(deployments[0]!),
    })
    if (deployments.length > 1) {
      for (const deployment of deployments) {
        const backend = isObject(deployment.litellm_params) ? deployment.litellm_params.model : null
        if (typeof backend !== 'string' || backend === alias || out.some((m) => m.id === backend)) continue
        out.push({ id: backend, note: `one deployment behind ${alias}`, ...facts(deployment) })
      }
    }
  }
  return out
}

/**
 * OpenRouter's model list. A model served only in batch is left out: it
 * answers neither wire.
 */
export function readOpenRouter(body: unknown): ListedModel[] | null {
  const data = dataOf(body)
  if (!data) return null
  const out: ListedModel[] = []
  for (const entry of data) {
    if (!isObject(entry) || typeof entry.id !== 'string') continue
    const endpoints = Array.isArray(entry.endpoints) ? entry.endpoints : null
    if (
      endpoints &&
      !endpoints.some((e) => typeof e === 'string' && /\/(messages|responses|chat\/completions)$/.test(e))
    ) {
      continue
    }
    const pricing = isObject(entry.pricing) ? entry.pricing : {}
    out.push({
      id: entry.id,
      note: typeof entry.name === 'string' && entry.name !== entry.id ? entry.name : null,
      rates: rates(
        pricing.prompt,
        pricing.completion,
        pricing.input_cache_read,
        pricing.input_cache_write,
        pricing.input_cache_write_1h,
      ),
      context1m: typeof entry.context_length === 'number' && entry.context_length >= WINDOW_1M,
    })
  }
  return out
}

/** An OpenAI-shaped `/v1/models`: ids, and nothing else to go on. */
export function readOpenAiModels(body: unknown): ListedModel[] | null {
  const data = dataOf(body)
  if (!data) return null
  return data
    .filter((entry): entry is { id: string } => isObject(entry) && typeof entry.id === 'string')
    .map((entry) => ({ id: entry.id, note: null, rates: null, context1m: false }))
}

/** How each preset reads each of its paths. */
function readerFor(preset: PresetId, path: string): (body: unknown) => ListedModel[] | null {
  if (preset === 'litellm' && path === '/model/info') return readModelInfo
  if (preset === 'openrouter') return readOpenRouter
  return readOpenAiModels
}

/**
 * Read a preset's lists in order through `fetch`, until one answers.
 *
 * A list that answers nothing readable, or is refused, is a problem to show,
 * not an error: the form then asks for model names by hand.
 */
export async function listModels(
  preset: PresetId,
  fetch: (path: string) => Promise<FetchedList>,
): Promise<ModelListing> {
  const problems: string[] = []
  for (const path of PRESET_LISTS[preset]) {
    const fetched = await fetch(path)
    if (fetched.problem && fetched.status === null) {
      // The address itself was refused, or nothing answered: no other path
      // on it will do better.
      problems.push(fetched.problem)
      return { models: [], source: null, problems }
    }
    if (fetched.status !== 200) {
      problems.push(`${path} answered ${fetched.status ?? 'nothing'}`)
      continue
    }
    const models = readerFor(preset, path)(fetched.body)
    if (!models) {
      problems.push(`${path} answered something that is not a model list`)
      continue
    }
    return { models, source: path, problems }
  }
  return { models: [], source: null, problems }
}
