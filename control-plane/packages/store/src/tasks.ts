/**
 * Frozen tasks, for the Benchmarks tab's task page (docs/benchmarks-ui.md),
 * read from what the mining service wrote (repo-root migrations 033-035):
 * the immutable `tr_tasks` row (`mining/src/tuneloop_mining/freeze.py`,
 * `halves()`), its title, the datasets holding it, its snapshot's starting
 * state, the verifier's findings on the version frozen, and the line of
 * drafts, verdicts and fixes it came from.
 *
 * The nested parts mining defines (later user messages, recorded calls, the
 * reference, the verification) are passed through as mining wrote them, in its
 * snake_case: the page reads them, and a second spelling would be one more
 * thing to keep in step with `spec.py`. Every query is scoped by organization.
 */
import type { DB } from './db'

/**
 * A frozen task's title: the model's (`tr_task_titles`, alias `tt`), else the
 * first line of its first message, else its type, as `freeze.title_of` gives
 * one. Over `tr_tasks` aliased `t`.
 */
export const TASK_TITLE = `coalesce(tt.title,
  nullif(left(rtrim(split_part(btrim(t.sandbox ->> 'input', E' \\t\\r\\n'), E'\\n', 1), E'\\r'), 120), ''),
  t.task_type)`

/** A later user message the replay plays (`spec.ReplayMessage`). */
export interface ReplayMessage {
  request_id: string
  user: string
  replying_to: string
  answers: Array<{ question: string; answer: string }>
}

/** An outside call recorded for playback (`spec.CapturedCall`, plus `freeze.recorded_calls`'s blobs). */
export interface CapturedCall {
  tool_id: string
  turn: number | null
  in_task: boolean
  kind: string
  detail: string
  write: boolean
  state_dependent: boolean
  error: boolean
  call: string
  result_chars: number
  /** Why its output is never played back, or "". */
  withheld: string
  /** Its whole input, redacted, up to 4,000 characters; longer ones are `input_blob`. */
  input: string | null
  input_blob: string | null
  output_blob: string | null
  output_chars: number
  found: boolean
}

/** What a replay is graded against (`spec.Reference`). `data` by kind: see `spec.py`. */
export interface TaskReference {
  kind: 'code' | 'text' | 'claims' | 'review'
  status: string
  data: Record<string, unknown>
}

/** The verification a task was frozen with (`host.verification`): each criterion's verdict. */
export interface TaskVerification {
  verdict: string | null
  verify_version: number | null
  model: string | null
  summary: string | null
  criteria: Record<string, string>
  complexity: { level: string; why: string } | null
  task_type: { type: string; why: string } | null
}

export interface FrozenTask {
  id: string
  title: string
  taskType: string
  complexity: string | null
  labels: Record<string, string>
  repo: string
  /** The agent the session ran in (`claude-code`, `codex`, ...). */
  harness: string | null
  frozenAt: string
  frozenBy: string
  taskKey: string
  source: { sessionId: string; agentId: string; firstRequestId: string; lastRequestId: string; turns: number }
  /** Its first message, as the candidate gets it. */
  input: string
  /** What in the first message the sandbox cannot resolve. */
  inputIssues: Array<{ kind: string; detail: string }>
  replay: ReplayMessage[]
  cwd: string | null
  checkouts: Array<{ path: string; repo: string; base: string | null }>
  /** The checkouts' history stops here. */
  started: string | null
  snapshot: { provider: string | null; ref: string | null }
  capturedCalls: CapturedCall[]
  reference: TaskReference
  verification: TaskVerification | null
}

/** The task snapshot's starting state (`tr_snapshots.state`, `summary`). */
export interface StartingState {
  /** Per checkout, the files the session had changed before the task, and deleted. */
  checkouts: Array<{ path: string; files: number; deleted: number }>
  /** Files the session wrote outside every checkout, put in the sandbox. */
  outside: string[]
  /** Changed files too large to carry: not in the sandbox. */
  skipped: string[]
  /** Files the start could not be sure of. */
  uncertainFiles: string[]
}

/** One criterion as the verifier judged it (`verify_agent.SCHEMA`). */
export interface Criterion {
  verdict: string
  evidence: string[]
  fixes: Array<{ action: string; detail: string; turns: number[] }>
}

