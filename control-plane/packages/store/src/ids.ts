/**
 * Identifier minting.
 *
 * An organization id is not an internal detail. It travels into
 * `requests.org_id`, into every pin, cache and health key the gateway builds,
 * into log lines, and -- as the AAD -- into every sealed credential. The key
 * constructors length-prefix their parts (`cache.rs`, `pin.rs`), so no
 * character is actually unsafe there; the constraint that bites is everywhere
 * else it gets read by a person or pasted into a URL. Hence a fixed prefix and
 * a lower-case alphabet with no characters that misread aloud.
 *
 * Crockford's alphabet minus `i`, `l`, `o` and `u`: 32 symbols, which divides
 * 256, so taking the low five bits of a random byte is unbiased without a
 * rejection loop.
 */
import { randomBytes } from 'node:crypto'

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

function token32(length: number): string {
  const bytes = randomBytes(length)
  let out = ''
  for (const b of bytes) out += ALPHABET[b & 31]
  return out
}

/** 80 bits, prefixed. Ends up in cache keys and in every log line about the org. */
export function newOrgId(): string {
  return `org_${token32(16)}`
}

export function newUserId(): string {
  return `usr_${token32(16)}`
}

export function newInviteId(): string {
  return `inv_${token32(16)}`
}

export function newDatasetId(): string {
  return `ds_${token32(16)}`
}

/** A task replay run (docs/task-replay.md §4). */
export function newRunId(): string {
  return `run_${token32(16)}`
}

/** One task run by one model in one harness. */
export function newCellId(): string {
  return `cell_${token32(16)}`
}

/** A study (docs/studies.md). */
export function newStudyId(): string {
  return `std_${token32(16)}`
}

/** One of a study's configs: its baseline, or a combination of its candidates. */
export function newStudyConfigId(): string {
  return `cfg_${token32(16)}`
}

/**
 * A routing draft's id (docs/draft-routing-configs.md): 40 bits with no
 * prefix, since it is the tail of the model id the draft is served as,
 * `tuneloop-auto-x7k2m9qd`, and that is a name a person reads.
 */
export function newRoutingDraftId(): string {
  return token32(8)
}

/**
 * A configuration row's id. The prefix names the table it belongs to, which is
 * the whole reason these are strings: a `prv_` in a log line or an error is
 * self-describing where a bare uuid is a lookup.
 */
export function newConfigId(prefix: 'prv' | 'mdl' | 'rule' | 'als' | 'alo' | 'sig' | 'sgv' | 'rmt'): string {
  return `${prefix}_${token32(16)}`
}

/**
 * A session id, and an invite token: 256 bits, base64url so it survives a
 * cookie and a query string unescaped. Not the Crockford alphabet -- these are
 * never read aloud, and here density is worth more than legibility.
 */
export function newSecret(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * Turn an organization name into a URL-facing slug. Collisions are the
 * caller's problem: `createOrg` retries with a suffix, because uniqueness is a
 * property of the table and not of this function.
 */
export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  // An all-punctuation name would otherwise produce the empty slug, which is
  // unique exactly once and then collides forever.
  return base || 'org'
}
