/**
 * Providers and the models they serve.
 *
 * The model form is the reason this screen exists in the shape it does: every
 * capability is a three-way choice with "Not stated" as a labelled option, and
 * the help beside each says what absence means. See `capability.tsx`.
 */
import { useState, type FormEvent } from 'react'
import { config, type CredentialBody, type CredentialKind, type ModelRow, type ProviderRow } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { CapabilityField } from '@/components/ui/capability'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'
import { ImportYaml } from '@/components/ImportYaml'

const EMPTY_MODEL = {
  modelId: '',
  upstreamId: null as string | null,
  context1m: false,
  supportsEffort: null as boolean | null,
  supportsAdaptiveThinking: null as boolean | null,
  supportsNativeStructuredOutput: null as boolean | null,
  supportsMidConversationSystem: null as boolean | null,
  reasoningEffortLevels: null as string[] | null,
  maxInputTokens: null as number | null,
}

export function Providers() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const [adding, setAdding] = useState(false)
  const [editingModel, setEditingModel] = useState<{ providerId: string; model: typeof EMPTY_MODEL & { id?: string } } | null>(null)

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

      {canEdit && vocabulary && <ImportYaml />}

      {canEdit && vocabulary && (
        <div>
          <Button onClick={() => setAdding((v) => !v)} variant={adding ? 'outline' : 'primary'}>
            {adding ? 'Cancel' : 'Add a provider'}
          </Button>
        </div>
      )}

      {adding && vocabulary && (
        <ProviderForm
          vocabulary={vocabulary}
          busy={busy}
          onSubmit={async (body) => {
            if (await run(() => config.createProvider(body))) setAdding(false)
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
        <Card key={provider.id}>
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>{provider.providerKey}</CardTitle>
              <Badge>{provider.wire}</Badge>
              <Badge>{provider.transport}</Badge>
              {provider.optional && <Badge tone="warn">optional</Badge>}
              {provider.allowClientCredential && <Badge tone="primary">forwards client credential</Badge>}
              <Badge tone={provider.credentialSet ? 'primary' : 'warn'}>
                {provider.credentialSet ? `credential set · ${provider.credentialKind}` : 'no credential'}
              </Badge>
              {canEdit && (
                <Button
                  className="ml-auto"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void run(() => config.deleteProvider(provider.id))}
                >
                  Remove
                </Button>
              )}
            </div>
            <CardDescription>
              {provider.baseUrl ?? `bedrock · ${provider.region ?? 'no region'}`}
            </CardDescription>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            <CredentialPanel provider={provider} canEdit={canEdit} />
            {provider.models.length === 0 && (
              <p className="text-sm text-muted-fg">
                No models. A provider that serves none is never chosen for anything.
              </p>
            )}
            {provider.models.map((model) => (
              <ModelSummary
                key={model.id}
                model={model}
                canEdit={canEdit}
                busy={busy}
                onEdit={() =>
                  setEditingModel({ providerId: provider.id, model: { ...EMPTY_MODEL, ...model } })
                }
                onDelete={() => void run(() => config.deleteModel(model.id))}
              />
            ))}
            {canEdit && vocabulary && (
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setEditingModel({ providerId: provider.id, model: { ...EMPTY_MODEL } })
                  }
                >
                  Add a model
                </Button>
              </div>
            )}
          </CardBody>
        </Card>
      ))}

      {editingModel && vocabulary && (
        <ModelForm
          vocabulary={vocabulary}
          busy={busy}
          initial={editingModel.model}
          onCancel={() => setEditingModel(null)}
          onSubmit={async (body) => {
            const ok = editingModel.model.id
              ? await run(() => config.updateModel(editingModel.model.id!, body))
              : await run(() => config.createModel(editingModel.providerId, body))
            if (ok) setEditingModel(null)
          }}
        />
      )}
    </div>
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
 * Which inputs appear follows the provider's transport rather than a choice,
 * because the two are not independent: an HTTP provider takes an API key and a
 * Bedrock one takes a bearer token or an AWS triple. Offering all three and
 * refusing two of them would be a form that teaches nothing.
 */
