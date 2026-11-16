import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { repoName } from './git'
import type { SessionBundle } from './bundle'

/** Where OpenCode keeps its data: `XDG_DATA_HOME`, as it reads it, else `~/.local/share`. */
export function defaultOpencodeRoots(): string[] {
  const xdg = process.env.XDG_DATA_HOME?.trim()
  return [...(xdg ? [join(xdg, 'opencode')] : []), join(homedir(), '.local', 'share', 'opencode')]
}

export function findOpencodeDb(roots?: string[]): string | null {
  for (const root of roots ?? defaultOpencodeRoots()) {
    const p = join(root, 'opencode.db')
    if (existsSync(p)) return p
  }
  return null
}

interface RawSession {
  id: string
  parent_id: string | null
  directory: string
  title: string
  agent: string | null
  model: string | null
  version: string
  cost: number
  tokens_input: number
  tokens_output: number
  tokens_reasoning: number
  tokens_cache_read: number
  tokens_cache_write: number
  time_created: number
  time_updated: number
  branch: string | null
}

/** What grouping a session with its family needs: its parent, folder and times (ms). */
export interface OpencodeSession {
  id: string
  parentId: string | null
  directory: string
  created: number
  updated: number
}

export interface OpencodeBundle {
  dbPath: string
  bundles: Array<{ bundle: SessionBundle; session: OpencodeSession }>
}

export async function collectOpencodeBundles(opts?: { dbPath?: string }): Promise<OpencodeBundle | null> {
  const dbPath = opts?.dbPath ?? findOpencodeDb()
  if (!dbPath) return null

  // Loaded here, not at the top: a Node without `node:sqlite` still imports the other harnesses.
  let sqlite: typeof import('node:sqlite')
  try {
    sqlite = await import('node:sqlite')
  } catch {
    throw new Error(`reading OpenCode's database needs Node 22.13 or later (this is ${process.version})`)
  }
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  const bundles: OpencodeBundle['bundles'] = []
  try {
    db.exec('PRAGMA query_only = true')

    const sessions = db
      .prepare(
        'SELECT s.id, s.parent_id, s.directory, s.title, s.agent, s.model, s.version, ' +
          's.cost, s.tokens_input, s.tokens_output, s.tokens_reasoning, ' +
          's.tokens_cache_read, s.tokens_cache_write, s.time_created, s.time_updated, ' +
          'w.branch AS branch ' +
          'FROM session s LEFT JOIN workspace w ON w.id = s.workspace_id ' +
          'ORDER BY s.time_created ASC',
      )
      .all() as unknown as RawSession[]

    const stmtMessages = db.prepare(
      'SELECT id, session_id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC',
    )
    const stmtParts = db.prepare(
      'SELECT id, message_id, session_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC',
    )

    const repoCache = new Map<string, string | null>()

    for (const session of sessions) {
      const messages = stmtMessages.all(session.id)
      const parts = stmtParts.all(session.id)

      // Resolve repo name from the session's working directory.
      const cwd = session.directory || null
      if (cwd && !repoCache.has(cwd)) {
        repoCache.set(cwd, await repoName(cwd))
      }

      const payload = {
        session,
        messages,
        parts,
        repo: cwd ? (repoCache.get(cwd) ?? null) : null,
      }

      bundles.push({
        bundle: {
          bundleVersion: 1,
          sessionKey: session.id,
          primary: 'session.json',
          files: [{ name: 'session.json', content: JSON.stringify(payload) }],
        },
        session: {
          id: session.id,
          parentId: session.parent_id,
          directory: session.directory,
          created: session.time_created,
          updated: session.time_updated,
        },
      })
    }
  } finally {
    db.close()
  }

  return { dbPath, bundles }
}
