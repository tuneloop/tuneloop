import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { BUNDLE_VERSION, type BundleFile, type SessionBundle } from './bundle'
import { repoName } from './git'

const run = promisify(execFile)

export interface AntigravitySubagentDescriptor {
  conversationId: string
  parentId: string
  typeName?: string
  role?: string
  spawnStepIndex?: number
  workspaceUris?: string[]
}

export interface AntigravityBundleMeta {
  sessionId: string
  cwd: string | null
  cwds: string[]
  repo: string | null
  remote: string | null
  branch: string | null
  commit: string | null
  subagents: AntigravitySubagentDescriptor[]
}

export interface AntigravityFamily {
  id: string
  rootDir: string
  primaryPath: string
  cwd: string | null
  cwds: string[]
  startedAt: number | null
  updatedAt: number
  unused?: boolean
  bundle: SessionBundle
}

export function defaultAntigravityRoots(): string[] {
  const geminiBase = process.env.GEMINI_CONFIG_DIR?.trim() || join(homedir(), '.gemini')
  const custom = process.env.ANTIGRAVITY_HOME?.trim()
  return [...(custom ? [resolve(custom)] : []), join(geminiBase, 'antigravity-cli'), join(geminiBase, 'antigravity')]
}

interface RawConversation {
  id: string
  rootDir: string
  transcriptPath: string
  content: string
  mtimeMs: number
  startedAt: number | null
  updatedAt: number | null
  hasWork: boolean
  firstSender: string | null
  subagentJson: AntigravitySubagentDescriptor[]
  toolPaths: string[]
}

function uriToPath(uri: string): string | null {
  const trimmed = uri.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return decodeURIComponent(trimmed.replace(/^file:\/\//, ''))
    }
  }
  return trimmed.startsWith('/') ? trimmed : null
}

function extractFirstSender(text: string): string | null {
  const start = text.indexOf('<SYSTEM_MESSAGE>')
  if (start < 0) return null
  const inner = text.slice(start)
  const m = /\[Message\][^\n]*\bsender=([^\s]+)/.exec(inner)
  const sender = m?.[1]?.trim()
  if (!sender || sender.includes('/')) return null
  return sender
}

function decodeArgString(v: unknown): string | null {
  if (typeof v !== 'string') return null
  if (v.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(v)
      return typeof parsed === 'string' ? parsed : null
    } catch {
      return null
    }
  }
  return v
}

