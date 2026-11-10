/**
 * Task replay's runs (docs/task-replay.md §4), in the gateway's `replay_runs`
 * and `replay_cells` (repo-root migrations/043_replay_runs.sql).
 *
 * A run is started on a dataset, for a harness and some models. Each model gets
 * a cell for every task of the dataset it has no ok, queued or running cell for
 * in that harness, in any run: a task two datasets hold runs once. Models
 * missing the same tasks share a run. A port of enterprise's `store.missing`
 * and `createRun` (`packages/store/src/replay.ts`, `task-replay.ts`), with the
 * harness as part of a cell.
 *
 * Nothing runs here. The cells a run is created with are its queue: the mining
 * service claims each with a lease and writes what came of it. Cancelling stops
 * what hasn't started; resuming queues again what didn't finish, and what
 * finished ungraded. Every query is scoped by organization as well as by id.
 */
import type { DB } from './db'
import type { DatasetPerson } from './datasets'
import { newCellId, newRunId } from './ids'
import { headline, type Headline, type Planning, type RoutingEvidence } from './replay-rules'
import { miningModels, sandboxSetup } from './sandbox'
import { TASK_TITLE } from './tasks'

/** The harnesses a candidate runs in. */
export const HARNESSES = ['claude-code', 'codex', 'opencode', 'pi'] as const
export type Harness = (typeof HARNESSES)[number]

/** Reasoning effort a run may ask for; none is the model's own. */
export const EFFORTS = ['low', 'medium', 'high'] as const
export type Effort = (typeof EFFORTS)[number]

export type RunStatus = 'queued' | 'running' | 'judging' | 'done' | 'failed' | 'cancelled'

/** At most this many cells in one run, as enterprise caps it. */
export const MAX_CELLS = 1000
/** Cells one run may run at once. The organization's `max_sandboxes` caps every run together. */
export const MAX_PARALLEL = 32

const LIVE: RunStatus[] = ['queued', 'running', 'judging']
/** A cell counts as done, or on its way, for a model that would run its task again. */
const TAKEN = `('ok', 'queued', 'running')`

export interface RunSettings {
  effort: Effort | null
  /** Cells it runs at once. */
  parallel: number
  /** The support agents' gateway models. */
  grader: string
  simulator: string
  environment: string
}

export interface RunFailure {
  cellId: string
  taskId: string
  title: string
  model: string
  reason: string
}

export interface ReplayRun {
  id: string
  label: string
  status: RunStatus
  harness: Harness
  models: string[]
  settings: RunSettings
  force: boolean
  /** Cells it was created with, those that came out ok, and those that failed. */
  cells: number
  done: number
  failed: number
  /** Its comparisons that failed or were cancelled: judged again if it is resumed. */
  unjudged: number
  /** What its cells cost so far: the candidates', the grading's and the replay agents'. */
  spentUsd: number
  error: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  createdBy: DatasetPerson | null
  failures: RunFailure[]
}

/** A model and harness with a cell on a task, done or on its way. */
export interface Taken {
  model: string
  harness: Harness
}

export interface NewRuns {
  harness: Harness
  models: string[]
  effort: Effort | null
  /** Cells each run runs at once; the organization's `max_sandboxes` when absent. */
  parallel: number | null
  /** Each support agent's model; the organization's mining model when absent. */
  support: Partial<Pick<RunSettings, 'grader' | 'simulator' | 'environment'>>
  force: boolean
  /** The runs' label; the dataset's name and today's date when absent. */
  label: string | null
  createdBy: string
}

/** The runs started: each one's models, and how many tasks they run. */
export interface StartedRun {
  id: string
  tasks: number
  models: string[]
}

/** Why runs could not be started: a 400 for what was asked, a 409 for what the organization must do first. */
export class RunRefused extends Error {
  constructor(
    readonly status: 400 | 409,
    message: string,
  ) {
    super(message)
    this.name = 'RunRefused'
  }
}

/** What a run can be started with, and what must be done before one can. */
export interface RunOptions {
  harnesses: readonly Harness[]
  /** The published models that hold a credential, as the mining model is picked from. */
  models: string[]
  defaults: {
    harness: Harness
    parallel: number
    support: Pick<RunSettings, 'grader' | 'simulator' | 'environment'> | null
  }
  /** The sentence that says what to do first; null when a run can start. */
  unready: string | null
  /** What a run's cost is estimated from. */
  planning: Planning
}

const NO_SETUP = 'Choose how sandboxes run, and the mining model, on the Benchmarks tab before running models.'
const NO_MINING_MODEL =
  'Choose the mining model on the Benchmarks tab before running models: replays call models on its key.'
