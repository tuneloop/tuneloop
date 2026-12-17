/**
 * Repos imported from a developer's machine (docs/internal/local-session-import.md, piece 6): one `repo_bundles` row (gateway
 * migration 061) for each repo an import sends, the bundle itself in the blob store. The mining worker takes each
 * into the organization's mirror, beside the GitHub App's repos or in place of them, and marks it `taken_at`.
 */
import { randomBytes } from 'node:crypto'
import type { DB } from './db'

export interface RepoBundleInput {
  orgId: string
  userId: string
  keyId: string
  machineId: string
  /** The mirror's name (`@tuneloop/cp-import/repos`). */
  repo: string
  remote: string | null
  defaultBranch: string | null
  /** {ref: commit}, as the developer's repo had them. */
  refs: Record<string, string>
  shallow: string[]
  /** The bundle's digest in the blob store; null when nothing was new. */
  blob: string | null
  bytes: number
  meta: Record<string, unknown>
}

export async function recordRepoBundle(db: DB, input: RepoBundleInput): Promise<{ id: string }> {
  const id = `rb_${randomBytes(8).toString('hex')}`
  await db.run(
    `INSERT INTO repo_bundles (org_id, id, user_id, key_id, machine_id, repo, remote, default_branch, refs, shallow,
                               blob, bytes, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      input.orgId,
      id,
      input.userId,
      input.keyId,
      input.machineId,
      input.repo,
      input.remote,
      input.defaultBranch,
      JSON.stringify(input.refs),
      input.shallow,
      input.blob,
      input.bytes,
      JSON.stringify(input.meta),
    ],
  )
  return { id }
}

/**
 * {repo: commits}: for each repo named, every commit its mirror holds from an import, from any machine (the
 * refs of every bundle a mirror has taken). A client leaves these out of its bundle, which then builds on them.
 */
export async function importedTips(db: DB, orgId: string, repos: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = Object.fromEntries(repos.map((r) => [r, []]))
  if (!repos.length) return out
  const rows = await db.all<{ repo: string; commit: string }>(
    `SELECT DISTINCT b.repo, r.value AS commit
       FROM repo_bundles b, jsonb_each_text(b.refs) r
      WHERE b.org_id = $1 AND b.repo = ANY($2) AND b.taken_at IS NOT NULL
      ORDER BY 1, 2`,
    [orgId, repos],
  )
  for (const row of rows) out[row.repo]!.push(row.commit)
  return out
}

/** Whether the organization has a repo imported that its mirror took or will take: a study can start from it. */
export async function hasImportedRepo(db: DB, orgId: string): Promise<boolean> {
  const row = await db.get<{ n: number }>(
    `SELECT 1 AS n FROM repo_bundles WHERE org_id = $1 AND (taken_at IS NOT NULL OR error IS NULL) LIMIT 1`,
    [orgId],
  )
  return row !== undefined && row !== null
}