function inspectTranscript(
  content: string,
  id: string,
): {
  startedAt: number | null
  updatedAt: number | null
  hasWork: boolean
  firstSender: string | null
  toolPaths: string[]
} {
  let startedAt: number | null = null
  let updatedAt: number | null = null
  let hasWork = false
  let firstSender: string | null = null
  const toolPaths: string[] = []
  let lineIdx = 0

  for (const rawLine of content.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let step: Record<string, unknown>
    try {
      step = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    const ts = typeof step.created_at === 'string' ? Date.parse(step.created_at) : Number.NaN
    if (Number.isFinite(ts)) {
      if (startedAt === null || ts < startedAt) startedAt = ts
      if (updatedAt === null || ts > updatedAt) updatedAt = ts
    }
    const type = typeof step.type === 'string' ? step.type : ''
    if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') hasWork = true
    if (lineIdx === 0 && type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      const sender = extractFirstSender(step.content)
      if (sender && sender !== id) firstSender = sender
    }
    if (type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      for (const call of step.tool_calls) {
        if (!call || typeof call !== 'object') continue
        const args = (call as Record<string, unknown>).args
        if (!args || typeof args !== 'object') continue
        const a = args as Record<string, unknown>
        for (const k of ['Path', 'TargetFile', 'SearchPath', 'SearchDirectory', 'DirectoryPath', 'File']) {
          const p = decodeArgString(a[k])
          if (p && p.startsWith('/')) toolPaths.push(p)
        }
        const cmd = decodeArgString(a.CommandLine)
        if (cmd) {
          const gitC = /\bgit\s+-C\s+([^\s"']+)/.exec(cmd)
          if (gitC?.[1]?.startsWith('/')) toolPaths.push(gitC[1])
        }
      }
    }
    lineIdx++
  }

  return { startedAt, updatedAt, hasWork, firstSender, toolPaths }
}

async function readSqliteMetadata(dbPath: string): Promise<{
  parents: Map<string, string>
  workspaces: Map<string, string[]>
}> {
  const parents = new Map<string, string>()
  const workspaces = new Map<string, string[]>()
  if (!existsSync(dbPath)) return { parents, workspaces }

  let sqlite: typeof import('node:sqlite')
  try {
    sqlite = await import('node:sqlite')
  } catch {
    return { parents, workspaces }
  }

  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = true')
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    )
    if (tables.has('conversation_parents')) {
      const rows = db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all() as Array<{
        conversation_id?: string
        parent_id?: string
      }>
      for (const row of rows) {
        if (row.conversation_id && row.parent_id) parents.set(row.conversation_id, row.parent_id)
      }
    }
    if (tables.has('conversation_summaries')) {
      const cols = (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      )
      const idCol = cols.find((c) => c === 'conversation_id' || c === 'id')
      const wsCols = cols.filter((c) => /workspace|directory|cwd|path/i.test(c))
      if (idCol && wsCols.length) {
        const select = `SELECT ${[idCol, ...wsCols].join(', ')} FROM conversation_summaries`
        const rows = db.prepare(select).all() as Array<Record<string, unknown>>
        for (const row of rows) {
          const cid = typeof row[idCol] === 'string' ? (row[idCol] as string) : null
          if (!cid) continue
          const found: string[] = []
          for (const col of wsCols) {
            const val = row[col]
            if (typeof val !== 'string' || !val) continue
            try {
              const parsed: unknown = JSON.parse(val)
              if (Array.isArray(parsed)) {
                for (const item of parsed) {
                  if (typeof item === 'string') {
                    const p = uriToPath(item)
                    if (p) found.push(p)
                  }
                }
                continue
              }
            } catch {
              // plain string
            }
            const p = uriToPath(val)
            if (p) found.push(p)
          }
          if (found.length) workspaces.set(cid, found)
        }
      }
    }
  } catch {
    // Non-fatal: fall back to filesystem subagent JSONs and transcript inspection.
  } finally {
    db.close()
  }
  return { parents, workspaces }
}

async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
    return stdout.trim() || null
  } catch {
    return null
  }
}

async function resolveGitAtStart(
  cwd: string | null,
  startedAtMs: number | null,
): Promise<{ repo: string | null; remote: string | null; branch: string | null; commit: string | null }> {
  if (!cwd || !existsSync(cwd)) return { repo: null, remote: null, branch: null, commit: null }
  const repo = await repoName(cwd)
  const remote = await gitOut(cwd, ['config', '--get', 'remote.origin.url'])
  const branch = await gitOut(cwd, ['symbolic-ref', '--short', 'HEAD'])
  let commit: string | null = null
  if (startedAtMs !== null) {
    const beforeSec = Math.floor(startedAtMs / 1000) + 60
    commit =
      (await gitOut(cwd, ['log', '-g', '-n', '1', `--before=${beforeSec}`, '--format=%H', 'HEAD'])) ??
      (await gitOut(cwd, ['rev-list', '-n', '1', `--before=${beforeSec}`, 'HEAD']))
  }
  if (!commit) {
    commit = await gitOut(cwd, ['rev-parse', 'HEAD'])
  }
  if (commit && !/^[0-9a-f]{7,40}$/i.test(commit)) commit = null
  return { repo, remote, branch, commit }
}

