/**
 * A frozen task, for its page on the Benchmarks tab (docs/benchmarks-ui.md).
 *
 * What mining wrote is inserted directly, as the worker writes it: the frozen
 * row, its title, the datasets holding it, its snapshot's starting state, and
 * the line of drafts, verdicts and fixes it came from. Owners and admins only,
 * as datasets are; another organization's task is a 404.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  as,
  createHarness,
  fakeBlobs,
  inviteAndAccept,
  signup,
  type FakeBlobs,
  type Harness,
  type Session,
} from './harness'

let h: Harness
let blobs: FakeBlobs
const PATCH = 'e'.repeat(64)
const OUTPUT = 'd'.repeat(64)
/** In the store, but no row of the task names it: the snapshot's own files are. */
const UNNAMED = 'f'.repeat(64)
let owner: Session
let member: Session
let rival: Session

const key = (first: string, last: string, type = 'coding:implement') =>
  createHash('sha256').update(['s_task', 'main', first, last, type].join('|')).digest('hex').slice(0, 24)
/** The task the verifier asked to trim (`root`), and the span it became (`span`): the frozen one. */
const root = key('q1', 'q3')
const span = key('q1', 'q2')

const SANDBOX = {
  task_type: 'coding:implement',
  labels: { task_type: 'coding:implement', complexity: 'substantial' },
  repo: 'acme/api',
  harness: 'claude-code',
  snapshot: { provider: 'modal', ref: 'im-123', key: 'snapkey' },
  input: 'Add paging to the users endpoint',
  history: { blob: 'b'.repeat(64), turns: 4, events: 30 },
  cwd: '/Users/dev/api',
  checkouts: [
    { path: '/Users/dev/api', repo: 'acme/api', base: 'c0ffee1234' },
    { path: '/Users/dev/lib', repo: 'acme/api', base: 'beef5678' },
  ],
  started: '2026-10-20T10:00:00Z',
}
const HOST = {
  source: {
    session_id: 's_task',
    agent_id: 'main',
    first_request_id: 'q1',
    last_request_id: 'q2',
    turns: 2,
    labels: SANDBOX.labels,
    snapshot: 'snapkey',
  },
  draft_version: 1,
  spec_hash: 'hash-1',
  spec_version: 1,
  replay: [{ request_id: 'q2', user: 'now the tests', replying_to: 'Done.', answers: [] }],
  session: { blob: 'c'.repeat(64) },
  captured_calls: [
    {
      tool_id: 't1',
      turn: 1,
      in_task: true,
      kind: 'db',
      detail: 'psql',
      write: false,
      state_dependent: false,
      error: false,
      call: 'psql -c "select 1"',
      result_chars: 10,
      withheld: '',
      input: 'psql -c "select 1"',
      input_blob: null,
      output_blob: 'd'.repeat(64),
      output_chars: 10,
      found: true,
    },
  ],
  reference: {
    kind: 'code',
    status: 'snapshot',
    data: { patch_blob: 'e'.repeat(64), files: ['src/users.ts'], evidence: {} },
  },
  input_issues: [{ kind: 'url', detail: 'https://example.com/spec' }],
  verification: {
    verdict: 'pass',
    verify_version: 1,
    model: 'bedrock/claude-opus-5-5',
    snapshot_ref: 'im-123',
    summary: 'Sound after the trim.',
    criteria: { well_specified: 'pass', reference_sound: 'pass', no_leakage: 'pass' },
    complexity: { level: 'routine', why: 'small' },
    task_type: { type: 'coding:implement', why: 'adds code' },
  },
  frozen_by: 'freeze v1',
}

