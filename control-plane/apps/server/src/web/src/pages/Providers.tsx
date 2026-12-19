/**
 * Model providers, by catalog type or custom gateway.
 *
 * `docs/internal/provider-types-and-catalog.md`: a catalog provider fixes its endpoint,
 * API format, billing basis, pricing, and capabilities; an account adds a
 * prefix, credential, optional region/endpoint, and enabled models. Provider
 * order determines priority when a client sends an unprefixed model ID.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Pencil, Plus, Trash2, X } from 'lucide-react'
import {
  config,
  type AliasReport,
  type BareAliasFallback,
  type CredentialBody,
  type CredentialKind,
  type CustomPreset,
  type Draft,
  type ModelRow,
  type ProviderRow,
  type ProviderType,
  type Vocabulary,
  type Wire,
} from '@/lib/api'
import {
  addedDraftFromRow,
  isAddedModel,
  matchBuiltInModel,
  newAddedModelDraft,
  parseAddedModelDrafts,
  splitProviderModels,
  type AddedModelDraft,
} from '@/lib/added-models'
import type { RateField } from '@/lib/custom-rates'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, NO_AUTOFILL_PROPS, SecretInput, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { groupModels } from '@/lib/model-families'
import { billingLabel, CUSTOM_TYPE, defaultProviderKey, isReady, providerTypeLabel, typeOf } from '@/lib/providers'
import { CustomProviderForm, PRESETS } from '@/pages/CustomProvider'
import { cn } from '@/lib/utils'

export function Providers() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  if (!draft) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading providers">
        <div className="h-20 animate-pulse rounded-panel border border-border bg-surface" />
        <div className="h-32 animate-pulse rounded-panel border border-border bg-surface" />
      </div>
    )
  }

  const providers = draft.rows.providers
  const usage = routingUsage(draft)

  function moveProvider(index: number, delta: -1 | 1) {
    const target = index + delta
    if (target < 0 || target >= providers.length) return
    const next = providers.map((p) => p.id)
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved!)
    void run(() => config.reorderProviders(next))
  }

  return (
    <div className="flex flex-col gap-6">
      {gatewayError && <Alert>{gatewayError} — configuration is read-only until the gateway is reachable.</Alert>}
      {error && <Alert>{error.message}</Alert>}
      {notice && <Alert>{notice}</Alert>}

      <section className="flex flex-col gap-4" aria-labelledby="providers-heading">
        <Card>
          <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-[18px]">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 id="providers-heading" className="text-[22px] leading-tight">
                  Model providers
                </h1>
                {!canEdit && <Badge>View only</Badge>}
              </div>
              <p className="mt-1 text-[13px] text-muted-fg">
                Connect pay-as-you-go APIs, pass-through subscriptions, or custom gateways
                {providers.length > 0 ? ` · ${providerSummary(providers, vocabulary)}` : '.'}
              </p>
            </div>
            {canEdit && vocabulary && (
              <Button onClick={() => setAdding((v) => !v)} variant={adding ? 'outline' : 'primary'}>
                {!adding && <Plus size={16} aria-hidden />}
                {adding ? 'Cancel' : 'Add provider'}
              </Button>
            )}
          </header>
        </Card>

        {adding && vocabulary && (
          <NewProvider
            vocabulary={vocabulary}
            existing={providers}
            onDone={(problem) => {
              setAdding(false)
              setNotice(problem)
            }}
          />
        )}

        {providers.length === 0 && !adding && (
          <Card>
            <CardBody className="flex flex-col items-start gap-3 py-8">
              <div>
                <h2 className="text-[15px] font-semibold text-fg">No providers connected yet</h2>
                <p className="mt-1 text-[13px] text-muted-fg">
                  Add at least one model provider to route requests, classify signals, or run benchmark studies.
                </p>
              </div>
              {canEdit && vocabulary && (
                <Button onClick={() => setAdding(true)}>
                  <Plus size={16} aria-hidden />
                  Add provider
                </Button>
              )}
            </CardBody>
          </Card>
        )}

        {providers.map((provider, index) => (
          <ProviderCard
            key={provider.id}
            provider={provider}
            index={index}
            total={providers.length}
            type={vocabulary ? typeOf(vocabulary, provider.providerType) : undefined}
            usage={usage}
            canEdit={canEdit && !!vocabulary}
            busy={busy}
            onMoveUp={() => moveProvider(index, -1)}
            onMoveDown={() => moveProvider(index, 1)}
            onDelete={() => void run(() => config.deleteProvider(provider.id))}
            onSwitchToBuiltIn={(row, builtInId) => {
              const providerType = vocabulary ? typeOf(vocabulary, provider.providerType) : undefined
              const split = splitProviderModels(provider)
              const nextCatalog = split.catalogModels.includes(builtInId)
                ? split.catalogModels
                : [...split.catalogModels, builtInId]
              const nextUpstreamIds = { ...split.catalogUpstreamIds }
              if (providerType?.custom_upstream_ids && row.upstreamId && !nextUpstreamIds[builtInId]) {
                nextUpstreamIds[builtInId] = row.upstreamId
              }
              const nextAdded = split.addedModels
                .filter((m) => m.id !== row.id)
                .map((m) => ({
                  id: m.modelId,
                  upstreamId: m.upstreamId,
                  wire: m.wires?.[0] ?? null,
                  context1m: Boolean(m.context1m),
                  rates: m.rates!,
                }))
              void run(() =>
                config.updateProvider(provider.id, {
                  providerType: provider.providerType,
                  providerKey: provider.providerKey,
                  region: provider.region,
                  endpoint: provider.endpoint,
                  models: nextCatalog,
                  upstreamIds: nextUpstreamIds,
                  addedModels: nextAdded,
                  renamedModels: row.modelId !== builtInId ? { [row.modelId]: builtInId } : {},
                }),
              )
            }}
          />
        ))}
      </section>

      {providers.length > 0 && <UnprefixedModelFallback draft={draft} canEdit={canEdit && !!vocabulary} />}
    </div>
  )
}

/** For each `provider/model`, what routing or classification sends to it. */
type RoutingUsage = Map<string, string[]>

/** Read from the current draft — what Publish would compile. */
function routingUsage(draft: Draft): RoutingUsage {
  const usage: RoutingUsage = new Map()
  const add = (model: string, tag: string) => usage.set(model, [...(usage.get(model) ?? []), tag])
  for (const { model } of draft.rows.defaultModels) add(model, 'default')
  draft.rows.rules.forEach((rule, i) => {
    for (const { model } of rule.models) add(model, `rule ${i + 1}`)
  })
  const classifier = draft.rows.classifier.model ?? draft.rows.routing?.classifierModel
  if (classifier) add(classifier, 'classifier')
  return usage
}