/** The verifier's findings on the version frozen (`tr_verifications.findings`). */
export interface VerifierFindings {
  summary?: string
  criteria?: Record<string, Criterion>
}

interface Step {
  /** The task it is a step of: this one, or one of the line it came from. */
  taskKey: string
  at: string
}

/** One step of the line a task came from, in order. */
export type ProvenanceStep =
  | (Step & {
      kind: 'draft'
      status: string
      /** The spec versions it wrote: `draft`, and `curated` when the model curated a text reference. */
      stages: string[]
      /** The model that curated it, if one did. */
      model: string | null
      inputTokens: number
      outputTokens: number
      seconds: number | null
      reasons: string[]
    })
  | (Step & {
      kind: 'verify'
      version: number
      verifyVersion: number
      status: string
      verdict: string | null
      model: string | null
      inputTokens: number
      outputTokens: number
      seconds: number | null
      reasons: string[]
    })
  | (Step & {
      kind: 'fix'
      version: number
      round: number
      status: string
      model: string | null
      inputTokens: number
      outputTokens: number
      seconds: number | null
      reasons: string[]
      /** The verifier's fixes, as it asked for them. */
      actions: Array<{ action: string; detail: string; turns: number[] }>
      /** What it did: `{derived, edits, skipped, notes}`. */
      result: Record<string, unknown>
      /** The span it made, when it trimmed, split or merged: the next task of the line. */
      span: { taskKey: string; firstRequestId: string; lastRequestId: string; turns: number } | null
    })
  | (Step & { kind: 'freeze'; by: string })

export interface TaskDetail {
  task: FrozenTask
  /** The datasets holding it, by name. */
  datasets: Array<{ id: string; name: string }>
  startingState: StartingState | null
  findings: VerifierFindings | null
  provenance: ProvenanceStep[]
}

interface TaskRow {
  id: string
  title: string
  taskKey: string
  draftVersion: number
  taskType: string
  labels: Record<string, string>
  repo: string
  sandbox: Record<string, unknown>
  host: Record<string, unknown>
  frozenBy: string
  frozenAt: Date
}

const iso = (d: Date) => new Date(d).toISOString()
const num = (x: unknown) => (x === null || x === undefined ? null : Number(x))
const list = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : [])
const obj = (x: unknown): Record<string, unknown> =>
  x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {}
const str = (x: unknown) => (typeof x === 'string' ? x : null)

/** One frozen task, by id; null when the organization has none. */
export async function loadTask(db: DB, orgId: string, id: string): Promise<TaskDetail | null> {
  const row = await db.get<TaskRow>(
    `SELECT t.id, ${TASK_TITLE} AS title, t.task_key AS "taskKey", t.draft_version AS "draftVersion",
            t.task_type AS "taskType", t.labels, t.repo, t.sandbox, t.host, t.frozen_by AS "frozenBy",
            t.frozen_at AS "frozenAt"
       FROM tr_tasks t
       LEFT JOIN tr_task_titles tt ON tt.org_id = t.org_id AND tt.task_id = t.id
      WHERE t.org_id = $1 AND t.id = $2`,
    [orgId, id],
  )
  if (!row) return null
  const sandbox = row.sandbox
  const host = row.host
  const source = obj(host.source)
  const verification = host.verification ? (obj(host.verification) as unknown as TaskVerification) : null
  const snapshot = obj(sandbox.snapshot)

  const [datasets, snap, findings, provenance] = await Promise.all([
    db.all<{ id: string; name: string }>(
      `SELECT d.id, d.name FROM dataset_tasks x
         JOIN datasets d ON d.org_id = x.org_id AND d.id = x.dataset_id
        WHERE x.org_id = $1 AND x.task_id = $2
        ORDER BY d.name, d.id`,
      [orgId, id],
    ),
    str(snapshot.key)
      ? db.get<{ state: Record<string, unknown> | null; summary: Record<string, unknown> | null }>(
          `SELECT state, summary FROM tr_snapshots WHERE org_id = $1 AND key = $2`,
          [orgId, snapshot.key],
        )
      : Promise.resolve(undefined),
    db.get<{ findings: VerifierFindings }>(
      `SELECT findings FROM tr_verifications
        WHERE org_id = $1 AND task_key = $2 AND version = $3
        ORDER BY verify_version = $4 DESC, verify_version DESC LIMIT 1`,
      [orgId, row.taskKey, row.draftVersion, verification?.verify_version ?? -1],
    ),
    lineOf(db, orgId, row.taskKey),
  ])

  const task: FrozenTask = {
    id: row.id,
    title: row.title,
    taskType: row.taskType,
    complexity: row.labels.complexity ?? null,
    labels: row.labels,
    repo: row.repo,
    harness: str(sandbox.harness),
    frozenAt: iso(row.frozenAt),
    frozenBy: row.frozenBy,
    taskKey: row.taskKey,
    source: {
      sessionId: String(source.session_id ?? ''),
      agentId: String(source.agent_id ?? 'main'),
      firstRequestId: String(source.first_request_id ?? ''),
      lastRequestId: String(source.last_request_id ?? ''),
      turns: Number(source.turns ?? 0),
    },
    input: String(sandbox.input ?? ''),
    inputIssues: list(host.input_issues),
    replay: list(host.replay),
    cwd: str(sandbox.cwd),
    checkouts: list(sandbox.checkouts),
    started: str(sandbox.started),
    snapshot: { provider: str(snapshot.provider), ref: str(snapshot.ref) },
    capturedCalls: list(host.captured_calls),
    reference: (host.reference as TaskReference) ?? { kind: 'text', status: 'raw', data: {} },
    verification,
  }
  const frozen: ProvenanceStep = { kind: 'freeze', taskKey: row.taskKey, at: task.frozenAt, by: row.frozenBy }
  return {
    task,
    datasets,
    startingState: snap ? startingState(snap.state, snap.summary) : null,
    findings: findings?.findings ?? null,
    provenance: [...provenance, frozen],
  }
}

