/**
 * Gateway API keys: minting, and the rows behind the keys screen.
 *
 * **The only minter, and the gateway verifies in another language.**
 * `crates/gateway/src/auth.rs` looks the sha256 of a presented key up in a
 * map, and `crates/core/src/keys.rs` computes that hash and the prefix. So the
 * three facts below are a contract across the language boundary, not choices
 * this module is free to revisit:
 * the visible prefix is `tl_sk_` followed by 48 hex characters, the stored
 * hash is a plain sha256 of the trimmed raw key, and `prefix` is its first
 * twelve characters. `crates/core/data/key-vectors.json` is generated from
 * this module and read by a test on each side, for the same reason
 * `sealed-vectors.json` exists: a format written twice needs something that
 * fails when the two copies stop agreeing.
 *
 * A single sha256 rather than argon2, and `keys.rs` states why: these are 192
 * bits of randomness rather than passwords, so a KDF buys nothing and would
 * cost one on every proxied request. Password hashing is `auth.ts`'s job and
 * uses argon2; the difference is in what is being hashed, not in how much
 * either is worth protecting.
 *
 * `api_keys` is the **gateway's** table -- `router migrate` owns its
 * migrations, and the gateway reads it on every reconcile pass. This package
 * writes rows into it and creates none of it, the same arrangement `usage.ts`
 * already has for reading it.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { DB } from './db'

/** What a key looks like to anyone who sees one. Matches `PUBLIC_PREFIX`. */
export const KEY_PUBLIC_PREFIX = 'tl_sk_'
/**
 * What an import token looks like: a key of kind `import`, which uploads a developer's local sessions to the control
 * plane (docs/internal/local-session-import.md, piece 3) and does nothing else. The gateway never loads one
 * (`Store::active_keys`), so the format is this module's alone, and differs so a token is told from a gateway key at
 * a glance.
 */
export const IMPORT_PUBLIC_PREFIX = 'tl_imp_'

/** `api_keys.kind`: a key the gateway serves, or an import token. */
export type KeyKind = 'gateway' | 'import'
/** Characters of the raw key kept in `api_keys.prefix`. Matches `PREFIX_LEN`. */
export const KEY_PREFIX_LEN = 12
/** Random bytes behind the prefix: 192 bits. Matches `KEY_BYTES`. */
const KEY_BYTES = 24
/** Random bytes in the row id, which is `k_` plus their hex. */
const KEY_ID_BYTES = 6

/** The longest expiry a form may ask for, in days. Ten years is not a policy;
 * it is a bound on a number that arrives from a text input. */
export const MAX_EXPIRY_DAYS = 3650

export interface MintedKey {
  /** The only time this value exists. Hand it to the caller and forget it. */
  raw: string
  id: string
  prefix: string
  hash: string
}

/**
 * What verification computes, on both sides.
 *
 * `trim()` matters and is not decoration: a key pasted out of a terminal
 * carries a trailing newline, and `keys.rs` trims for the same reason. A
 * client sending one would otherwise present a key whose hash is in no
 * database.
 */
export function hashKey(raw: string): string {
  return createHash('sha256').update(raw.trim()).digest('hex')
}

/**
 * The visible part: enough to name a key in a list or a log line, far too
 * little to be worth guessing the rest of.
 *
 * Code points rather than `slice`, because Rust's `prefix_of` is
 * `chars().take(PREFIX_LEN)` and `slice` counts UTF-16 units -- the two agree
 * on every key either side mints and disagree the moment anything
 * non-ASCII is passed in. Nothing should pass one in; making the two
 * implementations *identical* is cheaper than establishing that nothing ever
 * will.
 */
export function keyPrefix(raw: string): string {
  return Array.from(raw).slice(0, KEY_PREFIX_LEN).join('')
}

/** Mint a key from the platform CSPRNG. Only the hash is ever stored. */
export function mintKey(kind: KeyKind = 'gateway'): MintedKey {
  const raw = (kind === 'import' ? IMPORT_PUBLIC_PREFIX : KEY_PUBLIC_PREFIX) + randomBytes(KEY_BYTES).toString('hex')
  return {
    raw,
    id: `k_${randomBytes(KEY_ID_BYTES).toString('hex')}`,
    prefix: keyPrefix(raw),
    hash: hashKey(raw),
  }
}

/**
 * A key as the screen shows it. **No hash and no raw value**, by the same rule
 * `publicProvider` follows for credentials: what the surface can say about a
 * secret nobody can look at is that it exists, what it is called, and when it
 * stops working.
 */
export interface GatewayKey {
  id: string
  name: string
  kind: KeyKind
  prefix: string
  createdAt: Date
  /** Null means no expiry. Enforced in the gateway at request time. */
  expiresAt: Date | null
  revokedAt: Date | null
  /** Whose key this is, and so whose requests it makes. Every key has one. */
  userId: string
  /** Null once that user has been removed: there is no foreign key across the
   * two ledgers, so the row outlives them (revoked, by `deleteMember`). */
  userEmail: string | null
  userName: string | null
}

/** Over `k`, an `api_keys` row or a CTE shaped like one. The join is scoped
 * by org as well as id, so a key can never be labelled with another
 * organization's user. */
const KEY_COLUMNS = `k.id, k.name, k.kind, k.prefix, k.created_at AS "createdAt",
                     k.expires_at AS "expiresAt", k.revoked_at AS "revokedAt",
                     k.user_id AS "userId", u.email AS "userEmail", u.name AS "userName"`
const WITH_USER = `LEFT JOIN users u ON u.id = k.user_id AND u.org_id = k.org_id`

