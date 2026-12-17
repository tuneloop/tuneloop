/**
 * Which mirror an imported repo goes into (docs/internal/local-session-import.md, piece 6), by the rule mining resolves
 * starts with (`mirror.repo_of_remote`, `mirror.valid_name`): `owner/name` on GitHub, as the GitHub App names it,
 * so an import and the App fill one mirror; `host/path` on any other host; and `local/<machine>/<folder>` for a repo
 * with no remote, which no one else's import can match. Both sides test against
 * `mining/tests/fixtures/remote-names.json`.
 */

const URL_REMOTE =
  /^(?:ssh|git|https?|git\+ssh|ssh\+git):\/\/(?:[^@/\s]+@)?(?<host>[A-Za-z0-9_.-]+)(?::\d+)?\/(?<path>.+)$/i
const SCP_REMOTE = /^(?:[^@/\s]+@)?(?<host>[A-Za-z0-9_.-]+):(?!\/)(?<path>.+)$/
const SEGMENT = /^[A-Za-z0-9_.-]+$/

/** The mirror name a remote gives, or null for a local path, no remote, or a name that can't be a mirror's. */
export function repoOfRemote(remote: string | null | undefined): string | null {
  const r = remote?.trim()
  if (!r) return null
  const m = URL_REMOTE.exec(r) ?? (r.includes('://') ? null : SCP_REMOTE.exec(r))
  if (!m?.groups) {
    if (!r.includes('://') && !r.includes(':') && !r.startsWith('/') && validName(r)) return r
    return null
  }
  const path = trimSlashes(trimSlashes(m.groups.path!).replace(/\.git$/, ''))
  const host = m.groups.host!.toLowerCase()
  const name = host === 'github.com' ? path : `${host}/${path}`
  return validName(name) ? name : null
}

/** Whether `name` can be a mirror's: segments that stay below the mirrors' folder, none of them a git dir. */
export function validName(name: string): boolean {
  const parts = name.split('/')
  return (
    parts.length >= 2 &&
    parts.every((p) => SEGMENT.test(p) && p !== '.' && p !== '..' && !p.endsWith('.git') && !p.endsWith('.cloning'))
  )
}

/**
 * The mirror an import of a repo goes into: its remote's name, else one of the machine's own for the checkout's
 * folder. Null when neither can name one.
 */
export function repoName(repo: {
  remote: string | null | undefined
  machineId: string
  folder: string
}): string | null {
  const named = repoOfRemote(repo.remote)
  if (named) return named
  if (!/^[0-9a-f]{12,64}$/.test(repo.machineId)) return null
  const folder = repo.folder
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.(git|cloning)$/, '')
  const name = `local/${repo.machineId.slice(0, 12)}/${folder}`
  return validName(name) ? name : null
}

function trimSlashes(s: string): string {
  return s.replace(/^\/+|\/+$/g, '')
}