function CredentialPanel({ provider, canEdit }: { provider: ProviderRow; canEdit: boolean }) {
  const { run, busy } = useMutate()
  const [editing, setEditing] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)

  const kinds: CredentialKind[] =
    provider.transport === 'bedrock' ? ['bedrock_bearer', 'aws'] : ['api_key']
  const [kind, setKind] = useState<CredentialKind>(kinds[0]!)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const f = new FormData(event.currentTarget)
    const str = (k: string) => String(f.get(k) ?? '')
    const body: CredentialBody =
      kind === 'api_key'
        ? { kind, key: str('key') }
        : kind === 'bedrock_bearer'
          ? { kind, token: str('token') }
          : {
              kind,
              accessKey: str('accessKey'),
              secretKey: str('secretKey'),
              sessionToken: str('sessionToken') || null,
            }
    setProblem(null)
    setWarning(null)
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
    <div className="rounded-md border border-border px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Credential</span>
        {provider.credentialSet ? (
          <span className="text-xs text-muted-fg">
            {provider.credentialKind} · sealed under key v{provider.credentialKeyVersion}
            {provider.credentialSetAt
              ? ` · set ${new Date(provider.credentialSetAt).toLocaleDateString()}`
              : ''}
          </span>
        ) : (
          <span className="text-xs text-muted-fg">
            {provider.optional
              ? 'none — this account reads as switched off, and its models are unavailable'
              : provider.transport === 'bedrock'
                ? 'none — Bedrock cannot be called unauthenticated, so this provider is unavailable'
                : 'none — this upstream will be called without authentication'}
          </span>
        )}
        {canEdit && (
          <div className="ml-auto flex gap-1">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setEditing((v) => !v)
                setProblem(null)
                setWarning(null)
              }}
            >
              {editing ? 'Cancel' : provider.credentialSet ? 'Replace' : 'Set'}
            </Button>
            {provider.credentialSet && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const res = await config.clearCredential(provider.id)
                    setWarning(res.warning)
                    return res
                  })
                }
              >
                Clear
              </Button>
            )}
          </div>
        )}
      </div>

      {warning && (
        <p className="mt-2 text-xs text-danger">{warning}</p>
      )}

      {editing && (
        <form className="mt-3 flex flex-col gap-3" onSubmit={submit}>
          {kinds.length > 1 && (
            <Field label="Kind">
              <Select value={kind} onChange={(e) => setKind(e.target.value as CredentialKind)}>
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {k === 'aws' ? 'AWS access key' : 'Bedrock bearer token'}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {kind === 'api_key' && (
            <Field label="API key" hint="Sealed on save. It cannot be read back.">
              <Input name="key" type="password" autoComplete="off" required />
            </Field>
          )}
          {kind === 'bedrock_bearer' && (
            <Field label="Bearer token" hint="Sealed on save. It cannot be read back.">
              <Input name="token" type="password" autoComplete="off" required />
            </Field>
          )}
          {kind === 'aws' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Access key id">
                <Input name="accessKey" autoComplete="off" required />
              </Field>
              <Field label="Secret access key">
                <Input name="secretKey" type="password" autoComplete="off" required />
              </Field>
              <Field
                label="Session token (optional)"
                hint="Only for a temporary credential. Blank signs without one."
              >
                <Input name="sessionToken" type="password" autoComplete="off" />
              </Field>
            </div>
          )}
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

function ModelSummary({
  model,
  canEdit,
  busy,
  onEdit,
  onDelete,
}: {
  model: ModelRow
  canEdit: boolean
  busy: boolean
  onEdit: () => void
  onDelete: () => void
}) {
  const stated = [
    model.supportsEffort !== null && `effort ${model.supportsEffort ? 'yes' : 'no'}`,
    model.supportsAdaptiveThinking !== null && `adaptive ${model.supportsAdaptiveThinking ? 'yes' : 'no'}`,
    model.supportsNativeStructuredOutput !== null &&
      `structured ${model.supportsNativeStructuredOutput ? 'yes' : 'no'}`,
    model.supportsMidConversationSystem !== null &&
      `mid-system ${model.supportsMidConversationSystem ? 'yes' : 'no'}`,
    model.maxInputTokens !== null && `${(model.maxInputTokens / 1000).toFixed(0)}K window`,
  ].filter(Boolean) as string[]

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2">
      <span className="font-mono text-sm">{model.modelId}</span>
      {model.upstreamId && (
        <span className="truncate font-mono text-xs text-muted-fg">→ {model.upstreamId}</span>
      )}
      {model.context1m && <Badge tone="primary">1M</Badge>}
      {stated.length === 0 ? (
        <Badge>no restrictions stated</Badge>
      ) : (
        stated.map((s) => <Badge key={s}>{s}</Badge>)
      )}
      {canEdit && (
        <div className="ml-auto flex gap-1">
          <Button variant="ghost" size="sm" onClick={onEdit} disabled={busy}>
            Edit
          </Button>
          <Button variant="ghost" size="sm" onClick={onDelete} disabled={busy}>
            Remove
          </Button>
        </div>
      )}
    </div>
  )
}

function ProviderForm({
  vocabulary,
  busy,
  onSubmit,
}: {
  vocabulary: { wire: string[]; transport: string[]; billing: string[] }
  busy: boolean
  onSubmit: (body: Record<string, unknown>) => void
}) {
  const [transport, setTransport] = useState('http')
  return (
    <Card>
      <CardHeader>
        <CardTitle>New provider</CardTitle>
        <CardDescription>
          The credential is set after the provider exists, on its own card. A provider with none is
          reached <span className="font-medium">unauthenticated</span>, which is correct for a local
          model server and wrong for anything else — mark it{' '}
          <span className="font-medium">optional</span> to say the account is switched off instead.
        </CardDescription>
      </CardHeader>
      <CardBody>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault()
            const f = new FormData(event.currentTarget)
            const str = (k: string) => (String(f.get(k) ?? '').trim() || null)
            onSubmit({
              providerKey: str('providerKey'),
              wire: str('wire'),
              transport: str('transport'),
              baseUrl: str('baseUrl'),
              region: str('region'),
              allowClientCredential: f.get('allowClientCredential') === 'on',
              optional: f.get('optional') === 'on',
              stripPathPrefix: str('stripPathPrefix'),
              billing: str('billing'),
              priceList: str('priceList'),
            })
          }}
        >
          <Field label="Id" hint="How tiers and errors name this provider.">
            <Input name="providerKey" required placeholder="anthropic" />
          </Field>
          <Field label="Wire" hint="The message format its endpoint speaks.">
            <Select name="wire" defaultValue={vocabulary.wire[0]}>
              {vocabulary.wire.map((w) => (
                <option key={w}>{w}</option>
              ))}
            </Select>
          </Field>
          <Field label="Transport">
            <Select name="transport" value={transport} onChange={(e) => setTransport(e.target.value)}>
              {vocabulary.transport.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </Select>
          </Field>
          <Field
            label={transport === 'bedrock' ? 'Base URL (optional)' : 'Base URL'}
            hint={transport === 'bedrock' ? 'Derived from the region when blank.' : undefined}
          >
            <Input name="baseUrl" placeholder="https://api.anthropic.com" />
          </Field>
          {transport === 'bedrock' && (
            <Field label="Region">
              <Input name="region" placeholder="us-east-1" />
            </Field>
          )}
          <Field label="Billing">
            <Select name="billing" defaultValue="metered">
              {vocabulary.billing.map((b) => (
                <option key={b}>{b}</option>
              ))}
            </Select>
          </Field>
          <Field label="Strip path prefix" hint="For an upstream that does not use /v1.">
            <Input name="stripPathPrefix" placeholder="/v1" />
          </Field>
          <Field label="Price list" hint="Overrides the wire's default.">
            <Input name="priceList" placeholder="anthropic" />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="allowClientCredential" />
            Forward the caller's own credential when they send one
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="optional" />
            Optional — serve the rest of the config without this one's credential
          </label>
          <div className="sm:col-span-2">
            <Button type="submit" disabled={busy}>
              Add provider
            </Button>
          </div>
        </form>
      </CardBody>
    </Card>
  )
}

function ModelForm({
  vocabulary,
  busy,
  initial,
  onCancel,
  onSubmit,
}: {
  vocabulary: { reasoning_effort: string[] }
  busy: boolean
  initial: typeof EMPTY_MODEL & { id?: string }
  onCancel: () => void
  onSubmit: (body: Record<string, unknown>) => void
}) {
  const [model, setModel] = useState(initial)
  const set = <K extends keyof typeof model>(key: K, value: (typeof model)[K]) =>
    setModel((m) => ({ ...m, [key]: value }))

  return (
    <Card>
      <CardHeader>
        <CardTitle>{initial.id ? `Edit ${initial.modelId}` : 'New model'}</CardTitle>
        <CardDescription>
          A capability left as <span className="font-medium">Not stated</span> means no known
          restriction — the model is offered every request. That is the default and it is the right
          answer when you do not know; it is the wrong answer when you do.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Model id" hint="A name, or a trailing-* glob such as claude-*.">
            <Input value={model.modelId} onChange={(e) => set('modelId', e.target.value)} required />
          </Field>
          <Field label="Upstream id" hint="Sent instead, for a Bedrock inference profile.">
            <Input
              value={model.upstreamId ?? ''}
              onChange={(e) => set('upstreamId', e.target.value || null)}
            />
          </Field>
          <Field label="Max input tokens" hint="Blank is unbounded.">
            <Input
              type="number"
              value={model.maxInputTokens ?? ''}
              onChange={(e) => set('maxInputTokens', e.target.value ? Number(e.target.value) : null)}
            />
          </Field>
          <label className="flex items-end gap-2 pb-2 text-sm">
            <input
              type="checkbox"
              checked={model.context1m}
              onChange={(e) => set('context1m', e.target.checked)}
            />
            Native 1M context window
          </label>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <CapabilityField
            label="Effort (output_config.effort)"
            value={model.supportsEffort}
            onChange={(v) => set('supportsEffort', v)}
          />
          <CapabilityField
            label="Adaptive thinking"
            value={model.supportsAdaptiveThinking}
            onChange={(v) => set('supportsAdaptiveThinking', v)}
          />
          <CapabilityField
            label="Native structured output"
            value={model.supportsNativeStructuredOutput}
            onChange={(v) => set('supportsNativeStructuredOutput', v)}
          />
          <CapabilityField
            label="Mid-conversation system message"
            value={model.supportsMidConversationSystem}
            onChange={(v) => set('supportsMidConversationSystem', v)}
          />
        </div>

        <Field
          label="Reasoning effort levels"
          hint="Leave all clear for no known restriction. Selecting some says the rest are refused."
        >
          <div className="flex flex-wrap gap-2">
            {vocabulary.reasoning_effort.map((rung) => {
              const selected = model.reasoningEffortLevels?.includes(rung) ?? false
              return (
                <button
                  key={rung}
                  type="button"
                  onClick={() => {
                    const current = model.reasoningEffortLevels ?? []
                    const next = selected ? current.filter((r) => r !== rung) : [...current, rung]
                    set('reasoningEffortLevels', next.length > 0 ? next : null)
                  }}
                  className={`rounded-full border px-2.5 py-1 text-xs ${
                    selected ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-fg'
                  }`}
                >
                  {rung}
                </button>
              )
            })}
          </div>
        </Field>

        <div className="flex gap-2">
          <Button
            disabled={busy || !model.modelId}
            onClick={() => {
              const { id, ...body } = model
              onSubmit(body)
            }}
          >
            {initial.id ? 'Save' : 'Add model'}
          </Button>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </CardBody>
    </Card>
  )
}
