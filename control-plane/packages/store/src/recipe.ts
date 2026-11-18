/**
 * An organization's sandbox recipe (docs/sandbox-images.md, AL-283), as the Session Replay tab shows and edits it:
 * a Dockerfile for its sandbox image, built from its base image, and an install script per repo, which a session
 * snapshot runs at the session's commit. Kept in the gateway's `sandbox_recipes` (migration 064), one row per
 * version; the recipe agent writes them (`recipe_requests`, the mining service's `recipe_job.py`), and the mining
 * service builds and checks each one.
 *
 * - The version sessions use is the latest that built and passed for the organization's provider and base image.
 * - A person's edit is a new version, queued to build, for the setup as it is now, from the commits the latest
 *   version was written from: a script is only for a repo the recipe covers, since its check needs that commit.
 *   The agent writes the first version; there is nothing to edit before it.
 * - "Write it again" asks the agent for the repos the recipe covers, from the start.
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
  installs: Record<string, string>
  /** The agent's word per repo. */
  notes: Record<string, { status: 'done' | 'blocked'; note: string }> | null
  /** Each repo's check: its script run on the image. */
  checks: Record<string, { ok: boolean; log: string }> | null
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
  reason: 'repos' | 'failed' | 'asked'
  status: 'queued' | 'running'
  repos: string[]
  createdAt: string
}

export interface RecipeShown {
  /** The version sessions use, if any. */
  current: RecipeVersion | null
  latest: RecipeVersion | null
  /** Newest first, at most HISTORY. */
  versions: RecipeSummary[]
  /** What the agent is asked to do, while it is. */
  asking: RecipeAsking | null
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
const MAX_FILE = 64 * 1024

interface Row {
  version: number
  status: RecipeStatus
  writtenBy: string
  author: string | null
  dockerfile: string
  installs: Record<string, string>
  readAt: Record<string, string>
  notes: RecipeVersion['notes']
  checks: RecipeVersion['checks']
  error: string | null
  provider: string
  baseImage: string
  imageRef: string | null
  createdAt: Date
  finishedAt: Date | null
}

const COLUMNS = `r.version, r.status, r.written_by AS "writtenBy", coalesce(u.name, u.email) AS author, r.dockerfile,
                 r.installs, r.read_at AS "readAt", r.notes, r.checks, r.error, r.provider, r.base_image AS "baseImage",
                 r.image_ref AS "imageRef", r.created_at AS "createdAt", r.finished_at AS "finishedAt"`
const FROM = `FROM sandbox_recipes r LEFT JOIN users u ON u.id = r.written_by AND u.org_id = r.org_id`

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)
const author = (row: Row) => ({ agent: row.writtenBy === 'agent', name: row.writtenBy === 'agent' ? null : row.author })

