/**
 * Original session reference changes on `SessionPage`: git patches reconstructed
 * from the original session, with optional replay fidelity notes tucked into a
 * collapsible disclosure instead of exposing internal task-drop gate jargon.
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
          ? 'Session preparation failed, so reference changes are unavailable.'
          : session.prep === 'queued'
            ? 'Queued for preparation — reference changes are reconstructed before runs start.'
            : 'Preparing session — reconstructing reference changes…'}
      </Note>
    )
  }
  if (!got) return <Note>Loading reference changes…</Note>
  if ('error' in got) return <Note>Could not load reference changes: {got.error}</Note>
  if (!got.ok) return <Note>No reference snapshot was stored for this session.</Note>
  const ref = got.ok

  return (
    <div className="max-h-[70vh] overflow-y-auto rounded-panel border border-border bg-surface p-4 shadow-card">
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
          <Note>No file changes recorded ({ref.empty ?? 'read-only or Q&A session'}).</Note>
        )}
      </div>
    </div>
  )
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-[13px] text-muted-fg">{children}</p>
}

function landedText(ev: StudyReferencePatch['evidence']) {
  if (!ev || ev.kept == null) return null
  return `${Math.round(ev.kept * 100)}% of ${plural(ev.lines ?? 0, 'changed line')} present in later commits`
}

function Facts({ reference: ref }: { reference: StudySessionReference }) {
  const s = ref.summary as { steps?: { task?: number }; seconds?: number }
  const files = ref.patches.reduce((n, p) => n + p.files.length, 0)
  const facts: Array<[string, string]> = [
    ['Files changed', String(files)],
    ...(ref.patches.length > 1
      ? ([['Branches / worktrees', String(ref.patches.length)]] as Array<[string, string]>)
      : []),
    ...(s.steps?.task
      ? ([['Replayed steps', `${plural(s.steps.task, 'step')} (${duration(s.seconds)})`]] as Array<[string, string]>)
      : []),
  ]
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px]">
      {facts.map(([k, v]) => (
        <span key={k}>
          <span className="text-muted-fg">{k}:</span> <span className="font-medium text-fg">{v}</span>
        </span>
      ))}
    </div>
  )
}

function Flags({ flags }: { flags: StudyFlag[] }) {
  if (!flags.length) return null
  return (
    <details className="rounded-control border border-border bg-muted/35 px-3.5 py-2.5">
      <summary className="cursor-pointer text-[13px] font-medium text-fg">
        Replay fidelity notes ({flags.length})
        <span className="ml-2 font-normal text-muted-fg">
          {flags.map((f) => flagName(f.kind, 'short')).join(' · ')}
        </span>
      </summary>
      <div className="mt-3 flex flex-col gap-3">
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
    </details>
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
              <th className={th}>Target / command</th>
              <th className={th}>Detail</th>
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
              <th className={th}>Detail</th>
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

const severalRepos = (patches: Array<{ repo?: string | null }>) =>
  new Set(patches.map((p) => p.repo).filter(Boolean)).size > 1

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
  const base = p.base ? p.base.slice(0, 9) : 'unknown commit'
  const from =
    p.from === 'made'
      ? `created from ${base}`
      : p.from === 'upstream'
        ? `diffed against upstream ${base}`
        : `diffed from starting commit ${base}`
  const landed = landedText(p.evidence)
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[13px]">
        {byRepo && p.repo ? <span className="font-mono text-[12px] text-muted-fg">{p.repo}</span> : null}
        <span className="font-mono text-[12.5px] font-medium">{p.checkout ?? `branch ${p.branch ?? '?'}`}</span>
        <span className="text-muted-fg">
          {p.checkout !== null && p.branch ? (
            <>
              on <span className="font-mono text-[12px]">{p.branch}</span> ·{' '}
            </>
          ) : null}
          {from} · {plural(p.files.length, 'file')}
          {landed ? ` · ${landed}` : ''}
        </span>
      </div>
      {p.filesWithoutEvidence.length ? (
        <p className="text-[12.5px] text-muted-fg">
          Uncommitted files: <span className="font-mono">{p.filesWithoutEvidence.join(', ')}</span>
        </p>
      ) : null}
      {!got ? (
        <Note>Loading diff…</Note>
      ) : 'error' in got ? (
        <Note>Could not load diff: {got.error}</Note>
      ) : (
        <>
          <DiffView patch={got.ok.text} />
          {got.ok.truncated ? <Note>Diff truncated at 1,000,000 characters.</Note> : null}
        </>
      )}
    </div>
  )
}
