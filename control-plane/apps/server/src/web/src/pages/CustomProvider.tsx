/**
 * A custom provider: a gateway of the customer's own (`docs/internal/custom-providers.md`).
 *
 * Three steps: connect (address and key), fetch & select models from the
 * gateway's own list (or add by name), and review upstream IDs and token prices.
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
import { Input, NO_AUTOFILL_PROPS, SecretInput, Textarea } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { useMutate } from '@/config-state'
import { ratesFrom, ratesText, type RateField } from '@/lib/custom-rates'
import { defaultProviderKey } from '@/lib/providers'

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
  openrouter: {
    label: 'OpenRouter',
    facts: 'OpenRouter API — multi-vendor catalog & pricing',
    baseUrl: 'https://openrouter.ai/api',
    addressPlaceholder: 'https://openrouter.ai/api',
    wires: BOTH,
    headers: {},
    keyHint: 'Your OpenRouter API key. Encrypted on save and never shown again.',
  },
  litellm: {
    label: 'LiteLLM',
    facts: 'Your LiteLLM proxy, its models and prices',
    baseUrl: null,
    addressPlaceholder: 'http://localhost:4000',
    wires: BOTH,
    headers: { 'x-litellm-include-cost-in-streaming-usage': 'true' },
    keyHint: 'Virtual key for your LiteLLM proxy. Leave empty if none is required.',
  },
  other: {
    label: 'Custom gateway',
    facts: 'Any gateway serving Messages, Responses, or Chat Completions',
    baseUrl: null,
    addressPlaceholder: 'https://gateway.example.com',
    wires: null,
    headers: {},
    keyHint: 'Leave empty if no key is required.',
  },
}

const WIRE_LABEL: Record<Wire, string> = {
  anthropic_messages: 'Anthropic Messages',
  openai_responses: 'OpenAI Responses',
  openai_chat_completions: 'OpenAI Chat Completions',
}
const WIRES = Object.keys(WIRE_LABEL) as Wire[]

const CACHE_RATE_FIELDS: ReadonlyArray<{ field: RateField; label: string }> = [
  { field: 'cache_read', label: 'Cache read ($/M)' },
  { field: 'cache_write_5m', label: '5m cache write ($/M)' },
  { field: 'cache_write_1h', label: '1h cache write ($/M)' },
]

/** One chosen model, as the table edits it: rates and body as typed. */
interface Chosen {
  key: string
  id: string
  upstreamId: string
  rates: Record<RateField, string>
  context1m: boolean
  /** Null is the provider's. */
  wires: Wire[] | null
  bodyText: string
  open: boolean
}

let rows = 0
const rowKey = () => `row-${rows++}`

