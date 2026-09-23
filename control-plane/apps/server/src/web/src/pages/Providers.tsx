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
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import {
  config,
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
import { cn } from '@/lib/utils'

export function Providers() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'
  if (!draft) return <div className="text-sm text-muted-fg">Loading…</div>

  return (
    <div className="flex flex-col gap-6">
      {gatewayError && (
        <Alert>
          {gatewayError} — configuration can be read but not changed until it is back.
        </Alert>
      )}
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
              <p className="mt-1 text-[13px] text-muted-fg">
                {providerSummary(draft.rows.providers, vocabulary)}
              </p>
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
              No providers yet. A gateway with none refuses every request, so this is the first thing
              to configure.
            </CardBody>
          </Card>
        )}

        {draft.rows.providers.map((provider) => (
          <ProviderCard
            key={provider.id}
            provider={provider}
            type={vocabulary ? typeOf(vocabulary, provider.providerType) : undefined}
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

function typeOf(vocabulary: Vocabulary, id: string): ProviderType | undefined {
  return vocabulary.provider_type.find((t) => t.id === id)
}

/** Whether a provider can serve traffic: the same test its card's badge uses. */
function isReady(provider: ProviderRow, type: ProviderType | undefined): boolean {
  return provider.credentialSet || !!type?.allow_client_credential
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

/** What a provider with no credential does, in the words a person needs. */
function withoutCredential(type: ProviderType | undefined): string {
  if (type?.allow_client_credential) {
    return "none — callers' own subscription credentials are forwarded, which is the usual setup"
  }
  return 'none — published switched off: its models answer 403 until one is set'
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
        <button type="button" className="text-muted-fg hover:text-primary" disabled={disabled} onClick={() => onChange([...type.models])}>
          All
        </button>
        <button type="button" className="text-muted-fg hover:text-primary" disabled={disabled} onClick={() => onChange([])}>
          None
        </button>
      </div>
    </div>
  )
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
  const [typeId, setTypeId] = useState(vocabulary.provider_type[0]?.id ?? '')
  const type = typeOf(vocabulary, typeId)
  const [models, setModels] = useState<string[]>(type?.models ?? [])
  const kinds = kindsFor(type?.transport ?? 'http')
  const [kind, setKind] = useState<CredentialKind>(kinds[0]!)
  // The instance name defaults to the type's, which a second account of the
  // same type cannot take.
  const taken = existing.some((p) => p.providerKey === typeId)

  function pickType(id: string) {
    const next = typeOf(vocabulary, id)
    setTypeId(id)
    setModels(next?.models ?? [])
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
        providerType: typeId,
        providerKey: str('providerKey'),
        region: str('region'),
        models,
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

  if (!type) return null
  return (
    <Card>
      <CardHeader>
        <CardTitle>New provider</CardTitle>
        <CardDescription>
          The type fixes the endpoint, wire, billing and prices, and what each model can do. Its
          models are served as <span className="font-mono">name/model</span>, and a bare model name
          reaches the first provider, top to bottom, that enables it.
        </CardDescription>
      </CardHeader>
      <CardBody>
        <form className="flex flex-col gap-5" onSubmit={submit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Type">
              <Select value={typeId} onChange={(e) => pickType(e.target.value)}>
                {vocabulary.provider_type.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id} · {t.billing}
                  </option>
                ))}
              </Select>
            </Field>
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
          </div>

          <Field label="Models" hint="The ones this account has access to.">
            <ModelPicker type={type} selected={models} onChange={setModels} />
          </Field>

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
      </CardBody>
    </Card>
  )
}

function ProviderCard({
  provider,
  type,
  canEdit,
  busy,
  onDelete,
}: {
  provider: ProviderRow
  type: ProviderType | undefined
  canEdit: boolean
  busy: boolean
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>{provider.providerKey}</CardTitle>
          <Badge>{provider.providerType}</Badge>
          {type && <Badge tone={type.billing === 'subscription' ? 'primary' : undefined}>{type.billing}</Badge>}
          {provider.region && <Badge>{provider.region}</Badge>}
          <Badge tone={isReady(provider, type) ? 'primary' : 'warn'}>
            {provider.credentialSet
              ? `credential set · ${provider.credentialKind}`
              : type?.allow_client_credential
                ? 'forwards client credential'
                : 'no credential'}
          </Badge>
          {canEdit && (
            <div className="ml-auto flex gap-1">
              <Button variant="ghost" size="sm" disabled={busy || !type} onClick={() => setEditing((v) => !v)}>
                {editing ? 'Cancel' : 'Edit'}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={onDelete}>
                Remove
              </Button>
            </div>
          )}
        </div>
        {!type && (
          <CardDescription>
            The gateway does not know the type <span className="font-mono">{provider.providerType}</span>, so
            this provider cannot be edited here or published until it is removed.
          </CardDescription>
        )}
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <CredentialPanel provider={provider} type={type} canEdit={canEdit} />
        {editing && type ? (
          <EditProvider provider={provider} type={type} onDone={() => setEditing(false)} />
        ) : provider.models.length === 0 ? (
          <p className="text-sm text-muted-fg">No models enabled. A provider serving none is never chosen.</p>
        ) : (
          <ModelList provider={provider} />
        )}
      </CardBody>
    </Card>
  )
}

/**
 * The enabled models, two lines of them until asked for all. How many fit on
 * two lines depends on the width, so whether anything is hidden is measured
 * rather than counted -- and the toggle only appears when something is.
 *
 * The clamp is exact because each chip is a fixed `h-6` and the gap is `gap-2`:
 * two rows and one gap is `3.5rem`.
 */
function ModelList({ provider }: { provider: ProviderRow }) {
  const list = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)

  // Measured only while clamped: expanded, nothing overflows by definition,
  // and the toggle has to stay to collapse it again.
  useLayoutEffect(() => {
    const el = list.current
    if (!el || expanded) return
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded])

  return (
    <div className="flex flex-col gap-2">
      <div ref={list} className={cn('flex flex-wrap gap-2 overflow-hidden', !expanded && 'max-h-[3.5rem]')}>
        {provider.models.map((model) => (
          <span
            key={model.id}
            className="inline-flex h-6 items-center rounded-full border border-border bg-muted px-2.5 font-mono text-[12px]"
          >
            {provider.providerKey}/{model.modelId}
          </span>
        ))}
      </div>
      {(overflows || expanded) && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-fit text-[13px] font-medium text-muted-fg transition-colors hover:text-fg"
        >
          {expanded ? 'Show less' : `Show all ${provider.models.length}`}
        </button>
      )}
    </div>
  )
}

