/**
 * Password hashing.
 *
 * argon2id with the parameters pinned here rather than left to the library's
 * defaults, so a library-default change cannot silently weaken every hash and
 * so raising them is a one-line reviewable diff. The parameters travel inside
 * the encoded hash, so a raise only affects newly-set passwords and existing
 * hashes still verify against what they were made with.
 */
import argon2 from 'argon2'

const OPTS: argon2.HashOptions = {
  type: argon2.argon2id,
  memoryCost: 19456, // 19 MiB -- the OWASP first recommendation
  timeCost: 2,
  parallelism: 1,
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, OPTS)
}

/**
 * Verify a password against a stored hash. Returns false -- never throws --
 * for a missing or malformed hash, so an invited row that has no password yet
 * fails login cleanly rather than 500ing.
 */
export async function verifyPassword(hash: string | null | undefined, password: string): Promise<boolean> {
  if (!hash) return false
  try {
    return await argon2.verify(hash, password)
  } catch {
    return false
  }
}

/**
 * The password rules, in one place so signup and invite acceptance cannot
 * drift. Returns the problem, or null when the password is acceptable.
 *
 * The maximum is not a strength rule: argon2 runs on every login attempt, and
 * an unbounded input is a denial-of-service lever pointed at a memory-hard
 * function. It is checked at login too, and answered there as an ordinary bad
 * credential so the length is never disclosed.
 */
export const MIN_PASSWORD = 12
export const MAX_PASSWORD = 256

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD) return `password must be at least ${MIN_PASSWORD} characters`
  if (password.length > MAX_PASSWORD) return `password must be at most ${MAX_PASSWORD} characters`
  return null
}

/** Whether a login attempt is too long to be worth hashing. */
export function tooLongToHash(password: string): boolean {
  return password.length > MAX_PASSWORD
}
