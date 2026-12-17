/**
 * Sessions tab (`docs/internal/sessions-ux.md`):
 *
 * - Two-row filter header aligned with `Metrics` and `Artifacts`: global scope
 *   bar (`WindowPicker` defaulting to `30d` + role-appropriate `Team` / `Person`
 *   pickers or scope `<Badge>`), plus URL-synced `Source` (`All | Gateway |
 *   Imported`), `Agent`, `Repository`, and `Search` controls.
 * - Scrollable `<Card>` table with fixed `<colgroup>` widths, sticky sortable
 *   headers (`Started`, `Spend`), two-line `Session` cells (`repo · models ·
 *   tool calls · duration`), proportional spend bars, and an in-memory query
 *   cache for instant Back navigation.
 * - Multi-session selection with a contextual `<CardHeader>` action bar
 *   (`Try models or routing configs on N sessions →` → `/benchmarks?sessions=…`),
 *   paired with matching actions inside the session detail drawer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiError,
  members as membersApi,
  NO_TEAM,
  sessions,
  teams as teamsApi,
  type Member,
  type SessionCursor,
  type SessionDetail,
  type SessionListFacets,
  type SessionListItem,
  type SessionListTotals,
  type SessionQuery,
  type SessionSort,
  type SessionSortDir,
  type Team,
} from '@/lib/api'
import { ImportSessions } from '@/components/ImportSessions'
import { count, usd } from '@/components/charts'
import { WindowPicker } from '@/components/WindowPicker'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardHeader } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge } from '@/components/ui/misc'
import { MultiSelect } from '@/components/ui/multi-select'
import { Seg } from '@/components/ui/seg'
import { formatHarness } from '@/lib/harnesses'
import { isAdmin } from '@/lib/roles'
import {
  formatSessionDuration,
  formatSessionSpend,
  formatSessionStarted,
  formatSessionStartedFull,
  shortWorkingDir,
} from '@/lib/session-format'
import { readWin, windowRange, type TimeWindow, type Win } from '@/lib/time-window'
import { cn } from '@/lib/utils'
import { navigate } from '@/router'
import { useSession } from '@/session'
import { renderSession } from '@/sessions/drawer'
import '@/sessions/sessions.css'

const DEFAULT_WIN: Win = '30'
const DEFAULT_SORT: SessionSort = 'started'
const DEFAULT_DIR: SessionSortDir = 'desc'
const MAX_SELECTED_SESSIONS = 50
const CACHE_CAP = 30

type CostSourceFilter = 'all' | 'gateway' | 'import'

const SOURCE_KINDS: ReadonlyArray<{ value: CostSourceFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'gateway', label: 'Gateway' },
  { value: 'import', label: 'Imported' },
]

interface Filters extends TimeWindow {
  q: string
  /** `me`, a user id, or empty for everyone in scope. */
  user: string
  /** An owner's or admin's team: an id, `NO_TEAM`, or empty for every team. */
  team: string
  costSource: CostSourceFilter
  sources: string[]
  repos: string[]
  /** Sessions that aren't developer work as well (`?synthetic=1`). */
  synthetic: boolean
  /** The Artifacts page's drill-in: a PR's or ticket's id, or empty. */
  artifact: string
  /** What the drill-in's chip shows for it: `o/r #12`, `AL-7`. */
  artifactLabel: string
  /** With `artifact`: anything under it in the ticket tree too. */
  subtree: boolean
  /** With `artifact`: include `session_artifacts` links even without charged blocks. */
  linked: boolean
  sort: SessionSort
  dir: SessionSortDir
}

interface CachedPage {
  rows: SessionListItem[]
  nextCursor: SessionCursor | null
  nextOffset: number | null
  hidden: { sessions: number; costUsd: number } | null
  totals: SessionListTotals | null
  facets: SessionListFacets | null
}

/** Bounded in-memory query cache so Back from `/benchmarks` or `/artifacts` renders immediately. */
const LIST_CACHE = new Map<string, CachedPage>()

function putCache(key: string, value: CachedPage): void {
  if (LIST_CACHE.has(key)) LIST_CACHE.delete(key)
  LIST_CACHE.set(key, value)
  if (LIST_CACHE.size > CACHE_CAP) {
    const oldest = LIST_CACHE.keys().next().value
    if (oldest !== undefined) LIST_CACHE.delete(oldest)
  }
}

function readCsv(raw: string | null): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

function readSort(raw: string | null): SessionSort {
  return raw === 'cost' || raw === 'tools' ? raw : DEFAULT_SORT
}

function readDir(raw: string | null): SessionSortDir {
  return raw === 'asc' ? 'asc' : DEFAULT_DIR
}

function readCostSource(raw: string | null): CostSourceFilter {
  return raw === 'gateway' || raw === 'import' ? raw : 'all'
}

function readFilters(): Filters {
  const p = new URLSearchParams(window.location.search)
  return {
    win: readWin(p.get('win'), Boolean(p.get('from') || p.get('to')), DEFAULT_WIN),
    from: p.get('from') ?? '',
    to: p.get('to') ?? '',
    q: p.get('q') ?? '',
    user: p.get('user') ?? '',
    team: p.get('team') ?? '',
    costSource: readCostSource(p.get('cost_source')),
    sources: readCsv(p.get('source')),
    repos: readCsv(p.get('repo')),
    synthetic: p.get('synthetic') === '1',
    artifact: p.get('artifact') ?? '',
    artifactLabel: p.get('artifactLabel') ?? '',
    subtree: p.get('subtree') === '1',
    linked: p.get('linked') === '1',
    sort: readSort(p.get('sort')),
    dir: readDir(p.get('dir')),
  }
}

