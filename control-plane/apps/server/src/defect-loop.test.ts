/**
 * The defect sweep (docs/metrics.md §6): what each pass asks Jira, what it
 * queues, and that the trace drains the queue only with a GitHub token.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyBaseLogger } from 'fastify'
import type { MasterKey } from '@tuneloop/cp-config'
import { getDefect } from '@tuneloop/cp-store/defects'
import type { ParsedIssue } from '@tuneloop/cp-store/jira-issue'
import { upsertPullRequest } from '@tuneloop/cp-store/pull-requests'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import { FIRST_SWEEP_DAYS, sweepDefectsDue, sweepJql, type SweepJira } from './defect-loop'
import type { GithubApi } from './github-api'

const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as FastifyBaseLogger
const KEY = {} as MasterKey

let t: TestDb
let orgs = 0

beforeAll(async () => {
  t = await createTestDb()
}, 120_000)

afterAll(async () => {
  await t?.close()
})

/** An organization with Jira and the App, and a Jira that answers the sweep with `bugs`. */
async function world(bugs: ParsedIssue[]) {
  const orgId = `org_sweep_${++orgs}`
  await t.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [orgId])
  await t.db.run(
    `INSERT INTO org_jira (org_id, site_url, email, api_token) VALUES ($1, 'https://x.atlassian.net', 'e@x', '{}')`,
    [orgId],
  )
  await t.db.run(
    `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, client_secret,
                             installation_id, installed_at, created_by)
     VALUES ($1, 1, 's', 'c', 'acme', 'Organization', '{}', '{}', 9, now(), 'u')`,
    [orgId],
  )
  const asked: string[] = []
  const jira: SweepJira = {
    signIn: async () => ({}),
    search: async (jql) => {
      asked.push(jql)
      return bugs
    },
    issue: async (k) => bugs.find((b) => b.key === k) ?? null,
  }
  // GitHub names no merge commit, so every fix is recorded unblamed.
  const github: GithubApi = {
    json: async () => null,
    paged: async () => [],
    raw: async () => null,
    graphql: async <T>() => ({ repository: { pullRequest: { mergeCommit: null } } }) as T,
  }
  return { orgId, asked, jira, github }
}

const bug = (key: string, state: ParsedIssue['state'], resolvedAt?: string): ParsedIssue => ({
  key,
  state,
  title: `Bug ${key}`,
  createdAt: '2026-07-20T00:00:00.000Z',
  ...(resolvedAt ? { resolvedAt } : {}),
  details: { issuetype: 'Bug' },
})

const queued = async (orgId: string) =>
  (await t.db.all<{ k: string }>(`SELECT ticket_key AS k FROM defect_queue WHERE org_id = $1 ORDER BY 1`, [orgId])).map(
    (r) => r.k,
  )

describe('the defect sweep', () => {
  it('reads 90 days of closed bugs first, then what changed since the last sweep', () => {
    expect(sweepJql(null)).toBe(`issuetype = Bug AND statusCategory = Done AND resolved >= -${FIRST_SWEEP_DAYS}d`)
    const now = Date.parse('2026-08-01T12:00:00Z')
    expect(sweepJql(new Date('2026-08-01T11:00:00Z'), now)).toBe('issuetype = Bug AND updated >= "-65m"')
  })

  it('traces a newly closed bug, and leaves one already traced from the same close', async () => {
    const w = await world([bug('AL-1', 'done', '2026-07-25T00:00:00.000Z')])
    await upsertPullRequest(t.db, w.orgId, {
      repoOwner: 'acme',
      repoName: 'widgets',
      number: 9,
      state: 'merged',
      mergedAt: '2026-07-24T00:00:00.000Z',
      headRef: 'fix/AL-1',
    })
    const opts = { jiraFor: async () => w.jira, githubFor: async () => w.github }
    expect(await sweepDefectsDue(t.db, KEY, log, opts)).toContain(w.orgId)
    expect(w.asked[0]).toContain(`resolved >= -${FIRST_SWEEP_DAYS}d`)
    expect(await getDefect(t.db, w.orgId, 'AL-1')).toMatchObject({
      status: 'untraced',
      originResolver: 'no-blame',
      fixNumber: 9,
    })
    expect(await queued(w.orgId)).toEqual([])

    // Due again: the same close isn't queued a second time.
    await t.db.run(`UPDATE org_defect_sweeps SET claimed_at = claimed_at - interval '1 hour' WHERE org_id = $1`, [
      w.orgId,
    ])
    const before = (await getDefect(t.db, w.orgId, 'AL-1'))!.updatedAt
    await sweepDefectsDue(t.db, KEY, log, opts)
    expect(w.asked[1]).toMatch(/updated >= "-\d+m"/)
    expect((await getDefect(t.db, w.orgId, 'AL-1'))!.updatedAt).toBe(before)
  })

  it('retracts the row of a bug that reopened', async () => {
    const w = await world([bug('AL-2', 'done', '2026-07-25T00:00:00.000Z')])
    const opts = { jiraFor: async () => w.jira, githubFor: async () => w.github }
    await sweepDefectsDue(t.db, KEY, log, opts)
    expect((await getDefect(t.db, w.orgId, 'AL-2'))!.status).toBe('unlinked')

    w.jira.search = async () => [bug('AL-2', 'in_progress')]
    w.jira.issue = async () => bug('AL-2', 'in_progress')
    await t.db.run(`UPDATE org_defect_sweeps SET claimed_at = claimed_at - interval '1 hour' WHERE org_id = $1`, [
      w.orgId,
    ])
    await sweepDefectsDue(t.db, KEY, log, opts)
    expect(await getDefect(t.db, w.orgId, 'AL-2')).toBeUndefined()
  })

  it('keeps the queue for a later pass when there is no GitHub token', async () => {
    const w = await world([bug('AL-3', 'done', '2026-07-25T00:00:00.000Z')])
    await sweepDefectsDue(t.db, KEY, log, { jiraFor: async () => w.jira, githubFor: async () => null })
    expect(await queued(w.orgId)).toEqual(['AL-3'])
    expect(await getDefect(t.db, w.orgId, 'AL-3')).toBeUndefined()

    await t.db.run(`UPDATE org_defect_sweeps SET claimed_at = claimed_at - interval '1 hour' WHERE org_id = $1`, [
      w.orgId,
    ])
    await sweepDefectsDue(t.db, KEY, log, {
      jiraFor: async () => w.jira,
      githubFor: async () => {
        throw new Error('GitHub refused an installation token (401)')
      },
    })
    expect(await queued(w.orgId)).toEqual(['AL-3'])
    const row = await t.db.get<{ error: string | null }>(`SELECT error FROM org_defect_sweeps WHERE org_id = $1`, [
      w.orgId,
    ])
    expect(row?.error).toContain('GitHub')
  })
})