const NO_TASKS = 'This dataset has no frozen tasks yet: models run once mining freezes some.'

async function unreadyFor(db: DB, orgId: string, datasetId: string) {
  const setup = await sandboxSetup(db, orgId)
  if (!setup) return { setup, why: NO_SETUP }
  if (!setup.miningModel || !setup.hasMiningKey) return { setup, why: NO_MINING_MODEL }
  const tasks = await db.get<{ n: number }>(
    `SELECT count(*)::int AS n FROM dataset_tasks WHERE org_id = $1 AND dataset_id = $2`,
    [orgId, datasetId],
  )
  return { setup, why: tasks?.n ? null : NO_TASKS }
}

export async function runOptions(db: DB, orgId: string, datasetId: string): Promise<RunOptions> {
  const [{ setup, why }, models, planning] = await Promise.all([
    unreadyFor(db, orgId, datasetId),
    miningModels(db, orgId),
    planningOf(db, orgId),
  ])
  const m = setup?.miningModel ?? null
  return {
    harnesses: HARNESSES,
    models,
    defaults: {
      harness: 'claude-code',
      parallel: Math.min(setup?.maxSandboxes ?? 4, MAX_PARALLEL),
      support: m ? { grader: m, simulator: m, environment: m } : null,
    },
    unready: why,
    planning,
  }
}

const num = (v: string | number | null | undefined) => (v == null ? null : Number(v))

/**
 * What the organization's cells and comparisons cost so far, for a run's estimate (enterprise's `planning()`): a
 * candidate's mean per task by side and task type, and over every type; the grader's and the replay's own agents'
 * mean per cell; the judge's mean per comparison. Only what came out ok counts: a failure's cost says little of
 * what a run costs.
 */
export async function planningOf(db: DB, orgId: string): Promise<Planning> {
  const [agents, cells, judged] = await Promise.all([
    db.all<{ harness: string; model: string; task_type: string | null; cost: string | number }>(
      `SELECT c.harness, c.model, t.task_type, AVG(c.agent_cost_usd) AS cost
         FROM replay_cells c JOIN tr_tasks t ON t.org_id = c.org_id AND t.id = c.task_id
        WHERE c.org_id = $1 AND c.status = 'ok' AND c.agent_cost_usd IS NOT NULL
        GROUP BY GROUPING SETS ((c.harness, c.model, t.task_type), (c.harness, c.model))`,
      [orgId],
    ),
    db.get<{ grade: string | number | null; replay: string | number | null }>(
      `SELECT AVG(grade_cost_usd) AS grade, AVG(replay_cost_usd) AS replay FROM replay_cells
        WHERE org_id = $1 AND status = 'ok'`,
      [orgId],
    ),
    db.get<{ cost: string | number | null }>(
      `SELECT AVG(cost_usd) AS cost FROM replay_comparisons WHERE org_id = $1 AND status = 'ok'`,
      [orgId],
    ),
  ])
  const agentCost: Record<string, Record<string, number>> = {}
  for (const a of agents) (agentCost[`${a.harness}/${a.model}`] ??= {})[a.task_type ?? ''] = Number(a.cost)
  return {
    agentCost,
    gradeCost: num(cells?.grade),
    replayCost: num(cells?.replay),
    judgeCost: num(judged?.cost),
  }
}

const today = () => new Date().toISOString().slice(0, 10)

/**
 * Start runs on a dataset (which the caller has found in the organization).
 * Throws `RunRefused` when nothing can run, or something asked for can't.
 */
