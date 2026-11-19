/**
 * Each repo's sandbox recipe (docs/sandbox-images.md, AL-289), as the Session Replay tab shows and edits it: a
 * Dockerfile for the repo's sandbox image, built from the organization's base image, and the install script a session
 * snapshot of the repo runs at the session's commit. Kept per repo in the gateway's `sandbox_recipes` (migration
 * 066), one row per version; the recipe agent writes them as a study's first step (`recipe_requests`, the mining
 * service's `recipe_job.py`), and the mining service builds each one.
 *
 * - The version a repo's sessions use is its latest that built for the organization's provider and base image.
 * - A person's edit is a new version, queued to build, for the setup as it is now, from the commit the repo's latest
 *   version was written from. The agent writes a repo's first version; there is nothing to edit before it.
 * - "Write it again" asks the agent for the repo, from the start.
 * - A repo's failed install steps are read from its session snapshots made since its current version was built:
 *   the build checks the Dockerfile, and a snapshot is where the script first runs (`image.install_script`).
 */
import { DEFAULT_BASE_IMAGE } from './sandbox'
import type { DB } from './db'

export type RecipeStatus = 'queued' | 'running' | 'ready' | 'failed'

export interface RecipeVersion {
  version: number
  status: RecipeStatus
  /** The agent's, or the person's who saved it: their name, else their email. */
  writtenBy: { agent: boolean; name: string | null }
  dockerfile: string
  install: string
  /** The agent's word. */
  note: { status: 'done' | 'blocked'; note: string } | null
  error: string | null
  provider: string
  baseImage: string
  /** The image built; the base image itself when the recipe changes nothing in it. */
  imageRef: string | null
  createdAt: string
  finishedAt: string | null
}

export interface RecipeSummary {
  version: number
  status: RecipeStatus
  writtenBy: { agent: boolean; name: string | null }
  error: string | null
  createdAt: string
  finishedAt: string | null
}

export interface RecipeAsking {
  reason: 'study' | 'failed' | 'asked'
  status: 'queued' | 'running'
  createdAt: string
}

/** An install step that failed in one of the repo's session snapshots: the script's own line for it. */
export interface FailedStep {
  sessionId: string
  step: string
  at: string
}

export interface RepoRecipe {
  repo: string
  /** The version the repo's sessions use, if any. */
  current: RecipeVersion | null
  latest: RecipeVersion | null
  /** Newest first, at most HISTORY. */
  versions: RecipeSummary[]
  /** What the agent is asked to do for it, while it is. */
  asking: RecipeAsking | null
  /** Why the last request for it wrote it no version, when none came since. */
  unwritten: string | null
  /** From its session snapshots made since its current version was built, newest first, at most FAILED_STEPS. */
  failedSteps: FailedStep[]
}

export interface RecipeShown {
  repos: RepoRecipe[]
}

/** A study's first step (AL-289), while its sessions wait on it, or when it came to nothing. */
export interface StudyImage {
  /**
   * `writing`: the recipe agent is writing for the repos; `building`: their images are being built; `failed`: none
   * was built, so the sessions use the default image.
   */
  state: 'writing' | 'building' | 'failed'
  repos: string[]
}

export class RecipeRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 400,
  ) {
    super(message)
    this.name = 'RecipeRefused'
  }
}

const HISTORY = 20
const FAILED_STEPS = 20
const MAX_FILE = 64 * 1024
const FIRST = 'the recipe agent writes the first version when a study starts'

interface Row {
  repo: string
  version: number
  status: RecipeStatus
  writtenBy: string
  author: string | null
  dockerfile: string
  install: string
  readAt: string
  note: RecipeVersion['note']
  error: string | null
  provider: string
  baseImage: string
  imageRef: string | null
  createdAt: Date
  finishedAt: Date | null
}

const COLUMNS = `r.repo, r.version, r.status, r.written_by AS "writtenBy", coalesce(u.name, u.email) AS author,
                 r.dockerfile, r.install, r.read_at AS "readAt", r.note, r.error, r.provider,
                 r.base_image AS "baseImage", r.image_ref AS "imageRef", r.created_at AS "createdAt",
                 r.finished_at AS "finishedAt"`
const FROM = `FROM sandbox_recipes r LEFT JOIN users u ON u.id = r.written_by AND u.org_id = r.org_id`

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)
const author = (row: Row) => ({ agent: row.writtenBy === 'agent', name: row.writtenBy === 'agent' ? null : row.author })

function shown(row: Row): RecipeVersion {
  return {
    version: row.version,
    status: row.status,
    writtenBy: author(row),
    dockerfile: row.dockerfile,
    install: row.install,
    note: row.note,
    error: row.error,
    provider: row.provider,
    baseImage: row.baseImage,
    imageRef: row.imageRef,
    createdAt: iso(row.createdAt)!,
    finishedAt: iso(row.finishedAt),
  }
}

async function setupOf(db: DB, orgId: string, defaultBaseImage: string) {
  const row = await db.get<{ provider: string; baseImage: string | null }>(
    `SELECT provider, base_image AS "baseImage" FROM org_sandbox WHERE org_id = $1`,
    [orgId],
  )
  return row ? { provider: row.provider, baseImage: row.baseImage ?? defaultBaseImage } : null
}

