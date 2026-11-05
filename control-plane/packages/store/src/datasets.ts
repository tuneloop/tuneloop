/**
 * Task mining's datasets, queued into and read from the gateway's `datasets`,
 * `dataset_sessions` and `tr_candidates` (repo-root migrations/029_datasets.sql),
 * and the frozen tasks they hold (`dataset_tasks`, 035_verify_freeze.sql).
 *
 * A dataset is filtered by signals and a range of session starts
 * (docs/dataset-builder.md, migration 042). Creating one holds the frozen
 * tasks it was sent from the pool (`tr_dataset_pool`), and queues it for the
 * rest. The mining service (mining/) claims it, picks sessions from its range,
 * labels them with the organization's own classifier and segments them into
 * candidate tasks, then snapshots, drafts, verifies and freezes the ones its
 * filters take until the dataset holds the tasks it asked for. Everything else
 * here reads what that wrote: where each task stands is the gateway's
 * `tr_task_progress` view, the one definition the mining worker closes
 * datasets by. Every query is scoped by organization as well as by id.
 */
import type { SignalMethod } from '@tuneloop/cp-config'
import { readSignals } from './config-signals'
import type { DB } from './db'
import { newDatasetId } from './ids'
import { replayOf, replaySummaries, runsOf, takenOf, type DatasetReplay, type ReplayRun, type Taken } from './replay'
import type { Headline } from './replay-rules'
import { TASK_TITLE } from './tasks'

/** Each signal a dataset filters on, and the values a task's label for it must be one of. */
export type DatasetFilters = Record<string, string[]>

/** `ready`: its candidates are cut and its tasks being made; `done`: it holds them, or all it could. */
export type DatasetStatus = 'queued' | 'running' | 'ready' | 'done' | 'failed'

export interface DatasetPerson {
  id: string
  name: string | null
  email: string
}

export interface DatasetListItem {
  id: string
  name: string
  /** Tasks asked for: reused, and mined for the rest. */
  size: number
  status: DatasetStatus
  /** What its tasks' labels must be; null for every task. */
  filters: DatasetFilters | null
  /** Its mining round: a dataset short once its tasks have all ended is mined again. */
  round: number
  /** Why it was done short of its size. */
  shortReason: string | null
  /** Why the last attempt failed, while it is retried and once it has given up. */
  error: string | null
  /** What labelling its sessions cost, on the organization's classifier. */
  spentUsd: number
  /**
   * What its mining model's calls cost (classifying calls, curating
   * references): the gateway's own price for each, summed from `requests`
   * over the calls on a Mining key that name this dataset.
   */
  modelSpentUsd: number
  createdAt: string
  finishedAt: string | null
  createdBy: DatasetPerson | null
  /** The range its sessions started in; null at either end is open. */
  since: string | null
  until: string | null
  /** Whose sessions, for a dataset made before the builder dropped it; null is everyone's. */
  owners: string[] | null
  /** Sessions picked, and those labelled and segmented. */
  sessions: number
  segmented: number
  candidates: number
  /** Tasks whose snapshot was made, and whose draft was. */
  snapshotted: number
  drafted: number
  /** Frozen tasks it holds: at most `size`, fewer when it was done short. */
  tasks: number
  /** Those it reused, frozen for another dataset or before it was made. */
  reused: number
  /** Those frozen tasks by type. */
  byType: Record<string, number>
  /** Its task replays: the sides with a graded cell on its tasks, what its runs spent, and its routing headline. */
  replay: { sides: string[]; spentUsd: number; headline: Headline | null }
}

/** A frozen task a dataset holds, as its Tasks table lists it. */
export interface DatasetTask {
  id: string
  /** The model's title; the first line of its first message when there is none. */
  title: string
  taskType: string
  complexity: string | null
  repo: string
  sessionId: string
  /** `main`, or the subagent whose run it is. */
  agentId: string
  turns: number | null
  /** The verifier's verdict on the version frozen: `pass`. */
  verdict: string | null
  frozenAt: string
  /** The models and harnesses with a cell for it done or on its way, from any run (enterprise's `taken`). */
  taken: Taken[]
}

/** The first stage a task has not done (`tr_task_progress.stage`). */
export type TaskStage = 'snapshot' | 'draft' | 'verify' | 'fix' | 'freeze' | 'frozen'
/** What came of it there (`tr_task_progress.status`). */
export type TaskStatus =
  'waiting' | 'running' | 'retrying' | 'gave_up' | 'dropped' | 'out_of_rounds' | 'unchanged' | 'frozen'

