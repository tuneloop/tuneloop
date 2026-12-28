/**
 * Study detail page (`/benchmarks?study=<id>`):
 * - 4-tile KPI strip (omitting routing-only noise on model-only studies)
 * - State-aware Pipeline steps (near top while live/failed; collapsed below Sessions once done)
 * - Unified sortable `Results` card (merging Against the baseline, Leaderboard, and Configs)
 * - Interactive `Quality vs. cost` scatter card
 * - Scrollable, sortable, filterable `Sessions` matrix with named model/config headers
 */
import { useEffect, useMemo, useState } from 'react'
import { studies as studiesApi, type Study, type StudySession } from '@/lib/api'
import { MAX_STUDY_CONFIGS, entryName } from '@/lib/study-rule'
import { Alert, Badge } from '@/components/ui/misc'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input } from '@/components/ui/input'
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import { Tile } from '@/components/ui/tile'
import { isAdmin } from '@/lib/roles'
import { navigate } from '@/router'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'
import { costDeltaText, QualityCost, signed } from '../benchmarks/Judging'
import { HARNESS_LABEL, FOLD } from '../benchmarks/sides'
import {
  PageHead,
  Pill,
  POLL_MS,
  Reconnecting,
  ScoreBar,
  SortTh,
  TableSkeleton,
  Tag,
  day,
  duration,
  money,
  moneyRange,
  plural,
  rangeText,
  scoreTone,
  td,
  th,
  transient,
} from '../benchmarks/parts'
import type { StudyTab } from '../SessionReplay'
import { getCachedStudy, setCachedStudy } from './cache'
import {
  PrepProgress,
  RunProgress,
  StudyStatusBadge,
  StudyStepsList,
  addable,
  candidatePlural,
  flagName,
  live,
  prepStatusLabel,
  runStatusLabel,
  runTone,
  shortModel,
  studyUnitNoun,
} from './parts'
import { AddConfigs } from './AddConfigs'
import { AddSessions } from './AddSessions'
import { configColumnHeader, isSignalStudy, resultRows, studyView, type ResultRow } from './results'
import { RubricsView } from './Rubrics'

const TABS: ReadonlyArray<{ value: StudyTab; label: string }> = [
  { value: 'results', label: 'Results' },
  { value: 'grading', label: 'Grading' },
]

const DROPPED: Record<string, string> = {
  untouched: '0 turns re-routed by the rule',
  no_start: 'starting commit not found in repositories',
  too_long: 'exceeded message limit',
}

type ResultSort = 'elo' | 'score' | 'cost' | 'time' | 'sessions'
type SessionFilter = 'all' | 'attention' | 'ready'
const SESSION_FILTERS: ReadonlyArray<{ value: SessionFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'attention', label: 'Needs attention' },
  { value: 'ready', label: 'Completed' },
]

function sessionNeedsAttention(s: StudySession): boolean {
  if (s.prep === 'failed') return true
  return Object.values(s.runs).some((r) => r.status === 'error' || (r.score !== null && r.score < 0.4))
}

function sessionCompleted(s: StudySession, configCount: number): boolean {
  if (s.prep !== 'ok') return false
  const runs = Object.values(s.runs)
  return runs.length >= configCount && runs.every((r) => r.status === 'ok' || r.status === 'reused')
}

