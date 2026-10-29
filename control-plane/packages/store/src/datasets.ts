/**
 * Task mining's datasets, queued into and read from the gateway's `datasets`,
 * `dataset_sessions` and `tr_candidates` (repo-root migrations/029_datasets.sql),
 * and the frozen tasks they hold (`dataset_tasks`, 035_verify_freeze.sql).
 *
 * Creating one queues it. `router mine` claims it, picks sessions from its
 * window, labels them with the organization's own classifier and segments them
 * into candidate tasks (crates/cli/src/mine.rs); the mining service then
 * snapshots, drafts, verifies and freezes them (mining/) until the dataset
 * holds the tasks it asked for. Everything else here reads what those wrote.
 * Every query is scoped by organization as well as by id.
 */
import type { DB } from './db'
import { newDatasetId } from './ids'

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
  /** Candidates whose task snapshot was made, and whose draft was. */
  snapshotted: number
  drafted: number
  /**
   * A ready dataset whose candidates are still being snapshotted or drafted:
   * one has no snapshot or draft yet, or one is running, or failed with
   * attempts left.
   */
  working: boolean
  /** Frozen tasks it holds: at most `size`, fewer when it was done short. */
  tasks: number
}

/** A candidate task: a run of one thread's turns with one `task_type`. */
export interface DatasetCandidate {
  sessionId: string
  /** `main`, or the subagent whose run it is. */
  agentId: string
  firstRequestId: string
  lastRequestId: string
  turns: number
  taskType: string
  /** Every signal's value for the task, `task_type` included. */
  labels: Record<string, string>
  firstPrompt: string | null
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
                 p.snapshotted, p.drafted, (d.status = 'ready' AND p.working) AS working,
                 (SELECT count(*) FROM dataset_tasks x
                   WHERE x.org_id = d.org_id AND x.dataset_id = d.id)::int AS tasks`

const CREATOR = `LEFT JOIN users u ON u.id = d.created_by AND u.org_id = d.org_id`

/**
 * What the mining service made of a dataset's candidates: each one's latest
 * task snapshot (`tr_snapshots`, 033) and latest draft (`tr_draft_jobs`, 034,
 * whose task key is the mining service's: the span and type, hashed). A
 * snapshot or draft is finished once it is ok or dropped, or failed with its
 * attempts spent (the mining service's `MAX_ATTEMPTS`, 3).
 */
const PROGRESS = `LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE s.status = 'ok')::int AS snapshotted,
           count(*) FILTER (WHERE s.status = 'ok' AND j.status = 'ok')::int AS drafted,
           coalesce(bool_or(CASE
             WHEN s.status IS NULL OR s.status = 'running' OR (s.status = 'failed' AND s.attempts < 3) THEN true
             WHEN s.status = 'ok' THEN
               j.status IS NULL OR j.status = 'running' OR (j.status = 'failed' AND j.attempts < 3)
             ELSE false END), false) AS working
      FROM dataset_sessions x
      JOIN tr_candidates c ON c.org_id = x.org_id AND c.session_id = x.session_id
                          AND c.fingerprint = d.fingerprint AND c.segmenter_version = d.segmenter_version
      LEFT JOIN LATERAL (
        SELECT s.status, s.attempts FROM tr_snapshots s
         WHERE s.org_id = c.org_id AND s.session_id = c.session_id AND s.agent_id = c.agent_id
           AND s.first_request_id = c.first_request_id AND s.last_request_id = c.last_request_id
           AND s.task_type = c.task_type
         ORDER BY s.created_at DESC LIMIT 1) s ON true
      LEFT JOIN LATERAL (
        SELECT j.status, j.attempts FROM tr_draft_jobs j
         WHERE j.org_id = c.org_id
           AND j.task_key = left(encode(sha256(convert_to(
                 concat_ws('|', c.session_id, c.agent_id, c.first_request_id, c.last_request_id, c.task_type),
                 'UTF8')), 'hex'), 24)
         ORDER BY j.created_at DESC LIMIT 1) j ON true
     WHERE x.org_id = d.org_id AND x.dataset_id = d.id) p ON true`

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
  working: boolean
  tasks: number
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

function item(row: Row): DatasetListItem {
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
    working: row.working,
    tasks: row.tasks,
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
    `SELECT ${COLUMNS} FROM datasets d ${CREATOR} ${PROGRESS} WHERE d.org_id = $1 ORDER BY d.created_at DESC, d.id`,
    [orgId],
  )
  return rows.map(item)
}

/**
 * One dataset and its candidates: those of its sessions under the question it
 * was labelled with and the segmenter that cut them. Null when there is none.
 */
export async function loadDataset(
  db: DB,
  orgId: string,
  id: string,
): Promise<{ dataset: DatasetListItem; candidates: DatasetCandidate[] } | null> {
  const row = await db.get<Row>(
    `SELECT ${COLUMNS} FROM datasets d ${CREATOR} ${PROGRESS} WHERE d.org_id = $1 AND d.id = $2`,
    [orgId, id],
  )
  if (!row) return null
  const candidates = await db.all<DatasetCandidate>(
    `SELECT c.session_id AS "sessionId", c.agent_id AS "agentId",
            c.first_request_id AS "firstRequestId", c.last_request_id AS "lastRequestId",
            c.turns, c.task_type AS "taskType", c.labels, c.first_prompt AS "firstPrompt"
       FROM datasets d
       JOIN dataset_sessions x ON x.org_id = d.org_id AND x.dataset_id = d.id
       JOIN tr_candidates c ON c.org_id = x.org_id AND c.session_id = x.session_id
                           AND c.fingerprint = d.fingerprint
                           AND c.segmenter_version = d.segmenter_version
       LEFT JOIN sessions s ON s.org_id = c.org_id AND s.session_id = c.session_id
      WHERE d.org_id = $1 AND d.id = $2
      ORDER BY s.started_at DESC NULLS LAST, c.session_id, c.agent_id <> 'main', c.first_request_id`,
    [orgId, id],
  )
  return { dataset: item(row), candidates }
}

/** The ids among `userIds` that are people in the organization. */
export async function peopleIn(db: DB, orgId: string, userIds: string[]): Promise<string[]> {
  const rows = await db.all<{ id: string }>(`SELECT id FROM users WHERE org_id = $1 AND id = ANY($2)`, [
    orgId,
    userIds,
  ])
  return rows.map((r) => r.id)
}
