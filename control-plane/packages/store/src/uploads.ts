/**
 * Sessions uploaded from a developer's machine (docs/internal/local-session-import.md, piece 4): the stored uploads
 * (`session_uploads`, this package's), and the gateway's `sessions` and `session_blobs` rows they become.
 *
 * **An imported session is a `sessions` row like a captured one,** so every reader takes it as it is: its owner by
 * `key_id` (the import token, an `api_keys` row of kind `import`), its document in `session_blobs`. It differs in
 * having no captures and `cost_source = 'import'`, which keeps `router sessions` from rebuilding it out of nothing.
 *
 * **A captured session keeps the captured document.** The import never writes over a row that has captures, or one
 * the gateway opened; once the gateway captures an imported session, its rebuild replaces the import's document.
 */
import { randomBytes } from 'node:crypto'
import type { DB } from './db'
import { HARNESSES } from './replay'
import { REBUILT } from './sessions'

export interface UploadInput {
  orgId: string
  userId: string
  keyId: string
  format: string
  sessionKey: string | null
  parentKey: string | null
  contentHash: string
  bytes: number
  meta: Record<string, unknown>
  gz: Buffer
}

/** Store an upload. The same bytes twice in an organization are one upload, and the second is a no-op. */
export async function recordUpload(db: DB, input: UploadInput): Promise<{ id: string; deduped: boolean }> {
  const id = `up_${randomBytes(8).toString('hex')}`
  const inserted = await db.get<{ id: string }>(
    `INSERT INTO session_uploads (org_id, id, user_id, key_id, format, session_key, parent_key, content_hash, bytes,
                                  meta, gz)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (org_id, content_hash) DO NOTHING
     RETURNING id`,
    [
      input.orgId,
      id,
      input.userId,
      input.keyId,
      input.format,
      input.sessionKey,
      input.parentKey,
      input.contentHash,
      input.bytes,
      JSON.stringify(input.meta),
      input.gz,
    ],
  )
  if (inserted) return { id: inserted.id, deduped: false }
  const touched = await db.get<{ id: string }>(
    `UPDATE session_uploads SET received_at = clock_timestamp()
      WHERE org_id = $1 AND content_hash = $2 AND user_id = $3
      RETURNING id`,
    [input.orgId, input.contentHash, input.userId],
  )
  if (touched) return { id: touched.id, deduped: true }
  const existing = await db.get<{ id: string }>(
    `SELECT id FROM session_uploads WHERE org_id = $1 AND content_hash = $2`,
    [input.orgId, input.contentHash],
  )
  return { id: existing!.id, deduped: true }
}

export interface UploadClaim {
  /** The import's version (`IMPORT_VERSION`): an upload last parsed under another is due. */
  importVersion: number
  leaseSeconds: number
  limit: number
}

export interface ClaimedUpload {
  orgId: string
  id: string
  userId: string
  keyId: string
  format: string
  sessionKey: string | null
  parentKey: string | null
  contentHash: string
  receivedAt: Date
  claimedAt: Date
  attempts: number
  gz: Buffer
}

const CLAIMED = `u.org_id AS "orgId", u.id, u.user_id AS "userId", u.key_id AS "keyId", u.format,
                 u.session_key AS "sessionKey", u.parent_key AS "parentKey", u.content_hash AS "contentHash",
                 u.received_at AS "receivedAt", u.claimed_at AS "claimedAt", u.attempts, u.gz`

/**
 * Claim uploads not yet parsed under this version, oldest first. A lease written in this one statement, as
 * `Store::claim_sessions` claims sessions: `skip locked` keeps two loops off each other's rows, the lease keeps them
 * off once committed, and a loop that dies holding one loses it when it lapses.
 *
 * To the millisecond: the lease is matched by its time when the parse is recorded, and a `Date` holds no finer.
 */
