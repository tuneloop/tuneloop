/**
 * Jira issue keys in free text: a PR's title, branch or commit messages, and a
 * session's own commit messages (docs/internal/artifacts.md §3, §7).
 *
 * Ported from enterprise's `packages/core/src/processors/jira-ticket.ts`
 * (`ISSUE_KEY`, `ISSUE_KEY_SCAN`, `LOOKALIKE_PROJECTS`, `ticketId`,
 * `isIssueKey`), so a key is found here exactly where it is found there.
 */

/** PROJECT-123, whole value. */
export const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/
/** PROJECT-123, anywhere (uppercase). Used for free prose and shell output. */
export const ISSUE_KEY_SCAN = /\b([A-Z][A-Z0-9]+-\d+)\b/g
/** PROJECT-123, anywhere, case-insensitive (e.g. git branch names like `feat/al-123-fix`). */
export const ISSUE_KEY_SCAN_CI = /\b([A-Za-z][A-Za-z0-9]+-\d+)\b/g

/**
 * Prefixes that match a key's shape but never name a Jira project: the
 * SHA-256 / ISO-8601 / UTF-8 family.
 */
export const LOOKALIKE_PROJECTS = new Set([
  'SHA',
  'ISO',
  'UTF',
  'RFC',
  'CVE',
  'AES',
  'RSA',
  'CRC',
  'GPT',
  'HTTP',
  'TLS',
  'SSL',
  'UUID',
  'BASE',
  'OAUTH',
  'X86',
])

/** A ticket's artifact id. */
export function ticketId(key: string): string {
  return `jira:${key.toUpperCase()}`
}

/** A well-formed key, case-insensitively. */
export function isIssueKey(key: string): boolean {
  return ISSUE_KEY.test(key.trim().toUpperCase())
}

/** The keys a text names, in order of first appearance, lookalikes left out. */
export function keysIn(text: string | null | undefined, opts?: { caseInsensitive?: boolean }): string[] {
  if (!text) return []
  const scan = opts?.caseInsensitive ? ISSUE_KEY_SCAN_CI : ISSUE_KEY_SCAN
  const seen = new Set<string>()
  for (const m of text.matchAll(scan)) {
    const key = opts?.caseInsensitive ? m[1]!.toUpperCase() : m[1]!
    if (LOOKALIKE_PROJECTS.has(key.slice(0, key.indexOf('-')))) continue
    seen.add(key)
  }
  return [...seen]
}