/**
 * Rename, re-region, re-pick models. Not the type: the models, the credential
 * kind and the region all depend on it, so a different type is a different
 * provider -- remove this one and add that.
 */
function EditProvider({ provider, type, onDone }: { provider: ProviderRow; type: ProviderType; onDone: () => void }) {
  const { run, busy, error } = useMutate()
  const [models, setModels] = useState(provider.models.map((m) => m.modelId))

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const ok = await run(() =>
      config.updateProvider(provider.id, {
        providerType: provider.providerType,
        providerKey: String(form.get('providerKey') ?? '').trim() || null,
        region: String(form.get('region') ?? '').trim() || null,
        models,
      }),
    )
    if (ok) onDone()
  }

  return (
    <form className="flex flex-col gap-4 rounded-control border border-border px-3 py-3" onSubmit={submit}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" hint="Renaming changes every model id it serves, and tiers naming them.">
          <Input name="providerKey" defaultValue={provider.providerKey} required />
        </Field>
        {type.transport === 'bedrock' && (
          <Field label="Region">
            <Input name="region" defaultValue={provider.region ?? ''} required />
          </Field>
        )}
      </div>
      <Field label="Models">
        <ModelPicker type={type} selected={models} onChange={setModels} disabled={busy} />
      </Field>
      {error && <Alert>{error.message}</Alert>}
      <div>
        <Button type="submit" size="sm" disabled={busy}>
          Save
        </Button>
      </div>
    </form>
  )
}

/**
 * The credential, which can be set and replaced and never read.
 *
 * The screen has to say that out loud, because every other field here shows
 * what it holds and this one cannot: the material is sealed under the
 * organization's id with a key this browser does not have, and no API path
 * returns it. What it can show is that something is set, what kind, and when —
 * so "replace it" is always the answer and "check what it is" never is.
 *
 * Which inputs appear follows the type's transport rather than a choice: an
 * HTTP provider takes an API key and a Bedrock one takes a bearer token or an
 * AWS triple.
 */
function CredentialPanel({
  provider,
  type,
  canEdit,
}: {
  provider: ProviderRow
  type: ProviderType | undefined
  canEdit: boolean
}) {
  const { run, busy } = useMutate()
  const [editing, setEditing] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const kinds = kindsFor(type?.transport ?? 'http')
  const [kind, setKind] = useState<CredentialKind>(kinds[0]!)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const body = credentialFrom(kind, new FormData(event.currentTarget))
    if (!body) return
    setProblem(null)
    const ok = await run(async () => {
      try {
        return await config.setCredential(provider.id, body)
      } catch (err) {
        setProblem((err as Error).message)
        throw err
      }
    })
    if (ok) setEditing(false)
  }

  return (
    <div className="rounded-control border border-border px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Credential</span>
        <span className="text-xs text-muted-fg">
          {provider.credentialSet
            ? `${provider.credentialKind} · sealed under key v${provider.credentialKeyVersion}` +
              (provider.credentialSetAt ? ` · set ${new Date(provider.credentialSetAt).toLocaleDateString()}` : '')
            : withoutCredential(type)}
        </span>
        {canEdit && type && (
          <div className="ml-auto flex gap-1">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setEditing((v) => !v)
                setProblem(null)
              }}
            >
              {editing ? 'Cancel' : provider.credentialSet ? 'Replace' : 'Set'}
            </Button>
            {provider.credentialSet && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void run(() => config.clearCredential(provider.id))}
              >
                Clear
              </Button>
            )}
          </div>
        )}
      </div>

      {editing && (
        <form className="mt-3 flex flex-col gap-3" onSubmit={submit}>
          <KindPicker kinds={kinds} kind={kind} onChange={setKind} />
          <CredentialInputs kind={kind} required />
          {problem && <p className="text-xs text-danger">{problem}</p>}
          <div>
            <Button type="submit" size="sm" disabled={busy}>
              Seal and save
            </Button>
          </div>
        </form>
      )}
    </div>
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
 * resulting table is on the Publish screen, computed by the gateway.
 */
function BareNames({ draft, canEdit }: { draft: Draft; canEdit: boolean }) {
  const { run, busy } = useMutate()
  const aliases = draft.rows.aliases
  return (
    <Card>
      <CardHeader>
        <CardTitle>Bare model names</CardTitle>
        <CardDescription>
          A bare name such as <span className="font-mono">claude-opus-5</span> reaches the first provider
          above that enables it. When that one is rate limited, overloaded or unreachable, it may fall
          over to another that enables the same model. Same billing never moves a subscription's
          traffic onto metered credit.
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
        {aliases.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-xs text-muted-fg">
              Written by hand, and taken as written. Change them by pasting an{' '}
              <code className="font-mono">aliases:</code> section.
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
