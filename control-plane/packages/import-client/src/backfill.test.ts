import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { backfill, type BackfillProgress } from './backfill'

let home: string
// Restored key by key: `os.homedir()` reads the process's real environment, which `process.env = {...}` would cut
// it off from.
const KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME'] as const
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'import-client-'))
  process.env.HOME = home
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.XDG_DATA_HOME
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  rmSync(home, { recursive: true, force: true })
})

function write(path: string, lines: unknown[]): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return path
}

const claudeSession = (root: string, id: string, cwd: string) =>
  write(join(root, 'projects', '-p', `${id}.jsonl`), [
    { type: 'user', sessionId: id, cwd, uuid: 'u1', message: { role: 'user', content: 'hi' } },
  ])

const codexRollout = (id: string, cwd: string, extra: Record<string, unknown> = {}) =>
  write(join(home, '.codex', 'sessions', '2026', '11', '14', `rollout-2026-11-14T10-00-00-${id}.jsonl`), [
    { type: 'session_meta', payload: { id, cwd, thread_source: 'user', ...extra } },
    { type: 'turn_context', payload: { cwd } },
  ])

/** What a dry run would send, and what it skips. */
async function planned(opts: Parameters<typeof backfill>[0] = { server: 'http://x', token: 't' }) {
  const events: BackfillProgress[] = []
  const summaries = await backfill({ ...opts, dryRun: true, onProgress: (e) => events.push(e) })
  return { events, summaries, plan: events.filter((e) => e.status === 'planned') }
}