/** The URL for these filters, an open session, and the import dialog, omitting defaults. */
function urlFor(f: Filters, session: string | null, importing = false): string {
  const p = new URLSearchParams()
  if (f.win !== DEFAULT_WIN && f.win !== 'custom') p.set('win', f.win)
  if (f.win === 'custom') {
    if (f.from) p.set('from', f.from)
    if (f.to) p.set('to', f.to)
  }
  if (f.q) p.set('q', f.q)
  if (f.user) p.set('user', f.user)
  if (f.team) p.set('team', f.team)
  if (f.costSource !== 'all') p.set('cost_source', f.costSource)
  if (f.sources.length) p.set('source', f.sources.join(','))
  if (f.repos.length) p.set('repo', f.repos.join(','))
  if (f.synthetic) p.set('synthetic', '1')
  if (f.artifact) {
    p.set('artifact', f.artifact)
    if (f.artifactLabel) p.set('artifactLabel', f.artifactLabel)
    if (f.subtree) p.set('subtree', '1')
    if (f.linked) p.set('linked', '1')
  }
  if (f.sort !== DEFAULT_SORT) p.set('sort', f.sort)
  if (f.dir !== DEFAULT_DIR) p.set('dir', f.dir)
  if (session) p.set('session', session)
  if (importing) p.set('import', '1')
  const qs = p.toString()
  return window.location.pathname + (qs ? `?${qs}` : '')
}

/** The API's query: presets count back from now, a custom range is whole local days. */
function queryFor(f: Filters): SessionQuery {
  return {
    ...windowRange(f),
    q: f.q.trim() || undefined,
    user: f.user || undefined,
    team: f.team || undefined,
    cost_source: f.costSource !== 'all' ? f.costSource : undefined,
    source: f.sources.length ? f.sources.join(',') : undefined,
    repo: f.repos.length ? f.repos.join(',') : undefined,
    synthetic: f.synthetic ? '1' : undefined,
    artifact_id: f.artifact || undefined,
    artifact_subtree: f.artifact && f.subtree ? '1' : undefined,
    artifact_linked: f.artifact && f.linked ? '1' : undefined,
    sort: f.sort !== DEFAULT_SORT ? f.sort : undefined,
    dir: f.dir !== DEFAULT_DIR ? f.dir : undefined,
  }
}

function cacheKeyOf(f: Filters, viewerKey: string): string {
  return JSON.stringify({
    v: viewerKey,
    win: f.win,
    from: f.from,
    to: f.to,
    q: f.q.trim(),
    user: f.user,
    team: f.team,
    costSource: f.costSource,
    sources: f.sources,
    repos: f.repos,
    synthetic: f.synthetic,
    artifact: f.artifact,
    subtree: f.subtree,
    linked: f.linked,
    sort: f.sort,
    dir: f.dir,
  })
}

