/**
 * A custom provider: a gateway of the customer's own (docs/custom-providers.md).
 *
 * Three steps: connect (address and key), pick models from the gateway's own
 * list, and edit what each chosen model is sent as and priced at. A preset
 * fills the fields -- address, wires, headers -- and nothing else: what is
 * saved is the fields, so publish never branches on which gateway it is.
 */
import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import {
  config,
  type CustomPreset,
  type ListedModel,
  type ModelListing,
  type ProviderRow,
  type Rates,
  type Wire,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { useMutate } from '@/config-state'

interface PresetFields {
  label: string
  facts: string
  /** Fixed, for a gateway with one address; null asks for it. */
  baseUrl: string | null
  addressPlaceholder: string
  /** Every model's wires; null asks for them. */
  wires: Wire[] | null
  headers: Record<string, string>
  keyHint: string
}

const BOTH: Wire[] = ['anthropic_messages', 'openai_responses']

/** What each preset fills in. The form's alone; publish never sees a preset. */
export const PRESETS: Record<CustomPreset, PresetFields> = {
  litellm: {
    label: 'LiteLLM',
    facts: 'your LiteLLM proxy, its models and prices',
    baseUrl: null,
    addressPlaceholder: 'http://localhost:4000',
    // It serves every model on both, translating where its backend needs it.
    wires: BOTH,
    // Its streams carry `usage.cost` only when asked.
    headers: { 'x-litellm-include-cost-in-streaming-usage': 'true' },
    keyHint: 'Its virtual key. Leave empty if it has none.',
  },
  openrouter: {
    label: 'OpenRouter',
    facts: 'an OpenRouter account, its models and prices',
    baseUrl: 'https://openrouter.ai/api',
    addressPlaceholder: 'https://openrouter.ai/api',
    wires: BOTH,
    headers: {},
    keyHint: 'Your OpenRouter key.',
  },
  other: {
    label: 'Another gateway',
    facts: 'any gateway serving Messages, Responses or Chat Completions',
    baseUrl: null,
    addressPlaceholder: 'https://gateway.example.com',
    wires: null,
    headers: {},
    keyHint: 'Leave empty if it takes none.',
  },
}

const WIRE_LABEL: Record<Wire, string> = {
  anthropic_messages: 'Anthropic Messages',
  openai_responses: 'OpenAI Responses',
  openai_chat_completions: 'OpenAI Chat Completions',
}
const WIRES = Object.keys(WIRE_LABEL) as Wire[]

const RATE_FIELDS = ['input', 'output', 'cache_read', 'cache_write_5m'] as const
type RateField = (typeof RATE_FIELDS)[number]

/** One chosen model, as the table edits it: rates and body as typed. */
interface Chosen {
  id: string
  upstreamId: string
  rates: Record<RateField, string>
  context1m: boolean
  /** Null is the provider's. */
  wires: Wire[] | null
  bodyText: string
  open: boolean
}

function ratesText(rates: Rates | null | undefined): Record<RateField, string> {
  const text = (n: number | undefined) => (n === undefined ? '' : String(n))
  return {
    input: text(rates?.input),
    output: text(rates?.output),
    cache_read: text(rates?.cache_read),
    cache_write_5m: text(rates?.cache_write_5m),
  }
}

/** Rates as typed, or null when input or output is missing; a bad number is
 * the error to show. */
function ratesOf(model: Chosen): { rates: Rates | null; problem: string | null } {
  const numbers: Partial<Record<RateField, number>> = {}
  for (const field of RATE_FIELDS) {
    const raw = model.rates[field].trim()
    if (!raw) continue
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) return { rates: null, problem: `${model.id}: ${field} must be a number` }
    numbers[field] = n
  }
  if (numbers.input === undefined || numbers.output === undefined) return { rates: null, problem: null }
  return { rates: { ...numbers, input: numbers.input, output: numbers.output } as Rates, problem: null }
}

function chosenFrom(listed: ListedModel): Chosen {
  return {
    id: listed.id,
    upstreamId: listed.id,
    rates: ratesText(listed.rates),
    context1m: listed.context1m,
    wires: null,
    bodyText: '',
    open: false,
  }
}

function headersText(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')
}

function headersOf(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return out
}