describe('a backfill', () => {
  it("reads Claude Code's transcripts from CLAUDE_CONFIG_DIR when it is set", async () => {
    claudeSession(join(home, '.claude'), 's-default', '/w')
    const custom = join(home, 'cc-config')
    claudeSession(custom, 's-custom', '/w')
    process.env.CLAUDE_CONFIG_DIR = custom
    const { plan } = await planned({ server: 'http://x', token: 't', sources: ['claude-code'] })
    expect(plan.map((e) => e.label.split('/').pop())).toEqual(['s-custom.jsonl'])
  })

  it('sends only the sessions that ran under the folders named, and counts the rest', async () => {
    claudeSession(join(home, '.claude'), 's-in', '/work/repo')
    claudeSession(join(home, '.claude'), 's-out', '/elsewhere/repo')
    codexRollout('01a10000-0000-7000-8000-000000000001', '/work/repo/sub')
    const { plan, summaries } = await planned({ server: 'http://x', token: 't', dirs: ['/work'] })
    expect(plan.map((e) => [e.source, e.cwd])).toEqual([
      ['claude-code', '/work/repo'],
      ['codex', '/work/repo/sub'],
    ])
    expect(summaries.find((s) => s.source === 'claude-code')?.skipped).toEqual({ 'outside --dir': 1 })
  })

  it("leaves out Codex's guardian threads, which review a session's commands and are no session", async () => {
    codexRollout('01a10000-0000-7000-8000-000000000001', '/w')
    const guardian = codexRollout('01a10000-0000-7000-8000-000000000009', '/w', {
      thread_source: 'guardian_review',
      parent_thread_id: '01a10000-0000-7000-8000-000000000001',
    })
    const { plan, summaries } = await planned({ server: 'http://x', token: 't', sources: ['codex'] })
    expect(plan).toHaveLength(1)
    expect(summaries[0]?.skipped).toEqual({ 'guardian review': 1 })
    // Counted inside --since only, like what goes.
    const old = new Date(Date.now() - 30 * 86_400_000)
    utimesSync(guardian, old, old)
    const since = await planned({ server: 'http://x', token: 't', sources: ['codex'], sinceDays: 7 })
    expect(since.summaries[0]?.skipped).toEqual({})
  })

  it('leaves out a Codex thread that was opened and never used', async () => {
    codexRollout('01a10000-0000-7000-8000-000000000001', '/w')
    write(join(home, '.codex', 'sessions', '2026', '11', '14', 'rollout-2026-11-14T10-00-00-unused.jsonl'), [
      {
        type: 'session_meta',
        payload: { id: '01a10000-0000-7000-8000-000000000002', cwd: '/w', thread_source: 'user' },
      },
    ])
    const { plan, summaries } = await planned({ server: 'http://x', token: 't', sources: ['codex'] })
    expect(plan).toHaveLength(1)
    expect(summaries[0]?.skipped).toEqual({ 'never used': 1 })
  })

  it("names the paths a session's tool calls read, its subagents' too, unless repos are left out", async () => {
    const root = join(home, '.claude')
    const tool = (path: string) => ({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: path } }],
      },
    })
    const main = write(join(root, 'projects', '-p', 's-reads.jsonl'), [
      { type: 'user', sessionId: 's-reads', cwd: join(home, 'app'), message: { role: 'user', content: 'hi' } },
      tool(join(home, 'lib', 'a.ts')),
    ])
    write(join(main.replace(/\.jsonl$/, ''), 'subagents', 'agent-1.jsonl'), [tool(join(home, 'tools', 'b.ts'))])

    const { plan } = await planned()
    expect(plan.find((e) => e.label === main)?.reads?.sort()).toEqual([
      join(home, 'lib', 'a.ts'),
      join(home, 'tools', 'b.ts'),
    ])
    const without = await planned({ server: 'http://x', token: 't', noRepos: true })
    expect(without.plan.find((e) => e.label === main)?.reads).toEqual([])
  })

  it('tells a folder that is gone from one that is no repo', async () => {
    const scratch = mkdtempSync(join(home, 'scratch-'))
    claudeSession(join(home, '.claude'), 's-scratch', scratch)
    claudeSession(join(home, '.claude'), 's-gone', join(home, 'removed-worktree'))
    const { plan } = await planned({ server: 'http://x', token: 't', sources: ['claude-code'] })
    const by = Object.fromEntries(plan.map((e) => [e.label.split('/').pop(), [e.repo, e.folderGone ?? false]]))
    expect(by).toEqual({ 's-scratch.jsonl': [null, false], 's-gone.jsonl': [null, true] })
  })

  describe("OpenCode's database", () => {
    const DAY = 86_400_000
    function opencode(root: string, sessions: Array<{ id: string; parent?: string; dir: string; updated: number }>) {
      mkdirSync(join(root, 'opencode'), { recursive: true })
      const db = new DatabaseSync(join(root, 'opencode', 'opencode.db'))
      db.exec(`create table session (id text, parent_id text, directory text, title text, agent text, model text,
        version text, cost real, tokens_input int, tokens_output int, tokens_reasoning int, tokens_cache_read int,
        tokens_cache_write int, time_created int, time_updated int, workspace_id text);
        create table workspace (id text, branch text);
        create table message (id text, session_id text, time_created int, data text);
        create table part (id text, message_id text, session_id text, time_created int, data text);`)
      const add = db.prepare("insert into session values (?, ?, ?, 't', null, null, '1', 0, 0, 0, 0, 0, 0, ?, ?, null)")
      for (const s of sessions) add.run(s.id, s.parent ?? null, s.dir, s.updated - 1000, s.updated)
      db.close()
    }

    it('is read from XDG_DATA_HOME when it is set', async () => {
      const data = join(home, 'xdg')
      process.env.XDG_DATA_HOME = data
      opencode(data, [{ id: 'ses_1', dir: '/w', updated: Date.now() }])
      const { plan } = await planned({ server: 'http://x', token: 't', sources: ['opencode'] })
      expect(plan.map((e) => e.label)).toEqual(['ses_1'])
    })

    it('is cut by --since and --limit a session and its subagents together', async () => {
      const now = Date.now()
      opencode(join(home, '.local', 'share'), [
        { id: 'ses_old', dir: '/w', updated: now - 30 * DAY },
        { id: 'ses_a', dir: '/w', updated: now - 5 * DAY },
        { id: 'ses_a_child', parent: 'ses_a', dir: '/w', updated: now - 1 * DAY },
        { id: 'ses_b', dir: '/w', updated: now - 3 * DAY },
      ])
      const since = await planned({ server: 'http://x', token: 't', sources: ['opencode'], sinceDays: 7 })
      expect(since.plan.map((e) => e.label).sort()).toEqual(['ses_a', 'ses_a_child', 'ses_b'])
      const limited = await planned({ server: 'http://x', token: 't', sources: ['opencode'], limit: 1 })
      expect(limited.plan.map((e) => e.label).sort()).toEqual(['ses_a', 'ses_a_child'])
    })
  })
})
