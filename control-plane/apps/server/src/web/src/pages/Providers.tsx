/**
 * Providers, by type.
 *
 * `docs/provider-types-and-catalog.md`: a provider is a type from the gateway's
 * catalog, an account (its name and credential), a region for Bedrock, and
 * which of the type's models that account has. There is no wire, base URL,
 * billing or capability field here to get wrong, because the type fixes all of
 * them and the gateway's compiler writes them in at publish. The checkboxes are
 * the catalog as the gateway serves it, so a model this form offers is one the
 * gateway knows how to call and price.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import {
  config,
  type AliasReport,
  type BareAliasFallback,
  type CredentialBody,
  type CredentialKind,
  type Draft,
  type ProviderRow,
  type ProviderType,
  type Vocabulary,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { groupModels } from '@/lib/model-families'
import { CUSTOM_TYPE, isReady, typeOf } from '@/lib/providers'
import { CustomProviderForm, PRESETS } from '@/pages/CustomProvider'
import type { CustomPreset } from '@/lib/api'
import { cn } from '@/lib/utils'

export function Providers() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  if (!draft) return <div className="text-sm text-muted-fg">Loading…</div>
  const usage = routingUsage(draft)

  return (
    <div className="flex flex-col gap-6">
      {gatewayError && <Alert>{gatewayError} — configuration can be read but not changed until it is back.</Alert>}
      {error && <Alert>{error.message}</Alert>}
      {notice && <Alert>{notice}</Alert>}

      {/* The providers as one collection: a heading panel that owns the add
          action, and the cards gathered under it at a tighter gap than the
          page's. */}
      <section className="flex flex-col gap-4" aria-labelledby="providers-heading">
        <Card>
          <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-[18px]">
            <div>
              <h1 id="providers-heading" className="text-[22px] leading-tight">
                Routing Model Providers
              </h1>
              <p className="mt-1 text-[13px] text-muted-fg">{providerSummary(draft.rows.providers, vocabulary)}</p>
            </div>
            {canEdit && vocabulary && (
              <Button onClick={() => setAdding((v) => !v)} variant={adding ? 'outline' : 'primary'}>
                {!adding && <Plus size={16} aria-hidden />}
                {adding ? 'Cancel' : 'Add a provider'}
              </Button>
            )}
          </header>
        </Card>

        {adding && vocabulary && (
          <NewProvider
            vocabulary={vocabulary}
            existing={draft.rows.providers}
            onDone={(problem) => {
              setAdding(false)
              setNotice(problem)
            }}
          />
        )}

        {draft.rows.providers.length === 0 && (
          <Card>
            <CardBody className="text-sm text-muted-fg">
              No providers yet. A gateway with none refuses every request, so this is the first thing to configure.
            </CardBody>
          </Card>
        )}

        {draft.rows.providers.map((provider) => (
          <ProviderCard
            key={provider.id}
            provider={provider}
            type={vocabulary ? typeOf(vocabulary, provider.providerType) : undefined}
            usage={usage}
            canEdit={canEdit && !!vocabulary}
            busy={busy}
            onDelete={() => void run(() => config.deleteProvider(provider.id))}
          />
        ))}
      </section>

      {draft.rows.providers.length > 0 && <BareNames draft={draft} canEdit={canEdit && !!vocabulary} />}
    </div>
  )
}

/** For each `provider/model`, what routing sends to it: "default", the rules
 * listing it ("rule 2"), and "classifier". */
type RoutingUsage = Map<string, string[]>

/** Read from the draft -- what the forms say now, which is what Publish would send. */
function routingUsage(draft: Draft): RoutingUsage {
  const usage: RoutingUsage = new Map()
  const add = (model: string, tag: string) => usage.set(model, [...(usage.get(model) ?? []), tag])
  for (const { model } of draft.rows.defaultModels) add(model, 'default')
  draft.rows.rules.forEach((rule, i) => {
    for (const { model } of rule.models) add(model, `rule ${i + 1}`)
  })
  const classifier = draft.rows.routing?.classifierModel
  if (classifier) add(classifier, 'classifier')
  return usage
}