/**
 * One of a dataset's tasks in mining: a candidate the segmenter cut, or a
 * span a fix made of one (`origin`), and where it stands.
 */
export interface TaskProgress {
  taskKey: string
  sessionId: string
  /** `main`, or the subagent whose run it is. */
  agentId: string
  firstRequestId: string
  lastRequestId: string
  turns: number
  taskType: string
  /** Every signal's value for the task, `task_type` included. */
  labels: Record<string, string>
  origin: 'labels' | 'fix'
  /** The candidate's first prompt; none for a span. */
  firstPrompt: string | null
  stage: TaskStage
  status: TaskStatus
  /** Whether it stops where it stands. */
  ended: boolean
  /** Why, from the stage it stands at. */
  reasons: string[]
  /** A verifier's drop: the checks that failed with severity drop, and the criteria judged drop. */
  droppedBy: string[] | null
  verdictSummary: string | null
  /** The frozen task, once this dataset holds it. */
  taskId: string | null
  /** Reused: frozen for another dataset or before this one was made. */
  reused: boolean
}

export interface DatasetDetail {
  dataset: DatasetListItem
  tasks: DatasetTask[]
  progress: TaskProgress[]
  /** The task replay runs started on it, newest first. */
  runs: ReplayRun[]
  /** Its ratings, routing evidence, each side's stats and each task's latest scores. */
  replay: DatasetReplay
}

export interface NewDataset {
  name: string
  size: number
  since: Date | null
  until: Date | null
  filters: DatasetFilters | null
  /** Frozen tasks it holds from the start: ids from its pool (`datasetPool`). */
  tasks: string[]
  createdBy: string
}

/** A frozen task a dataset being made could reuse. */
export interface PoolTask {
  id: string
  title: string
  taskType: string
  /** Every signal's value for the task, as it was frozen. */
  labels: Record<string, string>
  repo: string
  sessionId: string
  /** When its session started. */
  startedAt: string
}

/** A published signal a dataset can filter on: an `llm` one with its declared values. */
export interface PoolSignal {
  name: string
  method: SignalMethod
  values: string[]
}

/** What a dataset being made is built from. */
export interface DatasetPool {
  tasks: PoolTask[]
  signals: PoolSignal[]
  /** Sessions in the range mining could pick that no dataset has picked yet. */
  unmined: number
}

const COLUMNS = `d.id, d.name, d.size, d.status, d.error, d.spent_usd AS "spentUsd",
                 d.filters, d.round, d.short_reason AS "shortReason",
                 (SELECT coalesce(sum(r.cost_usd), 0) FROM requests r
                    JOIN api_keys k ON k.id = r.key_id AND k.org_id = r.org_id AND k.name = 'Mining'
                   WHERE r.org_id = d.org_id AND r.received_at >= d.created_at
                     AND r.record -> 'request_headers' ->> 'x-tuneloop-dataset' = d.id) AS "modelSpentUsd",
                 d.created_at AS "createdAt", d.finished_at AS "finishedAt",
                 d.since, d.until, d.owners,
                 u.id AS "creatorId", u.name AS "creatorName", u.email AS "creatorEmail",
                 (SELECT count(*) FROM dataset_sessions x
                   WHERE x.org_id = d.org_id AND x.dataset_id = d.id)::int AS sessions,
                 (SELECT count(*) FROM dataset_sessions x
                   WHERE x.org_id = d.org_id AND x.dataset_id = d.id
                     AND x.segmented_at IS NOT NULL)::int AS segmented,
                 (SELECT count(*) FROM tr_dataset_candidates c
                   WHERE c.org_id = d.org_id AND c.dataset_id = d.id AND c.origin = 'labels')::int AS candidates,
                 (SELECT count(*) FROM tr_task_progress p
                   WHERE p.org_id = d.org_id AND p.dataset_id = d.id AND p.snapshot_status = 'ok')::int AS snapshotted,
                 (SELECT count(*) FROM tr_task_progress p
                   WHERE p.org_id = d.org_id AND p.dataset_id = d.id AND p.snapshot_status = 'ok'
                     AND p.draft_status = 'ok')::int AS drafted,
                 (SELECT count(*) FROM dataset_tasks x
                   WHERE x.org_id = d.org_id AND x.dataset_id = d.id)::int AS tasks,
                 (SELECT count(*) FROM tr_task_progress p
                   WHERE p.org_id = d.org_id AND p.dataset_id = d.id AND p.reused)::int AS reused,
                 (SELECT coalesce(jsonb_object_agg(k.task_type, k.n), '{}') FROM (
                    SELECT t.task_type, count(*)::int AS n FROM dataset_tasks x
                      JOIN tr_tasks t ON t.org_id = x.org_id AND t.id = x.task_id
                     WHERE x.org_id = d.org_id AND x.dataset_id = d.id GROUP BY t.task_type) k) AS "byType"`

