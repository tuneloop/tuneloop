/**
 * Task mining's datasets, queued into and read from the gateway's `datasets`,
 * `dataset_sessions` and `tr_candidates` (repo-root migrations/029_datasets.sql),
 * and the frozen tasks they hold (`dataset_tasks`, 035_verify_freeze.sql).
 *
 * Creating one queues it. The mining service (mining/) claims it, picks
 * sessions from its window, labels them with the organization's own classifier
 * and segments them into candidate tasks, then snapshots, drafts, verifies and
 * freezes them until the dataset holds the tasks it asked for. Everything else
 * here reads what that wrote: where each task stands is the gateway's
 * `tr_task_progress` view (039), the one definition the mining worker closes
 * datasets by. Every query is scoped by organization as well as by id.
 */
import type { DB } from './db'
import { newDatasetId } from './ids'
import { replayOf, replaySummaries, runsOf, takenOf, type DatasetReplay, type ReplayRun, type Taken } from './replay'
import type { Headline } from './replay-rules'
import { TASK_TITLE } from './tasks'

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
  /** Tasks asked for. Mining stops once its sessions hold 2.5 times as many candidates. */
  size: number
  status: DatasetStatus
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
  /** Its sessions' window, and whose sessions; null owners is everyone's. */
  since: string | null
  until: string | null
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
  | 'waiting'
  | 'running'
  | 'retrying'
  | 'gave_up'
  | 'dropped'
  | 'out_of_rounds'
  | 'unchanged'
  | 'frozen'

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
  owners: string[] | null
  createdBy: string
}

const COLUMNS = `d.id, d.name, d.size, d.status, d.error, d.spent_usd AS "spentUsd",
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
                 (SELECT count(*) FROM dataset_sessions x
                    JOIN tr_candidates c ON c.org_id = x.org_id AND c.session_id = x.session_id
                                        AND c.fingerprint = d.fingerprint
                                        AND c.segmenter_version = d.segmenter_version
                   WHERE x.org_id = d.org_id AND x.dataset_id = d.id)::int AS candidates,
                 (SELECT count(*) FROM tr_task_progress p
                   WHERE p.org_id = d.org_id AND p.dataset_id = d.id AND p.snapshot_status = 'ok')::int AS snapshotted,
                 (SELECT count(*) FROM tr_task_progress p
                   WHERE p.org_id = d.org_id AND p.dataset_id = d.id AND p.snapshot_status = 'ok'
                     AND p.draft_status = 'ok')::int AS drafted,
                 (SELECT count(*) FROM dataset_tasks x
                   WHERE x.org_id = d.org_id AND x.dataset_id = d.id)::int AS tasks,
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
  byType: Record<string, number>
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

function item(row: Row): Omit<DatasetListItem, 'replay'> {
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    status: row.status,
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
    byType: row.byType,
  }
}

/** Queue a dataset for mining. Returns its id. */
export async function createDataset(db: DB, orgId: string, input: NewDataset): Promise<string> {
  const id = newDatasetId()
  await db.run(
    `INSERT INTO datasets (org_id, id, name, created_by, size, since, until, owners)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [orgId, id, input.name, input.createdBy, input.size, input.since, input.until, input.owners],
  )
  return id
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
  const row = await db.get<Row>(
    `SELECT ${COLUMNS} FROM datasets d ${CREATOR} WHERE d.org_id = $1 AND d.id = $2`,
    [orgId, id],
  )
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
            p.verdict_summary AS "verdictSummary", p.task_id AS "taskId"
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
  const rows = await db.all<{ id: string }>(`SELECT id FROM users WHERE org_id = $1 AND id = ANY($2)`, [
    orgId,
    userIds,
  ])
  return rows.map((r) => r.id)
}
