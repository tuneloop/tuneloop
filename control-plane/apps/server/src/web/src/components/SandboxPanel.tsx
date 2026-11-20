/**
 * Session Replay → Sandbox: where the organization's studied sessions are
 * replayed (docs/session-analytics.md, E5 "Setup"), above the studies.
 *
 * Until a setup is chosen this is a panel asking for one, and study creation
 * waits on it. After, it is a compact line saying what was chosen and how the
 * mining service's last check of it went, with an Edit that opens the same
 * form. Modal's token secret is never sent back: the form's secret field
 * starts empty, and empty keeps the one stored.
 *
 * Sandboxes start from our image, which is public, unless the organization
 * names one of its own; only its own can be private, and only on Modal is it
 * pulled with a Secret the organization keeps there.
 *
 * The setup also names the mining model: the model a study's prep asks, from those the published configuration serves on a credential of its
 * own. Saving mints a "Mining" key for whoever saves, shown on the Keys page.
 */
import { useState, type ReactNode } from 'react'
import { ApiError, sandbox as sandboxApi, type SandboxProvider, type SandboxSetup, type SandboxShown } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { countHint, countOnPick } from '@/components/sandbox-count'

const NAMES: Record<SandboxProvider, string> = { kubernetes: 'Kubernetes', docker: 'Docker', modal: 'Modal' }

/** What each choice means, in a line. */
const ABOUT: Record<SandboxProvider, string> = {
  kubernetes:
    'A pod per sandbox in this deployment’s cluster, isolated by gVisor, with no network while sessions replay.',
  docker: 'Containers on this deployment’s Docker host. For development and single-host installs.',
  modal: 'Sandboxes in your own Modal workspace, run on your token. Their snapshots are kept there.',
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export function SandboxPanel({ shown, onChange }: { shown: SandboxShown; onChange: (next: SandboxShown) => void }) {
  const [editing, setEditing] = useState(false)
  const { offered, defaultBaseImage, defaultMaxSandboxes, setup, miningModels } = shown

  if (!setup) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Sandboxes</CardTitle>
          <CardDescription>
            Sessions are replayed in sandboxes, each started from a snapshot of its repos. Choose where they run before
            creating a study; you can change it later.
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
    <div className="flex flex-col gap-3 rounded-control border border-border bg-surface p-4">
      {editing ? (
        <>
          <div className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Sandbox</div>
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

/** The setup in a line, its last check, and Edit and Remove. */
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
      <span className="break-all font-mono text-[12px] text-fg" title="Base image">
        {setup.baseImage}
      </span>
    ) : (
      <span title={defaultBaseImage}>our image</span>
    ),
    ...(setup.provider === 'modal' && setup.modalRegistrySecret
      ? [
          <span title="Modal Secret the base image is pulled with">
            pulled with <span className="font-mono text-[12px] text-fg">{setup.modalRegistrySecret}</span>
          </span>,
        ]
      : []),
    `up to ${setup.maxSandboxes} at once`,
    setup.miningModel ? (
      <span title="Mining model">
        mining asks <span className="font-mono text-[12px] text-fg">{setup.miningModel}</span>
      </span>
    ) : (
      'no mining model chosen'
    ),
    ...(setup.judges.length
      ? [
          <span title="Judge panel">
            judged by <span className="font-mono text-[12px] text-fg">{setup.judges.join(', ')}</span>
          </span>,
        ]
      : []),
  ]

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Sandbox</span>
        <span className="text-[14px] font-medium">{NAMES[setup.provider]}</span>
        <span className="min-w-0 text-[13px] text-muted-fg">
          {details.map((part, i) => (
            <span key={i}>
              {i ? ' · ' : ''}
              {part}
            </span>
          ))}
        </span>
        {!offered.includes(setup.provider) ? (
          <Badge tone="warn">no longer offered here</Badge>
        ) : setup.checkError ? (
          <Badge tone="danger">check failed</Badge>
        ) : setup.checkedAt ? (
          <Badge tone="primary" title={`Checked ${when(setup.checkedAt)}`}>
            working
          </Badge>
        ) : (
          <Badge>not checked yet</Badge>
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
          The last check{setup.checkedAt ? `, ${when(setup.checkedAt)},` : ''} failed: {setup.checkError}
        </Alert>
      ) : null}
      {error ? <Alert>{error.message}</Alert> : null}
    </>
  )
}