const CREATOR = `LEFT JOIN users u ON u.id = d.created_by AND u.org_id = d.org_id`

interface Row {
  id: string
  name: string
  size: number
  status: DatasetStatus
  error: string | null
  spentUsd: number
  filters: DatasetFilters | null
  round: number
  shortReason: string | null
  modelSpentUsd: number
  createdAt: Date
  finishedAt: Date | null
  since: Date | null
  until: Date | null
  owners: string[] | null
  creatorId: string | null
  creatorName: string | null
  creatorEmail: string | null
  sessions: number
  segmented: number
  candidates: number
  snapshotted: number
  drafted: number
  tasks: number
  reused: number
  byType: Record<string, number>
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

function item(row: Row): Omit<DatasetListItem, 'replay'> {
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    status: row.status,
    filters: row.filters,
    round: row.round,
    shortReason: row.shortReason,
    error: row.error,
    spentUsd: Number(row.spentUsd),
    modelSpentUsd: Number(row.modelSpentUsd),
    createdAt: new Date(row.createdAt).toISOString(),
    finishedAt: iso(row.finishedAt),
    createdBy:
      row.creatorId && row.creatorEmail ? { id: row.creatorId, name: row.creatorName, email: row.creatorEmail } : null,
    since: iso(row.since),
    until: iso(row.until),
    owners: row.owners,
    sessions: row.sessions,
    segmented: row.segmented,
    candidates: row.candidates,
    snapshotted: row.snapshotted,
    drafted: row.drafted,
    tasks: row.tasks,
    reused: row.reused,
    byType: row.byType,
  }
}

/** Some of the tasks a dataset was sent are not in its pool: not frozen,
 * another organization's, or ones its filters or range do not take. */
export class TasksRefused extends Error {
  constructor(readonly refused: number) {
    const are = refused === 1 ? 'is' : 'are'
    super(`${refused} of the tasks sent ${are} not a frozen task this dataset's filters and range take`)
  }
}

/**
 * Make a dataset, holding from the start the frozen tasks it was sent, each
 * one its pool has (`tr_dataset_pool`), or none at all (`TasksRefused`). One
 * those fill is done at once, with nothing to mine; any other is queued for
 * mining the rest. Returns its id.
 */
export async function createDataset(db: DB, orgId: string, input: NewDataset): Promise<string> {
  const id = newDatasetId()
  const tasks = [...new Set(input.tasks)]
  await db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO datasets (org_id, id, name, created_by, size, since, until, filters)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        orgId,
        id,
        input.name,
        input.createdBy,
        input.size,
        input.since,
        input.until,
        input.filters ? JSON.stringify(input.filters) : null,
      ],
    )
    if (tasks.length > 0) {
      const held = await tx.all<{ task_id: string }>(
        `INSERT INTO dataset_tasks (org_id, dataset_id, task_id)
         SELECT org_id, dataset_id, task_id FROM tr_dataset_pool
          WHERE org_id = $1 AND dataset_id = $2 AND task_id = ANY($3::text[])
         RETURNING task_id`,
        [orgId, id, tasks],
      )
      if (held.length !== tasks.length) throw new TasksRefused(tasks.length - held.length)
    }
    await tx.run(
      `UPDATE datasets SET round_started_with = $3,
              status = CASE WHEN $3 >= size THEN 'done' ELSE status END,
              done_at = CASE WHEN $3 >= size THEN now() END,
              finished_at = CASE WHEN $3 >= size THEN now() END
        WHERE org_id = $1 AND id = $2`,
      [orgId, id, tasks.length],
    )
  })
  return id
}

/**
 * The signals the organization's published configuration labels with. The
 * gateway's compiler leaves out a list equal to its seed (`drop_defaults`,
 * crates/core/src/compile.rs), so a configuration without one published the
 * organization's own rows as they were (signals.md §11).
 */
