/**
 * Sessions, read from the gateway's `sessions` and `session_blobs` (repo-root
 * migrations/028_sessions.sql).
 *
 * The gateway writes both: the capture writer keeps a row per session current,
 * and `router sessions` rebuilds each one into enterprise's session document
 * once it has gone quiet. A session is listed once it has a document; until
 * then there is nothing to open.
 *
 * A session is shown by its title (`session_titles`, which the mining worker
 * writes for the sessions a study keeps), else by the developer's first prompt.
 *
 * The list leaves out sessions that aren't developer work (`synthetic`: a
 * replay's own, the mining model's) unless it is asked for them. A link to one
 * still opens it.
 *
 * Whose a session is comes from its key: `sessions.key_id` is the key of its
 * newest request, and `api_keys.user_id` the person it belongs to. Every join
 * is scoped by organization as well as by id, as `keys.ts`'s are.
 */
import { gunzipSync } from 'node:zlib'
import { artifactSubtreeSql } from './artifacts'
import type { DB } from './db'
import { HARNESSES } from './replay'
import { NO_TEAM, sessionTeamSql } from './teams'
import {
  buildTranscript,
  fileChanges,
  type FileEdit,
  type SessionDoc,
  type TokenUsage,
  type Transcript,
} from './session-doc'

export interface SessionOwner {
  id: string
  name: string | null
  email: string
}

export interface SessionListItem {
  id: string
  /** Its title, else the developer's first prompt (`sessionTitle`). */
  title: string | null
  /** The developer's first prompt. */
  firstPrompt: string | null
  startedAt: string | null
  endedAt: string | null
  source: string
  models: string[]
  nToolCalls: number | null
  /** Every request in the session, side calls included, billed and notional together. */
  costUsd: number | null
  /** `'gateway'` when rebuilt from live gateway captures; `'import'` when uploaded from local transcripts. */
  costSource: 'gateway' | 'import'
  /** Attributed spend on `artifactId` when filtered by an artifact; null when link-only. */
  artifactCostUsd?: number | null
  repo: string | null
  branch: string | null
  cwd: string | null
  /** Whether a Benchmark study can replay this session (`RUNNABLE`). */
  runnable: boolean
  owner: SessionOwner | null
  /** Why it isn't developer work, as its client declared (docs/internal/synthetic-traffic.md); null when it is. */
  synthetic: string | null
}

export interface SessionSummary extends SessionListItem {
  provider: string | null
  tokens: TokenUsage
}

export type SessionSort = 'started' | 'cost' | 'tools'
export type SessionSortDir = 'asc' | 'desc'

export interface SessionListTotals {
  count: number
  costUsd: number
  /** Total attributed spend across all matching sessions when `artifactId` is set. */
  artifactCostUsd?: number
  hasAnySessions: boolean
  pendingCaptures: number
}

export interface SessionListFacets {
  sources: string[]
  repos: string[]
  hasGateway: boolean
  hasImported: boolean
}

export interface SessionListOptions {
  from?: Date
  to?: Date
  /** Specific session ids to resolve (`ids=a,b,c`, e.g. for `/benchmarks?sessions=…`). */
  ids?: string[]
  /** Only sessions run on this person's keys. */
  ownerId?: string
  /**
   * Only sessions of this team -- its owner's team when it started
   * (`sessionTeamSql`) -- or, with `NO_TEAM`, of no team.
   */
  teamId?: string
  /**
   * Only the sessions a viewer below admin may open: their own, and a team
   * lead's team's (docs/internal/metrics.md §2). Absent: no narrowing.
   */
  visibleTo?: SessionVisibility
  /** Filter by coding-agent harness (`claude-code`, `codex`, `opencode`, `pi`, `antigravity`). */
  sources?: string[]
  /** Filter by repository (`owner/repo`). */
  repos?: string[]
  /** Filter by capture source (`gateway` vs `import`). */
  costSource?: 'gateway' | 'import'
  /** A substring of the title, first prompt, or repo, matched literally and without case. */
  q?: string
  /** Only sessions a study can run (`RUNNABLE`), for the New study dialog to choose from. */
  runnable?: boolean
  /** Only sessions imported from a developer's machine (`cost_source = 'import'`), for the Import tab's study. */
  imported?: boolean
  /** Sessions that aren't developer work as well (`sessions.synthetic`), which are left out otherwise. */
  synthetic?: boolean
  /**
   * The Artifacts tab's drill-in: the sessions with blocks charged to this
   * artifact (`block_artifacts_resolved`), by its id.
   */
  artifactId?: string
  /** With `artifactId`: to it or to anything under it in the ticket tree. */
  artifactSubtree?: boolean
  /** With `artifactId`: include sessions linked via `session_artifacts` even when no block was charged. */
  artifactLinked?: boolean
  sort?: SessionSort
  dir?: SessionSortDir
  limit?: number
  offset?: number
  /** Keyset cursor: the sort value (for `cost`/`tools`), `startedAt`, and `id` of the last row already seen. */
  before?: { startedAt: Date; id: string; val?: number }
}