async function latestRow(db: DB, orgId: string, repo: string): Promise<Row | null> {
  return (
    (await db.get<Row>(
      `SELECT ${COLUMNS} ${FROM} WHERE r.org_id = $1 AND r.repo = $2 ORDER BY r.version DESC LIMIT 1`,
      [orgId, repo],
    )) ?? null
  )
}

/** Every repo with a version or asked for, by name: each with what the page shows of it. */
export async function sandboxRecipe(
  db: DB,
  orgId: string,
  defaultBaseImage = DEFAULT_BASE_IMAGE,
): Promise<RecipeShown> {
  const setup = await setupOf(db, orgId, defaultBaseImage)
  const [rows, requests] = await Promise.all([
    db.all<Row & { n: number }>(
      `SELECT * FROM (SELECT ${COLUMNS}, row_number() OVER (PARTITION BY r.repo ORDER BY r.version DESC)::int AS n
                        ${FROM} WHERE r.org_id = $1) v
        WHERE v.n <= $2 ORDER BY v.repo, v.version DESC`,
      [orgId, HISTORY],
    ),
    db.all<{
      repo: string
      reason: RecipeAsking['reason']
      status: RecipeAsking['status'] | 'done' | 'failed'
      error: string | null
      createdAt: Date
      finishedAt: Date | null
    }>(
      `SELECT DISTINCT ON (repo) repo, reason, status, error, created_at AS "createdAt", finished_at AS "finishedAt"
         FROM recipe_requests q, jsonb_array_elements_text(q.repos) AS repo
        WHERE q.org_id = $1
        ORDER BY repo, (q.status IN ('queued', 'running')) DESC, q.created_at DESC, q.id DESC`,
      [orgId],
    ),
  ])
  const currents = setup
    ? await db.all<Row>(
        `SELECT DISTINCT ON (r.repo) ${COLUMNS} ${FROM}
          WHERE r.org_id = $1 AND r.provider = $2 AND r.base_image = $3 AND r.status = 'ready'
          ORDER BY r.repo, r.version DESC`,
        [orgId, setup.provider, setup.baseImage],
      )
    : []
  const current = new Map(currents.map((c) => [c.repo, c]))
  const steps = await failedSteps(db, orgId, currents)
  const byRepo = new Map<string, Row[]>()
  for (const r of rows) (byRepo.get(r.repo) ?? byRepo.set(r.repo, []).get(r.repo)!).push(r)
  const asked = new Map(requests.map((q) => [q.repo, q]))
  const names = [...new Set([...byRepo.keys(), ...asked.keys()])].sort()
  return {
    repos: names.map((repo) => {
      const versions = byRepo.get(repo) ?? []
      const latest = versions[0] ?? null
      const q = asked.get(repo)
      const live = q && (q.status === 'queued' || q.status === 'running')
      const after = q && (!latest || new Date(latest.createdAt) < new Date(q.finishedAt ?? q.createdAt))
      const cur = current.get(repo)
      return {
        repo,
        current: cur ? shown(cur) : null,
        latest: latest ? shown(latest) : null,
        versions: versions.map((row) => ({
          version: row.version,
          status: row.status,
          writtenBy: author(row),
          error: row.error,
          createdAt: iso(row.createdAt)!,
          finishedAt: iso(row.finishedAt),
        })),
        asking: live
          ? { reason: q.reason, status: q.status as RecipeAsking['status'], createdAt: iso(q.createdAt)! }
          : null,
        unwritten: !live && after && q.error ? q.error : null,
        failedSteps: steps.get(repo) ?? [],
      }
    }),
  }
}

/** Each repo's install steps that failed in its own session snapshots since its current version was built. */
async function failedSteps(db: DB, orgId: string, currents: Row[]): Promise<Map<string, FailedStep[]>> {
  const out = new Map<string, FailedStep[]>()
  const since = currents.filter((c) => c.finishedAt)
  if (!since.length) return out
  // A snapshot's first checkout is its start's (`image.session_snapshot`), the one its repo's script ran in; a
  // failed step of another checkout is said with its path first, and installed by the rules.
  const rows = await db.all<{ repo: string; sessionId: string; step: string; at: Date }>(
    `SELECT s.checkouts -> 0 ->> 'repo' AS repo, s.session_id AS "sessionId", f.step, s.created_at AS at
       FROM tr_session_snapshots s
       JOIN jsonb_to_recordset($2::jsonb) AS c(repo text, since timestamptz) ON c.repo = s.checkouts -> 0 ->> 'repo'
       CROSS JOIN LATERAL jsonb_array_elements_text(s.reasons) AS f(step)
      WHERE s.org_id = $1 AND s.status = 'ok' AND s.created_at >= c.since AND f.step LIKE '[install] step %'
      ORDER BY s.created_at DESC`,
    [orgId, JSON.stringify(since.map((c) => ({ repo: c.repo, since: iso(c.finishedAt) })))],
  )
  for (const r of rows) {
    const list = out.get(r.repo) ?? out.set(r.repo, []).get(r.repo)!
    if (list.length < FAILED_STEPS) list.push({ sessionId: r.sessionId, step: r.step, at: iso(r.at)! })
  }
  return out
}