function clipLine(s: string | null | undefined, n: number): string {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

function tryModelsUrl(sessionIds: string[]): string {
  return `/benchmarks?sessions=${sessionIds.map(encodeURIComponent).join(',')}`
}

export function Sessions() {
  const { me } = useSession()
  const canSeeEveryone = isAdmin(me?.user.role)
  const leadsTeam = me?.user.role === 'team-lead' ? (me.user.team?.id ?? null) : null
  const showOwner = canSeeEveryone || Boolean(leadsTeam)

  const [filters, setFilters] = useState<Filters>(readFilters)
  const [qInput, setQInput] = useState(filters.q)
  const viewerKey = me ? `${me.org?.id ?? ''}:${me.user.id}:${me.user.role}:${me.user.team?.id ?? ''}` : ''
  const cacheKey = useMemo(() => cacheKeyOf(filters, viewerKey), [filters, viewerKey])
  const initialCached = LIST_CACHE.get(cacheKey)

  const [rows, setRows] = useState<SessionListItem[] | null>(() => initialCached?.rows ?? null)
  const [cursor, setCursor] = useState<SessionCursor | null>(() => initialCached?.nextCursor ?? null)
  const [nextOffset, setNextOffset] = useState<number | null>(() => initialCached?.nextOffset ?? null)
  const [totals, setTotals] = useState<SessionListTotals | null>(() => initialCached?.totals ?? null)
  const [facets, setFacets] = useState<SessionListFacets | null>(() => initialCached?.facets ?? null)
  const [hidden, setHidden] = useState<{ sessions: number; costUsd: number } | null>(
    () => initialCached?.hidden ?? null,
  )
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const [people, setPeople] = useState<Member[]>([])
  const [teamList, setTeamList] = useState<Team[]>([])
  const [selected, setSelected] = useState<Map<string, number>>(() => new Map())
  const [reloadTick, setReloadTick] = useState(0)

  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.search).get('session'))
  const [importing, setImporting] = useState(() => new URLSearchParams(window.location.search).get('import') === '1')
  const [welcomeGateway, setWelcomeGateway] = useState(
    () => new URLSearchParams(window.location.search).get('welcome') === 'gateway',
  )

  const openRef = useRef(open)
  openRef.current = open
  const importingRef = useRef(importing)
  importingRef.current = importing
  const cacheKeyRef = useRef(cacheKey)
  cacheKeyRef.current = cacheKey
  const fetchGenRef = useRef(0)

  useEffect(() => {
    if (welcomeGateway) window.history.replaceState({}, '', urlFor(filters, open, importing))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [welcomeGateway])

  // Fetch the first page (with `meta: '1'`) for the active filters, serving cached results immediately when available.
  useEffect(() => {
    let live = true
    const gen = ++fetchGenRef.current
    const cached = LIST_CACHE.get(cacheKey)
    if (cached && reloadTick === 0) {
      setRows(cached.rows)
      setCursor(cached.nextCursor)
      setNextOffset(cached.nextOffset)
      setHidden(cached.hidden)
      if (cached.totals) setTotals(cached.totals)
      if (cached.facets) setFacets(cached.facets)
    } else {
      setCursor(null)
      setNextOffset(null)
    }
    setLoading(true)
    setLoadingMore(false)
    setError(null)
    sessions
      .list({ ...queryFor(filters), meta: '1' })
      .then((res) => {
        if (!live || fetchGenRef.current !== gen) return
        const nextPage: CachedPage = {
          rows: res.sessions,
          nextCursor: res.nextCursor,
          nextOffset: res.nextOffset ?? null,
          hidden: res.hidden,
          totals: res.totals ?? null,
          facets: res.facets ?? null,
        }
        putCache(cacheKey, nextPage)
        setRows(nextPage.rows)
        setCursor(nextPage.nextCursor)
        setNextOffset(nextPage.nextOffset)
        setHidden(nextPage.hidden)
        setTotals(nextPage.totals)
        setFacets(nextPage.facets)
      })
      .catch((err: unknown) => {
        if (live && fetchGenRef.current === gen) {
          setError(err instanceof ApiError ? err : new ApiError(0, String(err)))
        }
      })
      .finally(() => {
        if (live && fetchGenRef.current === gen) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [cacheKey, filters, reloadTick])

  const more = useCallback(() => {
    if (loading || loadingMore || (!cursor && nextOffset == null)) return
    const reqKey = cacheKey
    const reqGen = fetchGenRef.current
    setLoadingMore(true)
    const q = queryFor(filters)
    if (!cursor && nextOffset != null) q.offset = String(nextOffset)
    sessions
      .list(q, cursor)
      .then((res) => {
        if (cacheKeyRef.current !== reqKey || fetchGenRef.current !== reqGen) return
        setRows((prev) => {
          const base = prev ?? []
          const seen = new Set(base.map((x) => x.id))
          const fresh = res.sessions.filter((x) => !seen.has(x.id))
          return [...base, ...fresh]
        })
        setCursor(res.nextCursor)
        setNextOffset(res.nextOffset ?? null)
      })
      .catch((err: unknown) => {
        if (cacheKeyRef.current === reqKey && fetchGenRef.current === reqGen) {
          setError(err instanceof ApiError ? err : new ApiError(0, String(err)))
        }
      })
      .finally(() => {
        if (cacheKeyRef.current === reqKey && fetchGenRef.current === reqGen) {
          setLoadingMore(false)
        }
      })
  }, [cacheKey, cursor, filters, loading, loadingMore, nextOffset])

  useEffect(() => {
    if (!canSeeEveryone && !leadsTeam) return
    membersApi
      .list()
      .then((res) =>
        setPeople(res.members.filter((m) => m.status === 'active' && (canSeeEveryone || m.team?.id === leadsTeam))),
      )
      .catch(() => setPeople([]))
    if (canSeeEveryone) {
      teamsApi
        .list()
        .then((res) => setTeamList(res.teams))
        .catch(() => setTeamList([]))
    }
  }, [canSeeEveryone, leadsTeam])

  const update = useCallback((change: Partial<Filters>) => {
    setFilters((prev) => {
      const next = { ...prev, ...change }
      window.history.replaceState({}, '', urlFor(next, openRef.current, importingRef.current))
      return next
    })
  }, [])

  // Debounce text search without clobbering concurrent filter updates.
  useEffect(() => {
    if (qInput === filters.q) return
    const timer = window.setTimeout(() => update({ q: qInput }), 220)
    return () => window.clearTimeout(timer)
  }, [qInput, filters.q, update])

  // Sync URL history (Back / Forward) across filters, drawer, and import dialog.
  useEffect(() => {
    const onPop = () => {
      const f = readFilters()
      setFilters(f)
      setQInput(f.q)
      setOpen(new URLSearchParams(window.location.search).get('session'))
      setImporting(new URLSearchParams(window.location.search).get('import') === '1')
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const onTeamChange = useCallback(
    (nextTeam: string) => {
      let nextUser = filters.user
      if (nextTeam && nextUser && nextUser !== 'me') {
        const picked = people.find((p) => p.id === nextUser)
        const inTeam = nextTeam === NO_TEAM ? !picked?.team : picked?.team?.id === nextTeam
        if (!inTeam) nextUser = ''
      }
      update({ team: nextTeam, user: nextUser })
    },
    [filters.user, people, update],
  )

  const sortBy = useCallback(
    (col: SessionSort) => {
      if (filters.sort === col) {
        update({ dir: filters.dir === 'desc' ? 'asc' : 'desc' })
      } else {
        update({ sort: col, dir: 'desc' })
      }
    },
    [filters.dir, filters.sort, update],
  )

  const clearListFilters = useCallback(() => {
    setQInput('')
    update({
      q: '',
      user: '',
      team: '',
      costSource: 'all',
      sources: [],
      repos: [],
      artifact: '',
      artifactLabel: '',
      subtree: false,
      linked: false,
    })
  }, [update])

  const openSession = useCallback(
    (id: string) => {
      setOpen(id)
      window.history.pushState({}, '', urlFor(filters, id, importing))
    },
    [filters, importing],
  )

  const closeSession = useCallback(() => {
    setOpen(null)
    window.history.replaceState({}, '', urlFor(filters, null, importing))
  }, [filters, importing])

  const openImport = useCallback(() => {
    setImporting(true)
    window.history.pushState({}, '', urlFor(filters, open, true))
  }, [filters, open])

  const refreshList = useCallback(() => {
    setReloadTick((n) => n + 1)
  }, [])

  const closeImport = useCallback(() => {
    setImporting(false)
    window.history.replaceState({}, '', urlFor(filters, open, false))
    setReloadTick((n) => n + 1)
  }, [filters, open])

  const toggleSelected = useCallback((id: string, costUsd: number | null) => {
    setSelected((prev) => {
      const next = new Map(prev)
      if (next.has(id)) next.delete(id)
      else if (next.size < MAX_SELECTED_SESSIONS) next.set(id, costUsd ?? 0)
      return next
    })
  }, [])

  const toggleSelectAllVisible = useCallback((selectable: SessionListItem[]) => {
    setSelected((prev) => {
      const next = new Map(prev)
      const allIn = selectable.length > 0 && selectable.every((s) => next.has(s.id))
      if (allIn) {
        for (const s of selectable) next.delete(s.id)
      } else {
        for (const s of selectable) {
          if (next.size >= MAX_SELECTED_SESSIONS) break
          if (!next.has(s.id)) next.set(s.id, s.costUsd ?? 0)
        }
      }
      return next
    })
  }, [])

  const drillArtifactFromDrawer = useCallback(
    (art: { id: string; label: string; subtree: boolean }) => {
      setOpen(null)
      setQInput('')
      const next: Filters = {
        ...filters,
        win: 'all',
        from: '',
        to: '',
        q: '',
        user: '',
        team: '',
        costSource: 'all',
        sources: [],
        repos: [],
        artifact: art.id,
        artifactLabel: art.label,
        subtree: art.subtree,
        linked: true,
      }
      setFilters(next)
      window.history.pushState({}, '', urlFor(next, null, false))
    },
    [filters],
  )

  const filteredPeople = useMemo(
    () =>
      people.filter((p) => {
        if (p.id === me?.user.id) return false
        if (!canSeeEveryone || !filters.team) return true
        return filters.team === NO_TEAM ? !p.team : p.team?.id === filters.team
      }),
    [canSeeEveryone, filters.team, me?.user.id, people],
  )

  const agentOptions = useMemo(() => {
    const all = Array.from(new Set([...(facets?.sources ?? []), ...filters.sources])).sort()
    return all.map((src) => ({ value: src, label: formatHarness(src) }))
  }, [facets?.sources, filters.sources])

  const repoOptions = useMemo(() => {
    const all = Array.from(new Set([...(facets?.repos ?? []), ...filters.repos])).sort()
    return all.map((repo) => ({ value: repo, label: repo }))
  }, [facets?.repos, filters.repos])

  const showSourceSeg = Boolean((facets && facets.hasGateway && facets.hasImported) || filters.costSource !== 'all')
  const showAgentFilter = agentOptions.length >= 2 || filters.sources.length > 0
  const showRepoFilter = repoOptions.length >= 2 || filters.repos.length > 0

  const hasActiveFilters = Boolean(
    filters.q.trim() ||
    filters.user ||
    filters.team ||
    filters.costSource !== 'all' ||
    filters.sources.length > 0 ||
    filters.repos.length > 0 ||
    filters.artifact,
  )

  const selectedSpend = useMemo(() => {
    let sum = 0
    for (const v of selected.values()) sum += v
    return sum
  }, [selected])

  const hasMore = Boolean(cursor || nextOffset != null)

  return (
    <div className={cn('flex flex-col gap-4 transition-opacity', loading && rows ? 'opacity-70' : '')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="font-heading text-[19px] font-semibold">Sessions</h2>
          <p className="text-[13px] text-muted-fg">
            Coding-agent conversations captured through your gateway or imported from developer machines.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={openImport}>
          Import transcripts
        </Button>
      </div>

      {/* Row 1: Global time window + role-appropriate scope controls */}
      <div className="flex flex-wrap items-center gap-2">
        <WindowPicker value={filters} onChange={update} />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {canSeeEveryone && teamList.length > 0 ? (
            <Select
              className="w-[175px]"
              aria-label="Team"
              value={filters.team}
              onChange={(e) => onTeamChange(e.target.value)}
            >
              <option value="">All teams</option>
              {teamList.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
              <option value={NO_TEAM}>No team</option>
            </Select>
          ) : leadsTeam ? (
            <Badge>{me?.user.team ? `Team: ${me.user.team.name}` : 'My team'}</Badge>
          ) : !canSeeEveryone ? (
            <Badge>My activity</Badge>
          ) : null}

          {canSeeEveryone || leadsTeam ? (
            <Select
              className="w-[210px]"
              aria-label="Person"
              value={filters.user}
              onChange={(e) => update({ user: e.target.value })}
            >
              <option value="">{canSeeEveryone ? 'Everyone' : 'Everyone on my team'}</option>
              <option value="me">Me</option>
              {filteredPeople.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || p.email}
                </option>
              ))}
            </Select>
          ) : null}
        </div>
      </div>

      {/* Row 2: Facet filters + right-aligned search */}
      <div className="relative z-20 flex flex-wrap items-center gap-2.5">
        {showSourceSeg ? (
          <Seg options={SOURCE_KINDS} value={filters.costSource} onChange={(costSource) => update({ costSource })} />
        ) : null}
        {showAgentFilter ? (
          <MultiSelect
            className="w-[165px]"
            all="All agents"
            noun="agents"
            options={agentOptions}
            value={filters.sources}
            onChange={(sources) => update({ sources })}
          />
        ) : null}
        {showRepoFilter ? (
          <MultiSelect
            className="w-[195px]"
            all="All repositories"
            noun="repos"
            options={repoOptions}
            value={filters.repos}
            search={repoOptions.length > 8 ? 'Search repositories…' : undefined}
            onChange={(repos) => update({ repos })}
          />
        ) : null}
        <Input
          type="search"
          className="ml-auto w-[265px]"
          placeholder="Search by title, prompt, or repo…"
          value={qInput}
          onChange={(e) => setQInput(e.target.value)}
        />
      </div>

      {filters.artifact ? (
        <div className="flex flex-wrap items-center gap-2.5 text-[13px]">
          <Button variant="outline" size="sm" onClick={() => navigate('/artifacts')}>
            ← Back to Artifacts
          </Button>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-tint-success px-2.5 py-0.5 text-[12px] text-primary">
            <span className="text-muted-fg">{filters.subtree ? 'Worked on (incl. sub-items)' : 'Worked on'}</span>
            <span className="font-semibold">{filters.artifactLabel || filters.artifact}</span>
            <button
              type="button"
              className="ml-0.5 text-muted-fg hover:text-primary"
              aria-label="Clear artifact filter"
              title="Clear artifact filter"
              onClick={() => update({ artifact: '', artifactLabel: '', subtree: false, linked: false })}
            >
              ×
            </button>
          </span>
        </div>
      ) : null}

      {welcomeGateway ? (
        <Alert tone="info">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex max-w-[760px] flex-col gap-1">
              <span className="font-semibold">Gateway capture is ready</span>
              <span>
                Sessions sent through your gateway will appear here once captured, and you can compare models or routing
                configs on them anytime under <span className="font-medium">Benchmarks</span>. You can also import
                existing local transcripts anytime using <span className="font-medium">Import transcripts</span> above.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setWelcomeGateway(false)}
              className="text-[12px] font-medium text-muted-fg hover:text-fg"
            >
              Dismiss
            </button>
          </div>
        </Alert>
      ) : null}

      {totals && totals.pendingCaptures > 0 ? (
        <Alert tone="info">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="size-2 animate-pulse rounded-full bg-primary" aria-hidden />
            <span>
              <span className="font-semibold">
                {totals.pendingCaptures} active {totals.pendingCaptures === 1 ? 'session is' : 'sessions are'}
              </span>{' '}
              being captured through your gateway and will appear here once{' '}
              {totals.pendingCaptures === 1 ? 'its' : 'their'} current turn finishes.
            </span>
          </div>
        </Alert>
      ) : null}

      {error ? <Alert>{error.message}</Alert> : null}

      {!rows ? (
        error ? null : (
          <TableSkeleton />
        )
      ) : rows.length === 0 ? (
        <EmptySessionsCard
          filters={filters}
          totals={totals}
          hidden={hidden}
          hasActiveFilters={hasActiveFilters}
          onOpenImport={openImport}
          onClearFilters={clearListFilters}
          onViewAllTime={() => update({ win: 'all', from: '', to: '' })}
        />
      ) : (
        <SessionTableCard
          rows={rows}
          totals={totals}
          hidden={hidden}
          meId={me?.user.id ?? null}
          meEmail={me?.user.email ?? null}
          showOwner={showOwner}
          filters={filters}
          selected={selected}
          selectedSpend={selectedSpend}
          hasMore={hasMore}
          loading={loading}
          loadingMore={loadingMore}
          onSort={sortBy}
          onOpen={openSession}
          onToggleSelect={toggleSelected}
          onToggleSelectAll={toggleSelectAllVisible}
          onClearSelection={() => setSelected(new Map())}
          onTryModels={() => navigate(tryModelsUrl([...selected.keys()]))}
          onMore={more}
        />
      )}

      {open ? (
        <Drawer
          id={open}
          suspended={importing}
          selected={selected}
          onToggleSelect={toggleSelected}
          onDrillArtifact={drillArtifactFromDrawer}
          onClose={closeSession}
        />
      ) : null}

      {importing ? (
        <Dialog title="Import session transcripts from your machine" onClose={closeImport}>
          <ImportSessions onImported={refreshList} />
        </Dialog>
      ) : null}
    </div>
  )
}

function TableSkeleton() {
  return (
    <Card>
      <CardHeader className="py-3.5">
        <div className="h-4 w-56 animate-pulse rounded-control bg-muted/70" />
      </CardHeader>
      <CardBody className="flex flex-col gap-2.5">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-12 animate-pulse rounded-control bg-muted/50" />
        ))}
      </CardBody>
    </Card>
  )
}

function EmptySessionsCard({
  filters,
  totals,
  hidden,
  hasActiveFilters,
  onOpenImport,
  onClearFilters,
  onViewAllTime,
}: {
  filters: Filters
  totals: SessionListTotals | null
  hidden: { sessions: number; costUsd: number } | null
  hasActiveFilters: boolean
  onOpenImport: () => void
  onClearFilters: () => void
  onViewAllTime: () => void
}) {
  if (filters.artifact && hidden && hidden.sessions > 0) {
    const itemLabel = filters.artifactLabel || 'this item'
    return (
      <Card>
        <CardBody className="flex flex-col items-center gap-3 py-10 text-center">
          <div className="font-heading text-[16px] font-semibold">None of your sessions worked on {itemLabel}</div>
          <p className="max-w-[520px] text-[13.5px] leading-relaxed text-muted-fg">
            {hidden.costUsd > 0
              ? `${hidden.sessions} teammate ${hidden.sessions === 1 ? 'session' : 'sessions'} spent ${usd(hidden.costUsd)} on ${itemLabel}. Individual transcripts are only visible to their owner, team lead, or organization admins.`
              : `${hidden.sessions} teammate ${hidden.sessions === 1 ? 'session was' : 'sessions were'} linked to ${itemLabel}. Individual transcripts are only visible to their owner, team lead, or organization admins.`}
          </p>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            <Button variant="outline" size="sm" onClick={() => navigate('/artifacts')}>
              ← Back to Artifacts
            </Button>
            <Button variant="ghost" size="sm" onClick={onClearFilters}>
              Show my sessions
            </Button>
          </div>
        </CardBody>
      </Card>
    )
  }

  if (totals && !totals.hasAnySessions && !hasActiveFilters) {
    return (
      <Card>
        <CardBody className="flex flex-col items-center gap-3 py-12 text-center">
          <div className="font-heading text-[16px] font-semibold">No sessions captured or imported yet</div>
          <p className="max-w-[540px] text-[13.5px] leading-relaxed text-muted-fg">
            Import local Claude Code, Codex, opencode, or pi transcripts from your machine to inspect conversations and
            compare models right away, or route live coding-agent traffic through a gateway key.
          </p>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
            <Button variant="primary" size="sm" onClick={onOpenImport}>
              Import transcripts
            </Button>
            <Button variant="outline" size="sm" onClick={() => navigate('/gateway/keys')}>
              Set up a gateway key →
            </Button>
          </div>
        </CardBody>
      </Card>
    )
  }

  if (hasActiveFilters) {
    return (
      <Card>
        <CardBody className="flex flex-col items-center gap-2.5 py-10 text-center">
          <div className="font-heading text-[15.5px] font-semibold">No sessions match your current filters</div>
          <p className="text-[13px] text-muted-fg">Try broadening your search or clearing one of the active filters.</p>
          <div className="mt-1">
            <Button variant="outline" size="sm" onClick={onClearFilters}>
              Clear filters
            </Button>
          </div>
        </CardBody>
      </Card>
    )
  }

  if (filters.win !== 'all') {
    return (
      <Card>
        <CardBody className="flex flex-col items-center gap-2.5 py-10 text-center">
          <div className="font-heading text-[15.5px] font-semibold">No sessions in this time range</div>
          <p className="text-[13px] text-muted-fg">
            Expand the time window to view older captured or imported sessions.
          </p>
          <div className="mt-1">
            <Button variant="outline" size="sm" onClick={onViewAllTime}>
              View all time
            </Button>
          </div>
        </CardBody>
      </Card>
    )
  }

  return (
    <Card>
      <CardBody className="flex flex-col items-center gap-2.5 py-10 text-center">
        <div className="font-heading text-[15.5px] font-semibold">No sessions found</div>
        <div className="mt-1">
          <Button variant="outline" size="sm" onClick={onOpenImport}>
            Import transcripts
          </Button>
        </div>
      </CardBody>
    </Card>
  )
}

const TH =
  'sticky top-0 z-10 border-b border-border bg-surface px-3 py-2.5 text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg'
const TD = 'border-b border-border px-3 py-2.5 align-middle'

function SessionTableCard({
  rows,
  totals,
  hidden,
  meId,
  meEmail,
  showOwner,
  filters,
  selected,
  selectedSpend,
  hasMore,
  loading,
  loadingMore,
  onSort,
  onOpen,
  onToggleSelect,
  onToggleSelectAll,
  onClearSelection,
  onTryModels,
  onMore,
}: {
  rows: SessionListItem[]
  totals: SessionListTotals | null
  hidden: { sessions: number; costUsd: number } | null
  meId: string | null
  meEmail: string | null
  showOwner: boolean
  filters: Filters
  selected: Map<string, number>
  selectedSpend: number
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
  onSort: (col: SessionSort) => void
  onOpen: (id: string) => void
  onToggleSelect: (id: string, costUsd: number | null) => void
  onToggleSelectAll: (selectable: SessionListItem[]) => void
  onClearSelection: () => void
  onTryModels: () => void
  onMore: () => void
}) {
  const artifactFiltered = Boolean(filters.artifact)
  const selectableRows = useMemo(() => rows.filter((s) => s.runnable !== false && !s.synthetic), [rows])
  const allVisibleSelected = selectableRows.length > 0 && selectableRows.every((s) => selected.has(s.id))
  const someVisibleSelected = !allVisibleSelected && selectableRows.some((s) => selected.has(s.id))

  const maxCost = useMemo(() => {
    let m = 0
    for (const s of rows) if ((s.costUsd ?? 0) > m) m = s.costUsd ?? 0
    return m
  }, [rows])

  const totalCount = totals?.count ?? rows.length
  const summarySpend = useMemo(() => {
    if (artifactFiltered) {
      if (totals?.artifactCostUsd !== undefined) return totals.artifactCostUsd
      let sum = 0
      for (const r of rows) sum += r.artifactCostUsd ?? 0
      return sum
    }
    if (totals) return totals.costUsd
    let sum = 0
    for (const r of rows) sum += r.costUsd ?? 0
    return sum
  }, [artifactFiltered, rows, totals])

  const spendTip = artifactFiltered
    ? "Spend on model turns attributed to this artifact, followed by the session's total spend"
    : 'Total API spend across all model calls in the session (imported sessions are estimated from token counts)'

  return (
    <Card className="overflow-hidden">
      {selected.size > 0 ? (
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 bg-tint-success/55 py-3">
          <div className="flex flex-wrap items-center gap-2 text-[13.5px]">
            <span className="font-semibold text-primary">
              {selected.size} {selected.size === 1 ? 'session' : 'sessions'} selected
            </span>
            <span className="text-muted-fg">· {usd(selectedSpend)} original spend</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onClearSelection}>
              Clear
            </Button>
            <Button variant="primary" size="sm" onClick={onTryModels}>
              Try models or routing configs on {selected.size} {selected.size === 1 ? 'session' : 'sessions'} →
            </Button>
          </div>
        </CardHeader>
      ) : (
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 py-3">
          <div className="text-[13px] text-muted-fg">
            <span className="font-semibold text-fg">
              {count(totalCount)} {totalCount === 1 ? 'session' : 'sessions'}
            </span>
            {artifactFiltered ? (
              <span>
                {' '}
                worked on <span className="font-medium text-fg">
                  {filters.artifactLabel || filters.artifact}
                </span> · <span className="font-mono text-fg">{usd(summarySpend)}</span> attributed spend
              </span>
            ) : (
              <span>
                {' '}
                · <span className="font-mono text-fg">{usd(summarySpend)}</span> total spend
              </span>
            )}
          </div>
          {selectableRows.length > 0 ? (
            <span className="text-[12px] text-muted-fg">Select sessions to try models or routing configs</span>
          ) : null}
        </CardHeader>
      )}

      <div className="max-h-[calc(100vh-290px)] overflow-auto">
        <table className="w-full table-fixed border-collapse text-[13.5px]">
          <colgroup>
            <col style={{ width: '38px' }} />
            <col />
            <col style={{ width: '124px' }} />
            {showOwner ? <col style={{ width: '165px' }} /> : null}
            <col style={{ width: '154px' }} />
            <col style={{ width: artifactFiltered ? '176px' : '156px' }} />
          </colgroup>
          <thead>
            <tr>
              <th className={cn(TH, 'px-2 text-center')}>
                {selectableRows.length > 0 ? (
                  <input
                    type="checkbox"
                    aria-label="Select visible sessions"
                    title={allVisibleSelected ? 'Deselect visible sessions' : 'Select visible sessions'}
                    checked={allVisibleSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someVisibleSelected
                    }}
                    onChange={() => onToggleSelectAll(selectableRows)}
                  />
                ) : null}
              </th>
              <th className={cn(TH, 'text-left')}>Session</th>
              <th className={cn(TH, 'text-left')}>Agent</th>
              {showOwner ? <th className={cn(TH, 'text-left')}>Owner</th> : null}
              <SortableTh label="Started" col="started" activeSort={filters.sort} dir={filters.dir} onSort={onSort} />
              <SortableTh
                label={artifactFiltered ? 'Attributed / Total' : 'Spend'}
                col="cost"
                numeric
                tip={spendTip}
                activeSort={filters.sort}
                dir={filters.dir}
                onSort={onSort}
              />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const total = s.costUsd ?? 0
              const showSplit = artifactFiltered && s.artifactCostUsd !== undefined
              const isChecked = selected.has(s.id)
              const canSelect = s.runnable !== false && !s.synthetic
              const atCap = !isChecked && selected.size >= MAX_SELECTED_SESSIONS
              const checkboxTip = !canSelect
                ? s.synthetic
                  ? 'Internal benchmark or background run'
                  : `Replay is not supported for ${formatHarness(s.source)} sessions`
                : atCap
                  ? `Select up to ${MAX_SELECTED_SESSIONS} sessions per study`
                  : 'Select session to compare models or routing configs'

              const duration = formatSessionDuration(s.startedAt, s.endedAt)
              const repoLabel = s.repo || shortWorkingDir(s.cwd)
              const modelLabel = s.models.length
                ? s.models.slice(0, 2).join(', ') + (s.models.length > 2 ? ` +${s.models.length - 2}` : '')
                : null
              const toolsLabel =
                s.nToolCalls != null
                  ? `${s.nToolCalls.toLocaleString('en-US')} ${s.nToolCalls === 1 ? 'tool call' : 'tool calls'}`
                  : null
              const subItems = [
                repoLabel ? { key: 'repo', text: repoLabel, mono: true, title: s.cwd ?? s.repo ?? undefined } : null,
                modelLabel ? { key: 'models', text: modelLabel, mono: false, title: s.models.join(', ') } : null,
                toolsLabel ? { key: 'tools', text: toolsLabel, mono: false, title: undefined } : null,
                duration ? { key: 'dur', text: duration, mono: false, title: undefined } : null,
              ].filter((x): x is { key: string; text: string; mono: boolean; title: string | undefined } => x !== null)

              const isMe = Boolean(s.owner && ((meId && s.owner.id === meId) || (meEmail && s.owner.email === meEmail)))
              const ownerText = !s.owner
                ? '—'
                : isMe
                  ? s.owner.name
                    ? `${s.owner.name} (you)`
                    : 'You'
                  : s.owner.name || s.owner.email

              const startedTip = s.startedAt
                ? formatSessionStartedFull(s.startedAt) + (duration ? ` · ${duration}` : '')
                : undefined

              const pctWidth =
                !showSplit && s.costUsd != null && maxCost > 0
                  ? Math.min(100, Math.max(s.costUsd > 0 ? 3 : 0, (s.costUsd / maxCost) * 100))
                  : 0

              return (
                <tr
                  key={s.id}
                  className={cn(
                    'cursor-pointer transition-colors hover:bg-muted/70',
                    isChecked && 'bg-tint-success/35',
                  )}
                  onClick={() => onOpen(s.id)}
                >
                  <td className={cn(TD, 'px-2 text-center')} title={checkboxTip} onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={`Select ${clipLine(s.title, 80) || 'Untitled session'}`}
                      checked={isChecked}
                      disabled={!canSelect || atCap}
                      onChange={() => onToggleSelect(s.id, s.costUsd)}
                    />
                  </td>

                  <td className={TD}>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-fg" title={s.firstPrompt ?? s.title ?? ''}>
                          {clipLine(s.title, 200) || (
                            <span className="font-normal italic text-muted-fg">Untitled session</span>
                          )}
                        </span>
                        {s.costSource === 'import' ? (
                          <Badge
                            tone="muted"
                            title="Imported from a developer machine; spend is estimated from token counts"
                          >
                            Imported
                          </Badge>
                        ) : null}
                        {s.synthetic ? (
                          <Badge tone="warn" title="Internal benchmark or background run">
                            {s.synthetic}
                          </Badge>
                        ) : null}
                      </div>

                      {subItems.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-muted-fg">
                          {subItems.map((it, idx) => (
                            <span key={it.key} className="inline-flex min-w-0 items-center gap-1.5">
                              {idx > 0 ? <span className="text-subtle">·</span> : null}
                              <span className={cn('truncate', it.mono && 'font-mono text-[11.5px]')} title={it.title}>
                                {it.text}
                              </span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </td>

                  <td className={cn(TD, 'truncate text-[13px] text-fg')} title={formatHarness(s.source)}>
                    {formatHarness(s.source)}
                  </td>

                  {showOwner ? (
                    <td className={cn(TD, 'truncate text-[13px]')} title={s.owner?.email ?? ''}>
                      {ownerText}
                    </td>
                  ) : null}

                  <td className={cn(TD, 'whitespace-nowrap font-mono text-[12px] text-muted-fg')} title={startedTip}>
                    {formatSessionStarted(s.startedAt)}
                  </td>

                  <td className={cn(TD, 'whitespace-nowrap text-right font-mono text-[12px]')}>
                    {showSplit ? (
                      s.artifactCostUsd != null ? (
                        <>
                          <span className="font-semibold text-fg">{formatSessionSpend(s.artifactCostUsd)}</span>
                          {s.costUsd != null && Math.abs(total - s.artifactCostUsd) >= 0.005 ? (
                            <span className="ml-1.5 font-sans text-[11.5px] text-muted-fg">
                              of {formatSessionSpend(s.costUsd)}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <span className="font-sans italic text-muted-fg">No spend</span>
                          {total > 0 ? (
                            <span className="ml-1.5 font-sans text-[11.5px] text-muted-fg">
                              · {formatSessionSpend(s.costUsd)} total
                            </span>
                          ) : null}
                        </>
                      )
                    ) : s.costUsd == null ? (
                      <span className="text-muted-fg" title="Spend was not recorded for this session">
                        —
                      </span>
                    ) : (
                      <div className="flex items-center justify-end gap-2">
                        {pctWidth > 0 ? (
                          <span className="hidden h-2 w-11 overflow-hidden rounded-xs bg-muted sm:inline-block">
                            <span className="block h-full bg-primary/70" style={{ width: `${pctWidth.toFixed(0)}%` }} />
                          </span>
                        ) : null}
                        <span className="font-semibold text-fg">{formatSessionSpend(s.costUsd)}</span>
                        {s.costSource === 'import' ? (
                          <span className="font-sans text-[11px] text-muted-fg" title="Estimated from token counts">
                            est.
                          </span>
                        ) : null}
                      </div>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {artifactFiltered && hidden && hidden.sessions > 0 ? (
        <div className="border-t border-border bg-muted/25 px-5 py-2.5 text-[12.5px] text-muted-fg">
          {hidden.costUsd > 0
            ? `${hidden.sessions} teammate ${hidden.sessions === 1 ? 'session' : 'sessions'} also worked on ${filters.artifactLabel || 'this item'} (${usd(hidden.costUsd)} attributed spend).`
            : `${hidden.sessions} teammate ${hidden.sessions === 1 ? 'session was' : 'sessions were'} also linked to ${filters.artifactLabel || 'this item'}.`}
        </div>
      ) : null}

      {hasMore ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3">
          <span className="text-[12.5px] text-muted-fg">
            Showing {count(rows.length)} of {count(totalCount)} sessions
          </span>
          <Button variant="outline" size="sm" onClick={onMore} disabled={loading || loadingMore}>
            {loadingMore ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      ) : null}
    </Card>
  )
}

function SortableTh({
  label,
  col,
  numeric,
  tip,
  activeSort,
  dir,
  onSort,
}: {
  label: string
  col: SessionSort
  numeric?: boolean
  tip?: string
  activeSort: SessionSort
  dir: SessionSortDir
  onSort: (col: SessionSort) => void
}) {
  const active = activeSort === col
  return (
    <th
      aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={cn(TH, numeric ? 'text-right' : 'text-left')}
    >
      <button
        type="button"
        onClick={() => onSort(col)}
        title={tip}
        className={cn(
          'inline-flex items-center gap-1 whitespace-nowrap uppercase tracking-[0.05em] transition-colors hover:text-fg',
          active ? 'text-fg' : 'text-muted-fg',
        )}
      >
        <span>{label}</span>
        {tip ? <span className="text-[10px] text-muted-fg/80">?</span> : null}
        {active ? <span>{dir === 'asc' ? '▴' : '▾'}</span> : null}
      </button>
    </th>
  )
}

/**
 * The drawer's frame. Its contents belong to `renderSession`, which writes and
 * wires them directly; React renders the frame once and updates selection buttons
 * in-place so toggling `+ Select` preserves scroll position and open tabs.
 */
function Drawer({
  id,
  suspended,
  selected,
  onToggleSelect,
  onDrillArtifact,
  onClose,
}: {
  id: string
  suspended: boolean
  selected: Map<string, number>
  onToggleSelect: (id: string, costUsd: number | null) => void
  onDrillArtifact: (artifact: { id: string; label: string; subtree: boolean }) => void
  onClose: () => void
}) {
  const drawerRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [detail, setDetail] = useState<SessionDetail | null>(null)
  const [missing, setMissing] = useState(false)

  const isSelected = selected.has(id)
  const selectedCount = selected.size

  // Lock background scroll and close on Escape when no modal dialog is stacked above.
  useEffect(() => {
    if (suspended) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const drawerEl = drawerRef.current
      if (drawerEl) {
        const openOutline = drawerEl.querySelector<HTMLElement>('.tx-outline.on')
        if (openOutline) {
          openOutline.classList.remove('on')
          drawerEl.querySelector<HTMLElement>('.tx-ol-btn')?.classList.remove('on')
          return
        }
        const active = document.activeElement
        if (
          active instanceof HTMLElement &&
          drawerEl.contains(active) &&
          (active instanceof HTMLInputElement ||
            active instanceof HTMLTextAreaElement ||
            active instanceof HTMLSelectElement)
        ) {
          active.blur()
          return
        }
      }
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
    }
  }, [onClose, suspended])

  useEffect(() => {
    let live = true
    setDetail(null)
    setMissing(false)
    sessions
      .get(id)
      .then((d) => live && setDetail(d))
      .catch(() => live && setMissing(true))
    return () => {
      live = false
    }
  }, [id])

  const callbacksRef = useRef({
    onClose,
    onToggleSelect,
    onDrillArtifact,
    selected,
  })
  callbacksRef.current = {
    onClose,
    onToggleSelect,
    onDrillArtifact,
    selected,
  }

  useEffect(() => {
    if (!detail || !drawerRef.current || !bodyRef.current) return
    const curSelected = callbacksRef.current.selected
    return renderSession({
      drawer: drawerRef.current,
      body: bodyRef.current,
      detail,
      loadFiles: () => sessions.files(id).then((res) => res.edits),
      onClose: () => callbacksRef.current.onClose(),
      isSelected: curSelected.has(id),
      selectedCount: curSelected.size,
      onToggleSelect: () => callbacksRef.current.onToggleSelect(id, detail.session.costUsd),
      onTryModels: () => {
        const cur = callbacksRef.current.selected
        const ids = cur.has(id) && cur.size > 1 ? [...cur.keys()] : [id]
        navigate(tryModelsUrl(ids))
      },
      onDrillArtifact: (art) => callbacksRef.current.onDrillArtifact(art),
    })
  }, [detail, id])

  // Sync selection button state in-place without tearing down the rendered transcript DOM.
  useEffect(() => {
    const root = bodyRef.current
    if (!detail || !root) return
    const toggleBtn = root.querySelector<HTMLButtonElement>('[data-toggle-select]')
    if (toggleBtn) {
      toggleBtn.classList.toggle('on', isSelected)
      toggleBtn.textContent = isSelected ? 'Selected ✓' : '+ Select'
      toggleBtn.title = isSelected
        ? 'Remove from selection'
        : 'Select this session to compare models or routing configs'
    }
    const tryBtn = root.querySelector<HTMLButtonElement>('[data-try-models]')
    if (tryBtn) {
      tryBtn.textContent =
        isSelected && selectedCount > 1
          ? `Try models or routing configs (${selectedCount}) →`
          : 'Try models or routing configs →'
    }
  }, [detail, isSelected, selectedCount])

  return (
    <div className="tl-sx">
      <div className="overlay on" onClick={onClose} />
      <div className="drawer on" ref={drawerRef}>
        <div className="drawer-inner">
          {!detail ? (
            missing ? (
              <div className="drawer-head">
                <div className="drawer-head-top">
                  <h2>Session not found</h2>
                  <button className="x" type="button" aria-label="Close" onClick={onClose}>
                    ✕
                  </button>
                </div>
                <p className="mt-3 text-[13.5px] leading-relaxed text-muted-fg">
                  This session does not exist, has not finished capturing yet, or belongs to a teammate whose sessions
                  you do not have permission to open.
                </p>
              </div>
            ) : (
              <div className="drawer-head">
                <div className="drawer-head-top">
                  <div className="h-6 w-2/3 animate-pulse rounded-control bg-muted/70" />
                  <button className="x" type="button" aria-label="Close" onClick={onClose}>
                    ✕
                  </button>
                </div>
                <div className="mt-2.5 h-4 w-1/2 animate-pulse rounded-control bg-muted/50" />
                <div className="mt-5 flex flex-col gap-3">
                  <div className="h-20 animate-pulse rounded-control bg-muted/45" />
                  <div className="h-28 animate-pulse rounded-control bg-muted/45" />
                  <div className="h-24 animate-pulse rounded-control bg-muted/45" />
                </div>
              </div>
            )
          ) : null}
          <div ref={bodyRef} />
        </div>
      </div>
    </div>
  )
}
