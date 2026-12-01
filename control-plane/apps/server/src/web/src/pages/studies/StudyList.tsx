/**
 * The organization's sandbox setup, the studies, newest first, and "+ New
 * study". The list is read again while any study is picking or running.
 *
 * The setup (`SandboxPanel`) is shown and edited here: a study's prep runs on
 * its mining model, its judge is drawn from its judges, and every prep and run
 * starts a sandbox from it.
 */
import { useEffect, useState } from 'react'
import {
  sandbox as sandboxApi,
  studies as studiesApi,
  type SandboxShown,
  type SessionListItem,
  type StudyListItem,
  sessions as sessionsApi,
} from '@/lib/api'
import { SandboxPanel } from '@/components/SandboxPanel'
import { SandboxImage } from '@/components/SandboxImage'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { POLL_MS, Reconnecting, TableCard, day, money, td, th, transient } from '../benchmarks/parts'
import { NewStudy } from './NewStudy'
import { StudyStatusBadge, live, shortLabel, shortModel } from './parts'

/** How many of the viewer's imported sessions New study opens with: a first study's worth, more chosen there. */
const IMPORTED_CHOSEN = 10

/** The viewer's imported sessions a study can run, newest first: the first page's worth. */
const importedSessions = () => sessionsApi.list({ imported: '1', runnable: '1', user: 'me' })

export function StudyList({
  onOpen,
  startImported = false,
}: {
  onOpen: (id: string) => void
  /** Open New study at once, on the viewer's latest imported sessions (`/session-replay?new=imported`). */
  startImported?: boolean
}) {
  const [rows, setRows] = useState<StudyListItem[] | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [creating, setCreating] = useState(false)
  const [initialChosen, setInitialChosen] = useState<SessionListItem[]>([])

  useEffect(() => {
    if (!startImported) return
    let on = true
    importedSessions().then(
      (res) => {
        if (!on) return
        setInitialChosen(res.sessions.slice(0, IMPORTED_CHOSEN))
        setCreating(true)
      },
      (e: Error) => on && setError(e),
    )
    return () => {
      on = false
    }
  }, [startImported])
  const [sandbox, setSandbox] = useState<SandboxShown | undefined>(undefined)
  const [setupError, setSetupError] = useState<Error | null>(null)

  useEffect(() => {
    sandboxApi
      .get()
      .then(setSandbox)
      .catch((e) => setSetupError(e as Error))
  }, [])

  useEffect(() => {
    let on = true
    let timer: number | undefined
    const load = () =>
      studiesApi
        .list()
        .then((res) => {
          if (!on) return
          setRows(res.studies)
          setError(null)
          if (res.studies.some((s) => live(s.status))) timer = window.setTimeout(load, POLL_MS)
        })
        .catch((e) => {
          if (!on) return
          setError(e as Error)
          if (transient(e)) timer = window.setTimeout(load, POLL_MS)
        })
    void load()
    return () => {
      on = false
      window.clearTimeout(timer)
    }
  }, [])

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-y-2">
        <h2 className="font-heading text-[19px] font-semibold">Session Replay</h2>
        {rows && error && transient(error) ? (
          <span className="ml-3">
            <Reconnecting />
          </span>
        ) : null}
        <div className="ml-auto">
          <Button size="sm" onClick={() => setCreating(true)}>
            + New study
          </Button>
        </div>
      </div>
      <p className="max-w-[760px] text-[13.5px] text-muted-fg">
        A study re-runs whole sessions under other models, or under routing configs that send turns by signals: each
        session is replayed from its start under every config and the baseline, and graded against what it did.
      </p>
      {setupError ? <Alert>{setupError.message}</Alert> : null}
      {sandbox ? <SandboxPanel shown={sandbox} onChange={setSandbox} /> : null}
      {sandbox?.setup ? <SandboxImage /> : null}
      {creating ? (
        <NewStudy
          initialChosen={initialChosen}
          onClose={() => {
            setCreating(false)
            setInitialChosen([])
          }}
          onCreated={onOpen}
        />
      ) : null}
      {error && !(rows && transient(error)) ? (
        <Alert>
          {error.message}
          {transient(error) ? ' — trying again…' : ''}
        </Alert>
      ) : null}
      {!rows ? (
        error ? null : (
          <div className="text-sm text-muted-fg">Loading…</div>
        )
      ) : !rows.length ? (
        <p className="py-6 text-center text-sm italic text-muted-fg">No studies yet.</p>
      ) : (
        <TableCard>
          <table className="w-full border-collapse text-[13.5px]">
            <thead>
              <tr>
                <th className={th}>Study</th>
                <th className={th}>Tries</th>
                <th className={th}>Baseline</th>
                <th className={cn(th, 'text-right')}>Configs</th>
                <th className={cn(th, 'text-right')}>Sessions</th>
                <th className={cn(th, 'text-right')}>Runs</th>
                <th className={cn(th, 'text-right')}>Spent</th>
                <th className={th}>Status</th>
                <th className={th}>Created</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr
                  key={s.id}
                  className="cursor-pointer hover:bg-muted [&:last-child>td]:border-b-0"
                  onClick={() => onOpen(s.id)}
                >
                  <td className={cn(td, 'font-medium text-primary')}>{s.label}</td>
                  {/* A line per config, up to three; every one on hover. */}
                  <td className={cn(td, 'max-w-[340px] text-muted-fg')} title={s.tries.map(shortLabel).join('\n')}>
                    {s.tries.slice(0, 3).map((t, i) => (
                      <div key={i} className="truncate">
                        {shortLabel(t)}
                      </div>
                    ))}
                    {s.tries.length > 3 ? <div>+{s.tries.length - 3} more</div> : null}
                  </td>
                  <td className={td}>{s.baselineModel ? shortModel(s.baselineModel) : 'Base routing'}</td>
                  <td className={cn(td, 'text-right font-mono')}>{s.configs}</td>
                  <td className={cn(td, 'text-right font-mono')}>
                    {s.sessionsKept} / {s.sessionsWanted}
                  </td>
                  <td className={cn(td, 'text-right font-mono')}>
                    {s.runsDone} / {s.runs}
                    {s.runsFailed ? <span className="text-danger"> · {s.runsFailed} failed</span> : null}
                    {s.runsReused ? <span className="text-muted-fg"> · {s.runsReused} reused</span> : null}
                  </td>
                  <td className={cn(td, 'text-right font-mono')}>{money(s.spentUsd)}</td>
                  <td className={td}>
                    <StudyStatusBadge status={s.status} />
                  </td>
                  <td className={cn(td, 'whitespace-nowrap text-muted-fg')}>{day(s.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      )}
    </div>
  )
}