export async function publishedSignals(db: DB, orgId: string): Promise<PoolSignal[]> {
  const row = await db.get<{ signals: unknown }>(
    `SELECT v.compiled -> 'signals' AS signals FROM organizations o
       JOIN org_config_versions v ON v.org_id = o.id AND v.version = o.active_config_version
      WHERE o.id = $1`,
    [orgId],
  )
  if (Array.isArray(row?.signals)) {
    const compiled = row.signals as Array<{ name: string; method: SignalMethod; values?: Array<{ name: string }> }>
    return compiled.map((s) => ({
      name: s.name,
      method: s.method,
      values: s.method === 'llm' ? (s.values ?? []).map((v) => v.name) : [],
    }))
  }
  return (await readSignals(db, orgId)).map((s) => ({
    name: s.name,
    method: s.method,
    values: s.method === 'llm' ? s.values.map((v) => v.value) : [],
  }))
}

/** The longest header value the gateway records (signals.md §7). */
const HEADER_VALUE_MAX = 200

/**
 * A dataset's filters as kept, or why they are refused: only published
 * signals; for an `llm` one, only its declared values; for a header one, any
 * value typed in full, under the rule the gateway records the header by
 * (trimmed, at most 200 printable ASCII characters), since no other could
 * ever match. Each signal needs at least one value.
 */
export function checkFilters(
  filters: DatasetFilters,
  signals: PoolSignal[],
): { filters: DatasetFilters | null } | { error: string } {
  const out: DatasetFilters = {}
  for (const [name, values] of Object.entries(filters)) {
    const signal = signals.find((s) => s.name === name)
    if (!signal) return { error: `\`${name}\` is not a signal your published configuration labels with` }
    const kept = signal.method === 'llm' ? values : values.map((v) => v.trim())
    if (kept.length === 0) return { error: `\`${name}\` needs at least one value` }
    for (const value of kept) {
      if (signal.method === 'llm' && !signal.values.includes(value)) {
        return { error: `\`${value}\` is not one of \`${name}\`'s values` }
      }
      if (signal.method === 'header' && (value.length > HEADER_VALUE_MAX || !/^[\x20-\x7e]+$/.test(value))) {
        return {
          error: `\`${name}\` values are header values: 1 to ${HEADER_VALUE_MAX} printable ASCII characters`,
        }
      }
    }
    out[name] = [...new Set(kept)]
  }
  return { filters: Object.keys(out).length > 0 ? out : null }
}

/**
 * What a dataset being made is built from: the frozen tasks whose sessions
 * started in the range (`tr_frozen_in_range`, the one `tr_dataset_pool` reads),
 * the signals it can filter on, and how many sessions in the range mining
 * could still pick (`tr_mineable_sessions`, the one the worker picks from).
 */
export async function datasetPool(db: DB, orgId: string, since: Date | null, until: Date | null): Promise<DatasetPool> {
  const tasks = await db.all<PoolTask & { startedAt: Date }>(
    `SELECT t.id, ${TASK_TITLE} AS title, t.task_type AS "taskType", t.labels, t.repo, t.session_id AS "sessionId",
            s.started_at AS "startedAt"
       FROM tr_frozen_in_range($1, $2, $3) p
       JOIN tr_tasks t ON t.org_id = $1 AND t.id = p.task_id
       JOIN sessions s ON s.org_id = $1 AND s.session_id = t.session_id
       LEFT JOIN tr_task_titles tt ON tt.org_id = t.org_id AND tt.task_id = t.id
      ORDER BY s.started_at DESC, t.id`,
    [orgId, since, until],
  )
  const unmined = await db.get<{ n: number }>(
    `SELECT count(*)::int AS n FROM tr_mineable_sessions($1, $2, $3) m
      WHERE NOT EXISTS (SELECT 1 FROM dataset_sessions x WHERE x.org_id = $1 AND x.session_id = m.session_id)`,
    [orgId, since, until],
  )
  return {
    tasks: tasks.map((t) => ({ ...t, startedAt: new Date(t.startedAt).toISOString() })),
    signals: await publishedSignals(db, orgId),
    unmined: unmined?.n ?? 0,
  }
}

