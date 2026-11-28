/**
 * Rows as the gateway writes them, for the analysis loop's tests: an
 * organization, a key, a request as capture records it, and a session as its
 * rebuild leaves it (summary and gzipped document).
 */
import { gzipSync } from 'node:zlib'
import type { DB } from '@tuneloop/cp-store'
import type { SessionDoc } from '@tuneloop/cp-store/session-doc'

export async function seedOrg(db: DB, orgId: string): Promise<void> {
  await db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1) ON CONFLICT DO NOTHING`, [orgId])
}

export async function seedKey(db: DB, k: { orgId: string; keyId: string; userId: string }): Promise<void> {
  await db.run(`INSERT INTO api_keys (id, name, prefix, hash, org_id, user_id) VALUES ($1, $1, $1, $1, $2, $3)`, [
    k.keyId,
    k.orgId,
    k.userId,
  ])
}

export async function seedRequest(
  db: DB,
  r: {
    orgId: string
    sessionId: string
    id: string
    receivedAt: Date
    keyId?: string | null
    agentId?: string | null
    costUsd: number | null
  },
): Promise<void> {
  await db.run(
    `INSERT INTO requests (id, received_at, key_prefix, provider_id, upstream, model_upstream, path, stream, status,
                           duration_ms, usage_source, request_bytes, response_bytes, record,
                           org_id, session_id, key_id, agent_id, cost_usd)
     VALUES ($1, $2, 'tl_sk_test', 'anthropic', 'http', 'claude-opus-5', '/v1/messages', true, 200,
             1000, 'upstream', 0, 0, '{}'::jsonb, $3, $4, $5, $6, $7)`,
    [r.id, r.receivedAt, r.orgId, r.sessionId, r.keyId ?? null, r.agentId ?? null, r.costUsd],
  )
}

export async function seedSession(
  db: DB,
  s: {
    orgId: string
    sessionId: string
    keyId: string | null
    doc: SessionDoc
    costUsd: number | null
    /** Null: the rebuild hasn't finished, and there is no document yet. */
    contentHash: string | null
    costSource?: 'gateway' | 'import'
    lastRequestAt?: Date
    rebuiltThrough?: Date | null
    synthetic?: string | null
  },
): Promise<void> {
  const last = s.lastRequestAt ?? new Date('2026-11-20T12:00:00.000Z')
  await db.run(
    `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, cost_usd,
                           cost_source, content_hash, rebuilt_through, synthetic, captures, rebuilt_captures)
     VALUES ($1, $2, 'claude-code', $3, $4, $4, $5, $6, $7, $8, $9, 1, 1)
     ON CONFLICT (org_id, session_id) DO UPDATE SET
       cost_usd = excluded.cost_usd, content_hash = excluded.content_hash, last_request_at = excluded.last_request_at,
       rebuilt_through = excluded.rebuilt_through, synthetic = excluded.synthetic`,
    [
      s.orgId,
      s.sessionId,
      s.keyId,
      last,
      s.costUsd,
      s.costSource ?? 'gateway',
      s.contentHash,
      s.rebuiltThrough === undefined ? (s.costSource === 'import' ? null : last) : s.rebuiltThrough,
      s.synthetic ?? null,
    ],
  )
  if (s.contentHash === null) return
  await db.run(
    `INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, session_id) DO UPDATE SET gz = excluded.gz`,
    [s.orgId, s.sessionId, gzipSync(JSON.stringify(s.doc))],
  )
}