/** Whose sessions a viewer below admin may open: their own, and a team lead's team's. */
export interface SessionVisibility {
  userId: string
  /** A team lead's team; null for anyone else. */
  teamId: string | null
}

/**
 * "The viewer may open this session", over a `sessions` row `sAlias` and its
 * LEFT JOINed `api_keys` row `kAlias`. Never null: a session with no key is no one's.
 */
export function visibleSql(v: SessionVisibility, bind: (value: unknown) => string, sAlias = 's', kAlias = 'k'): string {
  const own = `COALESCE(${kAlias}.user_id = ${bind(v.userId)}, false)`
  return v.teamId ? `(${own} OR COALESCE(${sessionTeamSql(sAlias)} = ${bind(v.teamId)}, false))` : own
}

const OWNER = `LEFT JOIN api_keys k ON k.id = s.key_id AND k.org_id = s.org_id
               LEFT JOIN users u ON u.id = k.user_id AND u.org_id = s.org_id`

/**
 * What a session is shown by: its title (`session_titles`), else the
 * developer's first prompt. `alias` is the query's `sessions` row.
 */
export function sessionTitle(alias: string): string {
  return `coalesce((SELECT st.title FROM session_titles st
                     WHERE st.org_id = ${alias}.org_id AND st.session_id = ${alias}.session_id), ${alias}.first_prompt)`
}

/** Only sessions the rebuild has written a document for. */
export const REBUILT = `EXISTS (SELECT 1 FROM session_blobs b WHERE b.org_id = s.org_id AND b.session_id = s.session_id)`

/**
 * Sessions a study can run, `REBUILT` besides: a developer's, not a replay's
 * own (`synthetic`), in a harness replay runs. Those `tr_mineable_sessions`
 * picks from, anywhere in time.
 */
const RUNNABLE = `s.synthetic IS NULL AND s.source = ANY('{${HARNESSES.join(',')}}'::text[])`

const COLUMNS = `s.session_id AS id, ${sessionTitle('s')} AS title, s.first_prompt AS "firstPrompt",
                 s.started_at AS "startedAt", s.ended_at AS "endedAt",
                 s.source, s.models, s.n_tool_calls AS "nToolCalls", s.cost_usd AS "costUsd",
                 s.cost_source AS "costSource", s.repo, s.branch, s.cwd, (${RUNNABLE}) AS runnable,
                 u.id AS "ownerId", u.name AS "ownerName", u.email AS "ownerEmail", s.synthetic`

interface ListRow {
  id: string
  title: string | null
  firstPrompt: string | null
  startedAt: Date | null
  endedAt: Date | null
  source: string
  models: string[] | null
  nToolCalls: number | null
  costUsd: number | null
  costSource: string | null
  repo: string | null
  branch: string | null
  cwd: string | null
  runnable: boolean
  ownerId: string | null
  ownerName: string | null
  ownerEmail: string | null
  synthetic: string | null
  artifactCostUsd?: number | null
}