function chosenFrom(listed: ListedModel): Chosen {
  return {
    key: rowKey(),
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
  return `${usd(rates.input)} in / ${usd(rates.output)} out / M`
}

export function CustomProviderForm({
  preset: startingPreset,
  provider,
  existing,
  onDone,
  onCancel,
}: {
  preset: CustomPreset
  provider?: ProviderRow
  existing: ProviderRow[]
  onDone: (problem: string | null) => void
  onCancel?: () => void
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
      key: rowKey(),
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
  const [listingBusy, setListingBusy] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [typed, setTyped] = useState('')
  const [problem, setProblem] = useState<string | null>(null)

  const defaultName = defaultProviderKey('custom', preset)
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
      const { rates, problem: badRate } = ratesFrom(model.id, model.rates)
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
          keyProblem = `Saved provider, but could not save its API key: ${(err as Error).message}. Add it on the provider card.`
        }
      }
    })
    if (ok) onDone(keyProblem)
  }

  return (
    <div className="flex flex-col gap-5">
      <p className="text-[13px] text-muted-fg">
        Forwards requests to this gateway endpoint and tracks spend using the token prices configured below.
      </p>

      <div className="grid gap-4 sm:grid-cols-2">
        {!provider && (
          <Field
            label={taken ? 'Provider name' : 'Provider name (optional)'}
            hint={
              taken
                ? `\`${defaultName}\` is already used; choose a distinct name.`
                : `Defaults to \`${defaultName}\` (models served as \`${defaultName}/<model>\`).`
            }
          >
            <Input
              {...NO_AUTOFILL_PROPS}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={defaultName}
              required={taken}
            />
          </Field>
        )}
        <Field label="Gateway URL" hint="Must be reachable from the Tuneloop gateway.">
          <Input
            {...NO_AUTOFILL_PROPS}
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={fields.addressPlaceholder}
            readOnly={fields.baseUrl !== null}
            required
          />
        </Field>
        <Field
          label="API key"
          hint={provider?.credentialSet ? `${fields.keyHint} Leave empty to keep the existing key.` : fields.keyHint}
        >
          <SecretInput
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={provider?.credentialSet ? '•••••••• (saved)' : ''}
          />
        </Field>
        {asks && (
          <Field label="Auth header (optional)" hint="Custom header name if not Authorization: Bearer.">
            <Input
              {...NO_AUTOFILL_PROPS}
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
            label="Supported API formats"
            hint="Claude Code speaks Anthropic Messages; Codex speaks OpenAI Responses. Unsupported formats are translated automatically."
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
          <Field label="Extra headers (optional)">
            <Textarea
              value={headers}
              onChange={(e) => setHeaders(e.target.value)}
              placeholder="Header-Name: value (one per line)"
              rows={3}
            />
          </Field>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" disabled={listingBusy || !baseUrl.trim()} onClick={() => void list()}>
          {listingBusy ? 'Fetching models…' : 'Fetch models'}
        </Button>
        <span className="text-[12.5px] text-muted-fg">Or add model IDs manually below.</span>
      </div>
      {listError && <Alert>{listError}</Alert>}

      {listing && listing.models.length === 0 && (
        <Alert tone="info">
          Could not fetch model list ({listing.problems.join('; ') || 'endpoint returned no models'}). Add models by ID
          below.
        </Alert>
      )}
      {listing && listing.models.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-medium">
              {listing.models.length} available models — select models to enable
            </span>
            <Input
              {...NO_AUTOFILL_PROPS}
              className="ml-auto w-56"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search models…"
            />
            <Button type="button" size="sm" variant="ghost" onClick={selectAllShown}>
              Select all shown
            </Button>
          </div>
          <div className="max-h-72 overflow-y-auto rounded-control border border-border">
            {shown.map((m) => (
              <label
                key={m.id}
                className="flex cursor-pointer items-center gap-2.5 border-b border-border px-3 py-1.5 text-sm last:border-b-0 hover:bg-muted/40"
              >
                <input type="checkbox" checked={isChosen(m.id)} onChange={() => toggle(m)} />
                <span className="font-mono text-[13px]">{m.id}</span>
                {m.note && <span className="truncate text-[12px] text-muted-fg">{m.note}</span>}
                <span className="ml-auto whitespace-nowrap text-[12px] text-muted-fg">{priceLine(m.rates)}</span>
                {m.context1m && <Badge>1M context</Badge>}
              </label>
            ))}
          </div>
        </div>
      )}

      <Field label="Add model by ID">
        <div className="flex gap-2">
          <Input
            {...NO_AUTOFILL_PROPS}
            placeholder="e.g. anthropic/claude-sonnet-4-5"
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
          <div className="max-h-96 overflow-auto rounded-control border border-border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-surface text-left text-[12px] text-muted-fg">
                <tr className="border-b border-border">
                  <th className="px-2.5 py-2 font-medium">Model ID</th>
                  <th className="px-2.5 py-2 font-medium">Upstream model ID</th>
                  <th className="px-2.5 py-2 font-medium">Input ($/M)</th>
                  <th className="px-2.5 py-2 font-medium">Output ($/M)</th>
                  <th className="px-2.5 py-2 text-center font-medium">1M context</th>
                  <th className="px-2.5 py-2" />
                </tr>
              </thead>
              <tbody>
                {chosen.map((model, index) => (
                  <ChosenRow
                    key={model.key}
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
            Input and output prices (per 1M tokens) are required for models used in auto-routing or benchmark studies.
            Cache rates and request overrides are available under More.
          </p>
        </div>
      )}

      {(problem || error) && <Alert>{problem ?? error!.message}</Alert>}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          disabled={busy || !baseUrl.trim() || chosen.length === 0 || wires.length === 0}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : provider ? 'Save changes' : 'Add provider'}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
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
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="font-mono text-[13px]"
            value={model.id}
            onChange={(e) => onChange({ id: e.target.value })}
          />
        </td>
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="font-mono text-[13px]"
            value={model.upstreamId}
            onChange={(e) => onChange({ upstreamId: e.target.value })}
          />
        </td>
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="w-24 font-mono text-[13px]"
            inputMode="decimal"
            placeholder="0.00"
            aria-label="input"
            value={model.rates.input}
            onChange={(e) => onChange({ rates: { ...model.rates, input: e.target.value } })}
          />
        </td>
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="w-24 font-mono text-[13px]"
            inputMode="decimal"
            placeholder="0.00"
            aria-label="output"
            value={model.rates.output}
            onChange={(e) => onChange({ rates: { ...model.rates, output: e.target.value } })}
          />
        </td>
        <td className="px-2.5 py-1.5 text-center">
          <input
            type="checkbox"
            aria-label="1M context"
            checked={model.context1m}
            onChange={(e) => onChange({ context1m: e.target.checked })}
          />
        </td>
        <td className="whitespace-nowrap px-2.5 py-1.5 text-right">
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
        <tr className="border-b border-border bg-muted/20">
          <td colSpan={6} className="px-3.5 py-3">
            <div className="flex flex-col gap-4">
              <div className="grid gap-3 sm:grid-cols-3">
                {CACHE_RATE_FIELDS.map(({ field, label }) => (
                  <Field key={field} label={label}>
                    <Input
                      {...NO_AUTOFILL_PROPS}
                      className="font-mono text-[13px]"
                      inputMode="decimal"
                      placeholder="Optional"
                      aria-label={field}
                      value={model.rates[field]}
                      onChange={(e) => onChange({ rates: { ...model.rates, [field]: e.target.value } })}
                    />
                  </Field>
                ))}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Supported API formats">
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
                    'Merged into requests to this model — e.g. {"provider": {"order": ["anthropic"], "allow_fallbacks": false}}.'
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
            </div>
          </td>
        </tr>
      )}
    </>
  )
}
