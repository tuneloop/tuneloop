import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { collectAntigravityBundles } from './antigravity'
import { options } from './cli'

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

describe('Antigravity local discovery and bundling', () => {
  it('accepts --harness antigravity on the CLI, bundles root + recursive subagents, and leaves undeclared workspaces/commits unset', async () => {
    expect(options(['--server', 'http://cp:4400', '--token', 'tl_imp_1', '--harness', 'antigravity']).sources).toEqual([
      'antigravity',
    ])

    const scratch = await mkdtemp(join(tmpdir(), 'agy-client-test-'))
    try {
      const repoDir = join(scratch, 'my-repo')
      await mkdir(repoDir, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repoDir })
      await writeFile(join(repoDir, 'README.md'), '# hello\n')
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:tuneloop/my-repo.git'], { cwd: repoDir })

      const agyCliRoot = join(scratch, 'antigravity-cli')
      const agyAppRoot = join(scratch, 'antigravity')
      const rootLogs = join(agyCliRoot, 'brain', 'root-1', '.system_generated', 'logs')
      const rootSubs = join(agyCliRoot, 'brain', 'root-1', '.system_generated', 'subagents')
      const sub1Logs = join(agyCliRoot, 'brain', 'sub-1', '.system_generated', 'logs')
      const sub2Logs = join(agyCliRoot, 'brain', 'sub-2', '.system_generated', 'logs')
      const undeclaredLogs = join(agyAppRoot, 'brain', 'root-no-ws', '.system_generated', 'logs')
      await mkdir(rootLogs, { recursive: true })
      await mkdir(rootSubs, { recursive: true })
      await mkdir(sub1Logs, { recursive: true })
      await mkdir(sub2Logs, { recursive: true })
      await mkdir(undeclaredLogs, { recursive: true })

      const nowIso = new Date().toISOString()
      await writeFile(
        join(rootLogs, 'transcript_full.jsonl'),
        jsonl([
          {
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: nowIso,
            content: '<USER_REQUEST>\naudit repo\n</USER_REQUEST>',
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: nowIso,
            model: 'gemini-4-carbon-high',
            input_tokens: 100,
            cache_read_tokens: 0,
            output_tokens: 20,
            tool_calls: [
              {
                name: 'invoke_subagent',
                args: {
                  TypeName: JSON.stringify('research'),
                  Role: JSON.stringify('Auditor'),
                  Prompt: JSON.stringify('Check README'),
                },
              },
            ],
          },
          {
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: nowIso,
            content: `Created At: ${nowIso}\nCompleted At: ${nowIso}\n{"conversationId":"sub-1"}`,
          },
        ]),
      )
      await writeFile(
        join(rootSubs, 'sub-1.json'),
        JSON.stringify({
          conversationId: 'sub-1',
          subagentDescriptor: { typeName: 'research', role: 'Auditor' },
          spawnStepIndex: 1,
          workspaceUris: [pathToFileURL(repoDir).toString()],
        }),
      )
      await writeFile(
        join(sub1Logs, 'transcript_full.jsonl'),
        jsonl([
          {
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: nowIso,
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=root-1 priority=HIGH content=Check README\n</SYSTEM_MESSAGE>`,
          },
        ]),
      )
      await writeFile(
        join(sub2Logs, 'transcript_full.jsonl'),
        jsonl([
          {
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: nowIso,
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=sub-1 priority=HIGH content=Deep check\n</SYSTEM_MESSAGE>`,
          },
        ]),
      )

      const earlierIso = new Date(Date.now() - 60_000).toISOString()
      await writeFile(
        join(undeclaredLogs, 'transcript_full.jsonl'),
        jsonl([
          {
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: earlierIso,
            content: '<USER_REQUEST>\npeek at other repo\n</USER_REQUEST>',
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: earlierIso,
            model: 'gemini-4-carbon-high',
            input_tokens: 50,
            cache_read_tokens: 0,
            output_tokens: 10,
            tool_calls: [
              {
                name: 'read_file',
                args: { Path: JSON.stringify(join(repoDir, 'README.md')) },
              },
            ],
          },
        ]),
      )

      const sqlite = await import('node:sqlite')
      const db = new sqlite.DatabaseSync(join(agyCliRoot, 'conversation_summaries.db'))
      db.exec('CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL)')
      db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run('sub-1', 'root-1')
      db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run('sub-2', 'sub-1')
      db.close()

      const families = await collectAntigravityBundles({ roots: [agyCliRoot, agyAppRoot] })
      expect(families.map((f) => f.id)).toEqual(['root-1', 'root-no-ws'])
      const fam = families[0]!
      expect(fam.cwd).toBe(repoDir)
      expect(fam.bundle.sessionKey).toBe('root-1')
      const names = fam.bundle.files.map((f) => f.name).sort()
      expect(names).toEqual(['meta.json', 'subagents/sub-1.jsonl', 'subagents/sub-2.jsonl', 'transcript.jsonl'])
      const meta = JSON.parse(fam.bundle.files.find((f) => f.name === 'meta.json')!.content) as {
        cwd: string | null
        remote: string | null
        branch: string | null
        commit: string | null
      }
      expect(meta.cwd).toBe(repoDir)
      expect(meta.remote).toBe('git@github.com:tuneloop/my-repo.git')
      expect(meta.branch).toBeNull()
      expect(meta.commit).toBeNull()

      const undeclared = families[1]!
      expect(undeclared.cwd).toBeNull()
      const undeclaredMeta = JSON.parse(undeclared.bundle.files.find((f) => f.name === 'meta.json')!.content) as {
        cwd: string | null
        repo: string | null
      }
      expect(undeclaredMeta.cwd).toBeNull()
      expect(undeclaredMeta.repo).toBeNull()
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  })
})
