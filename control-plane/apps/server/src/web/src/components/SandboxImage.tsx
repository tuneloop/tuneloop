/**
 * Session Replay → Sandbox image: each repo's sandbox recipe (docs/sandbox-images.md, AL-289), under the sandbox
 * setup. The recipe agent writes a repo's as the first step of a study that needs it: a Dockerfile for the image the
 * repo's sessions are replayed in, built from the base image, and its install script. The mining service builds
 * each version; a session snapshot runs the script and records the steps that failed.
 *
 * A row per repo: where its latest version stands, and the version sessions use when that is another. Below it, on
 * request, the agent's note, the install script, the install steps that failed in its sessions since its current
 * version was built, the Dockerfile, and the history. "Edit" saves a new version, queued to build; "Write it again"
 * asks the agent to start the repo over. It looks again every 15 seconds while a version is being built or the agent
 * is writing.
 */
import { useEffect, useState } from 'react'
import { sandboxRecipe, type RecipeShown, type RecipeVersion, type RepoRecipe } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'

const POLL_MS = 15_000

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const author = (w: RecipeVersion['writtenBy']) => (w.agent ? 'the recipe agent' : (w.name ?? 'a person'))

/** Where a repo's recipe stands, in words. */
function standing(r: RepoRecipe): { tone: 'primary' | 'warn' | 'danger'; badge: string; line: string } {
  const v = r.latest
  if (!v) {
    if (r.asking) return { tone: 'warn', badge: 'being written', line: 'The recipe agent is writing it.' }
    return {
      tone: 'danger',
      badge: 'not written',
      line: `Not written: ${r.unwritten ?? 'the recipe agent wrote none'}`,
    }
  }
  if (v.status === 'ready') {
    const asIs = v.imageRef === v.baseImage
    return {
      tone: 'primary',
      badge: 'ready',
      line: asIs ? 'Ready: your base image as it is' : 'Ready: built from your base image',
    }
  }
  if (v.status === 'failed') return { tone: 'danger', badge: 'failed', line: `Failed: ${v.error ?? 'it failed'}` }
  return { tone: 'warn', badge: 'being built', line: 'Being built' }
}

/** What the agent is doing, in words, beside a version already written. */
function asking(a: NonNullable<RepoRecipe['asking']>): string {
  if (a.reason === 'failed') return 'The recipe agent is fixing what failed.'
  if (a.reason === 'asked') return 'The recipe agent is writing it again.'
  return 'The recipe agent is writing it.'
}

const busyNow = (shown: RecipeShown | undefined) =>
  !shown || shown.repos.some((r) => r.asking || ['queued', 'running'].includes(r.latest?.status ?? ''))

export function SandboxImage() {
  const [shown, setShown] = useState<RecipeShown | undefined>(undefined)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    const load = () =>
      sandboxRecipe
        .get()
        .then((next) => live && (setShown(next), setError(null)))
        .catch((e) => live && setError(e as Error))
    void load()
    const timer = setInterval(() => {
      if (!busyNow(shown)) return
      void load()
    }, POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [shown])

  async function act(run: () => Promise<RecipeShown>): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      setShown(await run())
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
    <div className="flex flex-col gap-3 rounded-control border border-border bg-surface p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Sandbox image</span>
        {shown.repos.length ? null : (
          <>
            <Badge>not written yet</Badge>
            <span className="min-w-0 text-[13px] text-muted-fg">
              Not written yet: the recipe agent writes each repo’s image when a study first needs it.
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
            ? ` Sessions use version ${current.version} meanwhile.`
            : ''}
          {recipe.asking && latest ? ` ${asking(recipe.asking)}` : ''}
        </span>
        {latest ? (
          <span className="ml-auto flex gap-1">
            <Button size="sm" variant="outline" onClick={() => setOpen(!open)} disabled={editing}>
              {open ? 'Hide' : 'Show'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => (setEditing(true), setOpen(true))}
              disabled={busy || editing}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void act(() => sandboxRecipe.again(repo))}
              disabled={busy || editing || Boolean(recipe.asking)}
            >
              Write it again
            </Button>
          </span>
        ) : null}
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

/** The agent's note, the install script, its failed steps, the Dockerfile, and the history. */
function RecipeShownAs({ version, recipe }: { version: RecipeVersion; recipe: RepoRecipe }) {
  const note = version.note
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium">Install script</span>
          {note?.status === 'blocked' ? <Badge tone="warn">blocked</Badge> : null}
        </div>
        {note ? <div className="text-[13px] text-muted-fg">{note.note}</div> : null}
        <pre className={pre}>{version.install}</pre>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">Install steps that failed</span>
        {recipe.failedSteps.length ? (
          recipe.failedSteps.map((f) => (
            <div key={`${f.sessionId}-${f.step}`} className="flex flex-col gap-0.5">
              <span className="text-[12px] text-muted-fg">
                Session {f.sessionId} · {when(f.at)}
              </span>
              <pre className={pre}>{f.step}</pre>
            </div>
          ))
        ) : (
          <div className="text-[13px] text-muted-fg">None so far.</div>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">Dockerfile</span>
        <pre className={pre}>{version.dockerfile}</pre>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-[13px] font-medium">History</span>
        {recipe.versions.map((v) => (
          <div key={v.version} className="text-[13px] text-muted-fg">
            Version {v.version} · {author(v.writtenBy)} · {when(v.createdAt)} ·{' '}
            {v.status === 'ready' ? 'built' : v.status === 'failed' ? 'failed' : 'being built'}
          </div>
        ))}
      </div>
    </div>
  )
}

/** The Dockerfile and the install script as text; saving makes a new version, queued to build. */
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