function startingState(
  state: Record<string, unknown> | null,
  summary: Record<string, unknown> | null,
): StartingState {
  const checkouts = obj(state?.checkouts)
  return {
    checkouts: Object.keys(checkouts)
      .sort()
      .map((path) => {
        const c = obj(checkouts[path])
        return { path, files: Object.keys(obj(c.files)).length, deleted: list(c.deleted).length }
      }),
    outside: Object.keys(obj(state?.outside)).sort(),
    skipped: list<string>(state?.skipped),
    uncertainFiles: list<string>(summary?.uncertain_files),
  }
}

interface SpanRow {
  taskKey: string
  derivedFrom: string
  fixVersion: number
  firstRequestId: string
  lastRequestId: string
  turns: number
}

/** What every mining job's row has. Tokens are `bigint`, so strings. */
interface JobRow {
  taskKey: string
  status: string
  inputTokens: string
  outputTokens: string
  seconds: number | null
  reasons: unknown
  at: Date
}

/**
 * The steps of a task's line, oldest task first: a span a fix made (`tr_fix_spans`)
 * came from the task it names, back to the candidate the line started from. Each
 * task's draft runs, then by spec version its verdicts and the fix that acted on
 * them.
 */
async function lineOf(db: DB, orgId: string, taskKey: string): Promise<ProvenanceStep[]> {
  const spans: SpanRow[] = []
  const keys = [taskKey]
  for (;;) {
    const span = await db.get<SpanRow>(
      `SELECT task_key AS "taskKey", derived_from AS "derivedFrom", fix_version AS "fixVersion",
              first_request_id AS "firstRequestId", last_request_id AS "lastRequestId", turns
         FROM tr_fix_spans WHERE org_id = $1 AND task_key = $2 LIMIT 1`,
      [orgId, keys[0]],
    )
    if (!span || keys.includes(span.derivedFrom)) break
    spans.push(span)
    keys.unshift(span.derivedFrom)
  }

  const [drafts, versions, verdicts, fixes] = await Promise.all([
    db.all<JobRow & { draftVersion: number }>(
      `SELECT task_key AS "taskKey", draft_version AS "draftVersion", status, input_tokens AS "inputTokens",
              output_tokens AS "outputTokens", seconds, reasons, created_at AS at
         FROM tr_draft_jobs WHERE org_id = $1 AND task_key = ANY($2) ORDER BY draft_version`,
      [orgId, keys],
    ),
    db.all<{ taskKey: string; version: number; stage: string; model: string | null }>(
      `SELECT task_key AS "taskKey", version, stage, model FROM tr_task_drafts
        WHERE org_id = $1 AND task_key = ANY($2) ORDER BY version`,
      [orgId, keys],
    ),
    db.all<JobRow & { version: number; verifyVersion: number; verdict: string | null; model: string | null }>(
      `SELECT task_key AS "taskKey", version, verify_version AS "verifyVersion", status, verdict, model,
              input_tokens AS "inputTokens", output_tokens AS "outputTokens", seconds, reasons, created_at AS at
         FROM tr_verifications WHERE org_id = $1 AND task_key = ANY($2) ORDER BY version, verify_version`,
      [orgId, keys],
    ),
    db.all<JobRow & { version: number; round: number; model: string | null; actions: unknown; result: unknown }>(
      `SELECT task_key AS "taskKey", version, round, status, model, input_tokens AS "inputTokens",
              output_tokens AS "outputTokens", seconds, reasons, actions, result, created_at AS at
         FROM tr_llm_fixes WHERE org_id = $1 AND task_key = ANY($2) ORDER BY version`,
      [orgId, keys],
    ),
  ])

  const steps: ProvenanceStep[] = []
  for (const key of keys) {
    const own = versions.filter((v) => v.taskKey === key && v.stage !== 'fixed')
    for (const d of drafts.filter((x) => x.taskKey === key)) {
      steps.push({
        kind: 'draft',
        taskKey: key,
        at: iso(d.at),
        status: d.status,
        stages: own.map((v) => v.stage),
        model: [...own].reverse().find((v) => v.model)?.model ?? null,
        inputTokens: Number(d.inputTokens),
        outputTokens: Number(d.outputTokens),
        seconds: num(d.seconds),
        reasons: list(d.reasons),
      })
    }
    const judged = [
      ...verdicts.filter((v) => v.taskKey === key).map((v) => ({ order: [v.version, 0, v.verifyVersion], v })),
      ...fixes.filter((f) => f.taskKey === key).map((f) => ({ order: [f.version, 1, 0], f })),
    ].sort((a, b) => a.order[0]! - b.order[0]! || a.order[1]! - b.order[1]! || a.order[2]! - b.order[2]!)
    for (const j of judged) {
      if ('v' in j) {
        const v = j.v
        steps.push({
          kind: 'verify',
          taskKey: key,
          at: iso(v.at),
          version: v.version,
          verifyVersion: v.verifyVersion,
          status: v.status,
          verdict: v.verdict,
          model: v.model,
          inputTokens: Number(v.inputTokens),
          outputTokens: Number(v.outputTokens),
          seconds: num(v.seconds),
          reasons: list(v.reasons),
        })
      } else {
        const f = j.f
        const made = spans.find((s) => s.derivedFrom === key && s.fixVersion === f.version)
        steps.push({
          kind: 'fix',
          taskKey: key,
          at: iso(f.at),
          version: f.version,
          round: f.round,
          status: f.status,
          model: f.model,
          inputTokens: Number(f.inputTokens),
          outputTokens: Number(f.outputTokens),
          seconds: num(f.seconds),
          reasons: list(f.reasons),
          actions: list(f.actions),
          result: obj(f.result),
          span: made
            ? {
                taskKey: made.taskKey,
                firstRequestId: made.firstRequestId,
                lastRequestId: made.lastRequestId,
                turns: made.turns,
              }
            : null,
        })
      }
    }
  }
  return steps
}

/**
 * The blobs a frozen task's own rows name, which are the only ones the task
 * page may read: its code reference's patch, and its recorded calls' inputs
 * and outputs. Null when the organization has no such task.
 */
export async function taskBlobDigests(db: DB, orgId: string, id: string): Promise<Set<string> | null> {
  const row = await db.get<{ host: Record<string, unknown> }>(`SELECT host FROM tr_tasks WHERE org_id = $1 AND id = $2`, [
    orgId,
    id,
  ])
  if (!row) return null
  const named = new Set<string>()
  const add = (x: unknown) => {
    if (typeof x === 'string' && x) named.add(x)
  }
  add(obj(obj(row.host.reference).data).patch_blob)
  for (const call of list<Record<string, unknown>>(row.host.captured_calls)) {
    add(call.input_blob)
    add(call.output_blob)
  }
  return named
}