/** Every key this organization holds, revoked ones included: a revoked key is
 * the evidence that a key was rotated, and hiding it would make the usage
 * screen's "(revoked)" rows come from nowhere. */
export async function listKeys(db: DB, orgId: string): Promise<GatewayKey[]> {
  return db.all<GatewayKey>(
    `SELECT ${KEY_COLUMNS} FROM api_keys k ${WITH_USER}
      WHERE k.org_id = $1 ORDER BY k.created_at DESC, k.id`,
    [orgId],
  )
}

/** Whose key `id` is, within this organization. Undefined for a key it does
 * not hold, which a route answers the same way as a missing one. */
export async function findKeyHolder(db: DB, orgId: string, id: string): Promise<string | undefined> {
  const row = await db.get<{ userId: string }>(
    `SELECT user_id AS "userId" FROM api_keys WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  )
  return row?.userId
}

export interface CreatedKey extends GatewayKey {
  /** Shown once and then unrecoverable -- only the hash was stored. */
  raw: string
}

/**
 * Mint a key for a user in an organization.
 *
 * Membership is checked under a user-row lock held through the insert.
 * Removing the user must wait for that insert to commit before revoking
 * their keys. If removal wins the lock, there is no user left to mint for.
 * Returns undefined for a missing, inactive or foreign holder. There is no
 * foreign key across the two migration ledgers (026).
 *
 * The expiry is computed by Postgres from `now()` rather than by this process,
 * so it cannot land before `created_at` on a machine whose clock disagrees
 * with the database's.
 *
 * A key reaches the gateway on its reconcile pass rather than immediately --
 * the caller has to say so, because a key that does not work for thirty
 * seconds reads as a broken feature rather than as a scheduled one.
 */
export async function createKey(
  db: DB,
  input: { orgId: string; userId: string; name: string; expiresInDays: number | null; kind?: KeyKind },
): Promise<CreatedKey | undefined> {
  return db.tx(async (tx) => {
    const holder = await tx.get(
      `SELECT id FROM users WHERE id = $1 AND org_id = $2 AND status = 'active' FOR KEY SHARE`,
      [input.userId, input.orgId],
    )
    if (!holder) return undefined

    const kind = input.kind ?? 'gateway'
    const minted = mintKey(kind)
    const ms = input.expiresInDays === null ? null : String(input.expiresInDays * 24 * 60 * 60 * 1000)
    const row = await tx.get<GatewayKey>(
      `WITH k AS (
         INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, expires_at, kind)
         VALUES ($1, $2, $3, $4, $5, $6,
                 CASE WHEN $7::double precision IS NULL THEN NULL
                      ELSE now() + $7::double precision * interval '1 millisecond' END,
                 $8)
         RETURNING *
       )
       SELECT ${KEY_COLUMNS} FROM k ${WITH_USER}`,
      [minted.id, input.orgId, input.userId, input.name, minted.prefix, minted.hash, ms, kind],
    )
    return { ...row!, raw: minted.raw }
  })
}

/**
 * Revoke every live key a user holds. What removing a member does to their
 * keys: with no foreign key from `api_keys.user_id`, nothing else would stop
 * them working.
 */
export async function revokeUserKeys(db: DB, orgId: string, userId: string): Promise<number> {
  return db.run(`UPDATE api_keys SET revoked_at = now() WHERE org_id = $1 AND user_id = $2 AND revoked_at IS NULL`, [
    orgId,
    userId,
  ])
}

/**
 * Three outcomes, not two.
 *
 * "Already revoked" and "no such key" are the same row count and very
 * different sentences: one means the thing the caller asked for is true, the
 * other means they are looking at an id that is not theirs. Collapsing them
 * would make a stale browser tab report a missing key.
 */
export type RevokeOutcome = 'revoked' | 'already-revoked' | 'missing'

/**
 * Revoke a key. Org-scoped, so another organization's id reads as missing
 * rather than as forbidden -- the ids are opaque, and a 404 tells a prober
 * nothing a 403 would not have confirmed.
 *
 * Revoked rather than deleted, and the choice is load-bearing: `requests` has
 * no foreign key here on purpose, so a deleted key leaves its spend attributed
 * to `(unknown key)` forever. Revoking stops the key and keeps the name that
 * labels what it spent.
 */
export async function revokeKey(db: DB, orgId: string, id: string): Promise<RevokeOutcome> {
  const updated = await db.run(
    `UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`,
    [id, orgId],
  )
  if (updated > 0) return 'revoked'
  // Only on the miss path, and only inside this organization: a key that
  // exists somewhere else is not a key this caller may be told about.
  const existing = await db.get(`SELECT 1 FROM api_keys WHERE id = $1 AND org_id = $2`, [id, orgId])
  return existing ? 'already-revoked' : 'missing'
}

/** Whose an import token is: what an upload made with it belongs to. */
export interface ImportTokenHolder {
  keyId: string
  orgId: string
  userId: string
}

/**
 * The holder of a presented import token, while it works: not revoked, not expired, and held by an active member.
 * Undefined for anything else, a gateway key included, which a route answers the same way as a token nobody minted.
 */
export async function findImportToken(db: DB, raw: string): Promise<ImportTokenHolder | undefined> {
  return db.get<ImportTokenHolder>(
    `SELECT k.id AS "keyId", k.org_id AS "orgId", k.user_id AS "userId"
       FROM api_keys k
       JOIN users u ON u.id = k.user_id AND u.org_id = k.org_id AND u.status = 'active'
      WHERE k.hash = $1 AND k.kind = 'import' AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > now())`,
    [hashKey(raw)],
  )
}
