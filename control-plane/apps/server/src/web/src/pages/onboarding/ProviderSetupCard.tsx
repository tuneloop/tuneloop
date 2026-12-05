/**
 * Inline provider setup for onboarding (`docs/onboarding.md` §3.4, §3.7).
 *
 * Used in two places:
 * - Replay onboarding Step 3 (`allowSubscriptions={false}`): shows metered API
 *   providers and custom gateways (`OpenRouter`, `LiteLLM`, `Another gateway`),
 *   enabling a catalog provider's traffic-serving models automatically when its
 *   credential is saved so the user doesn't tick models twice.
 * - Gateway live-capture onboarding Step B1 (`allowSubscriptions={true}`): also
 *   offers pass-through subscription providers (`Claude Subscription`, `ChatGPT
 *   Subscription`).
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Check, Plus, Trash2 } from 'lucide-react'
import {
  config,
  type CredentialBody,
  type CredentialKind,
  type CustomPreset,
  type ProviderRow,
  type ProviderType,
  type Vocabulary,
} from '@/lib/api'
import { useMutate } from '@/config-state'
import { defaultEnabledCatalogModels, isReplayProviderType } from '@/lib/onboarding-models'
import { CUSTOM_TYPE, isReady, typeOf } from '@/lib/providers'
import { CustomProviderForm, PRESETS } from '@/pages/CustomProvider'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'

const DISPLAY_LABELS: Record<string, string> = {
  'anthropic-platform': 'Anthropic API',
  'openai-platform': 'OpenAI API',
  gemini: 'Google Gemini',
  bedrock: 'AWS Bedrock',
  azure: 'Azure Foundry',
  together: 'Together AI',
  fireworks: 'Fireworks AI',
  'anthropic-subscription': 'Claude Subscription',
  'openai-subscription': 'ChatGPT Subscription',
  'opencode-go': 'OpenCode Go',
}

export function providerTypeLabel(id: string): string {
  return DISPLAY_LABELS[id] ?? id
}

function kindsFor(transport: string): CredentialKind[] {
  return transport === 'bedrock' ? ['bedrock_bearer', 'aws'] : ['api_key']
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

export function ProviderSetupCard({
  vocabulary,
  existing,
  allowSubscriptions,
  requestedTypeId,
  requestedModelId,
  onClearRequestedType,
  onCancelRequestedType,
  onProviderConnected,
}: {
  vocabulary: Vocabulary | null
  existing: ProviderRow[]
  allowSubscriptions: boolean
  requestedTypeId?: string | null
  requestedModelId?: string | null
  onClearRequestedType?: () => void
  onCancelRequestedType?: () => void
  onProviderConnected?: (info: { id: string; providerType: string }) => void
}) {
  const { run, busy, error, setError } = useMutate()
  const [adding, setAdding] = useState(existing.length === 0)
  const [selectedTypeId, setSelectedTypeId] = useState<string | null>(null)
  const [customPreset, setCustomPreset] = useState<CustomPreset>('openrouter')
  const [azureModels, setAzureModels] = useState<string[]>([])
  const [azureNames, setAzureNames] = useState<Record<string, string>>({})
  const [kind, setKind] = useState<CredentialKind>('api_key')
  const [notice, setNotice] = useState<string | null>(null)

  const readyCount = vocabulary
    ? existing.filter((p) => {
        const t = typeOf(vocabulary, p.providerType)
        return allowSubscriptions ? isReady(p, t) : p.credentialSet
      }).length
    : existing.length

  useEffect(() => {
    if (existing.length === 0) setAdding(true)
  }, [existing.length])

  useEffect(() => {
    if (!requestedTypeId || !vocabulary) return
    const next = typeOf(vocabulary, requestedTypeId)
    if (!next) return
    setAdding(true)
    setSelectedTypeId(requestedTypeId)
    const preselectedAzure =
      next.custom_upstream_ids &&
      requestedModelId &&
      next.models.includes(requestedModelId) &&
      !next.decision_only_models.includes(requestedModelId)
        ? [requestedModelId]
        : []
    setAzureModels(preselectedAzure)
    setAzureNames({})
    setKind(kindsFor(next.transport)[0]!)
    onClearRequestedType?.()
  }, [requestedTypeId, requestedModelId, vocabulary, onClearRequestedType])

  function pickCatalogType(id: string) {
    if (!vocabulary) return
    const next = typeOf(vocabulary, id)
    onCancelRequestedType?.()
    setError(null)
    setNotice(null)
    setSelectedTypeId(id)
    setAzureModels([])
    setAzureNames({})
    setKind(kindsFor(next?.transport ?? 'http')[0]!)
  }

  function pickCustom(preset: CustomPreset) {
    onCancelRequestedType?.()
    setError(null)
    setNotice(null)
    setCustomPreset(preset)
    setSelectedTypeId(CUSTOM_TYPE.id)
  }

  const chosenType: ProviderType | undefined =
    vocabulary && selectedTypeId ? typeOf(vocabulary, selectedTypeId) : undefined
  const defaultPrefix = selectedTypeId?.replace(/-platform$/, '') ?? ''
  const prefixTaken = Boolean(defaultPrefix && existing.some((p) => p.providerKey === defaultPrefix))

  async function submitCatalog(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!chosenType || !selectedTypeId) return
    const form = new FormData(event.currentTarget)
    const str = (k: string) => String(form.get(k) ?? '').trim() || null
    const credential = credentialFrom(kind, form)
    const models = chosenType.custom_upstream_ids ? azureModels : defaultEnabledCatalogModels(chosenType)
    const upstreamIds = chosenType.custom_upstream_ids
      ? Object.fromEntries(models.flatMap((m) => (azureNames[m]?.trim() ? [[m, azureNames[m]!.trim()]] : [])))
      : {}
    const chosenKey = str('providerKey') ?? (prefixTaken ? null : defaultPrefix || null)

    let createdId: string | null = null
    let problem: string | null = null
    const ok = await run(async () => {
      const { id } = await config.createProvider({
        providerType: selectedTypeId,
        providerKey: chosenKey,
        region: str('region'),
        endpoint: str('endpoint'),
        models,
        upstreamIds,
      })
      createdId = id
      if (credential) {
        try {
          await config.setCredential(id, credential)
        } catch (err) {
          problem = `Added provider, but could not save its credential: ${(err as Error).message}`
        }
      }
    })
    if (ok) {
      setNotice(problem)
      setSelectedTypeId(null)
      setAdding(false)
      if (createdId && !problem) {
        onProviderConnected?.({ id: createdId, providerType: selectedTypeId })
      } else {
        onCancelRequestedType?.()
      }
    }
  }

  if (!vocabulary) {
    return (
      <div className="rounded-control border border-border bg-muted/30 px-4 py-3 text-[13px] text-muted-fg">
        Loading provider catalog from gateway…
      </div>
    )
  }

  const catalogTypes = vocabulary.provider_type.filter((t) => (allowSubscriptions ? true : isReplayProviderType(t)))
  const meteredTypes = catalogTypes.filter((t) => t.billing === 'metered')
  const subscriptionTypes = catalogTypes.filter((t) => t.billing !== 'metered')

  return (
    <div className="flex flex-col gap-4">
      {notice && <Alert>{notice}</Alert>}
      {error && <Alert>{error.message}</Alert>}

      {existing.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {existing.map((p) => {
            const t = typeOf(vocabulary, p.providerType)
            const ok = allowSubscriptions ? isReady(p, t) : p.credentialSet
            return (
              <div
                key={p.id}
                className="inline-flex items-center gap-2 rounded-control border border-border bg-surface px-3 py-1.5 text-[13px]"
              >
                {ok ? <Check size={14} className="text-primary" aria-hidden /> : <Badge tone="warn">needs key</Badge>}
                <span className="font-mono font-medium">{p.providerKey}</span>
                <span className="text-[12px] text-muted-fg">
                  ({p.models.length} model{p.models.length === 1 ? '' : 's'})
                </span>
                <button
                  type="button"
                  title="Remove provider"
                  disabled={busy}
                  onClick={() => void run(() => config.deleteProvider(p.id))}
                  className="ml-0.5 text-muted-fg hover:text-danger"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            )
          })}
          {!adding && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setSelectedTypeId(null)
                setAdding(true)
              }}
            >
              <Plus size={14} aria-hidden />
              Add another provider
            </Button>
          )}
        </div>
      )}

      {adding && !selectedTypeId && (
        <div className="flex flex-col gap-4 rounded-control border border-border bg-muted/20 p-4">
          <div className="flex items-center justify-between">
            <span className="text-[13.5px] font-semibold text-fg">
              {readyCount > 0 ? 'Add another model provider' : 'Connect a model provider'}
            </span>
            {readyCount > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  onCancelRequestedType?.()
                  setAdding(false)
                }}
              >
                Done
              </Button>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-[12px] font-semibold text-muted-fg">
              Multi-model gateways (one key unlocks multiple model families)
            </span>
            <div className="grid gap-2 sm:grid-cols-3">
              {(['openrouter', 'litellm', 'other'] as CustomPreset[]).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => pickCustom(preset)}
                  className="flex flex-col items-start gap-0.5 rounded-control border border-border bg-surface px-3.5 py-2.5 text-left transition-colors hover:border-primary/50 hover:bg-tint-success/30"
                >
                  <span className="text-[13px] font-semibold text-fg">{PRESETS[preset].label}</span>
                  <span className="text-[11.5px] text-muted-fg">{PRESETS[preset].facts}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-[12px] font-semibold text-muted-fg">Direct provider APIs (billed per token)</span>
            <div className="grid gap-2 sm:grid-cols-3">
              {meteredTypes.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => pickCatalogType(t.id)}
                  className="flex flex-col items-start gap-0.5 rounded-control border border-border bg-surface px-3.5 py-2.5 text-left transition-colors hover:border-primary/50 hover:bg-tint-success/30"
                >
                  <span className="text-[13px] font-semibold text-fg">{providerTypeLabel(t.id)}</span>
                  <span className="text-[11.5px] text-muted-fg">
                    {t.custom_upstream_ids
                      ? 'your deployed models'
                      : `${defaultEnabledCatalogModels(t).length} catalog models`}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {allowSubscriptions && subscriptionTypes.length > 0 && (
            <div className="flex flex-col gap-2">
              <span className="text-[12px] font-semibold text-muted-fg">
                Subscriptions (pass-through for live coding agents)
              </span>
              <div className="grid gap-2 sm:grid-cols-3">
                {subscriptionTypes.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => pickCatalogType(t.id)}
                    className="flex flex-col items-start gap-0.5 rounded-control border border-border bg-surface px-3.5 py-2.5 text-left transition-colors hover:border-primary/50 hover:bg-tint-success/30"
                  >
                    <span className="text-[13px] font-semibold text-fg">{providerTypeLabel(t.id)}</span>
                    <span className="text-[11.5px] text-muted-fg">
                      {t.allow_client_credential ? "uses each caller's login" : 'subscription plan'}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {adding && selectedTypeId === CUSTOM_TYPE.id && (
        <div className="flex flex-col gap-3 rounded-control border border-border bg-surface p-4">
          <div className="flex items-center justify-between border-b border-border pb-2.5">
            <div className="flex items-center gap-2">
              <span className="text-[14px] font-semibold">{PRESETS[customPreset].label}</span>
              <span className="text-[12px] text-muted-fg">{PRESETS[customPreset].facts}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                onCancelRequestedType?.()
                setSelectedTypeId(null)
              }}
            >
              ← Choose another provider
            </Button>
          </div>
          <CustomProviderForm
            preset={customPreset}
            existing={existing}
            onDone={(problem) => {
              setNotice(problem)
              setSelectedTypeId(null)
              setAdding(false)
            }}
          />
        </div>
      )}

      {adding && chosenType && selectedTypeId && selectedTypeId !== CUSTOM_TYPE.id && (
        <form
          onSubmit={submitCatalog}
          className="flex flex-col gap-4 rounded-control border border-border bg-surface p-4"
        >
          <div className="flex items-center justify-between border-b border-border pb-2.5">
            <div className="flex items-center gap-2">
              <span className="text-[14px] font-semibold">{providerTypeLabel(chosenType.id)}</span>
              {!chosenType.custom_upstream_ids && (
                <Badge tone="primary">{defaultEnabledCatalogModels(chosenType).length} models enabled</Badge>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                onCancelRequestedType?.()
                setSelectedTypeId(null)
              }}
            >
              ← Choose another provider
            </Button>
          </div>

          {(prefixTaken || chosenType.transport === 'bedrock' || chosenType.endpoint_example) && (
            <div className="grid gap-3 sm:grid-cols-2">
              {prefixTaken && (
                <Field label="Provider name" hint={`\`${defaultPrefix}\` is already used; pick a distinct prefix.`}>
                  <Input name="providerKey" placeholder={`${defaultPrefix}-2`} required />
                </Field>
              )}
              {chosenType.transport === 'bedrock' && (
                <Field label="AWS region">
                  <Input name="region" placeholder="us-east-1" defaultValue="us-east-1" required />
                </Field>
              )}
              {chosenType.endpoint_example && (
                <Field label="Resource address" hint="Resource origin alone, without a path.">
                  <Input name="endpoint" placeholder={chosenType.endpoint_example} required />
                </Field>
              )}
            </div>
          )}

          {chosenType.custom_upstream_ids && (
            <Field label="Deployed models" hint="Select the models deployed on this resource.">
              <div className="flex flex-wrap gap-1.5">
                {chosenType.models
                  .filter((m) => !chosenType.decision_only_models.includes(m))
                  .map((m) => {
                    const on = azureModels.includes(m)
                    return (
                      <Chip
                        key={m}
                        selected={on}
                        onClick={() => setAzureModels(on ? azureModels.filter((x) => x !== m) : [...azureModels, m])}
                      >
                        <span className="font-mono">{m}</span>
                      </Chip>
                    )
                  })}
              </div>
              {azureModels.length > 0 && (
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {azureModels.map((m) => (
                    <label key={m} className="flex items-center gap-2 text-[12.5px]">
                      <span className="w-36 shrink-0 truncate font-mono text-muted-fg">{m}</span>
                      <Input
                        value={azureNames[m] ?? ''}
                        placeholder={`${m} (deployment name)`}
                        onChange={(e) => setAzureNames({ ...azureNames, [m]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
              )}
            </Field>
          )}

          {kindsFor(chosenType.transport).length > 1 && (
            <Field label="Credential type">
              <Select value={kind} onChange={(e) => setKind(e.target.value as CredentialKind)}>
                {kindsFor(chosenType.transport).map((k) => (
                  <option key={k} value={k}>
                    {k === 'aws' ? 'AWS access key' : 'Bedrock bearer token'}
                  </option>
                ))}
              </Select>
            </Field>
          )}

          {!chosenType.allow_client_credential ? (
            kind === 'api_key' ? (
              <Field label="API key" hint="Encrypted and stored locally; never shown again.">
                <Input name="key" type="password" autoComplete="off" required autoFocus />
              </Field>
            ) : kind === 'bedrock_bearer' ? (
              <Field label="Bedrock bearer token" hint="Encrypted and stored locally; never shown again.">
                <Input name="token" type="password" autoComplete="off" required autoFocus />
              </Field>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Access key ID">
                  <Input name="accessKey" autoComplete="off" required />
                </Field>
                <Field label="Secret access key">
                  <Input name="secretKey" type="password" autoComplete="off" required />
                </Field>
                <Field label="Session token (optional)">
                  <Input name="sessionToken" type="password" autoComplete="off" />
                </Field>
              </div>
            )
          ) : (
            <p className="text-[12.5px] text-muted-fg">
              Forwards each coding agent’s own subscription login directly to the provider — no organization API key
              required.
            </p>
          )}

          <div className="flex items-center gap-2">
            <Button type="submit" disabled={busy || (chosenType.custom_upstream_ids && azureModels.length === 0)}>
              {busy ? 'Connecting…' : `Connect ${providerTypeLabel(chosenType.id)}`}
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