async function seedTask(orgId: string) {
  const run = (sql: string, params: unknown[]) => h.db.run(sql, params)
  const dataset = (id: string, name: string) =>
    run(`INSERT INTO datasets (org_id, id, name, created_by, size, status) VALUES ($1, $2, $3, 'u', 5, 'done')`, [
      orgId,
      id,
      name,
    ])
  await dataset('ds_one', 'October')
  await dataset('ds_two', 'Everyone')
  await dataset('ds_three', 'Not holding it')
  // The root: drafted, curated by the model, judged fix, and fixed into a span.
  await run(
    `INSERT INTO tr_draft_jobs (org_id, task_key, draft_version, session_id, agent_id, first_request_id, last_request_id,
                                snapshot_key, dataset_id, status, input_tokens, output_tokens, seconds, created_at)
     VALUES ($1, $2, 1, 's_task', 'main', 'q1', 'q3', 'snapold', 'ds_one', 'ok', 1000, 100, 12.5, '2026-10-21T00:00:00Z'),
            ($1, $3, 1, 's_task', 'main', 'q1', 'q2', 'snapkey', 'ds_one', 'ok', 800, 80, 9, '2026-10-21T03:00:00Z')`,
    [orgId, root, span],
  )
  await run(
    `INSERT INTO tr_task_drafts (org_id, task_key, version, parent_version, stage, spec, spec_hash, produced_by, model, created_at)
     VALUES ($1, $2, 1, NULL, 'draft', '{}', 'r1', 'draft v1', NULL, '2026-10-21T00:00:01Z'),
            ($1, $2, 2, 1, 'curated', '{}', 'r2', 'curate v1', 'bedrock/claude-opus-5-5', '2026-10-21T00:00:02Z'),
            ($1, $3, 1, NULL, 'draft', '{}', 'hash-1', 'draft v1', NULL, '2026-10-21T03:00:01Z')`,
    [orgId, root, span],
  )
  await run(
    `INSERT INTO tr_verifications (org_id, task_key, version, spec_hash, verify_version, snapshot_key, dataset_id, status,
                                   verdict, findings, model, input_tokens, output_tokens, seconds, created_at)
     VALUES ($1, $2, 2, 'r2', 1, 'snapold', 'ds_one', 'ok', 'fix', $4, 'bedrock/claude-opus-5-5', 5000, 500, 60, '2026-10-21T01:00:00Z'),
            ($1, $3, 1, 'hash-1', 1, 'snapkey', 'ds_one', 'ok', 'pass', $5, 'bedrock/claude-opus-5-5', 4000, 400, 50, '2026-10-21T04:00:00Z')`,
    [
      orgId,
      root,
      span,
      JSON.stringify({
        verdict: 'fix',
        criteria: { type_and_span: { verdict: 'fix', evidence: ['turn 3 is a new ask'], fixes: [] } },
      }),
      JSON.stringify({
        verdict: 'pass',
        summary: 'Sound after the trim.',
        criteria: {
          well_specified: { verdict: 'pass', evidence: ['turn 1 says what'], fixes: [] },
          reference_sound: { verdict: 'pass', evidence: [], fixes: [] },
          no_leakage: { verdict: 'pass', evidence: [], fixes: [] },
        },
      }),
    ],
  )
  await run(
    `INSERT INTO tr_llm_fixes (org_id, task_key, version, spec_hash, fix_root, round, dataset_id, status, actions, result,
                               model, input_tokens, output_tokens, seconds, created_at)
     VALUES ($1, $2, 2, 'r2', $2, 1, 'ds_one', 'ok', $3, $4, 'bedrock/claude-opus-5-5', 300, 30, 4, '2026-10-21T02:00:00Z')`,
    [
      orgId,
      root,
      JSON.stringify([{ action: 'trim_span', detail: 'end at turn 2', turns: [1, 2] }]),
      JSON.stringify({ derived: span, edits: [], skipped: [], notes: 'trimmed to turns 1-2' }),
    ],
  )
  await run(
    `INSERT INTO tr_fix_spans (org_id, task_key, session_id, agent_id, first_request_id, last_request_id, turns, task_type,
                               labels, fingerprint, segmenter_version, derived_from, fix_version, fix_root, supersedes)
     VALUES ($1, $2, 's_task', 'main', 'q1', 'q2', 2, 'coding:implement', '{}', 'fp', 1, $3, 2, $3, $4)`,
    [orgId, span, root, [root]],
  )
  await run(
    `INSERT INTO tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type, provider,
                               status, version, state, summary)
     VALUES ($1, 'snapkey', 's_task', 'main', 'q1', 'q2', 'coding:implement', 'modal', 'ok', 2, $2, $3)`,
    [
      orgId,
      JSON.stringify({
        checkouts: {
          '/Users/dev/api': {
            files: { 'src/a.ts': 'f'.repeat(64), 'src/b.ts': 'f'.repeat(64) },
            deleted: ['old.ts'],
            base: 'c0ffee1234',
          },
        },
        outside: { '/Users/dev/.config/tool.json': 'f'.repeat(64) },
        cwd: '/Users/dev/api',
        skipped: ['/Users/dev/api/big.bin'],
      }),
      JSON.stringify({ uncertain_files: ['src/c.ts'], diverged: { before: 1, task: 0 } }),
    ],
  )
  await run(
    `INSERT INTO tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo, spec_version,
                           sandbox, host, frozen_by, frozen_at)
     VALUES ($1, 'tr-paging', $2, 1, 'hash-1', 's_task', 'coding:implement', $3, 'acme/api', 1, $4, $5, 'freeze v1',
             '2026-10-21T04:00:01Z')`,
    [orgId, span, JSON.stringify(SANDBOX.labels), JSON.stringify(SANDBOX), JSON.stringify(HOST)],
  )
  await run(
    `INSERT INTO tr_task_titles (org_id, task_id, title, produced_by, model) VALUES ($1, 'tr-paging', 'Page the users list', 'titles v1', 'm')`,
    [orgId],
  )
  await run(
    `INSERT INTO dataset_tasks (org_id, dataset_id, task_id) VALUES ($1, 'ds_one', 'tr-paging'), ($1, 'ds_two', 'tr-paging')`,
    [orgId],
  )
}