/** `$0.10 in / $0.50 out per M tokens`, or that there is none. */
function priceLine(rates: Rates | null): string {
  if (!rates) return 'no price listed'
  const usd = (n: number) => `$${n < 0.01 ? n.toPrecision(2) : n.toFixed(2)}`
  return `${usd(rates.input)} in / ${usd(rates.output)} out per M tokens`
}

export function CustomProviderForm({
  preset: startingPreset,
  provider,
  existing,
  onDone,
}: {
  /** The preset a new provider starts from; an edited one keeps its own. */
  preset: CustomPreset
  /** Set when editing. */
  provider?: ProviderRow
  existing: ProviderRow[]
  /** Called once saved, with a sentence if its key did not seal. */
  onDone: (problem: string | null) => void
}) {
  const preset: CustomPreset = provider?.preset ?? startingPreset
  const fields = PRESETS[preset]
  const { run, busy, error } = useMutate()

  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? fields.baseUrl ?? '')
  const [apiKey, setApiKey] = useState('')
  const [authHeader, setAuthHeader] = useState(provider?.authHeader ?? '')
  const [wires, setWires] = useState<Wire[]>(provider?.wires ?? fields.wires ?? ['anthropic_messages'])
  const [headers, setHeaders] = useState(headersText(provider?.headers ?? fields.headers))
  const [chosen, setChosen] = useState<Chosen[]>(
    (provider?.models ?? []).map((m) => ({
      id: m.modelId,
      upstreamId: m.upstreamId ?? m.modelId,
      rates: ratesText(m.rates),
      context1m: m.context1m ?? false,
      wires: m.wires ?? null,
      bodyText: m.body ? JSON.stringify(m.body) : '',
      open: false,
    })),
  )
  const [listing, setListing] = useState<ModelListing | null>(null)
  const [listing_busy, setListingBusy] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [typed, setTyped] = useState('')
  const [problem, setProblem] = useState<string | null>(null)

  const defaultName = preset === 'other' ? 'custom' : preset
  const taken = !provider && existing.some((p) => p.providerKey === defaultName)
  const asks = preset === 'other'

  async function list() {
    setListingBusy(true)
    setListError(null)
    try {
      setListing(
        await config.listCustomModels({
          preset,
          baseUrl: baseUrl.trim(),
          authHeader: authHeader.trim() || null,
          headers: headersOf(headers),
          apiKey: apiKey.trim() || null,
          providerId: provider?.id ?? null,
        }),
      )
    } catch (err) {
      setListError((err as Error).message)
    } finally {
      setListingBusy(false)
    }
  }

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const models = listing?.models ?? []
    return needle ? models.filter((m) => `${m.id} ${m.note ?? ''}`.toLowerCase().includes(needle)) : models
  }, [listing, search])

  const isChosen = (id: string) => chosen.some((c) => c.upstreamId === id)
  function toggle(listed: ListedModel) {
    setChosen((now) =>
      isChosen(listed.id) ? now.filter((c) => c.upstreamId !== listed.id) : [...now, chosenFrom(listed)],
    )
  }
  function selectAllShown() {
    setChosen((now) => [...now, ...shown.filter((m) => !now.some((c) => c.upstreamId === m.id)).map(chosenFrom)])
  }
  function addTyped() {
    const id = typed.trim()
    if (!id || chosen.some((c) => c.id === id)) return
    setChosen((now) => [...now, chosenFrom({ id, note: null, rates: null, context1m: false })])
    setTyped('')
  }
  const edit = (index: number, change: Partial<Chosen>) =>
    setChosen((now) => now.map((c, i) => (i === index ? { ...c, ...change } : c)))

  async function save() {
    setProblem(null)
    const models: Record<
      string,
      { wires: Wire[] | null; context1m: boolean; body: Record<string, unknown> | null; rates: Rates | null }
    > = {}
    for (const model of chosen) {
      const { rates, problem: badRate } = ratesOf(model)
      if (badRate) return setProblem(badRate)
      let body: Record<string, unknown> | null = null
      if (model.bodyText.trim()) {
        try {
          const parsed = JSON.parse(model.bodyText) as unknown
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
          body = parsed as Record<string, unknown>
        } catch {
          return setProblem(`${model.id}: extra request fields must be a JSON object`)
        }
      }
      models[model.id] = { wires: model.wires, context1m: model.context1m, body, rates }
    }
    const payload = {
      providerType: 'custom',
      providerKey: provider ? provider.providerKey : name.trim() || null,
      region: null,
      endpoint: null,
      models: chosen.map((c) => c.id),
      upstreamIds: Object.fromEntries(
        chosen.flatMap((c) =>
          c.upstreamId.trim() && c.upstreamId.trim() !== c.id ? [[c.id, c.upstreamId.trim()]] : [],
        ),
      ),
      custom: {
        baseUrl: baseUrl.trim(),
        authHeader: authHeader.trim() || null,
        headers: headersOf(headers),
        wires,
        preset,
        models,
      },
    }
    let keyProblem: string | null = null
    const ok = await run(async () => {
      const id = provider ? provider.id : (await config.createProvider(payload)).id
      if (provider) await config.updateProvider(provider.id, payload)
      if (apiKey.trim()) {
        try {
          await config.setCredential(id, { kind: 'api_key', key: apiKey.trim() })
        } catch (err) {
          keyProblem = `The provider was saved, but its key was not: ${(err as Error).message}. Set it on the provider card.`
        }
      }
    })
    if (ok) onDone(keyProblem)
  }

  return (
    <div className="flex flex-col gap-5">
      <p className="text-[13px] text-muted-fg">
        Requests go through this gateway to yours, as sent. Nothing here checks what a model can do: what your gateway
        refuses, it refuses.
      </p>

      <div className="grid gap-4 sm:grid-cols-2">
        {!provider && (
          <Field
            label={taken ? 'Name' : 'Name (optional)'}
            hint={
              taken
                ? `\`${defaultName}\` is taken; this gateway needs its own name.`
                : `Defaults to ${defaultName}. The prefix of every model id it serves.`
            }
          >
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} required={taken} />
          </Field>
        )}
        <Field label="Gateway address" hint="On the hosted gateway it must be a public https:// address.">
          <Input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={fields.addressPlaceholder}
            readOnly={fields.baseUrl !== null}
            required
          />
        </Field>
        <Field
          label="API key"
          hint={provider?.credentialSet ? `${fields.keyHint} Leave empty to keep the one set.` : fields.keyHint}
        >
          <Input
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={provider?.credentialSet ? '•••••••• (set)' : ''}
          />
        </Field>
        {asks && (
          <Field label="Key header" hint="The header the key goes in, if not Authorization: Bearer.">
            <Input
              value={authHeader}
              onChange={(e) => setAuthHeader(e.target.value)}
              placeholder="Authorization: Bearer"
            />
          </Field>
        )}
      </div>

      {asks && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Formats it serves"
            hint="Claude Code speaks Messages and Codex speaks Responses. A format it doesn't serve is translated here."
          >
            <div className="flex flex-col gap-1.5">
              {WIRES.map((wire) => (
                <label key={wire} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={wires.includes(wire)}
                    onChange={(e) =>
                      setWires((now) => (e.target.checked ? [...now, wire] : now.filter((w) => w !== wire)))
                    }
                  />
                  {WIRE_LABEL[wire]}
                </label>
              ))}
            </div>
          </Field>
          <Field label="Extra headers">
            <Textarea
              value={headers}
              onChange={(e) => setHeaders(e.target.value)}
              placeholder="name: value, one per line"
              rows={3}
            />
          </Field>
        </div>
      )}

      <div>
        <Button type="button" variant="outline" disabled={listing_busy || !baseUrl.trim()} onClick={() => void list()}>
          List its models
        </Button>
      </div>
      {listError && <Alert>{listError}</Alert>}

      {listing && listing.models.length === 0 && (
        <Alert tone="info">
          Couldn&apos;t read its model list: {listing.problems.join('; ') || 'it listed none'}. Add models by name
          below.
        </Alert>
      )}
      {listing && listing.models.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">{listing.models.length} models. Tick the ones to use.</span>
            <Input
              className="ml-auto w-56"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search models"
            />
            <Button type="button" size="sm" variant="ghost" onClick={selectAllShown}>
              Select all shown
            </Button>
          </div>
          <div className="max-h-72 overflow-y-auto rounded-control border border-border">
            {shown.map((m) => (
              <label
                key={m.id}
                className="flex items-center gap-2.5 border-b border-border px-3 py-1.5 text-sm last:border-b-0"
              >
                <input type="checkbox" checked={isChosen(m.id)} onChange={() => toggle(m)} />
                <span className="font-mono">{m.id}</span>
                {m.note && <span className="truncate text-[12px] text-muted-fg">{m.note}</span>}
                <span className="ml-auto whitespace-nowrap text-[12px] text-muted-fg">{priceLine(m.rates)}</span>
                {m.context1m && <Badge>1M context</Badge>}
              </label>
            ))}
          </div>
        </div>
      )}

      <Field label="Add a model by name">
        <div className="flex gap-2">
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                addTyped()
              }
            }}
          />
          <Button type="button" variant="outline" onClick={addTyped} disabled={!typed.trim()}>
            Add
          </Button>
        </div>
      </Field>

      {chosen.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="overflow-x-auto rounded-control border border-border">
            <table className="w-full text-sm">
              <thead className="text-left text-[12px] text-muted-fg">
                <tr className="border-b border-border">
                  <th className="px-2 py-1.5 font-medium">Model</th>
                  <th className="px-2 py-1.5 font-medium">Sent as</th>
                  <th className="px-2 py-1.5 font-medium">Price per M tokens (in / out / cache read / cache write)</th>
                  <th className="px-2 py-1.5 font-medium">1M context</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {chosen.map((model, index) => (
                  <ChosenRow
                    key={`${index}-${model.upstreamId}`}
                    model={model}
                    providerWires={wires}
                    onChange={(change) => edit(index, change)}
                    onRemove={() => setChosen((now) => now.filter((_, i) => i !== index))}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted-fg">
            A model without a price can&apos;t be ranked, so it can&apos;t go in a routing list or a study.
          </p>
        </div>
      )}

      {(problem || error) && <Alert>{problem ?? error!.message}</Alert>}
      <div>
        <Button
          type="button"
          disabled={busy || !baseUrl.trim() || chosen.length === 0 || wires.length === 0}
          onClick={() => void save()}
        >
          {provider ? 'Save' : 'Add provider'}
        </Button>
      </div>
    </div>
  )
}