/** An organization's datasets, newest first. */
export async function listDatasets(db: DB, orgId: string): Promise<DatasetListItem[]> {
  const rows = await db.all<Row>(
    `SELECT ${COLUMNS} FROM datasets d ${CREATOR} WHERE d.org_id = $1 ORDER BY d.created_at DESC, d.id`,
    [orgId],
  )
  const replays = await replaySummaries(db, orgId)
  return rows.map((r) => withReplay(item(r), replays))
}

const NO_REPLAY = { sides: [], spentUsd: 0, headline: null }

function withReplay(
  d: Omit<DatasetListItem, 'replay'>,
  replays: Map<string, DatasetListItem['replay']>,
): DatasetListItem {
  return { ...d, replay: replays.get(d.id) ?? NO_REPLAY }
}

/**
 * One dataset: its frozen tasks, oldest frozen first, and where each of its
 * tasks stands in mining (`tr_task_progress`): its sessions' candidates under
 * the question it was labelled with and the segmenter that cut them, and the
 * spans fixes made of them. Null when there is none.
 */
export async function loadDataset(db: DB, orgId: string, id: string): Promise<DatasetDetail | null> {
  const row = await db.get<Row>(`SELECT ${COLUMNS} FROM datasets d ${CREATOR} WHERE d.org_id = $1 AND d.id = $2`, [
    orgId,
    id,
  ])
  if (!row) return null
  const tasks = await db.all<Omit<DatasetTask, 'taken' | 'frozenAt'> & { frozenAt: Date }>(
    `SELECT t.id, ${TASK_TITLE} AS title, t.task_type AS "taskType", t.labels ->> 'complexity' AS complexity, t.repo,
            t.session_id AS "sessionId", coalesce(t.host -> 'source' ->> 'agent_id', 'main') AS "agentId",
            (t.host -> 'source' ->> 'turns')::int AS turns, t.host -> 'verification' ->> 'verdict' AS verdict,
            t.frozen_at AS "frozenAt"
       FROM dataset_tasks x
       JOIN tr_tasks t ON t.org_id = x.org_id AND t.id = x.task_id
       LEFT JOIN tr_task_titles tt ON tt.org_id = t.org_id AND tt.task_id = t.id
      WHERE x.org_id = $1 AND x.dataset_id = $2
      ORDER BY t.frozen_at, t.id`,
    [orgId, id],
  )
  const progress = await db.all<TaskProgress>(
    `SELECT p.task_key AS "taskKey", p.session_id AS "sessionId", p.agent_id AS "agentId",
            p.first_request_id AS "firstRequestId", p.last_request_id AS "lastRequestId", p.turns,
            p.task_type AS "taskType", p.labels, p.origin, c.first_prompt AS "firstPrompt",
            p.stage, p.status, p.ended, p.reasons, p.dropped_by AS "droppedBy",
            p.verdict_summary AS "verdictSummary", p.task_id AS "taskId", p.reused
       FROM tr_task_progress p
       JOIN datasets d ON d.org_id = p.org_id AND d.id = p.dataset_id
       LEFT JOIN tr_candidates c ON c.org_id = p.org_id AND c.session_id = p.session_id
                                AND c.fingerprint = d.fingerprint AND c.segmenter_version = d.segmenter_version
                                AND c.agent_id = p.agent_id AND c.first_request_id = p.first_request_id
                                AND p.origin = 'labels'
       LEFT JOIN sessions s ON s.org_id = p.org_id AND s.session_id = p.session_id
      WHERE p.org_id = $1 AND p.dataset_id = $2
      ORDER BY s.started_at DESC NULLS LAST, p.session_id, p.agent_id <> 'main', p.first_request_id, p.task_key`,
    [orgId, id],
  )
  const [runs, taken, replay, replays] = await Promise.all([
    runsOf(db, orgId, id),
    takenOf(db, orgId, id),
    replayOf(db, orgId, id),
    replaySummaries(db, orgId),
  ])
  return {
    dataset: withReplay(item(row), replays),
    replay,
    tasks: tasks.map((t) => ({ ...t, frozenAt: new Date(t.frozenAt).toISOString(), taken: taken.get(t.id) ?? [] })),
    progress,
    runs,
  }
}

/** The ids among `userIds` that are people in the organization. */
export async function peopleIn(db: DB, orgId: string, userIds: string[]): Promise<string[]> {
  const rows = await db.all<{ id: string }>(`SELECT id FROM users WHERE org_id = $1 AND id = ANY($2)`, [orgId, userIds])
  return rows.map((r) => r.id)
}