export function StudyPage({
  id,
  tab,
  onTabChange,
  welcome = false,
  onDismissWelcome,
  onBack,
  onSession,
  onRun,
}: {
  id: string
  tab: StudyTab
  onTabChange: (next: StudyTab) => void
  welcome?: boolean
  onDismissWelcome?: () => void
  onBack: () => void
  onSession: (session: string) => void
  onRun: (run: string) => void
}) {
  const { me } = useSession()
  const [study, setStudy] = useState<Study | null>(() => getCachedStudy(id))
  const [error, setError] = useState<Error | null>(null)
  const [cancelError, setCancelError] = useState<Error | null>(null)
  const [reload, setReload] = useState(0)
  const [adding, setAdding] = useState<'sessions' | 'configs' | null>(null)

  const [resSort, setResSort] = useState<ResultSort>('elo')
  const [resDir, setResDir] = useState<'asc' | 'desc'>('desc')

  const [sessFilter, setSessFilter] = useState<SessionFilter>('all')
  const [sessRepos, setSessRepos] = useState<string[]>([])
  const [sessQ, setSessQ] = useState('')
  const [sessSort, setSessSort] = useState<string>('started')
  const [sessDir, setSessDir] = useState<'asc' | 'desc'>('desc')

  useEffect(() => {
    setStudy(getCachedStudy(id))
    setError(null)
    let on = true
    let timer: number | undefined
    const load = () =>
      studiesApi
        .get(id)
        .then((res) => {
          if (!on) return
          setCachedStudy(res.study)
          setStudy(res.study)
          setError(null)
          if (live(res.study.status)) timer = window.setTimeout(load, POLL_MS)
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
  }, [id, reload])

  async function cancel() {
    setCancelError(null)
    try {
      await studiesApi.cancel(id)
      setReload((n) => n + 1)
    } catch (e) {
      setCancelError(e as Error)
    }
  }

  function added() {
    setAdding(null)
    setReload((n) => n + 1)
  }

  const v = useMemo(() => (study ? studyView(study) : null), [study])
  const unifiedRows = useMemo(() => (study ? resultRows(study) : []), [study])

  const sortedResults = useMemo(() => {
    const mult = resDir === 'asc' ? 1 : -1
    const val = (r: ResultRow): number => {
      if (resSort === 'score') return r.meanScore ?? -Infinity
      if (resSort === 'cost') return r.costPerSession ?? Infinity
      if (resSort === 'time') return r.secondsPerSession ?? Infinity
      if (resSort === 'sessions') return r.sessions
      return r.elo ?? -Infinity
    }
    return [...unifiedRows].sort((a, b) => (val(a) - val(b)) * mult || a.index - b.index)
  }, [unifiedRows, resSort, resDir])

  const repoOptions = useMemo(() => {
    if (!study) return []
    const repos = [...new Set(study.sessions.map((s) => s.repo).filter((r): r is string => Boolean(r)))].sort()
    return repos.map((r) => ({ value: r, label: r }))
  }, [study])

  const filteredSessions = useMemo(() => {
    if (!study) return []
    const needle = sessQ.trim().toLowerCase()
    const matching = study.sessions.filter((s) => {
      if (sessFilter === 'attention' && !sessionNeedsAttention(s)) return false
      if (sessFilter === 'ready' && !sessionCompleted(s, study.configs.length)) return false
      if (sessRepos.length && (!s.repo || !sessRepos.includes(s.repo))) return false
      if (!needle) return true
      return (
        (s.title ?? '').toLowerCase().includes(needle) ||
        (s.firstPrompt ?? '').toLowerCase().includes(needle) ||
        s.sessionId.toLowerCase().includes(needle) ||
        (s.repo ?? '').toLowerCase().includes(needle)
      )
    })
    const mult = sessDir === 'asc' ? 1 : -1
    return [...matching].sort((a, b) => {
      if (sessSort === 'title') return (a.title || a.sessionId).localeCompare(b.title || b.sessionId) * mult
      if (sessSort === 'repo') return (a.repo ?? '').localeCompare(b.repo ?? '') * mult
      if (sessSort === 'touched') {
        const ra = a.turns ? (a.touched ?? 0) / a.turns : 0
        const rb = b.turns ? (b.touched ?? 0) / b.turns : 0
        return (ra - rb) * mult
      }
      if (sessSort.startsWith('cfg:')) {
        const cfgId = sessSort.slice(4)
        const sa = a.runs[cfgId]?.score ?? -1
        const sb = b.runs[cfgId]?.score ?? -1
        return (sa - sb) * mult
      }
      const ta = a.startedAt ? Date.parse(a.startedAt) : 0
      const tb = b.startedAt ? Date.parse(b.startedAt) : 0
      return (ta - tb) * mult
    })
  }, [study, sessFilter, sessRepos, sessQ, sessSort, sessDir])

  if (!study || !v) {
    return error ? (
      <div className="flex flex-col gap-4">
        <PageHead trail={[{ label: 'Benchmarks', go: onBack }]} title="Could not load study" />
        <Alert>{error.message}</Alert>
      </div>
    ) : (
      <div className="flex flex-col gap-5">
        <PageHead trail={[{ label: 'Benchmarks', go: onBack }]} title="Loading study…" />
        <TableSkeleton rows={4} cols={4} />
        <TableSkeleton rows={6} cols={5} />
      </div>
    )
  }

  const bySignals = isSignalStudy(study)
  const canManage = Boolean(me && (isAdmin(me.user.role) || study.createdBy === me.user.id))
  const candidates = study.configs.filter((c) => c.role === 'candidate')
  const rated = Object.keys(v.combined).length > 0
  const dropped = Object.entries(study.dropped)
  const skippedForLength = study.dropped.too_long ?? 0
  const droppedReason = (why: string) =>
    why === 'too_long' && study.maxMessages !== null
      ? `over ${plural(study.maxMessages, 'message')}`
      : (DROPPED[why] ?? why)
  const droppedSummary = dropped.length
    ? [dropped.map(([why, n]) => `${plural(n, 'session')} skipped (${droppedReason(why)})`).join(' · ')]
    : []
  const rubrics = study.settings.rubrics
  const showing: StudyTab = rubrics ? tab : 'results'
  const showStepsTop = live(study.status) || study.status === 'failed'
  const hasAttentionSessions = study.sessions.some(sessionNeedsAttention)
  const showPrepCol = live(study.status) || study.sessions.some((s) => s.prep !== 'ok')
  const canAddToStudy = canManage && addable(study.status)
  const atCandidateCap = candidates.length >= MAX_STUDY_CONFIGS
  const candidateCapTip = atCandidateCap
    ? `Studies support up to ${MAX_STUDY_CONFIGS} candidates besides the baseline`
    : undefined

  function toggleResSort(next: ResultSort) {
    if (resSort === next) setResDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setResSort(next)
      setResDir(next === 'cost' || next === 'time' ? 'asc' : 'desc')
    }
  }

  function toggleSessSort(next: string) {
    if (sessSort === next) setSessDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSessSort(next)
      setSessDir(next === 'title' || next === 'repo' ? 'asc' : 'desc')
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHead
        trail={[{ label: 'Benchmarks', go: onBack }]}
        title={study.label}
        chips={
          <>
            <StudyStatusBadge status={study.status} />
            {bySignals ? <Tag>Signal routing</Tag> : null}
            {error && transient(error) ? <Reconnecting /> : null}
          </>
        }
        facts={[
          candidatePlural(bySignals, candidates.length),
          study.baselineModel ? `Baseline: ${shortModel(study.baselineModel)}` : 'Baseline: current routing',
          study.sessionsWanted > study.sessionsChosen ? rangeText(study.since, study.until) : 'Chosen sessions only',
          ...(study.sessionsWanted > study.sessionsChosen && study.maxMessages !== null
            ? [`≤ ${plural(study.maxMessages, 'message')}`]
            : []),
          ...(study.force ? ['Fresh runs (cache off)'] : []),
          `Created ${day(study.createdAt)}`,
        ]}
        actions={
          canManage ? (
            <>
              {addable(study.status) ? (
                <>
                  <Button size="sm" variant="outline" onClick={() => setAdding('sessions')}>
                    + Add sessions
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={atCandidateCap}
                    title={candidateCapTip}
                    onClick={() => setAdding('configs')}
                  >
                    {bySignals ? '+ Add routing configs' : '+ Add models'}
                  </Button>
                </>
              ) : null}
              {live(study.status) ? (
                <ConfirmButton idle="Cancel study" armed="Cancel it?" onConfirm={() => void cancel()} danger />
              ) : null}
            </>
          ) : null
        }
      />
      {adding === 'sessions' ? <AddSessions study={study} onClose={() => setAdding(null)} onAdded={added} /> : null}
      {adding === 'configs' ? <AddConfigs study={study} onClose={() => setAdding(null)} onAdded={added} /> : null}

      {welcome ? (
        <Alert tone="info">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex max-w-[760px] flex-col gap-1">
              <span className="font-semibold">Your first study is running</span>
              <span>
                Tuneloop is preparing an isolated repository environment, replaying your session under each model, and
                grading the results side by side. This runs in the background — while it finishes, you can also{' '}
                <button
                  type="button"
                  onClick={() => navigate('/gateway/keys')}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  connect your coding agents to the Gateway
                </button>{' '}
                to capture future sessions automatically.
              </span>
            </div>
            {onDismissWelcome && (
              <button
                type="button"
                onClick={onDismissWelcome}
                className="shrink-0 text-[12px] text-muted-fg hover:text-fg"
              >
                Dismiss
              </button>
            )}
          </div>
        </Alert>
      ) : null}

      {cancelError ? <Alert>{cancelError.message}</Alert> : null}
      {study.error ? <Alert>{study.error}</Alert> : null}
      {study.shortReason ? (
        <Alert tone="info">Fewer sessions matched than requested: {study.shortReason}.</Alert>
      ) : null}

      {rubrics ? (
        <div>
          <Seg options={TABS} value={showing} onChange={onTabChange} />
        </div>
      ) : null}

      {showing === 'grading' && rubrics ? <RubricsView rubrics={rubrics} /> : null}

      {showing === 'results' ? (
        <>
          <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
            <Tile
              label="Sessions"
              value={`${study.sessionsKept} / ${study.sessionsWanted}`}
              sub={
                [
                  study.sessionsChosen ? `${study.sessionsChosen} chosen` : null,
                  skippedForLength ? `${skippedForLength} skipped for length` : null,
                  bySignals && study.sessionsLabelled ? `${study.sessionsLabelled} checked` : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || 'Selected for replay'
              }
            />
            <Tile
              label="Runs"
              value={`${study.runsDone} / ${study.runs}`}
              sub={
                [
                  study.runsFailed ? `${study.runsFailed} failed` : null,
                  study.runsReused ? `${study.runsReused} reused` : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || 'Completed / total'
              }
            />
            <Tile
              label="Judged"
              value={`${study.judging.judged} / ${study.judging.comparisons}`}
              sub={
                study.judging.failed
                  ? `${study.judging.failed} failed · ${money(study.judging.costUsd)}`
                  : study.judging.comparisons
                    ? `${money(study.judging.costUsd)} judge spend`
                    : study.status === 'judging' || study.status === 'done'
                      ? 'No pairs to compare'
                      : 'Runs once replays finish'
              }
            />
            <Tile
              label="Spent"
              tone="primary"
              value={money(study.spentUsd)}
              sub={
                [
                  study.estimate.lowUsd !== null &&
                  study.estimate.highUsd !== null &&
                  study.estimate.lowUsd < study.estimate.highUsd
                    ? `of ${moneyRange(study.estimate.lowUsd, study.estimate.highUsd)} est.`
                    : null,
                  bySignals && study.selectCostUsd > 0 ? `${money(study.selectCostUsd)} signal check` : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || 'Total API spend'
              }
            />
          </div>

          {showStepsTop ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-[16px]">Pipeline steps</CardTitle>
                <CardDescription>
                  Live progress in order · one-time setup steps are reused automatically on later studies
                </CardDescription>
              </CardHeader>
              <CardBody className="pt-3">
                <StudyStepsList steps={study.steps} bySignals={bySignals} />
              </CardBody>
            </Card>
          ) : null}

          <ResultsTableCard
            rows={sortedResults}
            colors={v.colors}
            bySignals={bySignals}
            rated={rated}
            isLive={live(study.status)}
            sort={resSort}
            dir={resDir}
            onSort={toggleResSort}
            onAddConfigs={canAddToStudy ? () => setAdding('configs') : undefined}
            atCandidateCap={atCandidateCap}
            candidateCapTip={candidateCapTip}
          />

          {rated || study.results.stats.length ? <QualityCost v={v} /> : null}

          <Card className="overflow-hidden">
            <CardHeader className="gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
              <div className="flex flex-col gap-0.5">
                <CardTitle className="text-[16px]">Sessions</CardTitle>
                <CardDescription>
                  {study.sessions.length
                    ? [
                        filteredSessions.length === study.sessions.length
                          ? plural(study.sessions.length, 'session')
                          : `${filteredSessions.length} of ${plural(study.sessions.length, 'session')}`,
                        'click a score pill to inspect that run, or a session title to compare all runs',
                        ...droppedSummary,
                      ].join(' · ')
                    : [study.status === 'selecting' ? 'Picking sessions…' : 'No sessions kept', ...droppedSummary].join(
                        ' · ',
                      )}
                </CardDescription>
              </div>
              {study.sessions.length > 0 || canAddToStudy ? (
                <div className="flex flex-wrap items-center gap-2.5">
                  {study.sessions.length > 0 && (hasAttentionSessions || live(study.status)) ? (
                    <Seg options={SESSION_FILTERS} value={sessFilter} onChange={setSessFilter} />
                  ) : null}
                  {repoOptions.length > 1 ? (
                    <div className="w-[190px]">
                      <MultiSelect
                        all="All repositories"
                        noun="repos"
                        options={repoOptions}
                        value={sessRepos}
                        onChange={setSessRepos}
                      />
                    </div>
                  ) : null}
                  {study.sessions.length > 4 ? (
                    <Input
                      aria-label="Search study sessions"
                      placeholder="Search sessions…"
                      value={sessQ}
                      onChange={(e) => setSessQ(e.target.value)}
                      className="w-[190px]"
                    />
                  ) : null}
                  {canAddToStudy ? (
                    <Button size="sm" variant="outline" onClick={() => setAdding('sessions')}>
                      + Add sessions
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </CardHeader>

            {!study.sessions.length ? (
              <p className="px-5 py-6 text-[13.5px] text-muted-fg">
                {study.status === 'selecting'
                  ? 'Selecting and preparing sessions…'
                  : 'No sessions were kept for this study.'}
              </p>
            ) : !filteredSessions.length ? (
              <p className="px-5 py-6 text-center text-[13.5px] text-muted-fg">
                No sessions match the current filters.
              </p>
            ) : (
              <div className="max-h-[520px] overflow-auto">
                <table className="w-full border-collapse text-[13.5px]">
                  <thead>
                    <tr>
                      <SortTh
                        label="Session"
                        active={sessSort === 'title'}
                        dir={sessDir}
                        onClick={() => toggleSessSort('title')}
                      />
                      <th className={cn(th, 'sticky top-0 z-10')}>Agent</th>
                      <SortTh
                        label="Repo"
                        active={sessSort === 'repo'}
                        dir={sessDir}
                        onClick={() => toggleSessSort('repo')}
                      />
                      <SortTh
                        label="Started"
                        active={sessSort === 'started'}
                        dir={sessDir}
                        onClick={() => toggleSessSort('started')}
                      />
                      {bySignals ? (
                        <SortTh
                          label="Re-routed turns"
                          align="right"
                          title="Turns in the original session routed to a different model than the baseline"
                          active={sessSort === 'touched'}
                          dir={sessDir}
                          onClick={() => toggleSessSort('touched')}
                        />
                      ) : null}
                      {showPrepCol ? <th className={cn(th, 'sticky top-0 z-10')}>Prep</th> : null}
                      <th className={cn(th, 'sticky top-0 z-10')}>Original changes</th>
                      {study.configs.map((c, i) => {
                        const hdr = configColumnHeader(c, i, study.configs, bySignals)
                        const key = `cfg:${c.id}`
                        return (
                          <SortTh
                            key={c.id}
                            active={sessSort === key}
                            dir={sessDir}
                            title={c.label}
                            onClick={() => toggleSessSort(key)}
                            label={
                              <span className="flex flex-col items-start leading-tight">
                                <span className="font-mono text-[11.5px] normal-case tracking-normal text-fg">
                                  {hdr.title}
                                </span>
                                {hdr.sub ? (
                                  <span className="max-w-[130px] truncate font-mono text-[10.5px] font-normal normal-case tracking-normal text-muted-fg">
                                    {hdr.sub}
                                  </span>
                                ) : null}
                              </span>
                            }
                          />
                        )
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSessions.map((s) => (
                      <tr key={s.sessionId} className="hover:bg-muted/40 [&:last-child>td]:border-b-0">
                        <td className={cn(td, 'max-w-[300px]')}>
                          <div className="flex items-center gap-1.5">
                            {s.openable !== false ? (
                              <button
                                type="button"
                                onClick={() => onSession(s.sessionId)}
                                className="block min-w-0 truncate text-left font-medium text-primary hover:underline"
                                title={s.firstPrompt ?? s.title ?? s.sessionId}
                              >
                                {s.title || s.sessionId}
                              </button>
                            ) : (
                              <span
                                className="block min-w-0 truncate italic text-muted-fg"
                                title="Prompts, diffs, and replay transcripts are only visible to the session's owner, their team lead, or an admin"
                              >
                                Teammate session
                              </span>
                            )}
                            {s.chosen ? <Tag className="shrink-0 text-[10.5px]">Chosen</Tag> : null}
                          </div>
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-[13px]')}>
                          {HARNESS_LABEL[s.harness] ?? s.harness}
                        </td>
                        <td className={cn(td, 'font-mono text-[12.5px] text-muted-fg')}>{s.repo ?? '—'}</td>
                        <td className={cn(td, 'whitespace-nowrap text-muted-fg')}>{day(s.startedAt)}</td>
                        {bySignals ? (
                          <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>
                            {s.touched ?? 0} / {s.turns ?? 0}
                            {s.turns ? (
                              <span className="text-muted-fg">
                                {' '}
                                · {Math.round((100 * (s.touched ?? 0)) / s.turns)}%
                              </span>
                            ) : null}
                          </td>
                        ) : null}
                        {showPrepCol ? (
                          <td className={td} title={s.openable !== false ? (s.prepError ?? undefined) : undefined}>
                            <Pill tone={runTone(s.prep)}>{prepStatusLabel(s.prep)}</Pill>
                            {s.prepProgress ? <PrepProgress progress={s.prepProgress} /> : null}
                          </td>
                        ) : null}
                        <td className={td}>
                          <ReferenceMark reference={s.reference} openable={s.openable !== false} />
                        </td>
                        {study.configs.map((c) => {
                          const run = s.runs[c.id]
                          const runTip =
                            run &&
                            ([
                              run.verdict,
                              run.reason,
                              run.reusedFrom ? `Reused from ${run.reusedFrom.studyLabel}` : null,
                            ]
                              .filter(Boolean)
                              .join(' · ') ||
                              undefined)
                          const runPill = run ? (
                            <>
                              {run.score !== null ? (
                                <Pill tone={scoreTone(run.score)}>{Math.round(run.score * 100)}</Pill>
                              ) : (
                                <Pill tone={runTone(run.status)}>{runStatusLabel(run.status)}</Pill>
                              )}
                              {run.reusedFrom ? (
                                <span className="text-[11px] text-subtle" aria-label="Reused">
                                  ↺
                                </span>
                              ) : null}
                            </>
                          ) : null
                          return (
                            <td key={c.id} className={td}>
                              {run ? (
                                <>
                                  {s.openable !== false ? (
                                    <button
                                      type="button"
                                      onClick={() => onRun(run.id)}
                                      title={runTip}
                                      className="inline-flex items-center gap-1 hover:opacity-80"
                                    >
                                      {runPill}
                                    </button>
                                  ) : (
                                    <span
                                      className="inline-flex items-center gap-1"
                                      title="Replay transcripts are only visible to the session's owner, their team lead, or an admin"
                                    >
                                      {runPill}
                                    </span>
                                  )}
                                  {run.progress ? <RunProgress progress={run.progress} short /> : null}
                                </>
                              ) : (
                                <span className="text-subtle">—</span>
                              )}
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {!showStepsTop ? (
            <details className="rounded-panel border border-border bg-surface px-5 py-3.5 shadow-card">
              <summary className="cursor-pointer font-heading text-[15px] font-semibold text-fg">
                Pipeline steps{' '}
                <span className="ml-2 font-sans text-[12.5px] font-normal text-muted-fg">
                  {study.status === 'done' ? 'Completed · click to view step timings' : 'Click to view step timings'}
                </span>
              </summary>
              <div className="mt-3">
                <StudyStepsList steps={study.steps} bySignals={bySignals} />
              </div>
            </details>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

function ReferenceMark({
  reference: ref,
  openable = true,
}: {
  reference: Study['sessions'][number]['reference']
  openable?: boolean
}) {
  if (!ref) return <span className="text-subtle">—</span>
  const summary = ref.empty
    ? 'No file changes'
    : plural(ref.files, 'file') + (ref.checkouts > 1 ? ` (${ref.checkouts} branches)` : '')
  if (!ref.flags.length) {
    return (
      <span
        className="whitespace-nowrap text-[12.5px] text-muted-fg"
        title={openable ? (ref.empty ?? undefined) : undefined}
      >
        {summary}
      </span>
    )
  }
  const flagSummary = openable
    ? ref.flags.map((f) => (f.why ? `${flagName(f.kind)}: ${f.why}` : flagName(f.kind))).join('\n')
    : undefined
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="whitespace-nowrap text-[12.5px] text-muted-fg">{summary}</span>
      <span title={flagSummary}>
        <Pill tone="mid">{plural(ref.flags.length, 'note')}</Pill>
      </span>
    </div>
  )
}

const CALL_PILL: Record<Exclude<ResultRow['call'], 'baseline'>, [string, 'good' | 'mid' | 'bad' | 'none']> = {
  better: ['Better', 'good'],
  worse: ['Worse', 'bad'],
  unclear: ['No clear difference', 'mid'],
  unrated: ['Not rated', 'none'],
}

function ResultsTableCard({
  rows,
  colors,
  bySignals,
  rated,
  isLive,
  sort,
  dir,
  onSort,
  onAddConfigs,
  atCandidateCap = false,
  candidateCapTip,
}: {
  rows: ResultRow[]
  colors: Map<string, string>
  bySignals: boolean
  rated: boolean
  isLive: boolean
  sort: ResultSort
  dir: 'asc' | 'desc'
  onSort: (next: ResultSort) => void
  onAddConfigs?: () => void
  atCandidateCap?: boolean
  candidateCapTip?: string
}) {
  return (
    <Card className="overflow-hidden">
      <CardHeader className="gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-col gap-0.5">
          <CardTitle className="text-[16px]">Results</CardTitle>
          <CardDescription>
            {rated
              ? `Combined rating (baseline = 1000) with 90% confidence intervals, rubric scores, and session spend${isLive ? ' · ratings update once active runs finish' : ''}`
              : 'Ratings and pairwise verdicts appear once runs finish and are judged'}
          </CardDescription>
        </div>
        {onAddConfigs ? (
          <Button size="sm" variant="outline" disabled={atCandidateCap} title={candidateCapTip} onClick={onAddConfigs}>
            {bySignals ? '+ Add routing configs' : '+ Add models'}
          </Button>
        ) : null}
      </CardHeader>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[13.5px]">
          <thead>
            <tr>
              <th className={th}>{studyUnitNoun(bySignals)}</th>
              <th className={th}>vs. Baseline</th>
              <SortTh label="Rating" align="right" active={sort === 'elo'} dir={dir} onClick={() => onSort('elo')} />
              <SortTh label="Avg score" active={sort === 'score'} dir={dir} onClick={() => onSort('score')} />
              <SortTh
                label="Spend / session"
                align="right"
                active={sort === 'cost'}
                dir={dir}
                onClick={() => onSort('cost')}
              />
              <SortTh
                label="Avg time"
                align="right"
                active={sort === 'time'}
                dir={dir}
                onClick={() => onSort('time')}
              />
              <SortTh
                label="Sessions"
                align="right"
                active={sort === 'sessions'}
                dir={dir}
                onClick={() => onSort('sessions')}
              />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const delta = costDeltaText(r.savings)
              const ratingHover =
                r.elo !== null
                  ? [
                      `Combined rating: ${r.elo}`,
                      r.pairwiseElo !== null ? `Pairwise judge: ${r.pairwiseElo}` : null,
                      r.perCellElo !== null ? `Rubric score: ${r.perCellElo}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : undefined
              return (
                <tr key={r.id} className="[&:last-child>td]:border-b-0">
                  <td className={cn(td, 'max-w-[380px]')}>
                    <div className="flex flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ background: colors.get(r.id) ?? FOLD }}
                        />
                        {bySignals && r.role === 'candidate' ? (
                          <span className="font-mono text-[12px] font-semibold text-muted-fg">#{r.index}</span>
                        ) : null}
                        <span className="font-mono text-[13px] font-medium text-fg">{r.label}</span>
                        {r.role === 'baseline' ? <Badge>Baseline</Badge> : null}
                      </div>
                      {bySignals && r.lists && r.lists.rules.length > 0 ? (
                        <div className="pl-4 text-[11.5px] text-muted-fg">
                          {r.lists.rules.map((rule, idx) => (
                            <div key={idx} className="truncate font-mono">
                              {entryName(rule.match)} → {rule.models.map(shortModel).join(', ')}
                            </div>
                          ))}
                          {r.lists.default.length ? (
                            <div className="truncate font-mono">
                              default → {r.lists.default.map(shortModel).join(', ')}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </td>
                  <td className={td}>
                    {r.call === 'baseline' ? (
                      <span className="text-[12.5px] text-muted-fg">Reference (1000)</span>
                    ) : (
                      <Pill tone={CALL_PILL[r.call][1]}>{CALL_PILL[r.call][0]}</Pill>
                    )}
                  </td>
                  <td className={cn(td, 'whitespace-nowrap text-right font-mono')} title={ratingHover}>
                    {r.elo !== null ? (
                      <div className="flex flex-col items-end leading-snug">
                        <span>
                          <span className="font-semibold text-fg">{r.elo}</span>
                          {r.role === 'candidate' && r.gap !== null ? (
                            <span className="ml-1.5 text-[12px] text-muted-fg">({signed(r.gap)})</span>
                          ) : null}
                        </span>
                        {r.low !== null && r.high !== null && r.high > r.low ? (
                          <span className="text-[11.5px] text-muted-fg">
                            [{r.low}, {r.high}]
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </td>
                  <td className={td}>
                    <ScoreBar score={r.meanScore} />
                  </td>
                  <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>
                    {r.costPerSession !== null ? (
                      <div className="flex flex-col items-end leading-snug">
                        <span>{money(r.costPerSession)}</span>
                        {delta ? (
                          <span
                            className={cn(
                              'font-sans text-[11.5px]',
                              delta.tone === 'good'
                                ? 'text-primary'
                                : delta.tone === 'bad'
                                  ? 'text-danger'
                                  : 'text-muted-fg',
                            )}
                          >
                            {delta.text}
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </td>
                  <td className={cn(td, 'whitespace-nowrap text-right font-mono text-[12.5px]')}>
                    {duration(r.secondsPerSession)}
                  </td>
                  <td className={cn(td, 'whitespace-nowrap text-right font-mono')}>
                    {r.sessions ? r.sessions : <span className="text-subtle">—</span>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </Card>
  )
}