export async function startRuns(db: DB, orgId: string, datasetId: string, input: NewRuns): Promise<StartedRun[]> {
  return db.tx(async (tx) => {
    // One start at a time per organization, so two can't both find a task missing.
    await tx.run(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`replay-runs:${orgId}`])
    const { setup, why } = await unreadyFor(tx, orgId, datasetId)
    if (why) throw new RunRefused(409, why)
    const served = new Set(await miningModels(tx, orgId))
    const unserved = input.models.filter((m) => !served.has(m))
    if (unserved.length) {
      throw new RunRefused(
        400,
        `not a model this organization’s published configuration serves: ${unserved.join(', ')}`,
      )
    }
    const m = setup!.miningModel!
    const support = {
      grader: input.support.grader ?? m,
      simulator: input.support.simulator ?? m,
      environment: input.support.environment ?? m,
    }
    for (const [role, model] of Object.entries(support)) {
      if (!served.has(model))
        throw new RunRefused(400, `the ${role}'s model is not one this organization serves: ${model}`)
    }
    const settings: RunSettings = {
      effort: input.effort,
      parallel: input.parallel ?? Math.min(setup!.maxSandboxes, MAX_PARALLEL),
      ...support,
    }

    const tasks = (
      await tx.all<{ taskId: string }>(
        `SELECT task_id AS "taskId" FROM dataset_tasks WHERE org_id = $1 AND dataset_id = $2 ORDER BY added_at, task_id`,
        [orgId, datasetId],
      )
    ).map((r) => r.taskId)
    const taken = new Set(
      input.force
        ? []
        : (
            await tx.all<{ taskId: string; model: string }>(
              `SELECT DISTINCT task_id AS "taskId", model FROM replay_cells
                WHERE org_id = $1 AND harness = $2 AND model = ANY($3) AND task_id = ANY($4) AND status IN ${TAKEN}`,
              [orgId, input.harness, input.models, tasks],
            )
          ).map((r) => `${r.model}\n${r.taskId}`),
    )

    // Models missing the same tasks share a run.
    const groups = new Map<string, { tasks: string[]; models: string[] }>()
    for (const model of input.models) {
      const missing = tasks.filter((t) => !taken.has(`${model}\n${t}`))
      if (!missing.length) continue
      const key = missing.join('\n')
      const group = groups.get(key) ?? { tasks: missing, models: [] }
      group.models.push(model)
      groups.set(key, group)
    }
    if (!groups.size) {
      throw new RunRefused(
        400,
        `every model picked already has a cell for every task in ${input.harness}; re-run existing cells to run them again`,
      )
    }
    for (const g of groups.values()) {
      if (g.tasks.length * g.models.length > MAX_CELLS) {
        throw new RunRefused(400, `a run is at most ${MAX_CELLS} cells; pick fewer models`)
      }
    }

    const name = (await tx.get<{ name: string }>(`SELECT name FROM datasets WHERE org_id = $1 AND id = $2`, [
      orgId,
      datasetId,
    ]))!.name
    const label = input.label ?? `${name} · ${today()}`
    const started: StartedRun[] = []
    for (const g of groups.values()) {
      const id = newRunId()
      await tx.run(
        `INSERT INTO replay_runs (org_id, id, dataset_id, label, harness, models, settings, force, cells, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          orgId,
          id,
          datasetId,
          label,
          input.harness,
          g.models,
          JSON.stringify(settings),
          input.force,
          g.tasks.length * g.models.length,
          input.createdBy,
        ],
      )
      const cells = g.tasks.flatMap((task) => g.models.map((model) => ({ id: newCellId(), task, model })))
      await tx.run(
        `INSERT INTO replay_cells (org_id, id, run_id, task_id, model, harness)
         SELECT $1, c.id, $2, c.task, c.model, $3
           FROM unnest($4::text[], $5::text[], $6::text[]) AS c(id, task, model)`,
        [orgId, id, input.harness, cells.map((c) => c.id), cells.map((c) => c.task), cells.map((c) => c.model)],
      )
      started.push({ id, tasks: g.tasks.length, models: g.models })
    }
    return started
  })
}

/** Why a run could not be cancelled or resumed. */
export type RunUnchanged = 'missing' | 'not-live' | 'live' | 'nothing-left'

/**
 * Cancel a live run, and its cells and comparisons not yet started. A running
 * cell stops after its current agent run; a running comparison finishes, and
 * the worker then rates the run's pools with what it judged.
 */
export async function cancelRun(db: DB, orgId: string, runId: string): Promise<ReplayRun | RunUnchanged> {
  return db.tx(async (tx) => {
    const done = await tx.run(
      `UPDATE replay_runs SET status = 'cancelled', finished_at = now()
        WHERE org_id = $1 AND id = $2 AND status = ANY($3)`,
      [orgId, runId, LIVE],
    )
    if (!done) return (await runExists(tx, orgId, runId)) ? 'not-live' : 'missing'
    for (const table of ['replay_cells', 'replay_comparisons'])
      await tx.run(
        `UPDATE ${table} SET status = 'cancelled', finished_at = now()
          WHERE org_id = $1 AND run_id = $2 AND status = 'queued'`,
        [orgId, runId],
      )
    return (await loadRun(tx, orgId, runId))!
  })
}

/**
 * Queue again a run that ended with cells that didn't finish: those that
 * failed, were cancelled, or came out ungraded. A running cell is left to its
 * worker. Enterprise's `resumeRun`. A run with every cell finished that ended
 * while judging, or with judgments that failed, judges those again: its
 * comparisons that were cancelled or failed go back in the queue. Either way
 * it is rated again when it is done.
 */
export async function resumeRun(db: DB, orgId: string, runId: string): Promise<ReplayRun | RunUnchanged> {
  return db.tx(async (tx) => {
    const run = await tx.get<{ status: RunStatus }>(
      `SELECT status FROM replay_runs WHERE org_id = $1 AND id = $2 FOR UPDATE`,
      [orgId, runId],
    )
    if (!run) return 'missing'
    if (LIVE.includes(run.status)) return 'live'
    const redone = await tx.run(
      `UPDATE replay_cells
          SET status = 'queued', error = NULL, attempts = 0, claimed_at = NULL, started_at = NULL, finished_at = NULL
        WHERE org_id = $1 AND run_id = $2
          AND (status IN ('error', 'cancelled') OR (status = 'ok' AND score IS NULL))`,
      [orgId, runId],
    )
    // with cells to run, judging queues its pairs again once they end, those that failed or were cancelled included
    const rejudged = redone
      ? 0
      : await tx.run(
          `UPDATE replay_comparisons
              SET status = 'queued', error = NULL, attempts = 0, claimed_at = NULL, finished_at = NULL
            WHERE org_id = $1 AND run_id = $2 AND status IN ('error', 'cancelled')`,
          [orgId, runId],
        )
    if (!redone && !rejudged) return 'nothing-left'
    await tx.run(
      `UPDATE replay_runs SET status = $3, error = NULL, finished_at = NULL, rated_at = NULL
        WHERE org_id = $1 AND id = $2`,
      [orgId, runId, redone ? 'queued' : 'judging'],
    )
    return (await loadRun(tx, orgId, runId))!
  })
}

async function runExists(db: DB, orgId: string, runId: string): Promise<boolean> {
  return Boolean(await db.get(`SELECT 1 FROM replay_runs WHERE org_id = $1 AND id = $2`, [orgId, runId]))
}

interface RunRow {
  id: string
  label: string
  status: RunStatus
  harness: Harness
  models: string[]
  settings: RunSettings
  force: boolean
  cells: number
  done: number
  failed: number
  unjudged: number
  spentUsd: string | number
  error: string | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  creatorId: string | null
  creatorName: string | null
  creatorEmail: string | null
}

/** What a run (`r`) has spent: its cells (the candidates, grading, the replay agents) and its judging. */
const RUN_SPENT = `((SELECT coalesce(sum(coalesce(c.agent_cost_usd, 0) + coalesce(c.grade_cost_usd, 0) + coalesce(c.replay_cost_usd, 0)), 0)
     FROM replay_cells c WHERE c.org_id = r.org_id AND c.run_id = r.id)
  + (SELECT coalesce(sum(j.cost_usd), 0) FROM replay_comparisons j WHERE j.org_id = r.org_id AND j.run_id = r.id))`

const RUN_COLUMNS = `r.id, r.label, r.status, r.harness, r.models, r.settings, r.force, r.cells,
  (SELECT count(*) FROM replay_cells c WHERE c.org_id = r.org_id AND c.run_id = r.id AND c.status = 'ok')::int AS done,
  (SELECT count(*) FROM replay_cells c WHERE c.org_id = r.org_id AND c.run_id = r.id AND c.status = 'error')::int AS failed,
  (SELECT count(*) FROM replay_comparisons j WHERE j.org_id = r.org_id AND j.run_id = r.id
     AND j.status IN ('error', 'cancelled'))::int AS unjudged,
  ${RUN_SPENT} AS "spentUsd",
  r.error, r.created_at AS "createdAt", r.started_at AS "startedAt", r.finished_at AS "finishedAt",
  u.id AS "creatorId", u.name AS "creatorName", u.email AS "creatorEmail"`
const RUN_CREATOR = `LEFT JOIN users u ON u.id = r.created_by AND u.org_id = r.org_id`

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

function shownRun(row: RunRow, failures: RunFailure[]): ReplayRun {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    harness: row.harness,
    models: row.models,
    settings: row.settings,
    force: row.force,
    cells: row.cells,
    done: row.done,
    failed: row.failed,
    unjudged: row.unjudged,
    spentUsd: Number(row.spentUsd),
    error: row.error,
    createdAt: new Date(row.createdAt).toISOString(),
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    createdBy:
      row.creatorId && row.creatorEmail ? { id: row.creatorId, name: row.creatorName, email: row.creatorEmail } : null,
    failures,
  }
}

async function failuresOf(db: DB, orgId: string, runIds: string[]): Promise<Map<string, RunFailure[]>> {
  const rows = await db.all<RunFailure & { runId: string }>(
    `SELECT c.run_id AS "runId", c.id AS "cellId", c.task_id AS "taskId", ${TASK_TITLE} AS title, c.model,
            coalesce(c.error, c.stopped_reason, 'failed') AS reason
       FROM replay_cells c
       LEFT JOIN tr_tasks t ON t.org_id = c.org_id AND t.id = c.task_id
       LEFT JOIN tr_task_titles tt ON tt.org_id = c.org_id AND tt.task_id = c.task_id
      WHERE c.org_id = $1 AND c.run_id = ANY($2) AND c.status = 'error'
      ORDER BY c.finished_at NULLS LAST, c.id`,
    [orgId, runIds],
  )
  const out = new Map<string, RunFailure[]>()
  for (const { runId, ...failure } of rows) out.set(runId, [...(out.get(runId) ?? []), failure])
  return out
}

/** One run; null when the organization has none by that id. */
export async function loadRun(db: DB, orgId: string, runId: string): Promise<ReplayRun | null> {
  const row = await db.get<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM replay_runs r ${RUN_CREATOR} WHERE r.org_id = $1 AND r.id = $2`,
    [orgId, runId],
  )
  if (!row) return null
  return shownRun(row, (await failuresOf(db, orgId, [row.id])).get(row.id) ?? [])
}

/** The runs started on a dataset, newest first. */
export async function runsOf(db: DB, orgId: string, datasetId: string): Promise<ReplayRun[]> {
  const rows = await db.all<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM replay_runs r ${RUN_CREATOR}
      WHERE r.org_id = $1 AND r.dataset_id = $2 ORDER BY r.created_at DESC, r.id`,
    [orgId, datasetId],
  )
  const failures = await failuresOf(
    db,
    orgId,
    rows.map((r) => r.id),
  )
  return rows.map((r) => shownRun(r, failures.get(r.id) ?? []))
}

/** Each of a dataset's tasks' models and harnesses with a cell done or on its way, from any run. */
export async function takenOf(db: DB, orgId: string, datasetId: string): Promise<Map<string, Taken[]>> {
  const rows = await db.all<Taken & { taskId: string }>(
    `SELECT DISTINCT c.task_id AS "taskId", c.model, c.harness
       FROM dataset_tasks x
       JOIN replay_cells c ON c.org_id = x.org_id AND c.task_id = x.task_id
      WHERE x.org_id = $1 AND x.dataset_id = $2 AND c.status IN ${TAKEN}
      ORDER BY c.model, c.harness`,
    [orgId, datasetId],
  )
  const out = new Map<string, Taken[]>()
  for (const { taskId, ...taken } of rows) out.set(taskId, [...(out.get(taskId) ?? []), taken])
  return out
}

export type CellStatus = 'queued' | 'running' | 'ok' | 'error' | 'cancelled'

/** What a cell cost, as the gateway priced its calls: the candidate's, the grader's, and the replay agents'. */
export interface CellCosts {
  agent: number
  grade: number
  replay: number
}

/** One cell on a task's page: a model's replay of it, in a harness, in a run. */
export interface TaskResult {
  cellId: string
  runId: string
  runLabel: string
  model: string
  harness: Harness
  status: CellStatus
  /** Null on a cell that is not `ok`, or one left ungraded. */
  score: number | null
  verdict: string | null
  seconds: number | null
  costs: CellCosts
  /** Why it stopped, or the error it ended in. */
  reason: string | null
  startedAt: string | null
  finishedAt: string | null
}

/** A grade's gate, score or criterion row (`score.evaluate` in mining/…/replay/score.py). */
export interface CellCheck {
  name: string
  kind: 'deterministic' | 'judge' | 'criterion'
  score: number
  weight: number
  passed: boolean
  detail: string
  informational: boolean
}

/** One cell, for its result page. Its blobs by name only: their digests stay on the server. */
export interface CellResult extends TaskResult {
  taskId: string
  title: string
  taskType: string
  complexity: string | null
  repo: string
  datasetId: string
  datasetName: string
  settings: RunSettings
  stoppedReason: string | null
  error: string | null
  checks: CellCheck[]
  /** What the cell kept (`cell.py`): runs, simulator, environment, verifier, grade, settings, history. */
  detail: Record<string, unknown>
  blobs: string[]
  /** The judge's verdicts on it against other sides. */
  comparisons: CellComparison[]
}

interface CellRow {
  cellId: string
  runId: string
  runLabel: string
  model: string
  harness: Harness
  status: CellStatus
  score: number | null
  verdict: string | null
  seconds: number | null
  agent: string | number | null
  grade: string | number | null
  replay: string | number | null
  stoppedReason: string | null
  error: string | null
  startedAt: Date | null
  finishedAt: Date | null
}

const CELL_COLUMNS = `c.id AS "cellId", c.run_id AS "runId", r.label AS "runLabel", c.model, c.harness, c.status,
  c.score, c.verdict, c.seconds, c.agent_cost_usd AS agent, c.grade_cost_usd AS grade, c.replay_cost_usd AS replay,
  c.stopped_reason AS "stoppedReason", c.error, c.started_at AS "startedAt", c.finished_at AS "finishedAt"`

function shownResult(row: CellRow): TaskResult {
  return {
    cellId: row.cellId,
    runId: row.runId,
    runLabel: row.runLabel,
    model: row.model,
    harness: row.harness,
    status: row.status,
    score: row.status === 'ok' && row.score != null ? Number(row.score) : null,
    verdict: row.status === 'ok' ? row.verdict : null,
    seconds: row.seconds == null ? null : Number(row.seconds),
    costs: { agent: Number(row.agent ?? 0), grade: Number(row.grade ?? 0), replay: Number(row.replay ?? 0) },
    reason: row.status === 'error' ? (row.error ?? row.stoppedReason) : row.stoppedReason,
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
  }
}

/** Every cell that started on a task, in any run, newest first. */
export async function resultsOf(db: DB, orgId: string, taskId: string): Promise<TaskResult[]> {
  const rows = await db.all<CellRow>(
    `SELECT ${CELL_COLUMNS}
       FROM replay_cells c JOIN replay_runs r ON r.org_id = c.org_id AND r.id = c.run_id
      WHERE c.org_id = $1 AND c.task_id = $2 AND c.status <> 'queued' AND c.started_at IS NOT NULL
      ORDER BY coalesce(c.finished_at, c.started_at) DESC, c.id`,
    [orgId, taskId],
  )
  return rows.map(shownResult)
}

interface CellDetailRow extends CellRow {
  taskId: string
  title: string
  taskType: string
  labels: Record<string, string>
  repo: string
  datasetId: string
  datasetName: string
  settings: RunSettings
  checks: CellCheck[]
  detail: Record<string, unknown>
  blobs: Record<string, string>
}

async function cellRow(db: DB, orgId: string, cellId: string): Promise<CellDetailRow | undefined> {
  return db.get<CellDetailRow>(
    `SELECT ${CELL_COLUMNS}, c.task_id AS "taskId", ${TASK_TITLE} AS title, t.task_type AS "taskType", t.labels, t.repo,
            r.dataset_id AS "datasetId", d.name AS "datasetName", r.settings, c.checks, c.detail, c.blobs
       FROM replay_cells c
       JOIN replay_runs r ON r.org_id = c.org_id AND r.id = c.run_id
       JOIN datasets d ON d.org_id = r.org_id AND d.id = r.dataset_id
       JOIN tr_tasks t ON t.org_id = c.org_id AND t.id = c.task_id
       LEFT JOIN tr_task_titles tt ON tt.org_id = c.org_id AND tt.task_id = c.task_id
      WHERE c.org_id = $1 AND c.id = $2`,
    [orgId, cellId],
  )
}

/** One cell, for its result page; null when the organization has none by that id. */
export async function loadCell(db: DB, orgId: string, cellId: string): Promise<CellResult | null> {
  const row = await cellRow(db, orgId, cellId)
  if (!row) return null
  return {
    ...shownResult(row),
    taskId: row.taskId,
    title: row.title,
    taskType: row.taskType,
    complexity: row.labels?.complexity ?? null,
    repo: row.repo,
    datasetId: row.datasetId,
    datasetName: row.datasetName,
    settings: row.settings,
    stoppedReason: row.stoppedReason,
    error: row.error,
    checks: row.checks ?? [],
    detail: row.detail ?? {},
    blobs: Object.keys(row.blobs ?? {}),
    comparisons: await comparisonsOf(db, orgId, cellId),
  }
}

/** The digest of a blob a cell's row names; null when it names none by that name, or there is no such cell. */
export async function cellBlobDigest(db: DB, orgId: string, cellId: string, name: string): Promise<string | null> {
  const row = await db.get<{ digest: string | null }>(
    `SELECT blobs ->> $3 AS digest FROM replay_cells WHERE org_id = $1 AND id = $2`,
    [orgId, cellId, name],
  )
  return row?.digest ?? null
}

// -- judging, ratings and routing ---------------------------------------------------------

/** A side's rating in one metric and scope (mining's `pairwise.rated`): Elo with its 90% interval, its judged record,
 *  and (per-cell and combined) the mean of its cells' own scores. */
export interface SideRating {
  elo: number
  low: number | null
  high: number | null
  wins: number
  ties: number
  losses: number
  score?: number | null
}

/** {metric: {scope: {side: rating}}}: the latest of each, for one pool. */
export type Ratings = Record<string, Record<string, Record<string, SideRating>>>

/** A side's own numbers over its latest graded cell per task. */
export interface SideStat {
  side: string
  model: string
  harness: Harness
  tasks: number
  meanScore: number | null
  costPerTask: number | null
  secondsPerTask: number | null
}

/** What a dataset's replays add to its page. */
export interface DatasetReplay {
  ratings: Ratings
  routing: RoutingEvidence[]
  stats: { overall: SideStat[]; byComplexity: Record<string, SideStat[]> }
  /** Each task's latest graded cell per side: the heatmap's. */
  scores: Record<string, Record<string, { score: number; cellId: string }>>
}

/** A pool's latest ratings. */
export async function ratingsOf(db: DB, orgId: string, pool: string): Promise<Ratings> {
  const rows = await db.all<{ metric: string; scope: string; ratings: Record<string, SideRating> }>(
    `SELECT DISTINCT ON (metric, scope) metric, scope, ratings FROM replay_ratings
      WHERE org_id = $1 AND pool = $2 ORDER BY metric, scope, computed_at DESC`,
    [orgId, pool],
  )
  const out: Ratings = {}
  for (const r of rows) (out[r.metric] ??= {})[r.scope] = r.ratings
  return out
}

/** A pool's routing evidence. */
export async function routingOf(db: DB, orgId: string, pool: string): Promise<RoutingEvidence[]> {
  return db.all<RoutingEvidence>(
    `SELECT slice, baseline, candidate, tasks, gap, quantiles, parts, cost FROM replay_routing
      WHERE org_id = $1 AND pool = $2 ORDER BY candidate, baseline, tasks DESC`,
    [orgId, pool],
  )
}

/** Each (task, side)'s latest graded cell on a dataset's tasks, whichever run made it: what every page reads. */
const LATEST_GRADED = `SELECT DISTINCT ON (c.task_id, c.model, c.harness) c.id, c.task_id, c.model, c.harness, c.score,
         c.agent_cost_usd, c.seconds, t.labels ->> 'complexity' AS complexity
    FROM replay_cells c
    JOIN tr_tasks t ON t.org_id = c.org_id AND t.id = c.task_id
   WHERE c.org_id = $1 AND c.status = 'ok' AND c.score IS NOT NULL
     AND c.task_id IN (SELECT task_id FROM dataset_tasks WHERE org_id = $1 AND dataset_id = $2)
   ORDER BY c.task_id, c.model, c.harness, c.finished_at DESC NULLS LAST, c.created_at DESC, c.id`

/** What a dataset's replays add to its page: the latest ratings and routing evidence of its pool, each side's stats
 *  (overall and per complexity), and each task's latest score per side. */
export async function replayOf(db: DB, orgId: string, datasetId: string): Promise<DatasetReplay> {
  const pool = `dataset:${datasetId}`
  const [ratings, routing, cells] = await Promise.all([
    ratingsOf(db, orgId, pool),
    routingOf(db, orgId, pool),
    db.all<{
      id: string
      task_id: string
      model: string
      harness: Harness
      score: number
      agent_cost_usd: string | number | null
      seconds: number | null
      complexity: string | null
    }>(LATEST_GRADED, [orgId, datasetId]),
  ])
  const scores: DatasetReplay['scores'] = {}
  const groups = new Map<string, typeof cells>()
  for (const c of cells) {
    const key = `${c.harness}/${c.model}`
    ;(scores[c.task_id] ??= {})[key] = { score: Number(c.score), cellId: c.id }
    for (const g of ['', c.complexity ? `cx:${c.complexity}` : null]) {
      if (g === null) continue
      groups.set(`${g}\n${key}`, [...(groups.get(`${g}\n${key}`) ?? []), c])
    }
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)
  const round = (x: number | null, n = 4) => (x === null ? null : Math.round(x * 10 ** n) / 10 ** n)
  const stats: DatasetReplay['stats'] = { overall: [], byComplexity: {} }
  for (const [k, cs] of groups) {
    const [g, key] = k.split('\n') as [string, string]
    const harness = key.slice(0, key.indexOf('/')) as Harness
    const costs = cs.filter((c) => c.agent_cost_usd !== null).map((c) => Number(c.agent_cost_usd))
    const secs = cs.filter((c) => c.seconds !== null).map((c) => Number(c.seconds))
    const stat: SideStat = {
      side: key,
      model: key.slice(harness.length + 1),
      harness,
      tasks: cs.length,
      meanScore: round(mean(cs.map((c) => Number(c.score)))),
      costPerTask: round(mean(costs)),
      secondsPerTask: round(mean(secs), 1),
    }
    if (!g) stats.overall.push(stat)
    else (stats.byComplexity[g.slice(3)] ??= []).push(stat)
  }
  const byScore = (a: SideStat, b: SideStat) =>
    (b.meanScore ?? -1) - (a.meanScore ?? -1) || a.side.localeCompare(b.side)
  stats.overall.sort(byScore)
  for (const list of Object.values(stats.byComplexity)) list.sort(byScore)
  return { ratings, routing, stats, scores }
}

/** What the datasets list says of each dataset's replays: the sides with a graded cell on its tasks, what its runs
 *  spent (cells and judging), and the routing headline at the default settings. */
export async function replaySummaries(
  db: DB,
  orgId: string,
): Promise<Map<string, { sides: string[]; spentUsd: number; headline: Headline | null }>> {
  const [sides, spent, routing] = await Promise.all([
    db.all<{ datasetId: string; side: string }>(
      `SELECT DISTINCT x.dataset_id AS "datasetId", c.harness || '/' || c.model AS side
         FROM dataset_tasks x JOIN replay_cells c ON c.org_id = x.org_id AND c.task_id = x.task_id
        WHERE x.org_id = $1 AND c.status = 'ok' AND c.score IS NOT NULL ORDER BY 1, 2`,
      [orgId],
    ),
    db.all<{ datasetId: string; spent: string | number }>(
      `SELECT r.dataset_id AS "datasetId", ${RUN_SPENT} AS spent FROM replay_runs r WHERE r.org_id = $1`,
      [orgId],
    ),
    db.all<RoutingEvidence & { pool: string }>(
      `SELECT pool, slice, baseline, candidate, tasks, gap, quantiles, parts, cost FROM replay_routing
        WHERE org_id = $1 AND pool LIKE 'dataset:%'`,
      [orgId],
    ),
  ])
  const out = new Map<string, { sides: string[]; spentUsd: number; headline: Headline | null }>()
  const of = (id: string) => {
    const got = out.get(id) ?? { sides: [], spentUsd: 0, headline: null }
    out.set(id, got)
    return got
  }
  for (const s of sides) of(s.datasetId).sides.push(s.side)
  for (const s of spent) of(s.datasetId).spentUsd += Number(s.spent)
  const rowsBy = new Map<string, RoutingEvidence[]>()
  for (const { pool, ...row } of routing) {
    const id = pool.slice('dataset:'.length)
    rowsBy.set(id, [...(rowsBy.get(id) ?? []), row])
  }
  for (const [id, rows] of rowsBy) of(id).headline = headline(rows)
  return out
}

/** One judge's verdict on a cell, from its side: this cell was A or B, and the judge preferred it clearly, slightly,
 *  not at all (`tie`), or the other (`slightly_other`, `clearly_other`). */
export interface CellComparison {
  id: string
  other: string
  otherCellId: string
  side: 'A' | 'B'
  preference: string | null
  criteria: Record<string, { preference: string | null; evidence: string | null }> | null
  analysis: string | null
  judgeModel: string
}

/** A judge's preference from each side's view, A's then B's. */
export const FROM_SIDE: Record<string, [string, string]> = {
  A_clearly: ['clearly', 'clearly_other'],
  A_slightly: ['slightly', 'slightly_other'],
  tie: ['tie', 'tie'],
  B_slightly: ['slightly_other', 'slightly'],
  B_clearly: ['clearly_other', 'clearly'],
}

/** The judged comparisons a cell is in, oldest first. */
export async function comparisonsOf(db: DB, orgId: string, cellId: string): Promise<CellComparison[]> {
  const rows = await db.all<{
    id: string
    cell_a: string
    cell_b: string
    side_a: string
    side_b: string
    preference: string | null
    criteria: CellComparison['criteria']
    analysis: string | null
    judge_model: string
  }>(
    `SELECT id, cell_a, cell_b, side_a, side_b, preference, criteria, analysis, judge_model FROM replay_comparisons
      WHERE org_id = $1 AND (cell_a = $2 OR cell_b = $2) AND status = 'ok' ORDER BY finished_at, id`,
    [orgId, cellId],
  )
  return rows.map((c) => {
    const mine = c.cell_a === cellId ? 0 : 1
    return {
      id: c.id,
      other: mine === 0 ? c.side_b : c.side_a,
      otherCellId: mine === 0 ? c.cell_b : c.cell_a,
      side: mine === 0 ? 'A' : 'B',
      preference: c.preference ? (FROM_SIDE[c.preference]?.[mine] ?? null) : null,
      criteria: c.criteria,
      analysis: c.analysis,
      judgeModel: c.judge_model,
    }
  })
}