const read = (who: Session, id = 'tr-paging') => as(h.app, who, { method: 'GET', url: `/api/tasks/${id}` })

beforeAll(async () => {
  blobs = fakeBlobs({
    [PATCH]: 'diff --git a/src/users.ts b/src/users.ts\n+export const LIMIT = 25\n',
    [OUTPUT]: ' count \n-------\n     3\n',
    [UNNAMED]: 'a file the snapshot kept',
  })
  h = await createHarness({ blobs })
  owner = await signup(h.app, { email: 'owner@tasks.test', orgName: 'Tasks Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@tasks.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-tasks.test', orgName: 'Rival Tasks Co' })
  await seedTask(owner.orgId)
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('reading a frozen task', () => {
  it('gives what it was frozen with: its header, sandbox, reference and verdict', async () => {
    const res = await read(owner)
    expect(res.statusCode).toBe(200)
    const { task } = res.json()
    expect(task).toMatchObject({
      id: 'tr-paging',
      title: 'Page the users list',
      taskType: 'coding:implement',
      complexity: 'substantial',
      labels: SANDBOX.labels,
      repo: 'acme/api',
      harness: 'claude-code',
      frozenAt: '2026-10-21T04:00:01.000Z',
      frozenBy: 'freeze v1',
      source: { sessionId: 's_task', agentId: 'main', firstRequestId: 'q1', lastRequestId: 'q2', turns: 2 },
      input: 'Add paging to the users endpoint',
      inputIssues: [{ kind: 'url', detail: 'https://example.com/spec' }],
      replay: HOST.replay,
      cwd: '/Users/dev/api',
      checkouts: SANDBOX.checkouts,
      snapshot: { provider: 'modal', ref: 'im-123' },
      capturedCalls: HOST.captured_calls,
      reference: HOST.reference,
      verification: HOST.verification,
    })
    expect(res.json().datasets).toEqual([
      { id: 'ds_two', name: 'Everyone' },
      { id: 'ds_one', name: 'October' },
    ])
  })

  it("gives its snapshot's starting state: files changed, written outside, and left out", async () => {
    const { startingState } = (await read(owner)).json()
    expect(startingState).toEqual({
      checkouts: [{ path: '/Users/dev/api', files: 2, deleted: 1 }],
      outside: ['/Users/dev/.config/tool.json'],
      skipped: ['/Users/dev/api/big.bin'],
      uncertainFiles: ['src/c.ts'],
    })
  })

  it("gives the verifier's findings on the version that was frozen", async () => {
    const { findings } = (await read(owner)).json()
    expect(findings.summary).toBe('Sound after the trim.')
    expect(findings.criteria.well_specified).toEqual({ verdict: 'pass', evidence: ['turn 1 says what'], fixes: [] })
  })

  it('gives its provenance: each step of the line it came from, in order', async () => {
    const { provenance } = (await read(owner)).json()
    expect(
      provenance.map((s: { kind: string; taskKey: string }) => [s.kind, s.taskKey === root ? 'root' : 'span']),
    ).toEqual([
      ['draft', 'root'],
      ['verify', 'root'],
      ['fix', 'root'],
      ['draft', 'span'],
      ['verify', 'span'],
      ['freeze', 'span'],
    ])
    expect(provenance[0]).toMatchObject({
      at: '2026-10-21T00:00:00.000Z',
      status: 'ok',
      model: 'bedrock/claude-opus-5-5',
      inputTokens: 1000,
      outputTokens: 100,
      seconds: 12.5,
      stages: ['draft', 'curated'],
    })
    expect(provenance[1]).toMatchObject({
      version: 2,
      verdict: 'fix',
      model: 'bedrock/claude-opus-5-5',
      inputTokens: 5000,
    })
    expect(provenance[2]).toMatchObject({
      version: 2,
      round: 1,
      status: 'ok',
      actions: [{ action: 'trim_span', detail: 'end at turn 2', turns: [1, 2] }],
      result: { derived: span, notes: 'trimmed to turns 1-2' },
      span: { firstRequestId: 'q1', lastRequestId: 'q2' },
    })
    expect(provenance[4]).toMatchObject({ version: 1, verdict: 'pass' })
    expect(provenance[5]).toMatchObject({ at: '2026-10-21T04:00:01.000Z', by: 'freeze v1' })
  })
})

describe("reading a task's blobs", () => {
  const blob = (who: Session, digest: string, id = 'tr-paging') =>
    as(h.app, who, { method: 'GET', url: `/api/tasks/${id}/blobs/${digest}` })

  it('gives its patch and a recorded output as text, from the gateway', async () => {
    const patch = await blob(owner, PATCH)
    expect(patch.statusCode).toBe(200)
    expect(patch.json()).toEqual({
      text: 'diff --git a/src/users.ts b/src/users.ts\n+export const LIMIT = 25\n',
      bytes: 66,
      truncated: false,
    })
    expect((await blob(owner, OUTPUT)).json()).toMatchObject({ text: ' count \n-------\n     3\n' })
  })

  it('gives none the task does not name, even one the store holds, and never asks the store for it', async () => {
    const asked = blobs.asked.length
    expect((await blob(owner, UNNAMED)).statusCode).toBe(404)
    expect((await blob(owner, PATCH, 'tr-nope')).statusCode).toBe(404)
    expect(blobs.asked.length).toBe(asked)
  })

  it('a member, and another organization, read none', async () => {
    expect((await blob(member, PATCH)).statusCode).toBe(404)
    expect((await blob(rival, PATCH)).statusCode).toBe(404)
  })

  it('says so when the gateway cannot be read', async () => {
    blobs.unavailable = true
    try {
      const res = await blob(owner, PATCH)
      expect(res.statusCode).toBe(503)
      expect(res.json().error).toMatch(/blob store/)
    } finally {
      blobs.unavailable = false
    }
  })
})

describe('who may', () => {
  it('a member cannot read a task', async () => {
    expect((await read(member)).statusCode).toBe(404)
  })

  it("another organization's task is a 404, as is one that does not exist", async () => {
    expect((await read(rival)).statusCode).toBe(404)
    expect((await read(owner, 'tr-nope')).statusCode).toBe(404)
  })
})