/**
 * "6 providers · 2 ready · 4 need a credential". Readiness needs the catalog, so
 * until the vocabulary has loaded this is only the count.
 */
function providerSummary(providers: ProviderRow[], vocabulary: Vocabulary | null): string {
  const count = providers.length === 1 ? '1 provider' : `${providers.length} providers`
  if (!vocabulary || providers.length === 0) return count
  const ready = providers.filter((p) => isReady(p, typeOf(vocabulary, p.providerType))).length
  const missing = providers.length - ready
  return missing === 0
    ? `${count} · all ready`
    : `${count} · ${ready} ready · ${missing} ${missing === 1 ? 'needs' : 'need'} a credential`
}

/** The credential kinds a transport takes. The server refuses the rest. */
function kindsFor(transport: string): CredentialKind[] {
  return transport === 'bedrock' ? ['bedrock_bearer', 'aws'] : ['api_key']
}

/**
 * The catalog's models as toggles, in catalog order. The order they are
 * *enabled* in is kept, because the first provider enabling a model owns its
 * bare name and a person reading the list should see what they chose.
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
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {type.models.map((model) => {
          const on = selected.includes(model)
          return (
            <Chip
              key={model}
              selected={on}
              disabled={disabled}
              onClick={() => onChange(on ? selected.filter((m) => m !== model) : [...selected, model])}
            >
              <span className="font-mono">{model}</span>
            </Chip>
          )
        })}
      </div>
      <div className="flex gap-2 text-xs">
        <button
          type="button"
          className="text-muted-fg hover:text-primary"
          disabled={disabled}
          onClick={() => onChange([...type.models])}
        >
          All
        </button>
        <button
          type="button"
          className="text-muted-fg hover:text-primary"
          disabled={disabled}
          onClick={() => onChange([])}
        >
          None
        </button>
      </div>
    </div>
  )
}

/**
 * What this account calls each enabled model, on a type whose models the
 * customer names: an Azure deployment is named by whoever created it. Blank is
 * the catalog's own id, which is also Foundry's default deployment name.
 */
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
    <Field label="Deployment names" hint="Blank uses the model id as the deployment name.">
      <div className="grid gap-2 sm:grid-cols-2">
        {models.map((model) => (
          <label key={model} className="flex items-center gap-2 text-sm">
            <span className="w-40 shrink-0 truncate font-mono text-muted-fg">{model}</span>
            <Input
              value={names[model] ?? ''}
              placeholder={model}
              disabled={disabled}
              autoComplete="off"
              onChange={(e) => onChange({ ...names, [model]: e.target.value })}
            />
          </label>
        ))}
      </div>
    </Field>
  )
}

/** Only the names for models still enabled, and only non-blank ones. */
function namesFor(models: string[], names: Record<string, string>): Record<string, string> {
  return Object.fromEntries(models.flatMap((m) => (names[m]?.trim() ? [[m, names[m]!.trim()]] : [])))
}

/** The inputs for one credential kind. Read back with `credentialFrom`. */
function CredentialInputs({ kind, required }: { kind: CredentialKind; required: boolean }) {
  if (kind === 'api_key') {
    return (
      <Field label="API key" hint="Sealed on save. It cannot be read back.">
        <Input name="key" type="password" autoComplete="off" required={required} />
      </Field>
    )
  }
  if (kind === 'bedrock_bearer') {
    return (
      <Field label="Bearer token" hint="Sealed on save. It cannot be read back.">
        <Input name="token" type="password" autoComplete="off" required={required} />
      </Field>
    )
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Access key id">
        <Input name="accessKey" autoComplete="off" required={required} />
      </Field>
      <Field label="Secret access key">
        <Input name="secretKey" type="password" autoComplete="off" required={required} />
      </Field>
      <Field label="Session token (optional)" hint="Only for a temporary credential. Blank signs without one.">
        <Input name="sessionToken" type="password" autoComplete="off" />
      </Field>
    </div>
  )
}

/** The credential a form holds, or null when its inputs were left blank. */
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
    <Field label="Kind">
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

