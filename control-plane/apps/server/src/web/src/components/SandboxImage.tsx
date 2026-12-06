/**
 * Benchmarks → Repository sandbox images (`SandboxImage`): each repository's
 * auto-detected or custom Dockerfile & install script used during session replay.
 */
import { useEffect, useState } from 'react'
import { sandboxRecipe, type RecipeShown, type RecipeVersion, type RepoRecipe } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { SessionLink } from '@/pages/benchmarks/parts'
import { getCachedRecipe, setCachedRecipe } from '@/pages/studies/cache'

const POLL_MS = 15_000

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const author = (w: RecipeVersion['writtenBy']) => (w.agent ? 'auto-detected' : (w.name ?? 'edited'))

function standing(r: RepoRecipe): { tone: 'primary' | 'warn' | 'danger'; badge: string; line: string } {
  const v = r.latest
  if (!v) {
    if (r.asking) return { tone: 'warn', badge: 'Detecting tools', line: 'Detecting repository tools and versions…' }
    return {
      tone: 'danger',
      badge: 'Not built',
      line: r.unwritten ? `Could not detect tools: ${r.unwritten}` : 'Image could not be generated.',
    }
  }
  if (v.status === 'ready') {
    const asIs = v.imageRef === v.baseImage
    return {
      tone: 'primary',
      badge: 'Ready',
      line: asIs ? 'Uses base image directly' : 'Built from base image',
    }
  }
  if (v.status === 'failed')
    return { tone: 'danger', badge: 'Failed', line: `Build failed: ${v.error ?? 'unknown error'}` }
  return { tone: 'warn', badge: 'Building', line: 'Building container image…' }
}

function asking(a: NonNullable<RepoRecipe['asking']>): string {
  if (a.reason === 'failed') return 'Updating Dockerfile after build failure…'
  if (a.reason === 'asked') return 'Re-detecting repository tools…'
  return 'Detecting repository tools…'
}

export const isRecipeBusyOrUnhealthy = (shown: RecipeShown | undefined): boolean => {
  if (!shown) return false
  return shown.repos.some(
    (r) =>
      Boolean(r.asking) ||
      !r.latest ||
      r.latest.status === 'failed' ||
      r.latest.status === 'queued' ||
      r.latest.status === 'running',
  )
}

const busyNow = (shown: RecipeShown | undefined) =>
  !shown || shown.repos.some((r) => r.asking || ['queued', 'running'].includes(r.latest?.status ?? ''))

export function SandboxImage({
  shown: controlledShown,
  onChange,
}: {
  shown?: RecipeShown
  onChange?: (next: RecipeShown) => void
} = {}) {
  const [internalShown, setInternalShown] = useState<RecipeShown | undefined>(
    () => controlledShown ?? getCachedRecipe(),
  )
  const shown = controlledShown ?? internalShown
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  const update = (next: RecipeShown) => {
    setCachedRecipe(next)
    setInternalShown(next)
    onChange?.(next)
  }

  useEffect(() => {
    let live = true
    const load = () =>
      sandboxRecipe
        .get()
        .then((next) => {
          if (!live) return
          setCachedRecipe(next)
          setInternalShown(next)
          onChange?.(next)
          setError(null)
        })
        .catch((e) => live && setError(e as Error))
    if (!controlledShown) void load()
    const timer = setInterval(() => {
      if (!busyNow(shown)) return
      void load()
    }, POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [controlledShown, shown, onChange])

  async function act(run: () => Promise<RecipeShown>): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      update(await run())
      return true
    } catch (e) {
      setError(e as Error)
      return false
    } finally {
      setBusy(false)
    }
  }

  if (!shown) return error ? <Alert>{error.message}</Alert> : null

  return (
    <div className="flex flex-col gap-3 rounded-panel border border-border bg-surface p-4 shadow-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
          Repository sandbox images
        </span>
        {shown.repos.length ? null : (
          <>
            <Badge>Built on first study</Badge>
            <span className="min-w-0 text-[13px] text-muted-fg">
              Each repository’s toolchain image is built automatically when a study first replays it.
            </span>
          </>
        )}
      </div>
      {error ? <Alert>{error.message}</Alert> : null}
      {shown.repos.map((r) => (
        <RepoRow key={r.repo} recipe={r} busy={busy} act={act} />
      ))}
    </div>
  )
}