function providerSummary(providers: ProviderRow[], vocabulary: Vocabulary | null): string {
  const count = providers.length === 1 ? '1 provider' : `${providers.length} providers`
  if (!vocabulary || providers.length === 0) return count
  const ready = providers.filter((p) => isReady(p, typeOf(vocabulary, p.providerType))).length
  const missing = providers.length - ready
  return missing === 0 ? `${count} (${ready} ready)` : `${count} (${ready} ready, ${missing} missing credential)`
}

/** The credential kinds a transport accepts. */
function kindsFor(transport: string): CredentialKind[] {
  return transport === 'bedrock' ? ['bedrock_bearer', 'aws'] : ['api_key']
}

/**
 * Catalog models as toggles, with search filtering on larger catalogs and an
 * explicit badge on classifier-only models.
 */
function ModelPicker({
  type,
  selected,
  onChange,
  disabled,
}: {
  type: ProviderType
  selected: string[]
  onChange: (models: string[]) => void
  disabled?: boolean
}) {
  const [query, setQuery] = useState('')
  const decisionOnly = useMemo(() => new Set(type.decision_only_models), [type.decision_only_models])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? type.models.filter((m) => m.toLowerCase().includes(q)) : type.models
  }, [query, type.models])

  return (
    <div className="flex flex-col gap-2.5">
      {type.models.length > 8 && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            {...NO_AUTOFILL_PROPS}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter models…"
            className="h-8 max-w-xs text-[13px]"
            disabled={disabled}
          />
          <span className="text-xs text-muted-fg">
            {selected.length} of {type.models.length} enabled
          </span>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {filtered.map((model) => {
          const on = selected.includes(model)
          const isClassifierOnly = decisionOnly.has(model)
          return (
            <Chip
              key={model}
              selected={on}
              disabled={disabled}
              onClick={() => onChange(on ? selected.filter((m) => m !== model) : [...selected, model])}
            >
              <span className="font-mono">{model}</span>
              {isClassifierOnly && (
                <span className="ml-1 rounded-tag bg-muted px-1 font-sans text-[10px] text-muted-fg">
                  classifier only
                </span>
              )}
            </Chip>
          )
        })}
        {filtered.length === 0 && <span className="text-xs text-muted-fg">No models match &ldquo;{query}&rdquo;.</span>}
      </div>
      <div className="flex gap-3 text-xs">
        <button
          type="button"
          className="text-muted-fg hover:text-primary"
          disabled={disabled}
          onClick={() => onChange([...type.models])}
        >
          Select all
        </button>
        <button
          type="button"
          className="text-muted-fg hover:text-primary"
          disabled={disabled}
          onClick={() => onChange([])}
        >
          Clear all
        </button>
      </div>
    </div>
  )
}

function DeploymentNames({
  models,
  names,
  onChange,
  disabled,
}: {
  models: string[]
  names: Record<string, string>
  onChange: (names: Record<string, string>) => void
  disabled?: boolean
}) {
  if (models.length === 0) return null
  return (
    <Field label="Deployment names" hint="Leave blank to use the model ID as the deployment name.">
      <div className="grid gap-2 sm:grid-cols-2">
        {models.map((model) => (
          <label key={model} className="flex items-center gap-2 text-sm">
            <span className="w-40 shrink-0 truncate font-mono text-muted-fg">{model}</span>
            <Input
              {...NO_AUTOFILL_PROPS}
              value={names[model] ?? ''}
              placeholder={model}
              disabled={disabled}
              onChange={(e) => onChange({ ...names, [model]: e.target.value })}
            />
          </label>
        ))}
      </div>
    </Field>
  )
}

function namesFor(models: string[], names: Record<string, string>): Record<string, string> {
  return Object.fromEntries(models.flatMap((m) => (names[m]?.trim() ? [[m, names[m]!.trim()]] : [])))
}

const WIRE_LABEL: Record<Wire, string> = {
  anthropic_messages: 'Anthropic Messages',
  openai_responses: 'OpenAI Responses',
  openai_chat_completions: 'OpenAI Chat Completions',
}

const ADDED_CACHE_WRITE_FIELDS: ReadonlyArray<{ field: RateField; label: string }> = [
  { field: 'cache_write_5m', label: '5m cache write ($/M)' },
  { field: 'cache_write_1h', label: '1h cache write ($/M)' },
]