/**
 * Pick a type, name the account, give it a credential, tick its models.
 *
 * Two requests rather than one: the provider is created, then its credential
 * is sealed onto it, through the same route the card uses to replace one. A
 * credential that fails to seal leaves the provider in place with none, which
 * the card then says -- rather than a form that swallows the whole attempt.
 */
function NewProvider({
  vocabulary,
  existing,
  onDone,
}: {
  vocabulary: Vocabulary
  existing: ProviderRow[]
  /** Called once the provider exists, with a sentence if its credential did not seal. */
  onDone: (problem: string | null) => void
}) {
  const { run, busy, error } = useMutate()
  // No type until one is chosen: everything else on the form is the type's, so
  // nothing else is shown before it -- and a default would be a choice nobody
  // made.
  const [typeId, setTypeId] = useState<string | null>(null)
  const [preset, setPreset] = useState<CustomPreset>('litellm')
  const type = typeId ? typeOf(vocabulary, typeId) : undefined
  const [models, setModels] = useState<string[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  const kinds = kindsFor(type?.transport ?? 'http')
  const [kind, setKind] = useState<CredentialKind>(kinds[0]!)
  // The instance name defaults to the type's, which a second account of the
  // same type cannot take.
  const taken = existing.some((p) => p.providerKey === typeId)

  function pickType(id: string) {
    const next = typeOf(vocabulary, id)
    setTypeId(id)
    // Every catalog model by default, except where the customer deploys models
    // one at a time and the list is what they deployed.
    setModels(next && !next.custom_upstream_ids ? next.models : [])
    setNames({})
    setKind(kindsFor(next?.transport ?? 'http')[0]!)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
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
      })
      if (credential) {
        try {
          await config.setCredential(id, credential)
        } catch (err) {
          // The provider exists either way, so the form closes -- submitting it
          // again would try to create it twice.
          problem =
            `The provider was added, but its credential was not: ${(err as Error).message}. ` +
            'Set it on the provider card.'
        }
      }
    })
    if (ok) onDone(problem)
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>New provider</CardTitle>
        <CardDescription>
          The type fixes the endpoint, wire, billing and prices, and what each model can do. Its models are served as{' '}
          <span className="font-mono">name/model</span>, and a bare model name reaches the first provider, top to
          bottom, that enables it.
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
          <form className="flex flex-col gap-5" onSubmit={submit}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={taken ? 'Name' : 'Name (optional)'}
                hint={
                  taken
                    ? `\`${typeId}\` is taken; a second account of this type needs its own name.`
                    : `Defaults to ${typeId}. The prefix of every model id it serves.`
                }
              >
                <Input name="providerKey" placeholder={typeId} required={taken} />
              </Field>
              {type.transport === 'bedrock' && (
                <Field label="Region">
                  <Input name="region" placeholder="us-east-1" required />
                </Field>
              )}
              {type.endpoint_example && (
                <Field label="Resource address" hint="The resource's address alone, with no path.">
                  <Input name="endpoint" placeholder={type.endpoint_example} required />
                </Field>
              )}
            </div>

            <Field
              label="Models"
              hint={
                type.custom_upstream_ids
                  ? 'The ones deployed on this resource.'
                  : 'The ones this account has access to.'
              }
            >
              <ModelPicker type={type} selected={models} onChange={setModels} />
            </Field>
            {type.custom_upstream_ids && <DeploymentNames models={models} names={names} onChange={setNames} />}

            <div className="flex flex-col gap-3 rounded-control border border-border px-3 py-3">
              <div className="text-sm font-medium">
                Credential{' '}
                <span className="font-normal text-muted-fg">
                  {type.allow_client_credential
                    ? "— optional: without one, callers' own subscription credentials are forwarded"
                    : '— can be set later; until then its models answer 403'}
                </span>
              </div>
              <KindPicker kinds={kinds} kind={kind} onChange={setKind} />
              <CredentialInputs kind={kind} required={false} />
            </div>

            {error && <Alert>{error.message}</Alert>}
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

/** What a group of types is called, by its billing. */
const BILLING_GROUP: Record<string, string> = {
  subscription: 'Subscriptions — a plan’s allowance',
  metered: 'Metered — billed per token',
}