export async function claimUploads(db: DB, claim: UploadClaim): Promise<ClaimedUpload[]> {
  return db.all<ClaimedUpload>(
    `UPDATE session_uploads u SET claimed_at = date_trunc('milliseconds', clock_timestamp())
       FROM (SELECT org_id, id FROM session_uploads
              WHERE import_version IS DISTINCT FROM $1
                AND (claimed_at IS NULL OR claimed_at < now() - $2::double precision * interval '1 second')
              ORDER BY received_at
              LIMIT $3
              FOR UPDATE SKIP LOCKED) due
      WHERE u.org_id = due.org_id AND u.id = due.id
      RETURNING ${CLAIMED}`,
    [claim.importVersion, claim.leaseSeconds, claim.limit],
  )
}

/** The columns a session's row takes from its document (`summaryOf` in `@tuneloop/cp-import`). */
export interface ImportedSession {
  sessionId: string
  source: string
  provider: string
  startedAt: Date | null
  endedAt: Date | null
  nToolCalls: number
  models: string[]
  tokens: { input: number; output: number; cacheCreate5m: number; cacheCreate1h: number; cacheRead: number }
  firstPrompt: string | null
  cwd?: string | null
  repo?: string | null
  branch?: string | null
  /** Its calls at the gateway's price table; null when none could be priced. */
  costUsd: number | null
  contentHash: string
  /** The document, gzipped, as `session_blobs` keeps it. */
  gz: Buffer
}

/**
 * Write an imported session's row and document, unless the session is the gateway's or someone else's, or already
 * holds a document that ends later. True when written.
 *
 * A row this writes has no captures and no `parse_version` (the gateway's parser never read it); its times stand in
 * for the first and last request's, which the row requires.
 */
export async function writeImportedSession(
  db: DB,
  owner: { orgId: string; keyId: string },
  s: ImportedSession,
): Promise<boolean> {
  const written = await db.get<{ sessionId: string }>(
    `WITH s AS (
       INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                             provider, started_at, ended_at, n_tool_calls, models,
                             tok_input, tok_output, tok_cache_create_5m, tok_cache_create_1h, tok_cache_read,
                             cost_source, content_hash, first_prompt, captures, rebuilt_captures, cost_usd,
                             cwd, repo, branch)
       VALUES ($1, $2, $3, $4, coalesce($6, $7, now()), coalesce($7, $6, now()),
               $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'import', $15, $16, 0, 0, $18,
               $19, $20, $21)
       ON CONFLICT (org_id, session_id) DO UPDATE SET
           source = excluded.source, key_id = excluded.key_id,
           first_request_at = excluded.first_request_at, last_request_at = excluded.last_request_at,
           provider = excluded.provider, started_at = excluded.started_at, ended_at = excluded.ended_at,
           n_tool_calls = excluded.n_tool_calls, models = excluded.models,
           tok_input = excluded.tok_input, tok_output = excluded.tok_output,
           tok_cache_create_5m = excluded.tok_cache_create_5m, tok_cache_create_1h = excluded.tok_cache_create_1h,
           tok_cache_read = excluded.tok_cache_read,
           content_hash = excluded.content_hash, first_prompt = excluded.first_prompt,
           cost_usd = excluded.cost_usd,
           cwd = coalesce(excluded.cwd, sessions.cwd),
           repo = coalesce(excluded.repo, sessions.repo),
           branch = coalesce(excluded.branch, sessions.branch)
       WHERE sessions.cost_source = 'import' AND sessions.captures = 0
         AND (sessions.ended_at IS NULL OR excluded.ended_at IS NULL OR excluded.ended_at >= sessions.ended_at)
         AND (sessions.key_id = excluded.key_id
              OR EXISTS (SELECT 1 FROM api_keys theirs
                           JOIN api_keys ours ON ours.user_id = theirs.user_id AND ours.org_id = theirs.org_id
                          WHERE theirs.id = excluded.key_id AND theirs.org_id = sessions.org_id
                            AND ours.id = sessions.key_id))
       RETURNING org_id, session_id
     )
     INSERT INTO session_blobs (org_id, session_id, gz)
     SELECT org_id, session_id, $17 FROM s
     ON CONFLICT (org_id, session_id) DO UPDATE SET gz = excluded.gz
     RETURNING session_id AS "sessionId"`,
    [
      owner.orgId,
      s.sessionId,
      s.source,
      owner.keyId,
      s.provider,
      s.startedAt,
      s.endedAt,
      s.nToolCalls,
      s.models,
      s.tokens.input,
      s.tokens.output,
      s.tokens.cacheCreate5m,
      s.tokens.cacheCreate1h,
      s.tokens.cacheRead,
      s.contentHash,
      s.firstPrompt,
      s.gz,
      s.costUsd,
      s.cwd ?? null,
      s.repo ?? null,
      s.branch ?? null,
    ],
  )
  return written !== undefined
}

