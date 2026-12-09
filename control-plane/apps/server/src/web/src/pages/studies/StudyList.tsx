/**
 * Benchmarks home (`/benchmarks`): compact collapsible replay-environment bar
 * when healthy, `+ New study`, and a `<Card>` studies table with candidate
 * models/routing rules, top rated outcomes, search/status filters, and sorting.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  sandbox as sandboxApi,
  sandboxRecipe,
  studies as studiesApi,
  type RecipeShown,
  type SandboxShown,
  type SessionListItem,
  type StudyListItem,
  type StudyListOutcome,
  sessions as sessionsApi,
} from '@/lib/api'
import { SANDBOX_PROVIDER_NAMES, SandboxPanel } from '@/components/SandboxPanel'
import { SandboxImage, isRecipeBusyOrUnhealthy } from '@/components/SandboxImage'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import { isAdmin } from '@/lib/roles'
import { cn } from '@/lib/utils'
import { useSession } from '@/session'
import { costDeltaText, signed } from '../benchmarks/Judging'
import {
  POLL_MS,
  Pill,
  Reconnecting,
  SortTh,
  TableSkeleton,
  Tag,
  day,
  money,
  plural,
  td,
  th,
  transient,
} from '../benchmarks/parts'
import {
  getCachedRecipe,
  getCachedSandbox,
  getCachedStudyList,
  setCachedRecipe,
  setCachedSandbox,
  setCachedStudyList,
} from './cache'
import { NewStudy } from './NewStudy'
import { StudyStatusBadge, live, shortLabel, shortModel } from './parts'
import { isSignalStudy } from './results'

const IMPORTED_CHOSEN = 10
const importedSessions = () => sessionsApi.list({ imported: '1', runnable: '1', user: 'me' })

type StatusFilter = 'all' | 'live' | 'done'
const STATUS_FILTERS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Running' },
  { value: 'done', label: 'Completed' },
]

type SortKey = 'created' | 'label' | 'spent' | 'status'

const OUTCOME_CALL: Record<StudyListOutcome['call'], [string, 'good' | 'mid' | 'bad']> = {
  better: ['Better', 'good'],
  unclear: ['No clear diff', 'mid'],
  worse: ['Worse', 'bad'],
}

export function StudyList({
  onOpen,
  startImported = false,
  pickedSessionIds = [],
}: {
  onOpen: (id: string) => void
  startImported?: boolean
  pickedSessionIds?: string[]
}) {
  const { me } = useSession()
  const canConfigure = isAdmin(me?.user.role)
  const [rows, setRows] = useState<StudyListItem[] | null>(getCachedStudyList)
  const [error, setError] = useState<Error | null>(null)
  const [creating, setCreating] = useState(false)
  const [initialChosen, setInitialChosen] = useState<SessionListItem[]>([])
  const [pendingChosen, setPendingChosen] = useState<SessionListItem[]>([])
  const [sandbox, setSandboxState] = useState<SandboxShown | undefined>(getCachedSandbox)
  const [recipes, setRecipesState] = useState<RecipeShown | undefined>(getCachedRecipe)
  const [setupError, setSetupError] = useState<Error | null>(null)
  const [infraOpen, setInfraOpen] = useState(false)

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<SortKey>('created')
  const [dir, setDir] = useState<'asc' | 'desc'>('desc')

  const setSandbox = (next: SandboxShown | undefined) => {
    setCachedSandbox(next)
    setSandboxState(next)
  }
  const setRecipes = (next: RecipeShown | undefined) => {
    setCachedRecipe(next)
    setRecipesState(next)
  }

  useEffect(() => {
    if (!startImported) return
    let on = true
    importedSessions().then(
      (res) => {
        if (!on) return
        setPendingChosen(res.sessions.slice(0, IMPORTED_CHOSEN))
      },
      (e: Error) => on && setError(e),
    )
    return () => {
      on = false
    }
  }, [startImported])

  useEffect(() => {
    if (!pickedSessionIds.length) return
    let on = true
    sessionsApi.list({ ids: pickedSessionIds.join(','), runnable: '1' }).then(
      (res) => {
        if (!on) return
        const byId = new Map(res.sessions.map((s) => [s.id, s]))
        const ordered = pickedSessionIds.flatMap((id) => {
          const found = byId.get(id)
          return found ? [found] : []
        })
        setPendingChosen(ordered)
      },
      (e: Error) => on && setError(e),
    )
    return () => {
      on = false
    }
  }, [pickedSessionIds])

  useEffect(() => {
    if (!pendingChosen.length || !sandbox?.setup) return
    setInitialChosen(pendingChosen)
    setPendingChosen([])
    setCreating(true)
  }, [pendingChosen, sandbox])

  useEffect(() => {
    let on = true
    sandboxApi
      .get()
      .then((sb) => {
        if (!on) return
        setSandbox(sb)
        if (sb.setup) {
          void sandboxRecipe
            .get()
            .then((rc) => on && setRecipes(rc))
            .catch(() => {})
        }
      })
      .catch((e) => on && setSetupError(e as Error))
    return () => {
      on = false
    }
  }, [])

  useEffect(() => {
    let on = true
    let timer: number | undefined
    const load = () =>
      studiesApi
        .list()
        .then((res) => {
          if (!on) return
          setCachedStudyList(res.studies)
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

  const setup = sandbox?.setup ?? null
  const sandboxHealthy =
    Boolean(setup) &&
    !setup?.checkError &&
    Boolean(setup?.miningModel) &&
    Boolean(sandbox?.offered.includes(setup!.provider))
  const infraNeedsAttention = !sandboxHealthy || isRecipeBusyOrUnhealthy(recipes)
  const showFullInfra = !setup || infraNeedsAttention || infraOpen

  function handleNewStudy() {
    if (sandbox && !sandbox.setup) {
      document.getElementById('sandbox-setup-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    setCreating(true)
  }

  const filtered = useMemo(() => {
    if (!rows) return []
    const needle = q.trim().toLowerCase()
    const matching = rows.filter((s) => {
      if (statusFilter === 'live' && !live(s.status)) return false
      if (statusFilter === 'done' && live(s.status)) return false
      if (!needle) return true
      return (
        s.label.toLowerCase().includes(needle) ||
        (s.baselineModel ?? 'current routing').toLowerCase().includes(needle) ||
        s.tries.some((t) => t.toLowerCase().includes(needle))
      )
    })
    const mult = dir === 'asc' ? 1 : -1
    return [...matching].sort((a, b) => {
      if (sort === 'label') return a.label.localeCompare(b.label) * mult
      if (sort === 'spent') return (a.spentUsd - b.spentUsd) * mult
      if (sort === 'status') return a.status.localeCompare(b.status) * mult
      return (Date.parse(a.createdAt) - Date.parse(b.createdAt)) * mult
    })
  }, [rows, statusFilter, q, sort, dir])

  const totalSpend = useMemo(() => (filtered ?? []).reduce((sum, s) => sum + s.spentUsd, 0), [filtered])

  function toggleSort(next: SortKey) {
    if (sort === next) setDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSort(next)
      setDir(next === 'label' || next === 'status' ? 'asc' : 'desc')
    }
  }

  const readyRepos = recipes?.repos.filter((r) => r.latest?.status === 'ready').length ?? 0

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-3">
            <h2 className="font-heading text-[21px] font-semibold">Benchmarks</h2>
            {rows && error && transient(error) ? <Reconnecting /> : null}
          </div>
          <p className="text-[13.5px] text-muted-fg">
            Replay real coding sessions across candidate models and routing rules to compare quality, speed, and cost.
          </p>
        </div>
        <Button size="sm" onClick={handleNewStudy} disabled={Boolean(sandbox && !sandbox.setup)}>
          + New study
        </Button>
      </div>

      {setupError ? <Alert>{setupError.message}</Alert> : null}

      {pendingChosen.length > 0 && sandbox && !sandbox.setup ? (
        <Alert tone="info">
          {canConfigure
            ? `Configure your replay environment below to try models or routing configs on your ${plural(pendingChosen.length, 'selected session')}.`
            : `Ask an organization admin to configure the replay environment before trying models or routing configs on your ${plural(pendingChosen.length, 'selected session')}.`}
        </Alert>
      ) : null}

      {sandbox ? (
        !canConfigure ? (
          !setup ? (
            <div id="sandbox-setup-card">
              <Alert tone="info">
                Ask an organization admin to configure the replay environment before starting a study.
              </Alert>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-border bg-surface px-4 py-2.5 text-[13px] shadow-card">
              <span className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
                Replay environment
              </span>
              <Badge tone={setup.checkError ? 'warn' : 'primary'}>{SANDBOX_PROVIDER_NAMES[setup.provider]}</Badge>
              <span className="text-muted-fg">
                {setup.miningModel ? (
                  <>
                    Prep & grading:{' '}
                    <span className="font-mono text-[12px] text-fg">{shortModel(setup.miningModel)}</span>
                  </>
                ) : (
                  'Preparation & grading model not configured'
                )}
                {setup.judges.length ? (
                  <>
                    {' '}
                    · Judges:{' '}
                    <span className="font-mono text-[12px] text-fg">{setup.judges.map(shortModel).join(', ')}</span>
                  </>
                ) : null}
                {' · '}
                {readyRepos > 0 ? `${plural(readyRepos, 'repo image')} ready` : 'Images built on first study'}
                {setup.checkError ? ` · ${setup.checkError}` : ''}
              </span>
            </div>
          )
        ) : showFullInfra ? (
          <div className="flex flex-col gap-3">
            {setup && !infraNeedsAttention ? (
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
                  Replay configuration
                </span>
                <Button size="sm" variant="ghost" onClick={() => setInfraOpen(false)}>
                  Collapse
                </Button>
              </div>
            ) : null}
            <SandboxPanel shown={sandbox} onChange={setSandbox} />
            {setup ? <SandboxImage shown={recipes} onChange={setRecipes} /> : null}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-border bg-surface px-4 py-2.5 text-[13px] shadow-card">
            <span className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
              Replay environment
            </span>
            <Badge tone="primary">{SANDBOX_PROVIDER_NAMES[setup!.provider]}</Badge>
            <span className="text-muted-fg">
              Prep & grading:{' '}
              <span className="font-mono text-[12px] text-fg">{shortModel(setup!.miningModel ?? '')}</span>
              {setup!.judges.length ? (
                <>
                  {' '}
                  · Judges:{' '}
                  <span className="font-mono text-[12px] text-fg">{setup!.judges.map(shortModel).join(', ')}</span>
                </>
              ) : null}
              {' · '}
              {readyRepos > 0 ? `${plural(readyRepos, 'repo image')} ready` : 'Images built on first study'}
            </span>
            <Button size="sm" variant="outline" className="ml-auto" onClick={() => setInfraOpen(true)}>
              Configure
            </Button>
          </div>
        )
      ) : null}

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
          <TableSkeleton rows={5} cols={7} />
        )
      ) : !rows.length ? (
        <Card>
          <div className="flex flex-col items-center gap-2.5 px-6 py-10 text-center">
            <div className="font-heading text-[16px] font-semibold text-fg">No studies yet</div>
            <p className="max-w-[460px] text-[13.5px] text-muted-fg">
              {sandbox && !sandbox.setup
                ? canConfigure
                  ? 'Configure your replay sandboxes and preparation model above to start benchmarking sessions.'
                  : 'Ask an organization admin to configure the replay environment before starting a study.'
                : 'Pick one or more recorded coding sessions and compare candidate models or signal-based routing configs side by side.'}
            </p>
            {(!sandbox || sandbox.setup) && (
              <Button size="sm" className="mt-1" onClick={() => setCreating(true)}>
                + New study
              </Button>
            )}
          </div>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <CardHeader className="gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex flex-col gap-0.5">
              <CardTitle className="text-[16px]">Studies</CardTitle>
              <CardDescription>
                {filtered.length === rows.length
                  ? plural(rows.length, 'study', 'studies')
                  : `${filtered.length} of ${plural(rows.length, 'study', 'studies')}`}{' '}
                · {money(totalSpend)} total spend
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <Seg options={STATUS_FILTERS} value={statusFilter} onChange={setStatusFilter} />
              <Input
                aria-label="Search studies"
                placeholder="Search studies or models…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="w-[220px]"
              />
            </div>
          </CardHeader>
          {!filtered.length ? (
            <p className="px-5 py-8 text-center text-[13.5px] text-muted-fg">No studies match the current filters.</p>
          ) : (
            <div className="max-h-[calc(100vh-290px)] overflow-auto">
              <table className="w-full border-collapse text-[13.5px]">
                <thead>
                  <tr>
                    <SortTh label="Study" active={sort === 'label'} dir={dir} onClick={() => toggleSort('label')} />
                    <th className={cn(th, 'sticky top-0 z-10')}>Candidates</th>
                    <th className={cn(th, 'sticky top-0 z-10')}>Baseline</th>
                    <th className={cn(th, 'sticky top-0 z-10')}>Top result</th>
                    <th className={cn(th, 'sticky top-0 z-10 text-right')}>Sessions</th>
                    <th className={cn(th, 'sticky top-0 z-10 text-right')}>Runs</th>
                    <SortTh
                      label="Spent"
                      align="right"
                      active={sort === 'spent'}
                      dir={dir}
                      onClick={() => toggleSort('spent')}
                    />
                    <SortTh label="Status" active={sort === 'status'} dir={dir} onClick={() => toggleSort('status')} />
                    <SortTh
                      label="Created"
                      active={sort === 'created'}
                      dir={dir}
                      onClick={() => toggleSort('created')}
                    />
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((s) => {
                    const bySignals = isSignalStudy(s)
                    return (
                      <tr
                        key={s.id}
                        className="cursor-pointer hover:bg-muted [&:last-child>td]:border-b-0"
                        onClick={() => onOpen(s.id)}
                      >
                        <td className={cn(td, 'max-w-[260px]')}>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-medium text-primary" title={s.label}>
                              {s.label}
                            </span>
                            {bySignals ? <Tag className="text-[11px]">Signal routing</Tag> : null}
                          </div>
                        </td>
                        <td
                          className={cn(td, 'max-w-[280px] text-muted-fg')}
                          title={s.tries.map(shortLabel).join('\n')}
                        >
                          {s.tries.slice(0, 3).map((t, i) => (
                            <div key={i} className="truncate font-mono text-[12.5px]">
                              {shortLabel(t)}
                            </div>
                          ))}
                          {s.tries.length > 3 ? <div className="text-[12px]">+{s.tries.length - 3} more</div> : null}
                        </td>
                        <td className={cn(td, 'font-mono text-[12.5px]')}>
                          {s.baselineModel ? (
                            shortModel(s.baselineModel)
                          ) : (
                            <span className="font-sans">Current routing</span>
                          )}
                        </td>
                        <td className={cn(td, 'max-w-[240px]')}>
                          <OutcomeCell outcome={s.outcome} />
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>
                          {s.sessionsKept} / {s.sessionsWanted}
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>
                          {s.runsDone} / {s.runs}
                          {s.runsFailed ? (
                            <span className="font-sans text-[12px] text-danger"> · {s.runsFailed} failed</span>
                          ) : null}
                          {s.runsReused ? (
                            <span className="font-sans text-[12px] text-muted-fg"> · {s.runsReused} reused</span>
                          ) : null}
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>{money(s.spentUsd)}</td>
                        <td className={td}>
                          <StudyStatusBadge status={s.status} />
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-muted-fg')}>{day(s.createdAt)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </div>
  )
}

function OutcomeCell({ outcome }: { outcome: StudyListOutcome | null }) {
  if (!outcome) return <span className="text-subtle">—</span>
  const [callText, tone] = OUTCOME_CALL[outcome.call]
  const delta = costDeltaText(outcome.savings)
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Pill tone={tone}>{callText}</Pill>
        <span className="font-mono text-[12px] text-muted-fg">{signed(outcome.gap)}</span>
        {delta ? (
          <span
            className={cn(
              'text-[12px]',
              delta.tone === 'good' ? 'text-primary' : delta.tone === 'bad' ? 'text-danger' : 'text-muted-fg',
            )}
          >
            · {delta.text}
          </span>
        ) : null}
      </div>
      <div className="truncate font-mono text-[11.5px] text-muted-fg" title={shortLabel(outcome.label)}>
        {shortLabel(outcome.label)}
      </div>
    </div>
  )
}