function shown(row: Row): RecipeVersion {
  return {
    version: row.version,
    status: row.status,
    writtenBy: author(row),
    dockerfile: row.dockerfile,
    installs: row.installs,
    notes: row.notes,
    checks: row.checks,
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

async function latestRow(db: DB, orgId: string): Promise<Row | null> {
  return (
    (await db.get<Row>(`SELECT ${COLUMNS} ${FROM} WHERE r.org_id = $1 ORDER BY r.version DESC LIMIT 1`, [orgId])) ??
    null
  )
}

export async function sandboxRecipe(
  db: DB,
  orgId: string,
  defaultBaseImage = DEFAULT_BASE_IMAGE,
): Promise<RecipeShown> {
  const setup = await setupOf(db, orgId, defaultBaseImage)
  const current = setup
    ? await db.get<Row>(
        `SELECT ${COLUMNS} ${FROM} WHERE r.org_id = $1 AND r.provider = $2 AND r.base_image = $3 AND r.status = 'ready'
         ORDER BY r.version DESC LIMIT 1`,
        [orgId, setup.provider, setup.baseImage],
      )
    : null
  const latest = await latestRow(db, orgId)
  const history = await db.all<Row>(`SELECT ${COLUMNS} ${FROM} WHERE r.org_id = $1 ORDER BY r.version DESC LIMIT $2`, [
    orgId,
    HISTORY,
  ])
  const asking = await db.get<{
    reason: RecipeAsking['reason']
    status: RecipeAsking['status']
    repos: string[]
    createdAt: Date
  }>(
    `SELECT reason, status, repos, created_at AS "createdAt" FROM recipe_requests
     WHERE org_id = $1 AND status IN ('queued', 'running') ORDER BY created_at DESC, id DESC LIMIT 1`,
    [orgId],
  )
  return {
    current: current ? shown(current) : null,
    latest: latest ? shown(latest) : null,
    versions: history.map((row) => ({
      version: row.version,
      status: row.status,
      writtenBy: author(row),
      error: row.error,
      createdAt: iso(row.createdAt)!,
      finishedAt: iso(row.finishedAt),
    })),
    asking: asking ? { ...asking, createdAt: iso(asking.createdAt)! } : null,
  }
}

/** A person's edit, saved as a new version queued to build. */
export async function saveSandboxRecipe(
  db: DB,
  orgId: string,
  input: { dockerfile: string; installs: Record<string, string>; savedBy: string },
  defaultBaseImage = DEFAULT_BASE_IMAGE,
): Promise<RecipeShown> {
  const setup = await setupOf(db, orgId, defaultBaseImage)
  if (!setup) throw new RecipeRefused('choose where sandboxes run first')
  const latest = await latestRow(db, orgId)
  if (!latest) {
    throw new RecipeRefused('the recipe agent writes the first version, once your repos are imported or connected')
  }
  if (input.dockerfile.length > MAX_FILE) throw new RecipeRefused('the Dockerfile is over 64 KB')
  if (/^\s*USER\s+(?!root\b|0\b)/im.test(input.dockerfile)) {
    throw new RecipeRefused('sandboxes run as root: the Dockerfile can’t set another USER')
  }
  const unknown = Object.keys(input.installs).filter((repo) => !(repo in latest.readAt))
  if (unknown.length) {
    throw new RecipeRefused(`the recipe covers no repo named ${unknown.join(', ')}: the recipe agent adds repos`)
  }
  const tooLong = Object.entries(input.installs).find(([, script]) => script.length > MAX_FILE)
  if (tooLong) throw new RecipeRefused(`${tooLong[0]}’s install script is over 64 KB`)
  await db.run(
    `INSERT INTO sandbox_recipes (org_id, version, dockerfile, installs, read_at, written_by, provider, base_image)
     SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5, $6, $7 FROM sandbox_recipes WHERE org_id = $1`,
    [
      orgId,
      input.dockerfile,
      JSON.stringify(input.installs),
      JSON.stringify(latest.readAt),
      input.savedBy,
      setup.provider,
      setup.baseImage,
    ],
  )
  return sandboxRecipe(db, orgId, defaultBaseImage)
}

/** Ask the agent to write the recipe again, from the start, for the repos it covers. */
export async function askSandboxRecipeAgain(
  db: DB,
  orgId: string,
  defaultBaseImage = DEFAULT_BASE_IMAGE,
): Promise<RecipeShown> {
  const latest = await latestRow(db, orgId)
  if (!latest) {
    throw new RecipeRefused('the recipe agent writes the first version, once your repos are imported or connected')
  }
  const busy = await db.get(`SELECT 1 FROM recipe_requests WHERE org_id = $1 AND status IN ('queued', 'running')`, [
    orgId,
  ])
  if (busy) throw new RecipeRefused('the recipe agent is already writing it', 409)
  await db.run(`INSERT INTO recipe_requests (org_id, reason, repos) VALUES ($1, 'asked', $2)`, [
    orgId,
    JSON.stringify(Object.keys(latest.readAt).sort()),
  ])
  return sandboxRecipe(db, orgId, defaultBaseImage)
}