export interface UserImportStatus {
  serverNow: string
  uploadsTotal: number
  uploadsPending: number
  sessionsImported: number
  runnableSessions: number
  reposImported: number
  lastUploadAt: string | null
}

/** Live upload & parse status scoped to a single signed-in user (`GET /api/import/status`). */
export async function readUserImportStatus(db: DB, orgId: string, userId: string): Promise<UserImportStatus> {
  const [uploads, sessions, repos] = await Promise.all([
    db.get<{ total: number; pending: number; lastUploadAt: Date | null; serverNow: Date }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE parsed_at IS NULL)::int AS pending,
              MAX(GREATEST(received_at, COALESCE(parsed_at, received_at))) AS "lastUploadAt",
              now() AS "serverNow"
         FROM session_uploads
        WHERE org_id = $1 AND user_id = $2`,
      [orgId, userId],
    ),
    db.get<{ imported: number; runnable: number }>(
      `SELECT COUNT(*)::int AS imported,
              COUNT(*) FILTER (
                WHERE ${REBUILT}
                  AND s.synthetic IS NULL
                  AND s.source = ANY($3)
              )::int AS runnable
         FROM sessions s
         JOIN api_keys k ON k.org_id = s.org_id AND k.id = s.key_id
        WHERE s.org_id = $1 AND k.user_id = $2 AND s.cost_source = 'import'`,
      [orgId, userId, [...HARNESSES]],
    ),
    db.get<{ n: number }>(
      `SELECT COUNT(DISTINCT repo)::int AS n
         FROM repo_bundles
        WHERE org_id = $1 AND user_id = $2
          AND (taken_at IS NOT NULL OR error IS NULL)`,
      [orgId, userId],
    ),
  ])
  return {
    serverNow: (uploads?.serverNow ?? new Date()).toISOString(),
    uploadsTotal: uploads?.total ?? 0,
    uploadsPending: uploads?.pending ?? 0,
    sessionsImported: sessions?.imported ?? 0,
    runnableSessions: sessions?.runnable ?? 0,
    reposImported: repos?.n ?? 0,
    lastUploadAt: uploads?.lastUploadAt ? uploads.lastUploadAt.toISOString() : null,
  }
}

/**
 * Record a parse: the version it was parsed under, the sessions written, and why none were when none were. Only
 * while the claim is still this loop's; false when it lapsed.
 *
 * The session's older uploads go once this one parses: the newest holds every file they did.
 */
export async function finishUpload(
  db: DB,
  upload: Pick<ClaimedUpload, 'orgId' | 'id' | 'claimedAt'>,
  result: { importVersion: number; sessionIds: string[]; note: string | null },
): Promise<boolean> {
  return db.tx(async (tx) => {
    const done = await tx.get<{ format: string; sessionKey: string | null; receivedAt: Date }>(
      `UPDATE session_uploads
          SET import_version = $4, parsed_at = now(), session_ids = $5, parse_note = $6,
              claimed_at = NULL, attempts = 0, parse_error = NULL
        WHERE org_id = $1 AND id = $2 AND claimed_at = $3
        RETURNING format, session_key AS "sessionKey", received_at AS "receivedAt"`,
      [upload.orgId, upload.id, upload.claimedAt, result.importVersion, result.sessionIds, result.note],
    )
    if (!done) return false
    if (done.sessionKey !== null) {
      await tx.run(
        `DELETE FROM session_uploads
          WHERE org_id = $1 AND format = $2 AND session_key = $3 AND id <> $4 AND received_at < $5`,
        [upload.orgId, done.format, done.sessionKey, upload.id, done.receivedAt],
      )
    }
    return true
  })
}

/**
 * Record a failed parse. A parse that fails `maxAttempts` times in a row is given up on under this version, recorded
 * as parsed with its error, so the next version tries it again.
 */
export async function failUpload(
  db: DB,
  upload: Pick<ClaimedUpload, 'orgId' | 'id' | 'claimedAt'>,
  failure: { importVersion: number; error: string; maxAttempts: number },
): Promise<boolean> {
  const n = await db.run(
    `UPDATE session_uploads
        SET attempts = CASE WHEN attempts + 1 >= $5 THEN 0 ELSE attempts + 1 END,
            import_version = CASE WHEN attempts + 1 >= $5 THEN $4 ELSE import_version END,
            parsed_at = CASE WHEN attempts + 1 >= $5 THEN now() ELSE parsed_at END,
            parse_error = $6, claimed_at = NULL
      WHERE org_id = $1 AND id = $2 AND claimed_at = $3`,
    [upload.orgId, upload.id, upload.claimedAt, failure.importVersion, failure.maxAttempts, failure.error],
  )
  return n > 0
}

/** One OpenCode session's newest upload. */
export interface OpencodeMember {
  id: string
  sessionKey: string
  parentKey: string | null
  gz: Buffer
}

/**
 * The newest upload of every session in an OpenCode session's family: its root's, and every subagent's under it.
 * The root's key is null when the root session hasn't been uploaded: a subagent waits for it, since its rows go into
 * the root's document.
 */
export async function opencodeFamily(
  db: DB,
  orgId: string,
  sessionKey: string,
): Promise<{ rootKey: string | null; members: OpencodeMember[] }> {
  const latest = await db.all<{ id: string; sessionKey: string; parentKey: string | null }>(
    `SELECT DISTINCT ON (session_key) id, session_key AS "sessionKey", parent_key AS "parentKey"
       FROM session_uploads
      WHERE org_id = $1 AND format = 'opencode-raw' AND session_key IS NOT NULL
      ORDER BY session_key, received_at DESC, id`,
    [orgId],
  )
  const byKey = new Map(latest.map((u) => [u.sessionKey, u]))
  let root = byKey.get(sessionKey)
  const seen = new Set<string>()
  while (root?.parentKey && !seen.has(root.sessionKey)) {
    seen.add(root.sessionKey)
    root = byKey.get(root.parentKey)
  }
  if (!root) return { rootKey: null, members: [] }

  const children = new Map<string, string[]>()
  for (const u of latest) {
    if (u.parentKey) children.set(u.parentKey, [...(children.get(u.parentKey) ?? []), u.sessionKey])
  }
  const family = [root.sessionKey]
  for (let i = 0; i < family.length; i++) {
    for (const child of children.get(family[i]!) ?? []) if (!family.includes(child)) family.push(child)
  }
  const ids = family.map((k) => byKey.get(k)!.id)
  const members = await db.all<OpencodeMember>(
    `SELECT id, session_key AS "sessionKey", parent_key AS "parentKey", gz
       FROM session_uploads WHERE org_id = $1 AND id = ANY($2)`,
    [orgId, ids],
  )
  return { rootKey: root.sessionKey, members }
}
