/**
 * Session Replay → Sandbox image: the organization's sandbox recipe (docs/sandbox-images.md, AL-283), under the
 * sandbox setup. The recipe agent writes it once the organization's repos are imported or connected: a Dockerfile
 * for the image sessions are replayed in, built from the base image, and an install script per repo. The mining
 * service builds each version and runs each repo's script on it.
 *
 * In a line: where the latest version stands, and the version sessions use when that is another. Below it, on
 * request, each repo's script with the agent's note and its check, the Dockerfile, and the history. "Edit" saves a
 * new version, queued to build; "Write it again" asks the agent to start over. It looks again every 15 seconds
 * while a version is being built or the agent is writing.
 */
import { useEffect, useState } from 'react'
import { sandboxRecipe, type RecipeShown, type RecipeVersion } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'

const POLL_MS = 15_000

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const repos = (n: number) => `${n} repo${n === 1 ? '' : 's'}`

const author = (w: RecipeVersion['writtenBy']) => (w.agent ? 'the recipe agent' : (w.name ?? 'a person'))

/** Where a version stands, in words. */
function standing(v: RecipeVersion): { tone: 'primary' | 'warn' | 'danger'; badge: string; line: string } {
  const covers = repos(Object.keys(v.installs).length)
  if (v.status === 'ready') {
    const asIs = v.imageRef === v.baseImage
    return {
      tone: 'primary',
      badge: 'ready',
      line: asIs
        ? `Ready: your base image as it is, covers ${covers}`
        : `Ready: built from your base image, covers ${covers}`,
    }
  }
  if (v.status === 'failed') return { tone: 'danger', badge: 'failed', line: `Failed: ${v.error ?? 'it failed'}` }
  return { tone: 'warn', badge: 'being built', line: 'Being built' }
}

/** What the agent is doing, in words. */
function asking(a: NonNullable<RecipeShown['asking']>, written: boolean): string {
  if (!written) return `The recipe agent is writing it, for ${repos(a.repos.length)}.`
  if (a.reason === 'failed') return 'The recipe agent is fixing what failed.'
  if (a.reason === 'asked') return 'The recipe agent is writing it again.'
  return `The recipe agent is adding ${a.repos.join(', ')}.`
}

export function SandboxImage() {
  const [shown, setShown] = useState<RecipeShown | undefined>(undefined)
  const [error, setError] = useState<Error | null>(null)
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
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
      if (shown && !shown.asking && !['queued', 'running'].includes(shown.latest?.status ?? '')) return
      void load()
    }, POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [shown])

  async function act(run: () => Promise<RecipeShown>) {
    setBusy(true)
    setError(null)
    try {
      setShown(await run())
      setEditing(false)
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  if (!shown) return error ? <Alert>{error.message}</Alert> : null
  const { current, latest, versions } = shown
  const state = latest ? standing(latest) : null

  return (
    <div className="flex flex-col gap-3 rounded-control border border-border bg-surface p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-[12px] uppercase tracking-[0.06em] text-muted-fg">Sandbox image</span>
        {state ? <Badge tone={state.tone}>{state.badge}</Badge> : <Badge>not written yet</Badge>}
        <span className="min-w-0 text-[13px] text-muted-fg">
          {state
            ? state.line
            : shown.asking
              ? asking(shown.asking, false)
              : 'Not written yet: the recipe agent writes it once your repos are imported or connected.'}
          {current && latest && current.version !== latest.version
            ? ` Sessions use version ${current.version} meanwhile.`
            : ''}
          {shown.asking && latest ? ` ${asking(shown.asking, true)}` : ''}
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
              onClick={() => void act(sandboxRecipe.again)}
              disabled={busy || editing || Boolean(shown.asking)}
            >
              Write it again
            </Button>
          </span>
        ) : null}
      </div>
      {error ? <Alert>{error.message}</Alert> : null}
      {latest && open ? (
        editing ? (
          <RecipeEditor
            version={latest}
            busy={busy}
            onSave={(input) => void act(() => sandboxRecipe.save(input))}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <RecipeShownAs version={latest} history={versions} />
        )
      ) : null}
    </div>
  )
}

const pre =
  'max-h-[320px] overflow-auto rounded-control border border-border bg-tint-neutral p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all'

/** Each repo's script with the agent's note and its check, the Dockerfile, and the history. */
function RecipeShownAs({ version, history }: { version: RecipeVersion; history: RecipeShown['versions'] }) {
  return (
    <div className="flex flex-col gap-4">
      {Object.entries(version.installs).map(([repo, script]) => {
        const note = version.notes?.[repo]
        const check = version.checks?.[repo]
        return (
          <div key={repo} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[13px] text-fg">{repo}</span>
              {note?.status === 'blocked' ? <Badge tone="warn">blocked</Badge> : null}
              {check ? (
                <Badge tone={check.ok ? 'primary' : 'danger'}>{check.ok ? 'installs' : 'install failed'}</Badge>
              ) : null}
            </div>
            {note ? <div className="text-[13px] text-muted-fg">{note.note}</div> : null}
            <pre className={pre}>{script}</pre>
            {check && !check.ok ? <pre className={pre}>{check.log}</pre> : null}
          </div>
        )
      })}
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium">Dockerfile</span>
        <pre className={pre}>{version.dockerfile}</pre>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-[13px] font-medium">History</span>
        {history.map((v) => (
          <div key={v.version} className="text-[13px] text-muted-fg">
            Version {v.version} · {author(v.writtenBy)} · {when(v.createdAt)} ·{' '}
            {v.status === 'ready' ? 'built' : v.status === 'failed' ? 'failed' : 'being built'}
          </div>
        ))}
      </div>
    </div>
  )
}

/** The Dockerfile and each repo's script as text; saving makes a new version, queued to build. */
function RecipeEditor({
  version,
  busy,
  onSave,
  onCancel,
}: {
  version: RecipeVersion
  busy: boolean
  onSave: (input: { dockerfile: string; installs: Record<string, string> }) => void
  onCancel: () => void
}) {
  const [dockerfile, setDockerfile] = useState(version.dockerfile)
  const [installs, setInstalls] = useState(version.installs)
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
      {Object.keys(installs).map((repo) => (
        <label key={repo} className="flex flex-col gap-1.5">
          <span className="font-mono text-[13px]">{repo}</span>
          <Textarea
            className="min-h-[100px] font-mono text-[12px]"
            value={installs[repo]}
            onChange={(e) => setInstalls({ ...installs, [repo]: e.target.value })}
          />
        </label>
      ))}
      <div className="flex gap-2">
        <Button size="sm" onClick={() => onSave({ dockerfile, installs })} disabled={busy}>
          Save and build
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