/**
 * Choose or change the setup. For a setup already kept, the fields start from
 * it, except Modal's secret, which is never sent back: empty keeps it.
 */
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
  /** An image of the organization's own, rather than ours. */
  const [own, setOwn] = useState(Boolean(setup?.baseImage))
  const [baseImage, setBaseImage] = useState(setup?.baseImage ?? '')
  const [registrySecret, setRegistrySecret] = useState(setup?.modalRegistrySecret ?? '')
  const [max, setMax] = useState(String(setup?.maxSandboxes ?? defaultMaxSandboxes[provider]))
  const [miningModel, setMiningModel] = useState(setup?.miningModel ?? miningModels[0] ?? '')
  const [judges, setJudges] = useState<string[]>(setup?.judges ?? [])
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  const modal = provider === 'modal'
  function pick(next: SandboxProvider) {
    setMax(countOnPick(max, provider, next, defaultMaxSandboxes))
    setProvider(next)
  }
  /** A secret is stored for this token id: empty keeps it. A new id needs its own. */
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
      <Field label="Run sandboxes on" error={fieldError('provider')} hint={ABOUT[provider]}>
        <div>
          <Seg options={offered.map((p) => ({ value: p, label: NAMES[p] }))} value={provider} onChange={pick} />
        </div>
      </Field>
      {offered.length === 1 ? (
        <p className="-mt-2 text-[12.5px] text-muted-fg">
          This deployment runs no sandboxes of its own, so Modal, on your own token, is the way here.
        </p>
      ) : null}
      {modal ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Modal token ID"
            error={fieldError('modalTokenId')}
            hint="From your Modal workspace’s API tokens."
          >
            <Input value={tokenId} onChange={(e) => setTokenId(e.target.value)} placeholder="ak-…" autoComplete="off" />
          </Field>
          <Field
            label="Modal token secret"
            error={fieldError('modalTokenSecret')}
            hint={
              keeps
                ? 'Stored, and never shown again. Leave it empty to keep it.'
                : 'Sealed for your organization once saved, and never shown again.'
            }
          >
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={keeps ? 'Leave empty to keep the stored secret' : 'as-…'}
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
              ? 'Your own image to start sandboxes from, with git, Python, Node, zsh and faketime, as ours has.'
              : 'Ours, public: git, Python, Node, zsh and faketime, and nothing to pull it with.'
          }
        >
          <div className="flex flex-col gap-2">
            <div>
              <Seg
                options={[
                  { value: false, label: 'Ours' },
                  { value: true, label: 'My own' },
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
                aria-label="Your base image"
              />
            ) : (
              <Input
                value={defaultBaseImage}
                readOnly
                disabled
                className="font-mono text-[13px]"
                aria-label="Our base image"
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
          hint="If your image is in a private registry: the name of a Secret in your Modal workspace that Modal pulls it with. Its keys pick the registry: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_REGION (or AWS_ROLE_ARN and AWS_REGION) for ECR, SERVICE_ACCOUNT_JSON for Google Artifact Registry, REGISTRY_USERNAME and REGISTRY_PASSWORD for any other."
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
        label="Mining model"
        error={fieldError('miningModel')}
        hint={
          miningModels.length
            ? 'Asked through the gateway to prepare each session for replay: which calls reached outside, the simulated user’s script and the decision list, whatever the study’s own run settings. Its spend shows on Usage under a Mining key.'
            : 'None to pick: publish a configuration with a provider that has a credential of its own.'
        }
      >
        <Select value={miningModel} onChange={(e) => setMiningModel(e.target.value)} disabled={!miningModels.length}>
          {miningModel && !miningModels.includes(miningModel) ? (
            <option value={miningModel}>{miningModel} (no longer served)</option>
          ) : null}
          {miningModels.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label="Judges"
        error={fieldError('judges')}
        hint="Studies compare two models' work with one judge, drawn per pair from these. A judge favours its own model's work, so a panel of different families is fairer. None picked: the mining model judges."
      >
        <div className="flex flex-col gap-1">
          {[...new Set([...judges, ...miningModels])].map((m) => (
            <label key={m} className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                checked={judges.includes(m)}
                onChange={(e) => setJudges((js) => (e.target.checked ? [...js, m] : js.filter((x) => x !== m)))}
              />
              <span className="font-mono text-[12.5px]">{m}</span>
              {!miningModels.includes(m) ? <span className="text-[12px] text-danger">no longer served</span> : null}
            </label>
          ))}
        </div>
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
