/**
 * Benchmarks → Replay sandboxes (`SandboxPanel`): where studied sessions are
 * replayed and which preparation/grading & judge models evaluate them.
 *
 * Aligns terminology with Onboarding (`ReviewRunStep.tsx`): "Local Docker",
 * "Preparation & grading model", and "Judge panel" instead of internal
 * "Mining model" / "mining asks" wording.
 */
import { useState, type ReactNode } from 'react'
import { ApiError, sandbox as sandboxApi, type SandboxProvider, type SandboxSetup, type SandboxShown } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { SearchSelect } from '@/components/ui/search-select'
import { Seg } from '@/components/ui/seg'
import { countHint, countOnPick } from '@/components/sandbox-count'

export const SANDBOX_PROVIDER_NAMES: Record<SandboxProvider, string> = {
  kubernetes: 'Kubernetes',
  docker: 'Local Docker',
  modal: 'Modal',
}

const ABOUT: Record<SandboxProvider, string> = {
  kubernetes: 'Isolated pods in this deployment’s cluster, run without network access during replay.',
  docker: 'Containers on this host’s Docker daemon, without network access during replay.',
  modal: 'Remote sandboxes in your Modal workspace using your API token.',
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const bareModel = (m: string) => m.slice(m.indexOf('/') + 1)

export function SandboxPanel({ shown, onChange }: { shown: SandboxShown; onChange: (next: SandboxShown) => void }) {
  const [editing, setEditing] = useState(false)
  const { offered, defaultBaseImage, defaultMaxSandboxes, setup, miningModels } = shown

  if (!setup) {
    return (
      <Card id="sandbox-setup-card">
        <CardHeader>
          <CardTitle>Replay sandboxes</CardTitle>
          <CardDescription>
            Sessions replay in isolated sandboxes built from each repository’s history. Choose where sandboxes run and a
            preparation & grading model before starting your first study.
          </CardDescription>
        </CardHeader>
        <CardBody>
          <SandboxForm
            offered={offered}
            defaultBaseImage={defaultBaseImage}
            defaultMaxSandboxes={defaultMaxSandboxes}
            miningModels={miningModels}
            setup={null}
            onSaved={onChange}
          />
        </CardBody>
      </Card>
    )
  }

  return (
    <div className="flex flex-col gap-3 rounded-panel border border-border bg-surface p-4 shadow-card">
      {editing ? (
        <>
          <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Replay sandboxes</div>
          <SandboxForm
            offered={offered}
            defaultBaseImage={defaultBaseImage}
            defaultMaxSandboxes={defaultMaxSandboxes}
            miningModels={miningModels}
            setup={setup}
            onSaved={(next) => {
              onChange(next)
              setEditing(false)
            }}
            onCancel={() => setEditing(false)}
          />
        </>
      ) : (
        <SandboxSummary
          offered={offered}
          defaultBaseImage={defaultBaseImage}
          setup={setup}
          onEdit={() => setEditing(true)}
          onRemoved={() => onChange({ ...shown, setup: null })}
        />
      )}
    </div>
  )
}

function SandboxSummary({
  offered,
  defaultBaseImage,
  setup,
  onEdit,
  onRemoved,
}: {
  offered: SandboxProvider[]
  defaultBaseImage: string
  setup: SandboxSetup
  onEdit: () => void
  onRemoved: () => void
}) {
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  async function remove() {
    setBusy(true)
    setError(null)
    try {
      await sandboxApi.remove()
      onRemoved()
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const details: ReactNode[] = [
    ...(setup.provider === 'modal' && setup.modalTokenId ? [`token ${setup.modalTokenId}`] : []),
    setup.baseImage ? (
      <span className="break-all font-mono text-[12px] text-fg" title="Custom base image">
        {setup.baseImage}
      </span>
    ) : (
      <span title={defaultBaseImage}>default image</span>
    ),
    ...(setup.provider === 'modal' && setup.modalRegistrySecret
      ? [
          <span title="Modal Secret used to pull custom base image">
            pulled with <span className="font-mono text-[12px] text-fg">{setup.modalRegistrySecret}</span>
          </span>,
        ]
      : []),
    `up to ${setup.maxSandboxes} in parallel`,
    setup.miningModel ? (
      <span title={`Preparation & grading model: ${setup.miningModel}`}>
        prep & grading: <span className="font-mono text-[12px] text-fg">{bareModel(setup.miningModel)}</span>
      </span>
    ) : (
      'no prep model selected'
    ),
    ...(setup.judges.length
      ? [
          <span title={`Judge panel: ${setup.judges.join(', ')}`}>
            judges: <span className="font-mono text-[12px] text-fg">{setup.judges.map(bareModel).join(', ')}</span>
          </span>,
        ]
      : []),
  ]

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Replay sandboxes</span>
        <span className="text-[14px] font-medium">{SANDBOX_PROVIDER_NAMES[setup.provider]}</span>
        <span className="min-w-0 text-[13px] text-muted-fg">
          {details.map((part, i) => (
            <span key={i}>
              {i ? ' · ' : ''}
              {part}
            </span>
          ))}
        </span>
        {!offered.includes(setup.provider) ? (
          <Badge tone="warn">Unavailable here</Badge>
        ) : setup.checkError ? (
          <Badge tone="danger">Check failed</Badge>
        ) : setup.checkedAt ? (
          <Badge tone="primary" title={`Checked ${when(setup.checkedAt)}`}>
            Working
          </Badge>
        ) : (
          <Badge>Pending check</Badge>
        )}
        {setup.checkedAt && !setup.checkError ? (
          <span className="text-[12px] text-muted-fg">checked {when(setup.checkedAt)}</span>
        ) : null}
        <span className="ml-auto flex gap-1">
          <Button size="sm" variant="outline" onClick={onEdit} disabled={busy}>
            Edit
          </Button>
          <ConfirmButton idle="Remove" armed="Remove?" onConfirm={() => void remove()} disabled={busy} />
        </span>
      </div>
      {setup.checkError ? (
        <Alert>
          Last health check{setup.checkedAt ? ` (${when(setup.checkedAt)})` : ''} failed: {setup.checkError}
        </Alert>
      ) : null}
      {error ? <Alert>{error.message}</Alert> : null}
    </>
  )
}

function SandboxForm({
  offered,
  defaultBaseImage,
  defaultMaxSandboxes,
  miningModels,
  setup,
  onSaved,
  onCancel,
}: {
  offered: SandboxProvider[]
  defaultBaseImage: string
  defaultMaxSandboxes: Record<SandboxProvider, number>
  miningModels: string[]
  setup: SandboxSetup | null
  onSaved: (next: SandboxShown) => void
  onCancel?: () => void
}) {
  const [provider, setProvider] = useState<SandboxProvider>(setup?.provider ?? offered[0] ?? 'modal')
  const [tokenId, setTokenId] = useState(setup?.modalTokenId ?? '')
  const [secret, setSecret] = useState('')
  const [own, setOwn] = useState(Boolean(setup?.baseImage))
  const [baseImage, setBaseImage] = useState(setup?.baseImage ?? '')
  const [registrySecret, setRegistrySecret] = useState(setup?.modalRegistrySecret ?? '')
  const [max, setMax] = useState(String(setup?.maxSandboxes ?? defaultMaxSandboxes[provider]))
  const [miningModel, setMiningModel] = useState(setup?.miningModel ?? miningModels[0] ?? '')
  const [judges, setJudges] = useState<string[]>(setup?.judges ?? [])
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  const modal = provider === 'modal'
  const served = (kept: string[]) => [
    ...kept.filter((m) => !miningModels.includes(m)).map((m) => ({ value: m, label: `${m} (no longer served)` })),
    ...miningModels.map((m) => ({ value: m, label: m })),
  ]
  function pick(next: SandboxProvider) {
    setMax(countOnPick(max, provider, next, defaultMaxSandboxes))
    setProvider(next)
  }
  const keeps = Boolean(setup?.hasModalSecret && setup.modalTokenId === tokenId.trim())

  async function save() {
    setBusy(true)
    setError(null)
    try {
      const next = await sandboxApi.save({
        provider,
        ...(modal
          ? {
              modalTokenId: tokenId.trim(),
              ...(secret.trim() ? { modalTokenSecret: secret.trim() } : {}),
              ...(own && registrySecret.trim() ? { modalRegistrySecret: registrySecret.trim() } : {}),
            }
          : {}),
        ...(own && baseImage.trim() ? { baseImage: baseImage.trim() } : {}),
        maxSandboxes: Number(max),
        miningModel,
        judges,
      })
      onSaved(next)
    } catch (e) {
      setError(e as Error)
      setBusy(false)
    }
  }

  const fieldError = (path: string) => (error instanceof ApiError ? error.field(path) : undefined)
  return (
    <div className="flex flex-col gap-4">
      <Field label="Sandbox provider" error={fieldError('provider')} hint={ABOUT[provider]}>
        <div>
          <Seg
            options={offered.map((p) => ({ value: p, label: SANDBOX_PROVIDER_NAMES[p] }))}
            value={provider}
            onChange={pick}
          />
        </div>
      </Field>
      {offered.length === 1 && provider === 'modal' ? (
        <p className="-mt-2 text-[12.5px] text-muted-fg">
          Sandboxes on this deployment run remotely in your Modal workspace using your API token.
        </p>
      ) : null}
      {modal ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Modal token ID" error={fieldError('modalTokenId')} hint="From your Modal workspace API tokens.">
            <Input value={tokenId} onChange={(e) => setTokenId(e.target.value)} placeholder="ak-…" autoComplete="off" />
          </Field>
          <Field
            label="Modal token secret"
            error={fieldError('modalTokenSecret')}
            hint={
              keeps
                ? 'Stored and encrypted. Leave empty to keep it.'
                : 'Encrypted for your organization once saved, and never shown again.'
            }
          >
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={keeps ? 'Leave empty to keep stored secret' : 'as-…'}
              autoComplete="new-password"
            />
          </Field>
        </div>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
        <Field
          label="Base image"
          error={fieldError('baseImage')}
          hint={
            own
              ? 'Custom container image with git, Python, Node, zsh, and faketime installed.'
              : 'Default public image with git, Python, Node, and shell tools pre-installed.'
          }
        >
          <div className="flex flex-col gap-2">
            <div>
              <Seg
                options={[
                  { value: false, label: 'Default' },
                  { value: true, label: 'Custom' },
                ]}
                value={own}
                onChange={setOwn}
              />
            </div>
            {own ? (
              <Input
                value={baseImage}
                onChange={(e) => setBaseImage(e.target.value)}
                placeholder="ghcr.io/acme/base:1.2"
                className="font-mono text-[13px]"
                aria-label="Custom base image"
              />
            ) : (
              <Input
                value={defaultBaseImage}
                readOnly
                disabled
                className="font-mono text-[13px]"
                aria-label="Default base image"
              />
            )}
          </div>
        </Field>
        <Field label="Sandboxes at once" error={fieldError('maxSandboxes')} hint={countHint(provider)}>
          <Input
            type="number"
            min={1}
            max={100}
            step={1}
            className="w-[120px]"
            value={max}
            onChange={(e) => setMax(e.target.value)}
          />
        </Field>
      </div>
      {modal && own ? (
        <Field
          label="Registry secret (optional)"
          error={fieldError('modalRegistrySecret')}
          hint="For private images: name of a Modal Secret with registry credentials (ECR: AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION; GAR: SERVICE_ACCOUNT_JSON; generic: REGISTRY_USERNAME / REGISTRY_PASSWORD)."
        >
          <Input
            value={registrySecret}
            onChange={(e) => setRegistrySecret(e.target.value)}
            placeholder="Leave empty for a public image"
            className="font-mono text-[13px]"
            autoComplete="off"
          />
        </Field>
      ) : null}
      <Field
        label="Preparation & grading model"
        error={fieldError('miningModel')}
        hint={
          miningModels.length
            ? 'Prepares each session repository, scripts simulated follow-up messages, and grades runs using organization provider keys.'
            : 'No API-key models available: publish a provider configuration with an organization API key in Gateway → Providers.'
        }
      >
        <SearchSelect
          aria-label="Preparation and grading model"
          placeholder="Pick a model"
          search="Search models"
          noun="models"
          options={served(miningModel && !miningModels.includes(miningModel) ? [miningModel] : [])}
          value={miningModel}
          onChange={setMiningModel}
          disabled={!miningModels.length}
        />
      </Field>
      <Field
        label="Judge panel"
        error={fieldError('judges')}
        hint="Draws one judge per pairwise comparison. Including multiple model families reduces self-preference bias. Leave empty to judge with the preparation model."
      >
        <MultiSelect
          all="Prep model judges"
          noun="models"
          search="Search models"
          options={served(judges)}
          value={judges}
          onChange={setJudges}
        />
      </Field>
      {error && !(error instanceof ApiError && error.fields.length) ? <Alert>{error.message}</Alert> : null}
      <div className="flex gap-2">
        <Button size="sm" onClick={() => void save()} disabled={busy || !miningModel || (own && !baseImage.trim())}>
          {setup ? 'Save' : 'Save sandbox setup'}
        </Button>
        {onCancel ? (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </div>
  )
}
