/**
 * Gateway API keys: minting, and the rows behind the keys screen.
 *
 * **This is the second implementation of a format Rust already has.**
 * `crates/core/src/keys.rs` mints the same keys for `router keys create`, and
 * `crates/gateway/src/auth.rs` verifies whatever either side produced by
 * looking the sha256 up in a map. So the three facts below are a contract
 * across the language boundary, not choices this module is free to revisit:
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
export function mintKey(): MintedKey {
  const raw = KEY_PUBLIC_PREFIX + randomBytes(KEY_BYTES).toString('hex')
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
  prefix: string
  createdAt: Date
  /** Null means no expiry. Enforced in the gateway at request time. */
  expiresAt: Date | null
  revokedAt: Date | null
}

const SELECT_KEY = `SELECT id, name, prefix, created_at AS "createdAt",
                           expires_at AS "expiresAt", revoked_at AS "revokedAt"
                      FROM api_keys`

/** Every key this organization holds, revoked ones included: a revoked key is
 * the evidence that a key was rotated, and hiding it would make the usage
 * screen's "(revoked)" rows come from nowhere. */
export async function listKeys(db: DB, orgId: string): Promise<GatewayKey[]> {
  return db.all<GatewayKey>(`${SELECT_KEY} WHERE org_id = $1 ORDER BY created_at DESC, id`, [orgId])
}

export interface CreatedKey extends GatewayKey {
  /** Shown once and then unrecoverable -- only the hash was stored. */
  raw: string
}

/**
 * Mint a key for an organization.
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
  input: { orgId: string; name: string; expiresInDays: number | null },
): Promise<CreatedKey> {
  const minted = mintKey()
  const ms = input.expiresInDays === null ? null : String(input.expiresInDays * 24 * 60 * 60 * 1000)
  const row = await db.get<{ createdAt: Date; expiresAt: Date | null }>(
    `INSERT INTO api_keys (id, org_id, name, prefix, hash, expires_at)
     VALUES ($1, $2, $3, $4, $5,
             CASE WHEN $6::double precision IS NULL THEN NULL
                  ELSE now() + $6::double precision * interval '1 millisecond' END)
     RETURNING created_at AS "createdAt", expires_at AS "expiresAt"`,
    [minted.id, input.orgId, input.name, minted.prefix, minted.hash, ms],
  )
  return {
    id: minted.id,
    name: input.name,
    prefix: minted.prefix,
    createdAt: row!.createdAt,
    expiresAt: row!.expiresAt,
    revokedAt: null,
    raw: minted.raw,
  }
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