function AddedModelsEditor({
  type,
  rows,
  disabled,
  onChange,
  onUseBuiltIn,
}: {
  type: ProviderType
  rows: AddedModelDraft[]
  disabled?: boolean
  onChange: (rows: AddedModelDraft[]) => void
  onUseBuiltIn?: (row: AddedModelDraft, builtInId: string) => void
}) {
  if (type.allows_added_models === false) return null
  const selectableWires = type.selectable_wires ?? []
  const remoteLabel = type.custom_upstream_ids ? 'Deployment name (optional)' : 'Provider model ID (optional)'

  function updateRow(key: string, patch: Partial<AddedModelDraft>) {
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  }

  return (
    <div className="flex flex-col gap-2.5">
      {rows.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="text-[13px] font-medium text-fg">Added models</div>
          <div className="overflow-x-auto rounded-control border border-border">
            <table className="w-full border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-border bg-bg/60 text-[11.5px] font-medium text-muted-fg">
                  <th className="px-2.5 py-1.5">Model ID</th>
                  <th className="px-2.5 py-1.5">{remoteLabel}</th>
                  <th className="px-2.5 py-1.5">Input ($/M)</th>
                  <th className="px-2.5 py-1.5">Output ($/M)</th>
                  <th className="px-2.5 py-1.5">Cache read ($/M)</th>
                  <th className="px-2.5 py-1.5 text-right" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const builtInId = matchBuiltInModel(type, row.id, row.upstreamId)
                  return (
                    <AddedModelRowView
                      key={row.key}
                      row={row}
                      type={type}
                      builtInId={builtInId}
                      selectableWires={selectableWires}
                      disabled={disabled}
                      onChange={(patch) => updateRow(row.key, patch)}
                      onRemove={() => onChange(rows.filter((r) => r.key !== row.key))}
                      onUseBuiltIn={builtInId && onUseBuiltIn ? () => onUseBuiltIn(row, builtInId) : undefined}
                    />
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => onChange([...rows, newAddedModelDraft(type)])}
        >
          <Plus size={14} aria-hidden />
          Add another model
        </Button>
      </div>
    </div>
  )
}

function AddedModelRowView({
  row,
  type,
  builtInId,
  selectableWires,
  disabled,
  onChange,
  onRemove,
  onUseBuiltIn,
}: {
  row: AddedModelDraft
  type: ProviderType
  builtInId: string | null
  selectableWires: Wire[]
  disabled?: boolean
  onChange: (patch: Partial<AddedModelDraft>) => void
  onRemove: () => void
  onUseBuiltIn?: () => void
}) {
  return (
    <>
      <tr className="border-b border-border align-middle last:border-b-0">
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="font-mono text-[13px]"
            placeholder="e.g. claude-opus-5-6"
            aria-label="Model ID"
            disabled={disabled}
            value={row.id}
            onChange={(e) => onChange({ id: e.target.value })}
          />
        </td>
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="font-mono text-[13px]"
            placeholder={row.id.trim() || (type.custom_upstream_ids ? 'Deployment name' : 'Same as model ID')}
            aria-label={type.custom_upstream_ids ? 'Deployment name' : 'Provider model ID'}
            disabled={disabled}
            value={row.upstreamId}
            onChange={(e) => onChange({ upstreamId: e.target.value })}
          />
        </td>
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="w-24 font-mono text-[13px]"
            inputMode="decimal"
            placeholder="0.00"
            aria-label="Input ($/M)"
            disabled={disabled}
            value={row.rates.input}
            onChange={(e) => onChange({ rates: { ...row.rates, input: e.target.value } })}
          />
        </td>
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="w-24 font-mono text-[13px]"
            inputMode="decimal"
            placeholder="0.00"
            aria-label="Output ($/M)"
            disabled={disabled}
            value={row.rates.output}
            onChange={(e) => onChange({ rates: { ...row.rates, output: e.target.value } })}
          />
        </td>
        <td className="px-2.5 py-1.5">
          <Input
            {...NO_AUTOFILL_PROPS}
            className="w-24 font-mono text-[13px]"
            inputMode="decimal"
            placeholder="0.00"
            aria-label="Cache read ($/M)"
            disabled={disabled}
            value={row.rates.cache_read}
            onChange={(e) => onChange({ rates: { ...row.rates, cache_read: e.target.value } })}
          />
        </td>
        <td className="whitespace-nowrap px-2.5 py-1.5 text-right">
          {builtInId && (
            <span className="mr-1.5 inline-flex items-center gap-1 align-middle">
              <Badge className="bg-tint-warn text-warn">Now built in</Badge>
              {onUseBuiltIn && (
                <button
                  type="button"
                  disabled={disabled}
                  title="Switch to the built-in entry for verified model settings and automatic price updates"
                  onClick={onUseBuiltIn}
                  className="rounded-tag border border-border bg-surface px-1.5 py-0.5 text-[11px] font-medium text-fg transition-colors hover:border-primary/50 hover:text-primary disabled:opacity-50"
                >
                  Use built-in
                </button>
              )}
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => onChange({ open: !row.open })}
          >
            {row.open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            More
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={disabled}
            aria-label={`Remove ${row.id || 'added model'}`}
            onClick={onRemove}
          >
            <X size={14} aria-hidden />
          </Button>
        </td>
      </tr>
      {row.open && (
        <tr className="border-b border-border bg-muted/20 last:border-b-0">
          <td colSpan={6} className="px-3.5 py-3">
            <div className="flex flex-col gap-3.5">
              <div className="grid gap-3 sm:grid-cols-2">
                {ADDED_CACHE_WRITE_FIELDS.map(({ field, label }) => (
                  <Field key={field} label={label}>
                    <Input
                      {...NO_AUTOFILL_PROPS}
                      className="font-mono text-[13px]"
                      inputMode="decimal"
                      placeholder="Optional"
                      aria-label={label}
                      disabled={disabled}
                      value={row.rates[field]}
                      onChange={(e) => onChange({ rates: { ...row.rates, [field]: e.target.value } })}
                    />
                  </Field>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-5">
                <label className="flex items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    checked={row.context1m}
                    disabled={disabled}
                    onChange={(e) => onChange({ context1m: e.target.checked })}
                  />
                  1M context
                </label>
                {selectableWires.length > 0 && (
                  <div className="flex items-center gap-2 text-[13px]">
                    <span className="text-muted-fg">API format</span>
                    <Select
                      className="h-8 w-auto text-[13px]"
                      aria-label="API format"
                      disabled={disabled}
                      value={row.wire ?? selectableWires[0]}
                      onChange={(e) => onChange({ wire: e.target.value as Wire })}
                    >
                      {selectableWires.map((wire) => (
                        <option key={wire} value={wire}>
                          {WIRE_LABEL[wire]}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

/** Credential inputs using `<SecretInput>` so browsers never autofill sign-in emails or prompt to save passwords. */
function CredentialInputs({ kind, required }: { kind: CredentialKind; required: boolean }) {
  if (kind === 'api_key') {
    return (
      <Field label="API key" hint="Encrypted on save and never shown again.">
        <SecretInput name="key" required={required} />
      </Field>
    )
  }
  if (kind === 'bedrock_bearer') {
    return (
      <Field label="Bearer token" hint="Encrypted on save and never shown again.">
        <SecretInput name="token" required={required} />
      </Field>
    )
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Access key ID">
        <Input {...NO_AUTOFILL_PROPS} name="accessKey" required={required} />
      </Field>
      <Field label="Secret access key" hint="Encrypted on save and never shown again.">
        <SecretInput name="secretKey" required={required} />
      </Field>
      <Field label="Session token (optional)" hint="Only needed for temporary STS credentials.">
        <SecretInput name="sessionToken" />
      </Field>
    </div>
  )
}

function credentialFrom(kind: CredentialKind, form: FormData): CredentialBody | null {
  const str = (k: string) => String(form.get(k) ?? '').trim()
  if (kind === 'api_key') return str('key') ? { kind, key: str('key') } : null
  if (kind === 'bedrock_bearer') return str('token') ? { kind, token: str('token') } : null
  if (!str('accessKey') && !str('secretKey')) return null
  return {
    kind,
    accessKey: str('accessKey'),
    secretKey: str('secretKey'),
    sessionToken: str('sessionToken') || null,
  }
}

function KindPicker({
  kinds,
  kind,
  onChange,
}: {
  kinds: CredentialKind[]
  kind: CredentialKind
  onChange: (kind: CredentialKind) => void
}) {
  if (kinds.length < 2) return null
  return (
    <Field label="Authentication type">
      <Select value={kind} onChange={(e) => onChange(e.target.value as CredentialKind)}>
        {kinds.map((k) => (
          <option key={k} value={k}>
            {k === 'aws' ? 'AWS access key' : 'Bedrock bearer token'}
          </option>
        ))}
      </Select>
    </Field>
  )
}

function NewProvider({
  vocabulary,
  existing,
  onDone,
}: {
  vocabulary: Vocabulary
  existing: ProviderRow[]
  onDone: (problem: string | null) => void
}) {
  const { run, busy, error } = useMutate()
  const [typeId, setTypeId] = useState<string | null>(null)
  const [preset, setPreset] = useState<CustomPreset>('openrouter')
  const type = typeId ? typeOf(vocabulary, typeId) : undefined
  const [models, setModels] = useState<string[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  const [addedRows, setAddedRows] = useState<AddedModelDraft[]>([])
  const [localError, setLocalError] = useState<string | null>(null)
  const kinds = kindsFor(type?.transport ?? 'http')
  const [kind, setKind] = useState<CredentialKind>(kinds[0]!)
  const defaultKey = typeId ? defaultProviderKey(typeId) : ''
  const taken = Boolean(defaultKey && existing.some((p) => p.providerKey === defaultKey))

  function pickType(id: string) {
    const next = typeOf(vocabulary, id)
    setTypeId(id)
    setModels(next && !next.custom_upstream_ids ? next.models : [])
    setNames({})
    setAddedRows([])
    setLocalError(null)
    setKind(kindsFor(next?.transport ?? 'http')[0]!)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!type) return
    const parsedAdded = parseAddedModelDrafts(addedRows, models, type)
    if (parsedAdded.problem || !parsedAdded.addedModels) {
      setLocalError(parsedAdded.problem)
      return
    }
    setLocalError(null)
    const form = new FormData(event.currentTarget)
    const str = (k: string) => String(form.get(k) ?? '').trim() || null
    const credential = credentialFrom(kind, form)
    let problem: string | null = null
    const ok = await run(async () => {
      const { id } = await config.createProvider({
        providerType: typeId!,
        providerKey: str('providerKey'),
        region: str('region'),
        endpoint: str('endpoint'),
        models,
        upstreamIds: namesFor(models, names),
        addedModels: parsedAdded.addedModels,
      })
      if (credential) {
        try {
          await config.setCredential(id, credential)
        } catch (err) {
          problem =
            `Added provider, but could not save its credential: ${(err as Error).message}. ` +
            'You can add it on the provider card.'
        }
      }
    })
    if (ok) onDone(problem)
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add provider</CardTitle>
        <CardDescription>
          Models are served as <span className="font-mono">prefix/model</span>. Unprefixed model IDs resolve to the
          highest-priority provider that enables them.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-5">
        {type ? (
          <ChosenType type={type} preset={typeId === CUSTOM_TYPE.id ? preset : null} onChange={() => setTypeId(null)} />
        ) : (
          <TypePicker
            types={vocabulary.provider_type}
            existing={existing}
            onPick={pickType}
            onPickCustom={(chosen) => {
              setPreset(chosen)
              setTypeId(CUSTOM_TYPE.id)
            }}
          />
        )}
        {typeId === CUSTOM_TYPE.id && <CustomProviderForm preset={preset} existing={existing} onDone={onDone} />}
        {type && typeId && typeId !== CUSTOM_TYPE.id && (
          <form className="flex flex-col gap-5" autoComplete="off" onSubmit={submit}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={taken ? 'Provider prefix' : 'Provider prefix (optional)'}
                hint={
                  taken
                    ? `\`${defaultKey}\` is already used; choose a distinct prefix for this account.`
                    : `Defaults to \`${defaultKey}\` (models served as \`${defaultKey}/<model>\`).`
                }
              >
                <Input {...NO_AUTOFILL_PROPS} name="providerKey" placeholder={defaultKey} required={taken} />
              </Field>
              {type.transport === 'bedrock' && (
                <Field label="AWS region">
                  <Input {...NO_AUTOFILL_PROPS} name="region" placeholder="us-east-1" required />
                </Field>
              )}
              {type.endpoint_example && (
                <Field label="Resource endpoint" hint="Base resource URL without a path.">
                  <Input {...NO_AUTOFILL_PROPS} name="endpoint" placeholder={type.endpoint_example} required />
                </Field>
              )}
            </div>

            <Field
              label="Enabled models"
              hint={
                type.custom_upstream_ids
                  ? 'Select the models deployed on this resource.'
                  : 'Select the models this account can serve.'
              }
            >
              <ModelPicker type={type} selected={models} onChange={setModels} />
            </Field>
            {type.custom_upstream_ids && <DeploymentNames models={models} names={names} onChange={setNames} />}
            <AddedModelsEditor
              type={type}
              rows={addedRows}
              disabled={busy}
              onChange={(next) => {
                setLocalError(null)
                setAddedRows(next)
              }}
              onUseBuiltIn={(row, builtInId) => {
                setLocalError(null)
                setAddedRows((prev) => prev.filter((r) => r.key !== row.key))
                setModels((prev) => (prev.includes(builtInId) ? prev : [...prev, builtInId]))
                if (type.custom_upstream_ids && row.upstreamId.trim()) {
                  setNames((prev) => ({ ...prev, [builtInId]: prev[builtInId] || row.upstreamId.trim() }))
                }
              }}
            />

            <div className="flex flex-col gap-3 rounded-control border border-border px-3.5 py-3">
              <div className="text-sm font-medium">
                Credential{' '}
                <span className="font-normal text-muted-fg">
                  {type.allow_client_credential
                    ? "— optional; without one, callers' own subscription logins are forwarded"
                    : '— can be added later, though requests to this provider will fail until one is set'}
                </span>
              </div>
              <KindPicker kinds={kinds} kind={kind} onChange={setKind} />
              <CredentialInputs kind={kind} required={false} />
            </div>

            {(localError || error) && <Alert>{localError ?? error?.message}</Alert>}
            <div>
              <Button type="submit" disabled={busy}>
                Add provider
              </Button>
            </div>
          </form>
        )}
      </CardBody>
    </Card>
  )
}

const BILLING_GROUP: Record<string, string> = {
  metered: 'Pay-as-you-go — billed per token',
  subscription: 'Subscriptions — pass-through plan login',
}

function typeFacts(type: ProviderType): string {
  return [
    type.custom_upstream_ids
      ? 'your deployed models'
      : type.models.length === 1
        ? '1 model'
        : `${type.models.length} models`,
    type.transport === 'bedrock' ? 'AWS region' : null,
    type.endpoint_example ? 'custom resource URL' : null,
    type.allow_client_credential ? 'pass-through or shared key' : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

function TypePicker({
  types,
  existing,
  onPick,
  onPickCustom,
}: {
  types: ProviderType[]
  existing: ProviderRow[]
  onPick: (id: string) => void
  onPickCustom: (preset: CustomPreset) => void
}) {
  const orderedBillings = ['metered', 'subscription', ...new Set(types.map((t) => t.billing))].filter(
    (b, idx, arr) => arr.indexOf(b) === idx && types.some((t) => t.billing === b),
  )

  return (
    <div className="flex flex-col gap-5">
      <div className="text-sm font-medium">Choose a provider type</div>

      <section className="flex flex-col gap-2" aria-label="Multi-model & custom gateways">
        <div className="text-[12px] font-semibold text-muted-fg">Multi-model &amp; custom gateways</div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {(['openrouter', 'litellm', 'other'] as CustomPreset[]).map((preset) => {
            const added = existing.filter((p) => p.providerType === CUSTOM_TYPE.id && p.preset === preset).length
            return (
              <button
                key={preset}
                type="button"
                onClick={() => onPickCustom(preset)}
                className="flex flex-col items-start gap-1 rounded-control border border-border bg-surface px-3.5 py-3 text-left transition-colors hover:border-primary/50 hover:bg-tint-success/30"
              >
                <span className="flex w-full items-center gap-2">
                  <span className="text-[13px] font-medium">{PRESETS[preset].label}</span>
                  {added > 0 && <Badge className="ml-auto">{added === 1 ? 'added' : `${added} added`}</Badge>}
                </span>
                <span className="text-[12px] text-muted-fg">{PRESETS[preset].facts}</span>
              </button>
            )
          })}
        </div>
      </section>

      {orderedBillings.map((billing) => (
        <section key={billing} className="flex flex-col gap-2" aria-label={BILLING_GROUP[billing] ?? billing}>
          <div className="text-[12px] font-semibold text-muted-fg">
            {BILLING_GROUP[billing] ?? billingLabel(billing)}
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {types
              .filter((t) => t.billing === billing)
              .map((t) => {
                const added = existing.filter((p) => p.providerType === t.id).length
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onPick(t.id)}
                    className="flex flex-col items-start gap-1 rounded-control border border-border bg-surface px-3.5 py-3 text-left transition-colors hover:border-primary/50 hover:bg-tint-success/30"
                  >
                    <span className="flex w-full items-center gap-2">
                      <span className="text-[13px] font-medium">{providerTypeLabel(t.id)}</span>
                      {added > 0 && <Badge className="ml-auto">{added === 1 ? 'added' : `${added} added`}</Badge>}
                    </span>
                    <span className="text-[12px] text-muted-fg">{typeFacts(t)}</span>
                  </button>
                )
              })}
          </div>
        </section>
      ))}
    </div>
  )
}

function ChosenType({
  type,
  preset,
  onChange,
}: {
  type: ProviderType
  preset: CustomPreset | null
  onChange: () => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-control border border-border bg-bg/60 px-3.5 py-2.5">
      <span className="text-[12px] font-semibold text-muted-fg">Type</span>
      {preset ? (
        <>
          <span className="text-[13px] font-medium">{PRESETS[preset].label}</span>
          <span className="text-[12px] text-muted-fg">{PRESETS[preset].facts}</span>
        </>
      ) : (
        <>
          <span className="text-[13px] font-medium">{providerTypeLabel(type.id)}</span>
          <Badge>{billingLabel(type.billing)}</Badge>
          <span className="text-[12px] text-muted-fg">{typeFacts(type)}</span>
        </>
      )}
      <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={onChange}>
        Change
      </Button>
    </div>
  )
}

const KIND_LABEL: Record<CredentialKind, string> = {
  api_key: 'API key',
  bedrock_bearer: 'Bearer token',
  aws: 'AWS keys',
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function providerMeta(provider: ProviderRow, type: ProviderType | undefined): string {
  const count = provider.models.length === 1 ? '1 model' : `${provider.models.length} models`
  if (provider.providerType === CUSTOM_TYPE.id) {
    return [
      provider.preset ? PRESETS[provider.preset].label : 'Custom gateway',
      'Pay-as-you-go',
      provider.baseUrl?.replace(/^https?:\/\//, ''),
      count,
    ]
      .filter(Boolean)
      .join(' · ')
  }
  return [
    providerTypeLabel(provider.providerType),
    type ? billingLabel(type.billing) : null,
    provider.region,
    provider.endpoint?.replace(/^https:\/\//, ''),
    count,
  ]
    .filter(Boolean)
    .join(' · ')
}

function ProviderStatus({ provider, type }: { provider: ProviderRow; type: ProviderType | undefined }) {
  const ready = isReady(provider, type)
  const text = provider.credentialSet
    ? `${provider.credentialKind ? KIND_LABEL[provider.credentialKind] : 'Credential'} saved` +
      (provider.credentialSetAt ? ` · ${shortDate(provider.credentialSetAt)}` : '')
    : type?.allow_client_credential
      ? "Pass-through (caller's login)"
      : type?.id === CUSTOM_TYPE.id
        ? 'No API key'
        : 'Missing credential'
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[12.5px] font-medium',
        ready ? 'bg-tint-success text-primary' : 'bg-tint-warn text-warn',
      )}
    >
      <span aria-hidden className="size-[7px] rounded-full bg-current" />
      {text}
    </span>
  )
}

function ProviderCard({
  provider,
  index,
  total,
  type,
  usage,
  canEdit,
  busy,
  onMoveUp,
  onMoveDown,
  onDelete,
  onSwitchToBuiltIn,
}: {
  provider: ProviderRow
  index: number
  total: number
  type: ProviderType | undefined
  usage: RoutingUsage
  canEdit: boolean
  busy: boolean
  onMoveUp: () => void
  onMoveDown: () => void
  onDelete: () => void
  onSwitchToBuiltIn: (row: ModelRow, builtInId: string) => void
}) {
  const [editing, setEditing] = useState<null | 'all' | 'credential'>(null)
  const ready = isReady(provider, type)

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="font-mono text-[16px] leading-snug">{provider.providerKey}</h2>
            {total > 1 && (
              <span
                title="Priority order for unprefixed model IDs"
                className="rounded-tag bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-fg"
              >
                #{index + 1}
              </span>
            )}
          </div>
          <p className="text-[13px] text-muted-fg">{providerMeta(provider, type)}</p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <ProviderStatus provider={provider} type={type} />
          {canEdit && !editing && (
            <>
              {total > 1 && (
                <div className="ml-1 inline-flex items-center rounded-control border border-border">
                  <button
                    type="button"
                    title={`Move ${provider.providerKey} higher in priority`}
                    aria-label={`Move ${provider.providerKey} up`}
                    disabled={busy || index === 0}
                    onClick={onMoveUp}
                    className="grid size-7 place-items-center text-muted-fg transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ArrowUp size={14} aria-hidden />
                  </button>
                  <button
                    type="button"
                    title={`Move ${provider.providerKey} lower in priority`}
                    aria-label={`Move ${provider.providerKey} down`}
                    disabled={busy || index === total - 1}
                    onClick={onMoveDown}
                    className="grid size-7 place-items-center border-l border-border text-muted-fg transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ArrowDown size={14} aria-hidden />
                  </button>
                </div>
              )}
              <Button
                variant="outline"
                size="sm"
                className="ml-1"
                disabled={busy || !type}
                onClick={() => setEditing('all')}
              >
                <Pencil size={14} aria-hidden />
                Edit
              </Button>
              <ConfirmButton
                idle={<Trash2 size={15} aria-hidden />}
                armed="Remove?"
                title={`Remove ${provider.providerKey}`}
                disabled={busy}
                onConfirm={onDelete}
              />
            </>
          )}
        </div>
      </div>

      {!type && (
        <p className="px-5 pb-4 text-[13px] text-muted-fg">
          Unknown provider type <span className="font-mono">{provider.providerType}</span> — remove this provider before
          publishing.
        </p>
      )}

      {editing && type?.id === CUSTOM_TYPE.id ? (
        <div className="border-t border-border px-5 py-5">
          <CustomProviderForm
            preset={provider.preset ?? 'other'}
            provider={provider}
            existing={[]}
            onDone={() => setEditing(null)}
            onCancel={() => setEditing(null)}
          />
        </div>
      ) : editing && type ? (
        <EditProvider
          provider={provider}
          type={type}
          focus={editing}
          onDone={() => setEditing(null)}
          onDelete={onDelete}
        />
      ) : (
        <>
          <ModelFamilies
            provider={provider}
            type={type}
            usage={usage}
            canEdit={canEdit}
            busy={busy}
            onSwitchToBuiltIn={onSwitchToBuiltIn}
          />
          {type && !ready && (
            <div className="mx-5 mb-4 flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-control border border-warn/30 bg-tint-warn/50 px-3 py-2.5 text-[13px]">
              <span className="font-semibold text-warn">Credential required.</span>
              <span className="text-muted-fg">Requests to this provider will fail until a credential is added.</span>
              {canEdit && (
                <Button size="sm" className="ml-auto" disabled={busy} onClick={() => setEditing('credential')}>
                  Add credential
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </Card>
  )
}

function ModelFamilies({
  provider,
  type,
  usage,
  canEdit,
  busy,
  onSwitchToBuiltIn,
}: {
  provider: ProviderRow
  type: ProviderType | undefined
  usage: RoutingUsage
  canEdit: boolean
  busy: boolean
  onSwitchToBuiltIn: (row: ModelRow, builtInId: string) => void
}) {
  if (provider.models.length === 0) {
    return (
      <p className="px-5 pb-4 text-sm text-muted-fg">
        No models enabled — enable at least one model so this provider can serve requests.
      </p>
    )
  }
  const byId = new Map(provider.models.map((m) => [m.modelId, m]))
  const isCatalogProvider = provider.providerType !== CUSTOM_TYPE.id
  const rank = (id: string) => {
    const i = type?.models.indexOf(id) ?? -1
    return i === -1 ? Number.MAX_SAFE_INTEGER : i
  }
  const families = groupModels(provider.models.map((m) => m.modelId).sort((a, b) => rank(a) - rank(b)))
  return (
    <dl className="grid grid-cols-[minmax(84px,max-content)_1fr] gap-x-5 px-5 pb-4 text-[13px]">
      {families.map((family, i) => (
        <div
          key={family.key}
          className={cn('col-span-2 grid grid-cols-subgrid py-1', i > 0 && 'border-t border-dashed border-border')}
        >
          <dt className="text-muted-fg">{family.label}</dt>
          <dd className="flex flex-wrap items-center gap-x-1.5 gap-y-1 font-mono text-[12.5px]">
            {family.versions.map((version, j) => {
              const tags = usage.get(`${provider.providerKey}/${version.id}`)
              const row = byId.get(version.id)
              const builtInId =
                isCatalogProvider && row && isAddedModel(row)
                  ? matchBuiltInModel(type, row.modelId, row.upstreamId)
                  : null
              return (
                <span key={version.id} className="inline-flex items-center gap-1.5">
                  {j > 0 && (
                    <span aria-hidden className="text-subtle">
                      ·
                    </span>
                  )}
                  <span title={version.id} className={cn(tags && 'font-semibold text-primary')}>
                    {version.label}
                  </span>
                  {builtInId && row && (
                    <span className="inline-flex items-center gap-1 font-sans">
                      <Badge className="bg-tint-warn text-warn">Now built in</Badge>
                      {canEdit && (
                        <button
                          type="button"
                          disabled={busy}
                          title="Switch to the built-in entry for verified model settings and automatic price updates"
                          onClick={() => onSwitchToBuiltIn(row, builtInId)}
                          className="rounded-tag border border-border bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-fg transition-colors hover:border-primary/50 hover:text-primary disabled:opacity-50"
                        >
                          Use built-in
                        </button>
                      )}
                    </span>
                  )}
                  {tags?.map((tag) => (
                    <span
                      key={tag}
                      title={
                        tag === 'classifier'
                          ? 'Used as signal classifier'
                          : tag === 'default'
                            ? 'In default fallback models'
                            : `Used in routing ${tag}`
                      }
                      className="rounded-tag bg-tint-success px-1 font-sans text-[10.5px] font-semibold text-primary"
                    >
                      {tag}
                    </span>
                  ))}
                </span>
              )
            })}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function EditProvider({
  provider,
  type,
  focus,
  onDone,
  onDelete,
}: {
  provider: ProviderRow
  type: ProviderType
  focus: 'all' | 'credential'
  onDone: () => void
  onDelete: () => void
}) {
  const { run, busy, error } = useMutate()
  const initial = useMemo(() => splitProviderModels(provider), [provider])
  const [models, setModels] = useState(initial.catalogModels)
  const [names, setNames] = useState<Record<string, string>>(initial.catalogUpstreamIds)
  const [addedRows, setAddedRows] = useState<AddedModelDraft[]>(() =>
    initial.addedModels.map((row) => addedDraftFromRow(row, type)),
  )
  const [renamedModels, setRenamedModels] = useState<Record<string, string>>({})
  const [localError, setLocalError] = useState<string | null>(null)
  const kinds = kindsFor(type.transport)
  const [kind, setKind] = useState<CredentialKind>(
    provider.credentialKind && kinds.includes(provider.credentialKind) ? provider.credentialKind : kinds[0]!,
  )
  const [replacing, setReplacing] = useState(false)
  const showInputs = replacing || !provider.credentialSet
  const credentialBlock = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (focus !== 'credential') return
    const block = credentialBlock.current
    block?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    block?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
  }, [focus])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsedAdded = parseAddedModelDrafts(addedRows, models, type)
    if (parsedAdded.problem || !parsedAdded.addedModels) {
      setLocalError(parsedAdded.problem)
      return
    }
    setLocalError(null)
    const form = new FormData(event.currentTarget)
    const credential = showInputs ? credentialFrom(kind, form) : null
    const saved = await run(async () => {
      await config.updateProvider(provider.id, {
        providerType: provider.providerType,
        providerKey: String(form.get('providerKey') ?? '').trim() || null,
        region: String(form.get('region') ?? '').trim() || null,
        endpoint: String(form.get('endpoint') ?? '').trim() || null,
        models,
        upstreamIds: namesFor(models, names),
        addedModels: parsedAdded.addedModels,
        renamedModels,
      })
      if (!credential) return
      try {
        await config.setCredential(provider.id, credential)
      } catch (err) {
        throw new Error(`Saved provider settings, but could not save credential: ${(err as Error).message}`, {
          cause: err,
        })
      }
    })
    if (saved) onDone()
  }

  const credentialLine = provider.credentialSet
    ? `${provider.credentialKind ? KIND_LABEL[provider.credentialKind] : 'Credential'} saved` +
      (provider.credentialSetAt ? ` on ${shortDate(provider.credentialSetAt)}` : '')
    : type.allow_client_credential
      ? "Optional — without one, callers' own subscription logins are forwarded."
      : 'Required before this provider can serve requests. Encrypted on save and never shown again.'

  return (
    <form onSubmit={submit} autoComplete="off" className="border-t border-border">
      <div className="flex flex-col gap-5 px-5 py-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Provider prefix"
            hint="Renaming updates every model ID it serves and any routing rules referencing them."
          >
            <Input {...NO_AUTOFILL_PROPS} name="providerKey" defaultValue={provider.providerKey} required />
          </Field>
          {type.transport === 'bedrock' && (
            <Field label="AWS region">
              <Input {...NO_AUTOFILL_PROPS} name="region" defaultValue={provider.region ?? ''} required />
            </Field>
          )}
          {type.endpoint_example && (
            <Field label="Resource endpoint" hint="Base resource URL without a path.">
              <Input
                {...NO_AUTOFILL_PROPS}
                name="endpoint"
                defaultValue={provider.endpoint ?? ''}
                placeholder={type.endpoint_example}
                required
              />
            </Field>
          )}
        </div>

        <Field label={`Enabled models (${models.length} of ${type.models.length})`}>
          <ModelPicker type={type} selected={models} onChange={setModels} disabled={busy} />
        </Field>
        {type.custom_upstream_ids && (
          <DeploymentNames models={models} names={names} onChange={setNames} disabled={busy} />
        )}
        <AddedModelsEditor
          type={type}
          rows={addedRows}
          disabled={busy}
          onChange={(next) => {
            setLocalError(null)
            setAddedRows(next)
          }}
          onUseBuiltIn={(row, builtInId) => {
            const oldId = row.id.trim()
            setLocalError(null)
            setAddedRows((prev) => prev.filter((r) => r.key !== row.key))
            setModels((prev) => (prev.includes(builtInId) ? prev : [...prev, builtInId]))
            if (type.custom_upstream_ids && row.upstreamId.trim()) {
              setNames((prev) => ({ ...prev, [builtInId]: prev[builtInId] || row.upstreamId.trim() }))
            }
            if (oldId && oldId !== builtInId) {
              setRenamedModels((prev) => ({ ...prev, [oldId]: builtInId }))
            }
          }}
        />

        <div ref={credentialBlock} className="rounded-control border border-border px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold">Credential</div>
              <p className="text-[12.5px] text-muted-fg">{credentialLine}</p>
            </div>
            {provider.credentialSet && !replacing && (
              <div className="ml-auto flex gap-1">
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setReplacing(true)}>
                  Replace
                </Button>
                <ConfirmButton
                  idle="Remove key"
                  armed="Remove key?"
                  disabled={busy}
                  onConfirm={() => void run(() => config.clearCredential(provider.id))}
                />
              </div>
            )}
          </div>
          {showInputs && (
            <div className="mt-3 flex flex-col gap-3">
              <KindPicker kinds={kinds} kind={kind} onChange={setKind} />
              <CredentialInputs kind={kind} required={false} />
            </div>
          )}
        </div>

        {(localError || error) && <Alert>{localError ?? error?.message}</Alert>}
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-b-panel border-t border-border bg-bg/60 px-5 py-3">
        <ConfirmButton idle="Remove provider" armed="Remove provider?" danger disabled={busy} onConfirm={onDelete} />
        <Button type="button" variant="ghost" size="sm" className="ml-auto" disabled={busy} onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          Save changes
        </Button>
      </div>
    </form>
  )
}

const FALLBACKS: ReadonlyArray<{ value: BareAliasFallback; label: string }> = [
  { value: 'none', label: 'Off' },
  { value: 'same_billing', label: 'Same billing type' },
  { value: 'any', label: 'Any provider' },
]

function fallbackLabel(value: BareAliasFallback): string {
  return FALLBACKS.find((f) => f.value === value)?.label ?? value
}

/**
 * Lazily computes the resolved bare-alias table through the deduplicated
 * `validateDraft()` cache only while the user has the preview open.
 */
function useAliasPreview(enabled: boolean): { aliases: AliasReport[] | null; loading: boolean } {
  const { draft, validateDraft } = useConfig()
  const [aliases, setAliases] = useState<AliasReport[] | null>(null)
  const [loading, setLoading] = useState(false)
  const key = draft ? JSON.stringify(draft.compiled) : ''

  useEffect(() => {
    if (!enabled || !draft) return
    let live = true
    setLoading(true)
    validateDraft()
      .then((report) => {
        if (live && report?.ok) setAliases(report.aliases)
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [enabled, key, draft, validateDraft])

  return { aliases, loading }
}

/**
 * Compact, collapsed-by-default disclosure for unprefixed model ID resolution
 * and cross-provider failover.
 */
function UnprefixedModelFallback({ draft, canEdit }: { draft: Draft; canEdit: boolean }) {
  const { run, busy } = useMutate()
  const [open, setOpen] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [search, setSearch] = useState('')
  const { aliases: table, loading } = useAliasPreview(open && previewOpen)
  const handWritten = draft.rows.aliases

  const filteredTable = useMemo(() => {
    if (!table) return []
    const q = search.trim().toLowerCase()
    return q
      ? table.filter((a) => a.id.toLowerCase().includes(q) || a.options.some((opt) => opt.toLowerCase().includes(q)))
      : table
  }, [table, search])

  return (
    <Card>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center gap-2.5 px-5 py-3.5 text-left transition-colors hover:bg-muted/30"
      >
        {open ? (
          <ChevronDown size={15} className="shrink-0 text-muted-fg" aria-hidden />
        ) : (
          <ChevronRight size={15} className="shrink-0 text-muted-fg" aria-hidden />
        )}
        <span className="text-[13.5px] font-semibold text-fg">Unprefixed model fallback</span>
        <Badge tone={draft.rows.bareAliasFallback === 'none' ? 'muted' : 'primary'}>
          {fallbackLabel(draft.rows.bareAliasFallback)}
        </Badge>
        {handWritten.length > 0 && <Badge>{handWritten.length} custom</Badge>}
        <span className="hidden text-[12.5px] text-muted-fg sm:inline">
          How model IDs without a <span className="font-mono">provider/</span> prefix resolve and fail over
        </span>
        <span className="ml-auto text-[12.5px] font-medium text-muted-fg">{open ? 'Hide' : 'Configure'}</span>
      </button>

      {open && (
        <CardBody className="flex flex-col gap-4 border-t border-border pt-4">
          <p className="text-[13px] text-muted-fg">
            An unprefixed model ID such as <span className="font-mono">claude-sonnet-5</span> routes to the
            highest-priority provider above (#1, #2, …) that enables it. When that provider is rate-limited or
            unavailable, choose whether requests can fall back to lower-priority providers with the same model.{' '}
            <strong className="font-medium text-fg">Same billing type</strong> keeps subscription traffic off
            pay-as-you-go API keys.
          </p>

          <div>
            <Seg
              tone="primary"
              options={FALLBACKS}
              value={draft.rows.bareAliasFallback}
              onChange={(value) => {
                if (canEdit && !busy) void run(() => config.setBareAliasFallback(value))
              }}
            />
          </div>

          <div className="flex flex-col gap-2.5">
            <button
              type="button"
              aria-expanded={previewOpen}
              onClick={() => setPreviewOpen((v) => !v)}
              className="inline-flex w-fit items-center gap-1.5 text-[12.5px] font-medium text-muted-fg transition-colors hover:text-fg"
            >
              {previewOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
              {previewOpen ? 'Hide resolved model map' : 'Preview resolved model map'}
              {table && <span className="text-xs text-muted-fg">({table.length} models)</span>}
            </button>

            {previewOpen && (
              <div className="flex flex-col gap-2">
                {table && table.length > 6 && (
                  <Input
                    {...NO_AUTOFILL_PROPS}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter resolved models or providers…"
                    className="h-8 max-w-xs text-[13px]"
                  />
                )}
                {loading && !table ? (
                  <p className="text-xs text-muted-fg">Computing resolved model map…</p>
                ) : table && table.length > 0 ? (
                  <div className="max-h-64 overflow-y-auto rounded-control border border-border">
                    <table className="w-full text-left text-[12.5px]">
                      <thead className="sticky top-0 bg-surface text-[11.5px] text-muted-fg">
                        <tr className="border-b border-border">
                          <th className="px-3 py-1.5 font-medium">Unprefixed model</th>
                          <th className="px-3 py-1.5 font-medium">Primary provider</th>
                          <th className="px-3 py-1.5 font-medium">Fallbacks</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredTable.map((alias) => {
                          const [primary, ...rest] = alias.options
                          return (
                            <tr key={alias.id} className="border-b border-border last:border-b-0">
                              <td className="px-3 py-1.5 font-mono text-fg">{alias.id}</td>
                              <td className="px-3 py-1.5 font-mono text-fg">
                                <span className="inline-flex items-center gap-1.5">
                                  {primary ?? '—'}
                                  {alias.source === 'hand_written' && <Badge tone="warn">custom</Badge>}
                                </span>
                              </td>
                              <td className="px-3 py-1.5 font-mono text-muted-fg">
                                {rest.length > 0 ? rest.join(', ') : '—'}
                              </td>
                            </tr>
                          )
                        })}
                        {filteredTable.length === 0 && (
                          <tr>
                            <td colSpan={3} className="px-3 py-3 text-center text-xs text-muted-fg">
                              No models match &ldquo;{search}&rdquo;.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="text-xs text-muted-fg">
                    Fix draft validation issues or enable models above to preview resolved aliases.
                  </p>
                )}
              </div>
            )}
          </div>

          {handWritten.length > 0 && (
            <div className="flex flex-col gap-1.5 rounded-control border border-border bg-muted/20 px-3 py-2.5">
              <div className="text-xs font-medium text-fg">Custom aliases from imported config</div>
              {handWritten.map((alias) => (
                <div key={alias.id} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-mono text-fg">{alias.aliasId}</span>
                  <span className="text-muted-fg">→</span>
                  <span className="font-mono text-muted-fg">{alias.options.map((o) => o.model).join(', ')}</span>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      )}
    </Card>
  )
}