function RepoRow({
  recipe,
  busy,
  act,
}: {
  recipe: RepoRecipe
  busy: boolean
  act: (run: () => Promise<RecipeShown>) => Promise<boolean>
}) {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const { repo, current, latest } = recipe
  const state = standing(recipe)
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="font-mono text-[13px] text-fg">{repo}</span>
        <Badge tone={state.tone}>{state.badge}</Badge>
        <span className="min-w-0 text-[13px] text-muted-fg">
          {state.line}
          {current && latest && current.version !== latest.version
            ? ` (active sessions use v${current.version} meanwhile)`
            : ''}
          {recipe.asking && latest ? ` · ${asking(recipe.asking)}` : ''}
        </span>
        <span className="ml-auto flex gap-1">
          {latest ? (
            <>
              <Button size="sm" variant="outline" onClick={() => setOpen(!open)} disabled={editing}>
                {open ? 'Hide' : 'Details'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => (setEditing(true), setOpen(true))}
                disabled={busy || editing}
              >
                Edit
              </Button>
            </>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void act(() => sandboxRecipe.again(repo))}
            disabled={busy || editing || Boolean(recipe.asking)}
          >
            Rebuild image
          </Button>
        </span>
      </div>
      {latest && open ? (
        editing ? (
          <RecipeEditor
            version={latest}
            busy={busy}
            onSave={(input) =>
              void act(() => sandboxRecipe.save({ repo, ...input })).then((ok) => ok && setEditing(false))
            }
            onCancel={() => setEditing(false)}
          />
        ) : (
          <RecipeShownAs version={latest} recipe={recipe} />
        )
      ) : null}
    </div>
  )
}

const pre =
  'max-h-[320px] overflow-auto rounded-control border border-border bg-tint-neutral p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all'

function RecipeShownAs({ version, recipe }: { version: RecipeVersion; recipe: RepoRecipe }) {
  const note = version.note
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium">Install script</span>
          {note?.status === 'blocked' ? <Badge tone="warn">Blocked</Badge> : null}
        </div>
        {note ? <div className="text-[13px] text-muted-fg">{note.note}</div> : null}
        <pre className={pre}>{version.install}</pre>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">Failed install steps</span>
        {recipe.failedSteps.length ? (
          recipe.failedSteps.map((f) => (
            <div key={`${f.sessionId}-${f.step}`} className="flex flex-col gap-0.5">
              <span className="text-[12px] text-muted-fg">
                <SessionLink id={f.sessionId}>Session {f.sessionId}</SessionLink> · {when(f.at)}
              </span>
              <pre className={pre}>{f.step}</pre>
            </div>
          ))
        ) : (
          <div className="text-[13px] text-muted-fg">None recorded.</div>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">Dockerfile</span>
        <pre className={pre}>{version.dockerfile}</pre>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-[13px] font-medium">Version history</span>
        {recipe.versions.map((v) => (
          <div key={v.version} className="text-[13px] text-muted-fg">
            v{v.version} · {author(v.writtenBy)} · {when(v.createdAt)} ·{' '}
            {v.status === 'ready' ? 'Ready' : v.status === 'failed' ? 'Failed' : 'Building'}
          </div>
        ))}
      </div>
    </div>
  )
}

function RecipeEditor({
  version,
  busy,
  onSave,
  onCancel,
}: {
  version: RecipeVersion
  busy: boolean
  onSave: (input: { dockerfile: string; install: string }) => void
  onCancel: () => void
}) {
  const [dockerfile, setDockerfile] = useState(version.dockerfile)
  const [install, setInstall] = useState(version.install)
  return (
    <div className="flex flex-col gap-4">
      <label className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">Dockerfile</span>
        <Textarea
          className="min-h-[200px] font-mono text-[12px]"
          value={dockerfile}
          onChange={(e) => setDockerfile(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">Install script</span>
        <Textarea
          className="min-h-[100px] font-mono text-[12px]"
          value={install}
          onChange={(e) => setInstall(e.target.value)}
        />
      </label>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => onSave({ dockerfile, install })} disabled={busy}>
          Save and build
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