async function inferWorkspaceFromToolPaths(paths: string[], cache: Map<string, string | null>): Promise<string | null> {
  const home = homedir()
  const geminiPrefix = join(home, '.gemini') + '/'
  const counts = new Map<string, number>()

  for (const rawPath of paths) {
    if (rawPath.startsWith(geminiPrefix) || rawPath.startsWith('/tmp/')) continue
    let folder = rawPath
    if (!existsSync(folder)) folder = dirname(folder)
    else {
      const info = await stat(folder).catch(() => null)
      if (info && !info.isDirectory()) folder = dirname(folder)
    }
    if (!existsSync(folder)) continue
    if (!cache.has(folder)) {
      cache.set(folder, await gitOut(folder, ['rev-parse', '--show-toplevel']))
    }
    const top = cache.get(folder)
    if (top && top !== home) counts.set(top, (counts.get(top) ?? 0) + 1)
  }

  let best: string | null = null
  let bestCount = 0
  for (const [dir, count] of counts) {
    if (count > bestCount) {
      best = dir
      bestCount = count
    }
  }
  return best
}

export async function collectAntigravityBundles(opts?: { roots?: string[] }): Promise<AntigravityFamily[]> {
  const roots = [...new Set((opts?.roots ?? defaultAntigravityRoots()).map((r) => resolve(r)))]
  const families: AntigravityFamily[] = []
  const toplevelCache = new Map<string, string | null>()

  for (const rootDir of roots) {
    const brainDir = join(rootDir, 'brain')
    if (!existsSync(brainDir)) continue

    const { parents: dbParents, workspaces: dbWorkspaces } = await readSqliteMetadata(
      join(rootDir, 'conversation_summaries.db'),
    )
    const entries = await readdir(brainDir, { withFileTypes: true }).catch(() => [])
    const conversations = new Map<string, RawConversation>()
    const parentOf = new Map<string, string>(dbParents)
    const descriptorByChild = new Map<string, AntigravitySubagentDescriptor>()

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const convId = entry.name
      const sysDir = join(brainDir, convId, '.system_generated')
      const fullLog = join(sysDir, 'logs', 'transcript_full.jsonl')
      const compactLog = join(sysDir, 'logs', 'transcript.jsonl')
      const transcriptPath = existsSync(fullLog) ? fullLog : existsSync(compactLog) ? compactLog : null

      const subDir = join(sysDir, 'subagents')
      const subagentJson: AntigravitySubagentDescriptor[] = []
      if (existsSync(subDir)) {
        const subFiles = await readdir(subDir).catch(() => [])
        for (const sf of subFiles) {
          if (!sf.endsWith('.json')) continue
          try {
            const parsed = JSON.parse(await readFile(join(subDir, sf), 'utf8')) as {
              conversationId?: string
              subagentDescriptor?: { typeName?: string; role?: string }
              spawnStepIndex?: number
              workspaceUris?: string[]
            }
            const childId = parsed.conversationId || sf.replace(/\.json$/, '')
            const desc: AntigravitySubagentDescriptor = {
              conversationId: childId,
              parentId: convId,
              ...(parsed.subagentDescriptor?.typeName ? { typeName: parsed.subagentDescriptor.typeName } : {}),
              ...(parsed.subagentDescriptor?.role ? { role: parsed.subagentDescriptor.role } : {}),
              ...(typeof parsed.spawnStepIndex === 'number' ? { spawnStepIndex: parsed.spawnStepIndex } : {}),
              ...(Array.isArray(parsed.workspaceUris) ? { workspaceUris: parsed.workspaceUris } : {}),
            }
            subagentJson.push(desc)
            descriptorByChild.set(childId, desc)
            if (!parentOf.has(childId)) parentOf.set(childId, convId)
          } catch {
            // Skip malformed subagent metadata file.
          }
        }
      }

      if (!transcriptPath) continue
      const info = await stat(transcriptPath).catch(() => null)
      if (!info || info.size === 0) continue
      const content = await readFile(transcriptPath, 'utf8').catch(() => '')
      if (!content.trim()) continue

      const inspected = inspectTranscript(content, convId)
      if (inspected.firstSender && !parentOf.has(convId)) {
        parentOf.set(convId, inspected.firstSender)
      }

      conversations.set(convId, {
        id: convId,
        rootDir,
        transcriptPath,
        content,
        mtimeMs: info.mtimeMs,
        startedAt: inspected.startedAt,
        updatedAt: inspected.updatedAt,
        hasWork: inspected.hasWork,
        firstSender: inspected.firstSender,
        subagentJson,
        toolPaths: inspected.toolPaths,
      })
    }

    const rootOf = (id: string): string => {
      const seen = new Set<string>()
      let cur = id
      while (parentOf.has(cur) && !seen.has(cur)) {
        seen.add(cur)
        const p = parentOf.get(cur)!
        if (!conversations.has(p)) return p
        cur = p
      }
      return cur
    }

    const grouped = new Map<string, RawConversation[]>()
    for (const conv of conversations.values()) {
      const rId = rootOf(conv.id)
      const list = grouped.get(rId)
      if (list) list.push(conv)
      else grouped.set(rId, [conv])
    }

    for (const [rootId, members] of grouped) {
      const rootConv = conversations.get(rootId)
      if (!rootConv) continue

      const cwdsSet = new Set<string>()
      for (const m of members) {
        for (const ws of dbWorkspaces.get(m.id) ?? []) cwdsSet.add(ws)
        const ownDesc = descriptorByChild.get(m.id)
        for (const u of ownDesc?.workspaceUris ?? []) {
          const p = uriToPath(u)
          if (p) cwdsSet.add(p)
        }
        for (const sub of m.subagentJson) {
          for (const u of sub.workspaceUris ?? []) {
            const p = uriToPath(u)
            if (p) cwdsSet.add(p)
          }
        }
      }
      if (cwdsSet.size === 0) {
        const inferred = await inferWorkspaceFromToolPaths(
          members.flatMap((m) => m.toolPaths),
          toplevelCache,
        )
        if (inferred) cwdsSet.add(inferred)
      }

      const cwds = [...cwdsSet]
      const cwd = cwds[0] ?? null
      const startedValues = members.map((m) => m.startedAt).filter((t): t is number => t !== null)
      const startedAt = startedValues.length ? Math.min(...startedValues) : null
      const updatedAt = Math.max(...members.map((m) => m.updatedAt ?? m.mtimeMs))
      const hasWork = members.some((m) => m.hasWork)

      const children = members
        .filter((m) => m.id !== rootId)
        .sort((a, b) => (a.startedAt ?? a.mtimeMs) - (b.startedAt ?? b.mtimeMs) || a.id.localeCompare(b.id))

      const subagentDescriptors: AntigravitySubagentDescriptor[] = children.map((child) => {
        const existing = descriptorByChild.get(child.id)
        return (
          existing ?? {
            conversationId: child.id,
            parentId: parentOf.get(child.id) ?? rootId,
          }
        )
      })

      const gitMeta = await resolveGitAtStart(cwd, startedAt)
      const meta: AntigravityBundleMeta = {
        sessionId: rootId,
        cwd,
        cwds,
        repo: gitMeta.repo,
        remote: gitMeta.remote,
        branch: gitMeta.branch,
        commit: gitMeta.commit,
        subagents: subagentDescriptors,
      }

      const files: BundleFile[] = [
        { name: 'transcript.jsonl', content: rootConv.content },
        { name: 'meta.json', content: JSON.stringify(meta) },
        ...children.map((child) => ({
          name: `subagents/${child.id}.jsonl`,
          content: child.content,
        })),
      ]

      families.push({
        id: rootId,
        rootDir,
        primaryPath: rootConv.transcriptPath,
        cwd,
        cwds,
        startedAt,
        updatedAt,
        unused: !hasWork,
        bundle: {
          bundleVersion: BUNDLE_VERSION,
          sessionKey: rootId,
          primary: 'transcript.jsonl',
          files,
        },
      })
    }
  }

  families.sort((a, b) => b.updatedAt - a.updatedAt)
  return families
}