/** A person's edit of a repo's recipe, saved as a new version queued to build. */
export async function saveSandboxRecipe(
  db: DB,
  orgId: string,
  input: { repo: string; dockerfile: string; install: string; savedBy: string },
  defaultBaseImage = DEFAULT_BASE_IMAGE,
): Promise<RecipeShown> {
  const setup = await setupOf(db, orgId, defaultBaseImage)
  if (!setup) throw new RecipeRefused('choose where sandboxes run first')
  const latest = await latestRow(db, orgId, input.repo)
  if (!latest) throw new RecipeRefused(FIRST)
  if (input.dockerfile.length > MAX_FILE) throw new RecipeRefused('the Dockerfile is over 64 KB')
  if (/^\s*USER\s+(?!root\b|0\b)/im.test(input.dockerfile)) {
    throw new RecipeRefused('sandboxes run as root: the Dockerfile can’t set another USER')
  }
  if (input.install.length > MAX_FILE) throw new RecipeRefused('the install script is over 64 KB')
  await db.run(
    `INSERT INTO sandbox_recipes (org_id, repo, version, dockerfile, install, read_at, written_by, provider, base_image)
     SELECT $1, $2, coalesce(max(version), 0) + 1, $3, $4, $5, $6, $7, $8 FROM sandbox_recipes
      WHERE org_id = $1 AND repo = $2`,
    [orgId, input.repo, input.dockerfile, input.install, latest.readAt, input.savedBy, setup.provider, setup.baseImage],
  )
  return sandboxRecipe(db, orgId, defaultBaseImage)
}

/** Ask the agent to write a repo's recipe again, from the start. */
export async function askSandboxRecipeAgain(
  db: DB,
  orgId: string,
  repo: string,
  defaultBaseImage = DEFAULT_BASE_IMAGE,
): Promise<RecipeShown> {
  if (!(await latestRow(db, orgId, repo))) throw new RecipeRefused(FIRST)
  const busy = await db.get(
    `SELECT 1 FROM recipe_requests WHERE org_id = $1 AND status IN ('queued', 'running') AND repos ? $2`,
    [orgId, repo],
  )
  if (busy) throw new RecipeRefused('the recipe agent is already writing it', 409)
  await db.run(`INSERT INTO recipe_requests (org_id, reason, repos) VALUES ($1, 'asked', $2)`, [
    orgId,
    JSON.stringify([repo]),
  ])
  return sandboxRecipe(db, orgId, defaultBaseImage)
}

/**
 * A live study's first step (AL-289): the repos its sessions still to be prepped start in, while the recipe agent
 * writes for them or their images are built; else the repos of its sessions that were asked for and never built, whose
 * sessions use the default image. Null when there is nothing to say.
 */
export async function studyImage(db: DB, orgId: string, studyId: string): Promise<StudyImage | null> {
  const rows = await db.all<{ repo: string; waiting: boolean; writing: boolean; building: boolean; failed: boolean }>(
    `SELECT w.repo, bool_or(w.waiting) AS waiting,
            EXISTS (SELECT 1 FROM recipe_requests q WHERE q.org_id = $1 AND q.repos ? w.repo
                       AND q.status IN ('queued', 'running')) AS writing,
            EXISTS (SELECT 1 FROM sandbox_recipes v WHERE v.org_id = $1 AND v.repo = w.repo
                       AND v.status IN ('queued', 'running')) AS building,
            EXISTS (SELECT 1 FROM recipe_requests q WHERE q.org_id = $1 AND q.repos ? w.repo)
              AND NOT EXISTS (SELECT 1 FROM sandbox_recipes v
                               WHERE v.org_id = $1 AND v.repo = w.repo AND v.status = 'ready') AS failed
       FROM (SELECT x.repo, coalesce(p.status, 'queued') <> 'ok' AS waiting
               FROM study_sessions x
               JOIN studies s ON s.org_id = x.org_id AND s.id = x.study_id AND s.status IN ('selecting', 'running')
               LEFT JOIN LATERAL (SELECT status FROM session_prep sp
                                   WHERE sp.org_id = x.org_id AND sp.session_id = x.session_id
                                   ORDER BY sp.version DESC LIMIT 1) p ON true
              WHERE x.org_id = $1 AND x.study_id = $2 AND x.kept AND x.repo IS NOT NULL) w
      GROUP BY w.repo ORDER BY w.repo`,
    [orgId, studyId],
  )
  const waiting = rows.filter((r) => r.waiting)
  const writing = waiting.filter((r) => r.writing)
  if (writing.length) return { state: 'writing', repos: writing.map((r) => r.repo) }
  const building = waiting.filter((r) => r.building)
  if (building.length) return { state: 'building', repos: building.map((r) => r.repo) }
  const failed = rows.filter((r) => r.failed && !r.writing && !r.building)
  return failed.length ? { state: 'failed', repos: failed.map((r) => r.repo) } : null
}
