/**
 * A kept session's reference, on its page: what the prod session's own calls
 * changed, rebuilt by replaying its whole main thread from where it started
 * (the mining service's prep). What its runs are graded against, all of it:
 * a patch per branch its calls moved (a developer often makes a branch per
 * change), each labelled by where it is and what it was diffed from. Its
 * flags are the gates that would have dropped a task, recorded and never
 * acted on: each with the steps, calls or lines it found.
 */
import { useEffect, useState } from 'react'
import {
  studies as studiesApi,
  type StudyFlag,
  type StudyReferencePatch,
  type StudySession,
  type StudySessionReference,
} from '@/lib/api'
import { cn } from '@/lib/utils'
import { DiffView } from '../benchmarks/DiffView'
import { TableCard, duration, plural, td, th } from '../benchmarks/parts'
import { flagName } from './parts'

type Loaded<T> = { ok: T } | { error: string } | null

export function Reference({ study, session }: { study: string; session: StudySession }) {
  const [got, setGot] = useState<Loaded<StudySessionReference | null>>(null)
  const ready = session.prep === 'ok'

  useEffect(() => {
    if (!ready) return
    let on = true
    studiesApi
      .reference(study, session.sessionId)
      .then((res) => on && setGot({ ok: res.reference }))
      .catch((e) => on && setGot({ error: (e as Error).message }))
    return () => {
      on = false
    }
  }, [study, session.sessionId, ready])

  if (!ready) {
    return (
      <Note>
        {session.prep === 'failed'
          ? 'Its prep failed, so there is no reference yet. A retry makes one.'
          : session.prep === 'queued'
            ? 'Waiting for a prep, which replays the session to make it.'
            : 'Made with its prep, which replays the session.'}
      </Note>
    )
  }
  if (!got) return <Note>Loading the reference…</Note>
  if ('error' in got) return <Note>The reference could not be read: {got.error}</Note>
  if (!got.ok) return <Note>Its prep is from before references were made, so it has none.</Note>
  const ref = got.ok
  // A frame that scrolls on its own, so a long reference doesn't push the
  // runs below it off the page. A block, not the flex column: in a column of
  // capped height, the cards (which clip their overflow) would shrink instead.
  return (
    <div className="max-h-[70vh] overflow-y-auto rounded-panel border border-border p-3">
      <div className="flex flex-col gap-4">
        <Facts reference={ref} />
        <Flags flags={ref.flags} />
        {ref.patches.length ? (
          ref.patches.map((p, i) => (
            <Patch
              key={i}
              study={study}
              session={session.sessionId}
              n={i}
              patch={p}
              byRepo={severalRepos(ref.patches)}
            />
          ))
        ) : (
          <Note>No changes: {ref.empty ?? 'its calls changed nothing'}.</Note>
        )}
      </div>
    </div>
  )
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-[13px] italic text-muted-fg">{children}</p>
}

/** The landed share as a phrase: of one patch, or of them all. */
function landedText(ev: StudyReferencePatch['evidence']) {
  if (!ev) return null
  if (ev.kept == null) return `not checked against commits (${ev.why ?? 'no lines'})`
  return `${Math.round(ev.kept * 100)}% of ${plural(ev.lines ?? 0, 'changed line')} in a later commit`
}

function Facts({ reference: ref }: { reference: StudySessionReference }) {
  const s = ref.summary as { steps?: { task?: number }; diverged?: { task?: number }; seconds?: number }
  const files = ref.patches.reduce((n, p) => n + p.files.length, 0)
  const facts: Array<[string, string]> = [
    ['Checkouts changed', ref.patches.length ? String(ref.patches.length) : 'none'],
    ['Files', String(files)],
    ['Replay', `${plural(s.steps?.task ?? 0, 'step')}, ${s.diverged?.task ?? 0} diverged, in ${duration(s.seconds)}`],
  ]
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px]">
      {facts.map(([k, v]) => (
        <span key={k}>
          <span className="text-muted-fg">{k}</span> {v}
        </span>
      ))}
    </div>
  )
}

function Flags({ flags }: { flags: StudyFlag[] }) {
  if (!flags.length) return <Note>No flags: no gate that drops a task was met.</Note>
  return (
    <div className="flex flex-col gap-3">
      {flags.map((f) => (
        <div key={f.kind} className="flex flex-col gap-1.5">
          <div className="text-[13px]">
            <span className="font-medium text-warn">{flagName(f.kind, 'long')}</span>
            <span className="text-muted-fg"> · {f.why}</span>
          </div>
          <FlagDetail flag={f} />
        </div>
      ))}
    </div>
  )
}