function item(row: ListRow): SessionListItem {
  return {
    id: row.id,
    title: row.title,
    firstPrompt: row.firstPrompt,
    startedAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
    endedAt: row.endedAt ? new Date(row.endedAt).toISOString() : null,
    source: row.source,
    models: row.models ?? [],
    nToolCalls: row.nToolCalls == null ? null : Number(row.nToolCalls),
    costUsd: row.costUsd == null ? null : Number(row.costUsd),
    costSource: row.costSource === 'import' ? 'import' : 'gateway',
    repo: row.repo ?? null,
    branch: row.branch ?? null,
    cwd: row.cwd ?? null,
    runnable: Boolean(row.runnable),
    owner: row.ownerId && row.ownerEmail ? { id: row.ownerId, name: row.ownerName, email: row.ownerEmail } : null,
    synthetic: row.synthetic,
    ...(row.artifactCostUsd !== undefined
      ? { artifactCostUsd: row.artifactCostUsd == null ? null : Number(row.artifactCostUsd) }
      : {}),
  }
}

/** A search term for ILIKE, with its own `%`, `_` and `\\` taken literally. */
function literal(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`)
}

function appendScopeWhere(where: string[], bind: (v: unknown) => string, options: SessionListOptions): void {
  if (options.from) where.push(`s.started_at >= ${bind(options.from)}`)
  if (options.to) where.push(`s.started_at < ${bind(options.to)}`)
  if (options.ownerId) where.push(`k.user_id = ${bind(options.ownerId)}`)
  if (options.teamId === NO_TEAM) where.push(`${sessionTeamSql('s')} IS NULL`)
  else if (options.teamId) where.push(`${sessionTeamSql('s')} = ${bind(options.teamId)}`)
  if (options.visibleTo) where.push(visibleSql(options.visibleTo, bind))
  if (options.runnable) where.push(RUNNABLE)
  if (options.imported) where.push(`s.cost_source = 'import'`)
  if (!options.synthetic) where.push('s.synthetic IS NULL')
  if (options.artifactId) {
    // Enterprise's drill-in (store.ts `sessionList`, `artifactId`): one
    // artifact by its id, never a substring of its key (`AL-1` would match
    // AL-10 and AL-100), and "worked on" read from charged blocks, the rows
    // its Cost column sums, so the list and the money are one population.
    const id = bind(options.artifactId)
    const ids = options.artifactSubtree ? artifactSubtreeSql('s.org_id', id) : id
    const charged = `EXISTS (SELECT 1 FROM block_artifacts_resolved ba3
                         WHERE ba3.org_id = s.org_id AND ba3.session_id = s.session_id
                           AND ba3.artifact_id IN (${ids}))`
    if (options.artifactLinked) {
      where.push(
        `(${charged} OR EXISTS (SELECT 1 FROM session_artifacts sa3
                                 WHERE sa3.org_id = s.org_id AND sa3.session_id = s.session_id
                                   AND sa3.artifact_id IN (${ids})))`,
      )
    } else {
      where.push(charged)
    }
  }
}

function appendFilterWhere(where: string[], bind: (v: unknown) => string, options: SessionListOptions): void {
  if (options.ids?.length) where.push(`s.session_id = ANY(${bind(options.ids)}::text[])`)
  if (options.sources?.length) where.push(`s.source = ANY(${bind(options.sources)}::text[])`)
  if (options.repos?.length) where.push(`s.repo = ANY(${bind(options.repos)}::text[])`)
  if (options.costSource) where.push(`s.cost_source = ${bind(options.costSource)}`)
  if (options.q) {
    const q = bind(literal(options.q))
    where.push(
      `(${sessionTitle('s')} ILIKE '%' || ${q} || '%' OR s.first_prompt ILIKE '%' || ${q} || '%' OR COALESCE(s.repo, '') ILIKE '%' || ${q} || '%')`,
    )
  }
}

/**
 * An organization's rebuilt sessions, newest first by default. Keyset paginated
 * across `started`, `cost` (attributed spend on artifact drill-ins, else total
 * `cost_usd`), and `tools`.
 */
export async function listSessions(
  db: DB,
  orgId: string,
  options: SessionListOptions = {},
): Promise<SessionListItem[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
  const sort: SessionSort = options.sort ?? 'started'
  const dir: SessionSortDir = options.dir ?? 'desc'
  const sqlDir = dir === 'asc' ? 'ASC' : 'DESC'
  const op = dir === 'asc' ? '>' : '<'
  const params: unknown[] = [orgId]
  const where = ['s.org_id = $1', REBUILT]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }

  let artifactLateral = ''
  let selectCols = COLUMNS
  if (options.artifactId) {
    const artParam = bind(options.artifactId)
    const artIds = options.artifactSubtree ? artifactSubtreeSql('s.org_id', artParam) : artParam
    artifactLateral = `LEFT JOIN LATERAL (
      SELECT SUM(d.cost_usd) AS "artifactCostUsd"
        FROM (
          SELECT DISTINCT u.idx, u.cost_usd
            FROM block_artifacts_resolved ba
            JOIN block_usage bu ON bu.org_id = ba.org_id AND bu.session_id = ba.session_id AND bu.block_idx = ba.block_idx
            JOIN usage_facts u ON u.org_id = bu.org_id AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
           WHERE ba.org_id = s.org_id AND ba.session_id = s.session_id AND ba.artifact_id IN (${artIds})
        ) d
    ) ac ON true`
    selectCols = `${COLUMNS}, ac."artifactCostUsd"`
  }

  appendScopeWhere(where, bind, options)
  appendFilterWhere(where, bind, options)

  const tieAt = `COALESCE(s.started_at, 'epoch'::timestamptz)`
  const valExpr =
    sort === 'cost'
      ? options.artifactId
        ? `COALESCE(ac."artifactCostUsd", -1)`
        : `COALESCE(s.cost_usd, -1)`
      : `COALESCE(s.n_tool_calls, -1)`

  if (options.before) {
    if (sort === 'started') {
      where.push(`(s.started_at, s.session_id) ${op} (${bind(options.before.startedAt)}, ${bind(options.before.id)})`)
    } else if (options.before.val !== undefined) {
      where.push(
        `(${valExpr}, ${tieAt}, s.session_id) ${op} (${bind(options.before.val)}, ${bind(options.before.startedAt)}, ${bind(options.before.id)})`,
      )
    }
  }

  const orderBy =
    sort === 'started'
      ? `s.started_at ${sqlDir}, s.session_id ${sqlDir}`
      : `${valExpr} ${sqlDir}, ${tieAt} ${sqlDir}, s.session_id ${sqlDir}`
  const offsetSql =
    !options.before && options.offset && options.offset > 0 ? ` OFFSET ${bind(Math.min(options.offset, 10_000))}` : ''
  const rows = await db.all<ListRow>(
    `SELECT ${selectCols}
       FROM sessions s
       ${OWNER}
       ${artifactLateral}
      WHERE ${where.join(' AND ')}
      ORDER BY ${orderBy}
      LIMIT ${limit}${offsetSql}`,
    params,
  )
  return rows.map(item)
}

/**
 * Matching count, total spend, available filter facets in the current scope,
 * and org/viewer empty-state signals (`hasAnySessions`, `pendingCaptures`).
 */
export async function sessionListMeta(
  db: DB,
  orgId: string,
  options: SessionListOptions = {},
): Promise<{ totals: SessionListTotals; facets: SessionListFacets }> {
  const filterParams: unknown[] = [orgId]
  const filterWhere = ['s.org_id = $1', REBUILT]
  const bindFilter = (v: unknown) => {
    filterParams.push(v)
    return `$${filterParams.length}`
  }
  appendScopeWhere(filterWhere, bindFilter, options)
  appendFilterWhere(filterWhere, bindFilter, options)

  const scopeParams: unknown[] = [orgId]
  const scopeWhere = ['s.org_id = $1', REBUILT]
  const bindScope = (v: unknown) => {
    scopeParams.push(v)
    return `$${scopeParams.length}`
  }
  appendScopeWhere(scopeWhere, bindScope, options)

  const orgParams: unknown[] = [orgId]
  const orgWhere = ['s.org_id = $1']
  const bindOrg = (v: unknown) => {
    orgParams.push(v)
    return `$${orgParams.length}`
  }
  if (!options.synthetic) orgWhere.push('s.synthetic IS NULL')
  if (options.visibleTo) orgWhere.push(visibleSql(options.visibleTo, bindOrg))

  const [agg, artAgg, facetRow, hasAnyRow, pendingRow] = await Promise.all([
    db.get<{ count: number; costUsd: number }>(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(s.cost_usd), 0) AS "costUsd"
         FROM sessions s
         ${OWNER}
        WHERE ${filterWhere.join(' AND ')}`,
      filterParams,
    ),
    options.artifactId
      ? (() => {
          const artParams: unknown[] = [...filterParams]
          const bindArt = (v: unknown) => {
            artParams.push(v)
            return `$${artParams.length}`
          }
          const artId = bindArt(options.artifactId)
          const artIds = options.artifactSubtree ? artifactSubtreeSql('s.org_id', artId) : artId
          return db.get<{ costUsd: number }>(
            `SELECT COALESCE(SUM(d.cost_usd), 0) AS "costUsd"
               FROM (
                 SELECT DISTINCT uf.session_id, uf.idx, uf.cost_usd
                   FROM sessions s
                   ${OWNER}
                   JOIN block_artifacts_resolved ba ON ba.org_id = s.org_id AND ba.session_id = s.session_id
                   JOIN block_usage bu ON bu.org_id = ba.org_id AND bu.session_id = ba.session_id AND bu.block_idx = ba.block_idx
                   JOIN usage_facts uf ON uf.org_id = bu.org_id AND uf.session_id = bu.session_id AND uf.idx = bu.usage_idx
                  WHERE ${filterWhere.join(' AND ')} AND ba.artifact_id IN (${artIds})
               ) d`,
            artParams,
          )
        })()
      : Promise.resolve(null),
    db.get<{ sources: string[] | null; repos: string[] | null; hasGateway: boolean; hasImported: boolean }>(
      `SELECT ARRAY_AGG(DISTINCT s.source ORDER BY s.source) AS sources,
              ARRAY_AGG(DISTINCT s.repo ORDER BY s.repo) FILTER (WHERE s.repo IS NOT NULL AND s.repo <> '') AS repos,
              COALESCE(BOOL_OR(s.cost_source <> 'import'), false) AS "hasGateway",
              COALESCE(BOOL_OR(s.cost_source = 'import'), false) AS "hasImported"
         FROM sessions s
         ${OWNER}
        WHERE ${scopeWhere.join(' AND ')}`,
      scopeParams,
    ),
    db.get<{ hasAny: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM sessions s
           JOIN session_blobs b ON b.org_id = s.org_id AND b.session_id = s.session_id
           ${OWNER}
          WHERE ${orgWhere.join(' AND ')}
       ) AS "hasAny"`,
      orgParams,
    ),
    db.get<{ pending: number }>(
      `SELECT COUNT(*)::int AS pending
         FROM sessions s
         ${OWNER}
        WHERE ${orgWhere.join(' AND ')}
          AND (s.rebuilt_captures IS NULL OR s.rebuilt_captures < s.captures)
          AND s.last_request_at >= now() - interval '2 hours'
          AND s.cost_source = 'gateway'
          AND s.rebuild_error IS NULL
          AND s.rebuild_attempts < 5
          AND NOT ${REBUILT}`,
      orgParams,
    ),
  ])

  return {
    totals: {
      count: Number(agg?.count ?? 0),
      costUsd: Number(agg?.costUsd ?? 0),
      ...(artAgg ? { artifactCostUsd: Number(artAgg.costUsd ?? 0) } : {}),
      hasAnySessions: Boolean(hasAnyRow?.hasAny),
      pendingCaptures: Number(pendingRow?.pending ?? 0),
    },
    facets: {
      sources: facetRow?.sources ?? [],
      repos: facetRow?.repos ?? [],
      hasGateway: Boolean(facetRow?.hasGateway),
      hasImported: Boolean(facetRow?.hasImported),
    },
  }
}

/**
 * The drill-in's remainder: the sessions with blocks charged (or linked, when
 * `linked` is true) to an artifact (or anything under it, with `subtree`) that
 * a viewer may not open, and what they spent on it -- the distinct usage rows
 * of those blocks. With what the viewer's own sessions spent, it adds up to the
 * Artifacts tab's cost column (docs/internal/metrics.md §3), which leaves replays out,
 * so this does too. The caller checks the viewer's scope reaches the artifact
 * (`artifactInReach`).
 */
export async function artifactSessionsHidden(
  db: DB,
  orgId: string,
  artifactId: string,
  subtree: boolean,
  visible: SessionVisibility,
  linked = false,
): Promise<{ sessions: number; costUsd: number }> {
  const params: unknown[] = [orgId]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  const id = bind(artifactId)
  const ids = subtree ? artifactSubtreeSql('$1', id) : id
  const hiddenPred = `NOT ${visibleSql(visible, bind)}`
  const linkedCte = linked
    ? `,
       linked_hidden AS (
         SELECT DISTINCT sa.session_id
           FROM session_artifacts sa
           JOIN sessions s ON s.org_id = sa.org_id AND s.session_id = sa.session_id
           ${OWNER}
          WHERE sa.org_id = $1 AND sa.artifact_id IN (${ids}) AND s.synthetic IS NULL
            AND ${hiddenPred}
       )`
    : ''
  const sessionsSelect = linked
    ? `(SELECT COUNT(*)::int FROM (SELECT session_id FROM onit UNION SELECT session_id FROM linked_hidden) hs)`
    : `(SELECT COUNT(DISTINCT session_id)::int FROM onit)`
  const row = await db.get<{ sessions: number; costUsd: number }>(
    `WITH onit AS (
       SELECT DISTINCT ba.session_id, ba.block_idx
         FROM block_artifacts_resolved ba
         JOIN sessions s ON s.org_id = ba.org_id AND s.session_id = ba.session_id
         ${OWNER}
        WHERE ba.org_id = $1 AND ba.artifact_id IN (${ids}) AND s.synthetic IS NULL
          AND ${hiddenPred}
     )${linkedCte}
     SELECT ${sessionsSelect} AS sessions,
            (SELECT COALESCE(SUM(d.cost_usd), 0) FROM (
               SELECT DISTINCT u.session_id, u.idx, u.cost_usd
                 FROM onit o
                 JOIN block_usage bu ON bu.org_id = $1 AND bu.session_id = o.session_id AND bu.block_idx = o.block_idx
                 JOIN usage_facts u ON u.org_id = bu.org_id AND u.session_id = bu.session_id AND u.idx = bu.usage_idx
             ) d) AS "costUsd"`,
    params,
  )
  return { sessions: Number(row?.sessions ?? 0), costUsd: Number(row?.costUsd ?? 0) }
}

/** One rebuilt session: its summary and its document. Null when there is none to open. */
export async function loadSession(
  db: DB,
  orgId: string,
  sessionId: string,
): Promise<{ summary: SessionSummary; doc: SessionDoc } | null> {
  const row = await db.get<
    ListRow & {
      provider: string | null
      tokInput: number | null
      tokOutput: number | null
      tokCacheCreate5m: number | null
      tokCacheCreate1h: number | null
      tokCacheRead: number | null
      gz: Buffer
    }
  >(
    `SELECT ${COLUMNS}, s.provider,
            s.tok_input AS "tokInput", s.tok_output AS "tokOutput",
            s.tok_cache_create_5m AS "tokCacheCreate5m", s.tok_cache_create_1h AS "tokCacheCreate1h",
            s.tok_cache_read AS "tokCacheRead",
            b.gz
       FROM sessions s
       JOIN session_blobs b ON b.org_id = s.org_id AND b.session_id = s.session_id
       ${OWNER}
      WHERE s.org_id = $1 AND s.session_id = $2`,
    [orgId, sessionId],
  )
  if (!row) return null
  const tokens = (n: number | null) => (n == null ? 0 : Number(n))
  return {
    summary: {
      ...item(row),
      provider: row.provider,
      tokens: {
        input: tokens(row.tokInput),
        output: tokens(row.tokOutput),
        cacheCreate5m: tokens(row.tokCacheCreate5m),
        cacheCreate1h: tokens(row.tokCacheCreate1h),
        cacheRead: tokens(row.tokCacheRead),
      },
    },
    // `gz` is bytea, which node-pg hands back as a Buffer.
    doc: JSON.parse(gunzipSync(row.gz).toString('utf8')) as SessionDoc,
  }
}

/** What the viewer shows of a session: its transcript, and how many files it changed. */
export function viewOf(doc: SessionDoc): { transcript: Transcript; files: number } {
  return {
    transcript: buildTranscript(doc),
    files: new Set(fileChanges(doc).map((e: FileEdit) => e.path)).size,
  }
}
