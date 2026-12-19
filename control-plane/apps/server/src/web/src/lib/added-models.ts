import type { AddedModelInput, ModelRow, ProviderRow, ProviderType, Wire } from './api'
import { ratesFrom, ratesText, type RateField } from './custom-rates'

export interface AddedModelDraft {
  key: string
  id: string
  upstreamId: string
  wire: Wire | null
  context1m: boolean
  rates: Record<RateField, string>
  open: boolean
}

let nextKey = 0
export function newAddedModelDraft(type?: ProviderType): AddedModelDraft {
  const selectable = type?.selectable_wires ?? []
  return {
    key: `added-${nextKey++}`,
    id: '',
    upstreamId: '',
    wire: selectable[0] ?? null,
    context1m: false,
    rates: ratesText(null),
    open: false,
  }
}

export function addedDraftFromRow(row: ModelRow, type?: ProviderType): AddedModelDraft {
  const selectable = type?.selectable_wires ?? []
  return {
    key: `added-${row.id}`,
    id: row.modelId,
    upstreamId: row.upstreamId ?? '',
    wire: selectable.length > 0 ? (row.wires?.[0] ?? selectable[0] ?? null) : null,
    context1m: Boolean(row.context1m),
    rates: ratesText(row.rates),
    open: false,
  }
}

export function isAddedModel(row: ModelRow): boolean {
  return row.rates != null
}

function normalizeUpstream(transport: string, upstream: string): string {
  if (transport === 'bedrock') {
    return upstream.replace(/^(us-gov|us|eu|apac)\./, '_geo.')
  }
  return upstream
}

/**
 * Matches a user-added model against the provider type's built-in catalog:
 * primarily by remote `upstream_id` (defaulting to `id` when blank, with
 * Bedrock geography normalization), falling back to `id === catalog.id` (which
 * also covers `custom_upstream_ids` types like Azure AI Foundry).
 */
export function matchBuiltInModel(
  type: ProviderType | undefined,
  modelId: string,
  upstreamId?: string | null,
): string | null {
  if (!type) return null
  const id = modelId.trim()
  const remote = upstreamId?.trim() || id
  if (!type.custom_upstream_ids && remote) {
    const upstreams = type.model_upstreams ?? Object.fromEntries(type.models.map((m) => [m, m]))
    const normalizedRemote = normalizeUpstream(type.transport, remote)
    for (const [catalogId, catalogUpstream] of Object.entries(upstreams)) {
      if (type.decision_only_models.includes(catalogId)) continue
      if (normalizeUpstream(type.transport, catalogUpstream) === normalizedRemote) {
        return catalogId
      }
    }
  }
  if (id && type.models.includes(id) && !type.decision_only_models.includes(id)) {
    return id
  }
  return null
}

export function splitProviderModels(provider: ProviderRow): {
  catalogModels: string[]
  catalogUpstreamIds: Record<string, string>
  addedModels: ModelRow[]
} {
  const catalogModels: string[] = []
  const catalogUpstreamIds: Record<string, string> = {}
  const addedModels: ModelRow[] = []
  for (const row of provider.models) {
    if (isAddedModel(row)) {
      addedModels.push(row)
    } else {
      catalogModels.push(row.modelId)
      if (row.upstreamId) catalogUpstreamIds[row.modelId] = row.upstreamId
    }
  }
  return { catalogModels, catalogUpstreamIds, addedModels }
}

export function parseAddedModelDrafts(
  drafts: AddedModelDraft[],
  catalogModels: string[],
  type: ProviderType,
): { addedModels: AddedModelInput[] | null; problem: string | null } {
  const selectable = type.selectable_wires ?? []
  const seen = new Set(catalogModels)
  const out: AddedModelInput[] = []

  for (const row of drafts) {
    const id = row.id.trim()
    if (!id) return { addedModels: null, problem: 'Enter a model ID for every added model, or remove the empty row.' }
    if (/\s|\*/.test(id)) return { addedModels: null, problem: `${id}: model ID cannot contain spaces or wildcards.` }
    if (seen.has(id)) {
      return {
        addedModels: null,
        problem: type.models.includes(id)
          ? `${id} is already enabled above — uncheck the built-in entry or use it directly.`
          : `${id} is listed twice.`,
      }
    }
    seen.add(id)

    const upstream = row.upstreamId.trim()
    if (upstream && /\s/.test(upstream)) {
      return { addedModels: null, problem: `${id}: provider model ID cannot contain spaces.` }
    }

    const { rates, problem } = ratesFrom(id, row.rates)
    if (problem) return { addedModels: null, problem }
    if (!rates || rates.cache_read === undefined) {
      return { addedModels: null, problem: `${id}: input, output, and cache read rates ($/M) are required.` }
    }

    const wire = selectable.length > 0 ? (row.wire ?? selectable[0] ?? null) : null
    out.push({
      id,
      upstreamId: upstream && upstream !== id ? upstream : null,
      wire,
      context1m: row.context1m,
      rates,
    })
  }

  return { addedModels: out, problem: null }
}