/** The facts that tell two types apart, beyond the name. */
function typeFacts(type: ProviderType): string {
  return [
    type.custom_upstream_ids
      ? 'the models you deploy'
      : type.models.length === 1
        ? '1 model'
        : `${type.models.length} models`,
    type.transport === 'bedrock' ? 'in an AWS region' : null,
    type.endpoint_example ? 'at your own resource' : null,
    type.allow_client_credential ? "or callers' own login" : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Step one: every type in the catalog, by billing, and nothing chosen. */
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
  // In the catalog's order, grouped by billing in the order billings first appear.
  const billings = [...new Set(types.map((t) => t.billing))]
  return (
    <div className="flex flex-col gap-4">
      <div className="text-sm font-medium">Choose a provider type</div>
      {billings.map((billing) => (
        <section key={billing} className="flex flex-col gap-2" aria-label={billing}>
          <div className="text-[12px] font-semibold text-muted-fg">{BILLING_GROUP[billing] ?? billing}</div>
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
                      <span className="font-mono text-[13px] font-medium">{t.id}</span>
                      {added > 0 && <Badge className="ml-auto">{added === 1 ? 'added' : `${added} added`}</Badge>}
                    </span>
                    <span className="text-[12px] text-muted-fg">{typeFacts(t)}</span>
                  </button>
                )
              })}
          </div>
        </section>
      ))}
      <section className="flex flex-col gap-2" aria-label="custom">
        <div className="text-[12px] font-semibold text-muted-fg">Your own gateway</div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {(Object.keys(PRESETS) as CustomPreset[]).map((preset) => {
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
    </div>
  )
}

/** Step one, done: the type chosen, and the way back to the list. */
function ChosenType({
  type,
  preset,
  onChange,
}: {
  type: ProviderType
  /** Set for a custom provider, which is told apart by its preset. */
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
          <span className="font-mono text-[13px] font-medium">{type.id}</span>
          <Badge>{type.billing}</Badge>
          <span className="text-[12px] text-muted-fg">{typeFacts(type)}</span>
        </>
      )}
      <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={onChange}>
        Change
      </Button>
    </div>
  )
}