function FlagDetail({ flag: f }: { flag: StudyFlag }) {
  if (f.steps?.length) {
    return (
      <TableCard>
        <table className="w-full border-collapse text-[12.5px]">
          <thead>
            <tr>
              <th className={th}>Turn</th>
              <th className={th}>Step</th>
              <th className={th}>What</th>
              <th className={th}>Why</th>
            </tr>
          </thead>
          <tbody>
            {f.steps.map((s) => (
              <tr key={String(s.n)} className="align-top [&:last-child>td]:border-b-0">
                <td className={cn(td, 'font-mono')}>{s.turn}</td>
                <td className={td}>{s.kind}</td>
                <td className={cn(td, 'max-w-[420px] break-all font-mono text-[12px]')}>{s.path ?? s.command ?? ''}</td>
                <td className={cn(td, 'max-w-[360px]')}>{s.why ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    )
  }
  if (f.calls?.length) {
    return (
      <TableCard>
        <table className="w-full border-collapse text-[12.5px]">
          <thead>
            <tr>
              <th className={th}>Turn</th>
              <th className={th}>Agent</th>
              <th className={th}>Tool</th>
              <th className={th}>Why</th>
            </tr>
          </thead>
          <tbody>
            {f.calls.map((c, i) => (
              <tr key={i} className="align-top [&:last-child>td]:border-b-0">
                <td className={cn(td, 'font-mono')}>{c.turn}</td>
                <td className={cn(td, 'font-mono text-[12px]')}>{c.agent}</td>
                <td className={td}>{c.tool}</td>
                <td className={cn(td, 'max-w-[420px]')}>{c.why}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    )
  }
  if (f.files?.length) {
    return <p className="font-mono text-[12px] text-muted-fg">{f.files.join(', ')}</p>
  }
  if (f.folders?.length) {
    return <p className="font-mono text-[12px] text-muted-fg">{f.folders.join(', ')}</p>
  }
  return null
}

/** Whether a session's patches are in more than one repo: then each names its repo. */
const severalRepos = (patches: Array<{ repo?: string | null }>) =>
  new Set(patches.map((p) => p.repo).filter(Boolean)).size > 1

/** One checkout's patch: where it was made and what it was diffed from, its landing, then the diff. */
function Patch({
  study,
  session,
  n,
  patch: p,
  byRepo,
}: {
  study: string
  session: string
  n: number
  patch: StudyReferencePatch
  byRepo: boolean
}) {
  const [got, setGot] = useState<Loaded<{ text: string; truncated: boolean }>>(null)
  useEffect(() => {
    let on = true
    studiesApi
      .referencePatch(study, session, n)
      .then((b) => on && setGot({ ok: { text: b.text, truncated: b.truncated } }))
      .catch((e) => on && setGot({ error: (e as Error).message }))
    return () => {
      on = false
    }
  }, [study, session, n])
  const base = p.base ? p.base.slice(0, 9) : 'an unknown commit'
  const from =
    p.from === 'made'
      ? `${p.branch ? 'a branch' : 'a worktree'} made at ${base}`
      : p.from === 'upstream'
        ? `from ${base}, the newest commit from origin it took in`
        : `from where the session started, at ${base}`
  const landed = landedText(p.evidence)
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[13px]">
        {byRepo && p.repo ? <span className="font-mono text-[12px] text-muted-fg">{p.repo}</span> : null}
        <span className="font-mono text-[12.5px] font-medium">{p.checkout ?? `branch ${p.branch ?? '?'}`}</span>
        <span className="text-muted-fg">
          {p.checkout !== null ? (
            p.branch ? (
              <>
                on <span className="font-mono text-[12px]">{p.branch}</span> ·{' '}
              </>
            ) : (
              'detached · '
            )
          ) : (
            'no checkout has it · '
          )}
          {from} · {plural(p.files.length, 'file')}
          {landed ? ` · ${landed}` : ''}
        </span>
      </div>
      {p.filesWithoutEvidence.length ? (
        <p className="text-[12.5px] text-muted-fg">
          No later commit holds any of: <span className="font-mono">{p.filesWithoutEvidence.join(', ')}</span>
        </p>
      ) : null}
      {!got ? (
        <Note>Loading the patch…</Note>
      ) : 'error' in got ? (
        <Note>The patch could not be read: {got.error}</Note>
      ) : (
        <>
          <DiffView patch={got.ok.text} />
          {got.ok.truncated ? <Note>The patch is cut at a million characters.</Note> : null}
        </>
      )}
    </div>
  )
}
