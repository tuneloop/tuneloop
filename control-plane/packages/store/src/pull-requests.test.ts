/**
 * The PR record the GitHub poll keeps (docs/internal/artifacts.md §4): enterprise's
 * monotone upsert, the artifacts row kept current from it, and a PR's ticket.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { choosePrTicket, prArtifactId, recomputePrTickets, syncPrArtifacts, upsertPullRequest } from './pull-requests'
import { createTestDb, type TestDb } from './test-db'

let t: TestDb
const ORG = 'org_pr_test'

beforeAll(async () => {
  t = await createTestDb()
})
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  for (const table of ['pull_requests', 'pr_commits', 'artifacts', 'pr_ticket', 'jira_missing_keys']) {
    await t.db.run(`DELETE FROM ${table}`)
  }
})

const base = { repoOwner: 'acme', repoName: 'widgets', number: 7 }

async function row() {
  return t.db.get<{ state: string; title: string | null; head_ref: string | null; updated_at: Date | null }>(
    `SELECT state, title, head_ref, updated_at FROM pull_requests WHERE org_id = $1 AND number = 7`,
    [ORG],
  )
}

describe('prArtifactId', () => {
  it('lowercases the owner and repo, as every link names them', () => {
    expect(prArtifactId('Acme', 'Widgets', 7)).toBe('pr:acme/widgets:7')
  })
})

describe('upsertPullRequest (enterprise’s pull-requests.ts, with an organization)', () => {
  it('lets a newer page overwrite and never an older one', async () => {
    await upsertPullRequest(t.db, ORG, {
      ...base,
      state: 'open',
      title: 'newer title',
      headRef: 'feat/b',
      updatedAt: '2026-11-20T10:00:00Z',
    })
    await upsertPullRequest(t.db, ORG, {
      ...base,
      state: 'closed',
      title: 'older title',
      headRef: 'feat/a',
      closedAt: '2026-11-19T00:00:00Z',
      updatedAt: '2026-11-19T10:00:00Z',
    })
    const r = await row()
    expect(r).toMatchObject({ state: 'open', title: 'newer title', head_ref: 'feat/b' })
    expect(new Date(r!.updated_at!).toISOString()).toBe('2026-11-20T10:00:00.000Z')
  })

  it('fills a blank from an older page without overwriting anything', async () => {
    await upsertPullRequest(t.db, ORG, { ...base, state: 'open', title: 'kept', updatedAt: '2026-11-20T10:00:00Z' })
    await upsertPullRequest(t.db, ORG, {
      ...base,
      state: 'open',
      title: 'stale',
      headRef: 'feat/from-old-page',
      updatedAt: '2026-11-19T10:00:00Z',
    })
    expect(await row()).toMatchObject({ title: 'kept', head_ref: 'feat/from-old-page' })
  })

  it('reads merged when merged_at is set, and keeps it merged against a newer closed page', async () => {
    await upsertPullRequest(t.db, ORG, {
      ...base,
      state: 'closed',
      mergedAt: '2026-11-20T09:00:00Z',
      closedAt: '2026-11-20T09:00:00Z',
      updatedAt: '2026-11-20T09:00:00Z',
    })
    expect((await row())!.state).toBe('merged')
    // GitHub's own state says `closed` for a merged PR; a later edit must not demote it.
    await upsertPullRequest(t.db, ORG, { ...base, state: 'closed', updatedAt: '2026-11-21T09:00:00Z' })
    expect((await row())!.state).toBe('merged')
  })

  it('reads closed for a PR closed without merging, and open again on a reopen', async () => {
    await upsertPullRequest(t.db, ORG, {
      ...base,
      state: 'closed',
      closedAt: '2026-11-20T09:00:00Z',
      updatedAt: '2026-11-20T09:00:00Z',
    })
    expect((await row())!.state).toBe('closed')
    await upsertPullRequest(t.db, ORG, { ...base, state: 'open', updatedAt: '2026-11-21T09:00:00Z' })
    const reopened = await t.db.get<{ state: string; closed_at: Date | null }>(
      `SELECT state, closed_at FROM pull_requests WHERE org_id = $1`,
      [ORG],
    )
    expect(reopened).toEqual({ state: 'open', closed_at: null })
  })

  it('keeps organizations apart', async () => {
    await upsertPullRequest(t.db, ORG, { ...base, state: 'open', title: 'ours', updatedAt: '2026-11-20T10:00:00Z' })
    await upsertPullRequest(t.db, 'org_other', {
      ...base,
      state: 'merged',
      title: 'theirs',
      mergedAt: '2026-11-21T10:00:00Z',
      updatedAt: '2026-11-21T10:00:00Z',
    })
    expect(await row()).toMatchObject({ state: 'open', title: 'ours' })
    await t.db.run(`DELETE FROM pull_requests WHERE org_id = 'org_other'`)
  })
})

describe('syncPrArtifacts (enterprise’s applyPrWebhookUpdate, from the PR record)', () => {
  it('keeps a PR artifact current and never blanks a field with null', async () => {
    await t.db.run(
      `INSERT INTO artifacts (org_id, id, kind, repo, ident, title, owner, producer)
       VALUES ($1, 'pr:acme/widgets:7', 'pr', 'acme/widgets', '7', 'from the session', 'someone', 'outcomes-git')`,
      [ORG],
    )
    await upsertPullRequest(t.db, ORG, {
      ...base,
      state: 'closed',
      title: null,
      authorLogin: 'octo',
      htmlUrl: 'https://github.com/acme/widgets/pull/7',
      additions: 30,
      deletions: 12,
      openedAt: '2026-11-18T00:00:00Z',
      mergedAt: '2026-11-20T00:00:00Z',
      updatedAt: '2026-11-20T00:00:00Z',
    })
    expect(await syncPrArtifacts(t.db, ORG)).toBe(1)
    const a = await t.db.get<Record<string, unknown>>(
      `SELECT status, title, owner, external_id, complexity, complexity_basis, created_at, completed_at
         FROM artifacts WHERE org_id = $1 AND id = 'pr:acme/widgets:7'`,
      [ORG],
    )
    expect(a).toMatchObject({
      status: 'merged',
      title: 'from the session',
      owner: 'octo',
      external_id: 'https://github.com/acme/widgets/pull/7',
      complexity: 42,
      complexity_basis: 'diff_size',
    })
    expect(new Date(a!.created_at as Date).toISOString()).toBe('2026-11-18T00:00:00.000Z')
    expect(new Date(a!.completed_at as Date).toISOString()).toBe('2026-11-20T00:00:00.000Z')
    // Nothing changed since: nothing is written.
    expect(await syncPrArtifacts(t.db, ORG)).toBe(0)
  })

  it('creates no artifact for a PR no session linked', async () => {
    await upsertPullRequest(t.db, ORG, { ...base, state: 'open', updatedAt: '2026-11-20T00:00:00Z' })
    await syncPrArtifacts(t.db, ORG)
    expect(await t.db.get(`SELECT 1 FROM artifacts WHERE org_id = $1`, [ORG])).toBeUndefined()
  })
})

describe('choosePrTicket', () => {
  const none = new Set<string>()

  it('takes the key in the title first', () => {
    expect(
      choosePrTicket({ title: 'AL-3: fix it', headRef: 'AL-4-fix', commitMessages: ['AL-5 one', 'AL-5 two'] }, none),
    ).toEqual({ key: 'AL-3', source: 'title' })
  })

  it('else the key in the head branch', () => {
    expect(choosePrTicket({ title: 'fix it', headRef: 'AL-4-fix', commitMessages: ['AL-5'] }, none)).toEqual({
      key: 'AL-4',
      source: 'branch',
    })
  })

  it('else the key the commit messages name most, the first seen on a tie', () => {
    expect(
      choosePrTicket(
        { title: 'fix', headRef: 'fix', commitMessages: ['AL-1 start', 'AL-2', 'AL-2 again', 'AL-1'] },
        none,
      ),
    ).toEqual({ key: 'AL-1', source: 'commits' })
    expect(choosePrTicket({ title: 'fix', headRef: 'fix', commitMessages: ['AL-1', 'AL-2', 'AL-2'] }, none)).toEqual({
      key: 'AL-2',
      source: 'commits',
    })
  })

  it('counts a commit once however often its message repeats a key', () => {
    expect(
      choosePrTicket({ title: null, headRef: null, commitMessages: ['AL-1 AL-1 AL-1', 'AL-2', 'AL-2'] }, none),
    ).toEqual({ key: 'AL-2', source: 'commits' })
  })

  it('passes over a key Jira won’t show for one it will', () => {
    expect(choosePrTicket({ title: 'AL-9: typo', headRef: 'AL-4-fix', commitMessages: [] }, new Set(['AL-9']))).toEqual(
      { key: 'AL-4', source: 'branch' },
    )
  })

  it('keeps a key Jira won’t show when the PR names no other, as it would without Jira', () => {
    expect(choosePrTicket({ title: 'AL-9: typo', headRef: 'fix', commitMessages: [] }, new Set(['AL-9']))).toEqual({
      key: 'AL-9',
      source: 'title',
    })
  })

  it('matches lowercase keys in branch names and still skips lookalikes', () => {
    expect(choosePrTicket({ title: 'SHA-256 checks', headRef: 'feat/al-4-retry', commitMessages: [] }, none)).toEqual({
      key: 'AL-4',
      source: 'branch',
    })
    expect(
      choosePrTicket({ title: 'SHA-256 checks', headRef: 'feat/x86-64-build', commitMessages: [] }, none),
    ).toBeNull()
  })
})

describe('recomputePrTickets', () => {
  async function detailed(title: string, headRef: string, messages: string[]) {
    await upsertPullRequest(t.db, ORG, { ...base, state: 'open', title, headRef, updatedAt: '2026-11-20T00:00:00Z' })
    await t.db.run(`UPDATE pull_requests SET details_at = updated_at WHERE org_id = $1`, [ORG])
    await t.db.run(`DELETE FROM pr_commits WHERE org_id = $1`, [ORG])
    for (const [i, message] of messages.entries()) {
      await t.db.run(
        `INSERT INTO pr_commits (org_id, repo_owner, repo_name, number, sha, message, authored_at)
         VALUES ($1, 'acme', 'widgets', 7, $2, $3, $4)`,
        [ORG, `sha${i}`, message, new Date(Date.UTC(2026, 10, 1, i)).toISOString()],
      )
    }
  }
  const tickets = () =>
    t.db.all<{ ticket_id: string; source: string }>(
      `SELECT ticket_id, source FROM pr_ticket WHERE org_id = $1 AND pr_id = 'pr:acme/widgets:7'`,
      [ORG],
    )

  it('writes the PR’s ticket and a ticket row for it, then follows a retitle', async () => {
    await detailed('AL-3: fix it', 'feat/x', ['AL-5'])
    await recomputePrTickets(t.db, ORG, [base])
    expect(await tickets()).toEqual([{ ticket_id: 'jira:AL-3', source: 'title' }])
    expect(
      await t.db.get(`SELECT kind, ident, source, details FROM artifacts WHERE org_id = $1 AND id = 'jira:AL-3'`, [
        ORG,
      ]),
    ).toEqual({ kind: 'ticket', ident: 'AL-3', source: 'jira', details: null })

    await detailed('fix it', 'feat/x', ['AL-5 one', 'AL-6', 'AL-5 two'])
    await recomputePrTickets(t.db, ORG, [base])
    expect(await tickets()).toEqual([{ ticket_id: 'jira:AL-5', source: 'commits' }])
  })

  it('prefers another key to one Jira answered 404 for within the day, but not to one checked longer ago', async () => {
    await detailed('AL-9: x', 'AL-4-y', [])
    await t.db.run(`INSERT INTO jira_missing_keys (org_id, key, checked_at) VALUES ($1, 'AL-9', now())`, [ORG])
    await recomputePrTickets(t.db, ORG, [base])
    expect(await tickets()).toEqual([{ ticket_id: 'jira:AL-4', source: 'branch' }])

    await t.db.run(`UPDATE jira_missing_keys SET checked_at = now() - interval '25 hours' WHERE org_id = $1`, [ORG])
    await recomputePrTickets(t.db, ORG, [base])
    expect(await tickets()).toEqual([{ ticket_id: 'jira:AL-9', source: 'title' }])
  })

  it('leaves a PR whose details were never read alone', async () => {
    await upsertPullRequest(t.db, ORG, { ...base, state: 'open', title: 'AL-3', updatedAt: '2026-11-20T00:00:00Z' })
    await recomputePrTickets(t.db, ORG, [base])
    expect(await tickets()).toEqual([])
  })
})