function ChosenRow({
  model,
  providerWires,
  onChange,
  onRemove,
}: {
  model: Chosen
  providerWires: Wire[]
  onChange: (change: Partial<Chosen>) => void
  onRemove: () => void
}) {
  const wires = model.wires ?? providerWires
  return (
    <>
      <tr className="border-b border-border align-middle">
        <td className="px-2 py-1.5">
          <Input className="font-mono" value={model.id} onChange={(e) => onChange({ id: e.target.value })} />
        </td>
        <td className="px-2 py-1.5">
          <Input
            className="font-mono"
            value={model.upstreamId}
            onChange={(e) => onChange({ upstreamId: e.target.value })}
          />
        </td>
        <td className="px-2 py-1.5">
          <div className="flex gap-1">
            {RATE_FIELDS.map((field) => (
              <Input
                key={field}
                className="w-20"
                inputMode="decimal"
                aria-label={field}
                value={model.rates[field]}
                onChange={(e) => onChange({ rates: { ...model.rates, [field]: e.target.value } })}
              />
            ))}
          </div>
        </td>
        <td className="px-2 py-1.5 text-center">
          <input
            type="checkbox"
            aria-label="1M context"
            checked={model.context1m}
            onChange={(e) => onChange({ context1m: e.target.checked })}
          />
        </td>
        <td className="whitespace-nowrap px-2 py-1.5 text-right">
          <Button type="button" size="sm" variant="ghost" onClick={() => onChange({ open: !model.open })}>
            {model.open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            More
          </Button>
          <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${model.id}`} onClick={onRemove}>
            <X size={14} aria-hidden />
          </Button>
        </td>
      </tr>
      {model.open && (
        <tr className="border-b border-border">
          <td colSpan={5} className="px-2 py-2">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Formats">
                <div className="flex flex-col gap-1.5">
                  {WIRES.map((wire) => (
                    <label key={wire} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={wires.includes(wire)}
                        onChange={(e) =>
                          onChange({
                            wires: e.target.checked ? [...wires, wire] : wires.filter((w) => w !== wire),
                          })
                        }
                      />
                      {WIRE_LABEL[wire]}
                    </label>
                  ))}
                </div>
              </Field>
              <Field
                label="Extra request fields (JSON)"
                hint={
                  'Set on every request to this model, e.g. {"provider": {"order": ["anthropic"], ' +
                  '"allow_fallbacks": false}} pins OpenRouter to one host.'
                }
              >
                <Textarea
                  className="font-mono"
                  rows={3}
                  value={model.bodyText}
                  onChange={(e) => onChange({ bodyText: e.target.value })}
                />
              </Field>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}