/** How a sealed credential's kind reads on screen. */
const KIND_LABEL: Record<CredentialKind, string> = {
  api_key: 'API key',
  bedrock_bearer: 'Bearer token',
  aws: 'AWS keys',
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/**
 * The one line under a provider's name: its type (only when the name is not
 * already the type -- a second account of a type), billing, region and how
 * many models it serves.
 */
function providerMeta(provider: ProviderRow, type: ProviderType | undefined): string {
  const count = provider.models.length === 1 ? '1 model' : `${provider.models.length} models`
  if (provider.providerType === CUSTOM_TYPE.id) {
    return [
      provider.preset ? PRESETS[provider.preset].label : null,
      provider.baseUrl?.replace(/^https?:\/\//, ''),
      count,
    ]
      .filter(Boolean)
      .join(' · ')
  }
  return [
    provider.providerKey !== provider.providerType ? provider.providerType : null,
    type ? type.billing.charAt(0).toUpperCase() + type.billing.slice(1) : null,
    provider.region,
    provider.endpoint?.replace(/^https:\/\//, ''),
    count,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Can it serve traffic, and on whose credential: one pill instead of a badge per fact. */
function ProviderStatus({ provider, type }: { provider: ProviderRow; type: ProviderType | undefined }) {
  const ready = isReady(provider, type)
  const text = provider.credentialSet
    ? `${provider.credentialKind ? KIND_LABEL[provider.credentialKind] : 'Credential'} set` +
      (provider.credentialSetAt ? ` · ${shortDate(provider.credentialSetAt)}` : '')
    : type?.allow_client_credential
      ? "Uses caller's login"
      : type?.id === CUSTOM_TYPE.id
        ? 'No key'
        : 'Needs a credential'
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
  type,
  usage,
  canEdit,
  busy,
  onDelete,
}: {
  provider: ProviderRow
  type: ProviderType | undefined
  usage: RoutingUsage
  canEdit: boolean
  busy: boolean
  onDelete: () => void
}) {
  // `credential` is Edit opened from "Add credential": the same form, brought
  // to the credential block.
  const [editing, setEditing] = useState<null | 'all' | 'credential'>(null)
  const ready = isReady(provider, type)

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-[16px] leading-snug">{provider.providerKey}</h2>
          <p className="text-[13px] text-muted-fg">{providerMeta(provider, type)}</p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <ProviderStatus provider={provider} type={type} />
          {canEdit && !editing && (
            <>
              <Button
                variant="outline"
                size="sm"
                className="ml-1.5"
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
          The gateway does not know the type <span className="font-mono">{provider.providerType}</span>, so this
          provider cannot be edited here or published until it is removed.
        </p>
      )}

      {editing && type?.id === CUSTOM_TYPE.id ? (
        <div className="px-5 pb-5">
          <CustomProviderForm
            preset={provider.preset ?? 'other'}
            provider={provider}
            existing={[]}
            onDone={() => setEditing(null)}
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
          <ModelFamilies provider={provider} type={type} usage={usage} />
          {type && !ready && (
            <div className="mx-5 mb-4 flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-control border border-warn/30 bg-tint-warn/50 px-3 py-2.5 text-[13px]">
              <span className="font-semibold text-warn">No credential.</span>
              <span className="text-muted-fg">Requests routed here fail with 403 until one is set.</span>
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

/**
 * The enabled models by family -- "Opus  5.5 · 5 · 4.8" -- with the ones
 * routing sends traffic to picked out in emerald and tagged with the lists
 * naming them (or "classifier"). Everything enabled is listed; routing only decides the
 * emphasis. The full id is each version's tooltip.
 *
 * In catalog order -- newest first -- rather than the order they were enabled
 * in, which after an import or a few edits is no order a reader can use. A
 * model the catalog does not list goes last.
 */
function ModelFamilies({
  provider,
  type,
  usage,
}: {
  provider: ProviderRow
  type: ProviderType | undefined
  usage: RoutingUsage
}) {
  if (provider.models.length === 0) {
    return (
      <p className="px-5 pb-4 text-sm text-muted-fg">No models enabled. A provider serving none is never chosen.</p>
    )
  }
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
                  {tags?.map((tag) => (
                    <span
                      key={tag}
                      title={
                        tag === 'classifier'
                          ? 'The routing classifier'
                          : tag === 'default'
                            ? "In routing's default list"
                            : `In routing's ${tag}`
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

/**
 * Everything about one provider in one form: name, region, models, and the
 * credential. Not the type -- the models, the credential kind and the region
 * all depend on it, so a different type is a different provider.
 *
 * The credential is still sealed and never read back: the block shows that one
 * is set, what kind and when, and offers Replace. Save sends the provider and
 * then, if new credential fields were filled, the credential -- two requests,
 * so a refused credential says the provider itself was saved.
 */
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
  const [models, setModels] = useState(provider.models.map((m) => m.modelId))
  const [names, setNames] = useState<Record<string, string>>(
    Object.fromEntries(provider.models.flatMap((m) => (m.upstreamId ? [[m.modelId, m.upstreamId]] : []))),
  )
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
      })
      if (!credential) return
      try {
        await config.setCredential(provider.id, credential)
      } catch (err) {
        throw new Error(`The provider was saved, but the credential was not: ${(err as Error).message}`, {
          cause: err,
        })
      }
    })
    if (saved) onDone()
  }

  const credentialLine = provider.credentialSet
    ? `${provider.credentialKind ? KIND_LABEL[provider.credentialKind] : 'Credential'}` +
      (provider.credentialSetAt ? ` · set ${shortDate(provider.credentialSetAt)}` : '') +
      ` · sealed under key v${provider.credentialKeyVersion}`
    : type.allow_client_credential
      ? "Optional. Without one, callers' own subscription credentials are forwarded."
      : 'Required before this provider can serve traffic. Sealed when saved and never shown again.'

  return (
    <form onSubmit={submit} className="border-t border-border">
      <div className="flex flex-col gap-5 px-5 py-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" hint="Renaming changes every model id it serves, and the routing lists naming them.">
            <Input name="providerKey" defaultValue={provider.providerKey} required />
          </Field>
          {type.transport === 'bedrock' && (
            <Field label="Region">
              <Input name="region" defaultValue={provider.region ?? ''} required />
            </Field>
          )}
          {type.endpoint_example && (
            <Field label="Resource address" hint="The resource's address alone, with no path.">
              <Input
                name="endpoint"
                defaultValue={provider.endpoint ?? ''}
                placeholder={type.endpoint_example}
                required
              />
            </Field>
          )}
        </div>

        <Field label={`Models · ${models.length} of ${type.models.length}`}>
          <ModelPicker type={type} selected={models} onChange={setModels} disabled={busy} />
        </Field>
        {type.custom_upstream_ids && (
          <DeploymentNames models={models} names={names} onChange={setNames} disabled={busy} />
        )}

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

        {error && <Alert>{error.message}</Alert>}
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
  { value: 'none', label: 'Never' },
  { value: 'same_billing', label: 'Same billing' },
  { value: 'any', label: 'Any provider' },
]

/**
 * Bare model names, and whether one may fall over to a second provider.
 *
 * A client asking for `claude-opus-5` rather than `anthropic/claude-opus-5`
 * reaches the first provider, top to bottom, with it enabled. The policy says
 * what happens when that one answers 429, 529 or 503, or cannot be reached. The
 * resulting table is under it, computed by the gateway.
 */
/**
 * The bare-name table the gateway's compiler would generate from the draft:
 * which provider each bare model name reaches, and what it falls to.
 *
 * Only the gateway can compute it -- it comes from the enabled models, the
 * providers' order and the catalog -- so this asks for a dry run whenever the
 * draft changes and keeps the table from the last one accepted. A refusal
 * keeps the previous table rather than blanking it, as the Routing page's rank
 * prices do: the draft is often invalid for a moment while it is being edited.
 */
function useAliasTable(draft: Draft): AliasReport[] | null {
  const [aliases, setAliases] = useState<AliasReport[] | null>(null)
  const key = JSON.stringify(draft.compiled)
  useEffect(() => {
    let live = true
    config
      .validate()
      .then((report) => {
        if (live && report.ok) setAliases(report.aliases)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [key])
  return aliases
}

function BareNames({ draft, canEdit }: { draft: Draft; canEdit: boolean }) {
  const { run, busy } = useMutate()
  const aliases = draft.rows.aliases
  const table = useAliasTable(draft)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Bare model names</CardTitle>
        <CardDescription>
          A bare name such as <span className="font-mono">claude-opus-5</span> reaches the first provider above that
          enables it. When that one is rate limited, overloaded or unreachable, it may fall over to another that enables
          the same model. Same billing never moves a subscription's traffic onto metered credit.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        <Seg
          tone="primary"
          options={FALLBACKS}
          value={draft.rows.bareAliasFallback}
          onChange={(value) => {
            if (canEdit && !busy) void run(() => config.setBareAliasFallback(value))
          }}
        />
        {table && table.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <div className="text-xs text-muted-fg">
              Who answers each bare name. The first option serves; the next only on a 429, 529, 503 or an unreachable
              upstream.
            </div>
            {table.map((alias) => (
              <div key={alias.id} className="flex flex-wrap items-center gap-2">
                <span className="min-w-44 font-mono text-sm">{alias.id}</span>
                <span className="text-muted-fg">→</span>
                {alias.options.map((option, i) => (
                  <span key={option} className="flex items-center gap-1">
                    <span className="font-mono text-xs">{option}</span>
                    {i > 0 && alias.fallback && <Badge tone="primary">fallback: {alias.fallback}</Badge>}
                    {i === 0 && alias.source === 'hand_written' && <Badge tone="warn">hand-written</Badge>}
                  </span>
                ))}
              </div>
            ))}
          </div>
        )}
        {aliases.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-xs text-muted-fg">
              Written by hand in an imported document, and taken as written. These forms do not edit them.
            </div>
            {aliases.map((alias) => (
              <div key={alias.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-mono">{alias.aliasId}</span>
                <span className="text-muted-fg">→</span>
                <span className="font-mono text-xs">{alias.options.map((o) => o.model).join(', ')}</span>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  )
}
