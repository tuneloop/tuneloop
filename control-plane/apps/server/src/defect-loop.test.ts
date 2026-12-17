/**
 * The defect sweep (docs/internal/metrics.md §6): what each pass asks Jira, what it
 * queues, that the trace drains the queue only with a GitHub token, and that
 * turning on defect origin tracking traces again, once, what blame alone traced.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyBaseLogger } from 'fastify'
import type { MasterKey } from '@tuneloop/cp-config'
import type { AnalysisModel } from './gateway-model'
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

const dueAgain = (orgId: string) =>
  t.db.run(`UPDATE org_defect_sweeps SET claimed_at = claimed_at - interval '1 hour' WHERE org_id = $1`, [orgId])

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

/** The organization's model; these sweeps have no GitHub token, so it is never called. */
const MODEL = { provider: 'gateway', model: 'bedrock/claude-sonnet-5' } as AnalysisModel

/** Defect origin tracking turned on `sinceDaysAgo` days ago. */
const trackingOn = (orgId: string, sinceDaysAgo = 0) =>
  t.db.run(
    `INSERT INTO org_analysis (org_id, use, model, key_id, key, since)
     VALUES ($1, 'defects', 'bedrock/claude-sonnet-5', 'k', '{}', $2)`,
    [orgId, daysAgo(sinceDaysAgo)],
  )

/**
 * A row as an earlier trace left it, last written two days ago; first traced when its bug closed, unless
 * `tracedDaysAgo` says otherwise (a new organization's first sweep traces bugs closed up to 30 days before).
 */
const row = (
  orgId: string,
  key: string,
  status: string,
  resolver: string | null,
  closedDaysAgo: number,
  o: { tracedDaysAgo?: number; unblamed?: string[] } = {},
) =>
  t.db.run(
    `INSERT INTO defects (org_id, ticket_key, status, origin_resolver, ticket_closed_at, created_at, updated_at,
                          unblamed_paths)
     VALUES ($1, $2, $3, $4, $5, $6, now() - interval '2 days', $7)`,
    [orgId, key, status, resolver, daysAgo(closedDaysAgo), daysAgo(o.tracedDaysAgo ?? closedDaysAgo), o.unblamed ?? []],
  )

/** Mark a row as traced with the model, which gave no answer. */
const failed = (orgId: string, key: string) =>
  t.db.run(`UPDATE defects SET llm_failed = true WHERE org_id = $1 AND ticket_key = $2`, [orgId, key])

describe('the defect sweep', () => {
  it('reads 30 days of closed bugs first, then what changed since the last sweep', () => {
    expect(sweepJql(null)).toBe(`issuetype = Bug AND statusCategory = Done AND resolved >= -${FIRST_SWEEP_DAYS}d`)
    const now = Date.parse('2026-08-01T12:00:00Z')
    expect(sweepJql(new Date('2026-08-01T11:00:00Z'), now)).toBe('issuetype = Bug AND updated >= "-65m"')
    expect(sweepJql(null, now, ['Defect'])).toBe(
      `issuetype = "Defect" AND statusCategory = Done AND resolved >= -${FIRST_SWEEP_DAYS}d`,
    )
    expect(sweepJql(new Date('2026-08-01T11:00:00Z'), now, ['Bug', 'Customer Defect'])).toBe(
      'issuetype in ("Bug", "Customer Defect") AND updated >= "-65m"',
    )
  })

  it('discovers Defect issue types on sites without Bug, and skips JQL when a site has none', async () => {
    const defect: ParsedIssue = {
      key: 'OPS-7',
      state: 'done',
      title: 'Defect OPS-7',
      createdAt: '2026-07-20T00:00:00.000Z',
      resolvedAt: '2026-07-25T00:00:00.000Z',
      details: { issuetype: 'Defect' },
    }
    const w = await world([defect])
    w.jira.issueTypes = async () => ['Story', 'Defect', 'Task']
    const opts = { jiraFor: async () => w.jira, githubFor: async () => w.github }
    await sweepDefectsDue(t.db, KEY, log, opts)
    expect(w.asked[0]).toBe(`issuetype = "Defect" AND statusCategory = Done AND resolved >= -${FIRST_SWEEP_DAYS}d`)
    expect(await getDefect(t.db, w.orgId, 'OPS-7')).toMatchObject({ status: 'unlinked' })

    const w2 = await world([])
    w2.jira.issueTypes = async () => ['Story', 'Task']
    await sweepDefectsDue(t.db, KEY, log, { jiraFor: async () => w2.jira, githubFor: async () => w2.github })
    expect(w2.asked).toEqual([])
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

  it('with defect origin tracking on, traces again, once, the bugs blame alone traced', async () => {
    const w = await world([])
    // Closed 20 days ago, past the untraced rows' retry, so only the re-trace can queue them.
    await row(w.orgId, 'AL-30', 'linked', 'gate', 20)
    await row(w.orgId, 'AL-31', 'untraced', 'none', 20)
    // Its model failed while the switch was on before: turning it on again asks once more.
    await failed(w.orgId, 'AL-31')
    await row(w.orgId, 'AL-32', 'untraced', 'none', 20)
    await t.db.run(
      `UPDATE defects SET llm_model = 'bedrock/claude-sonnet-5' WHERE org_id = $1 AND ticket_key = 'AL-32'`,
      [w.orgId],
    )
    await row(w.orgId, 'AL-33', 'unlinked', null, 20)
    const opts = { jiraFor: async () => w.jira, githubFor: async () => null, modelFor: async () => MODEL }

    // Off: nothing is traced again.
    await sweepDefectsDue(t.db, KEY, log, opts)
    expect(await queued(w.orgId)).toEqual([])

    await t.db.run(
      `INSERT INTO org_analysis (org_id, use, model, key_id, key, since)
       VALUES ($1, 'defects', 'bedrock/claude-sonnet-5', 'k', '{}', now())`,
      [w.orgId],
    )
    await dueAgain(w.orgId)
    await sweepDefectsDue(t.db, KEY, log, opts)
    // The two the model was never asked about; not the one it was, nor one with no fix to blame.
    expect(await queued(w.orgId)).toEqual(['AL-30', 'AL-31'])
  })

  it('leaves a dead queue row dead rather than reviving it for the model every pass', async () => {
    const w = await world([])
    await row(w.orgId, 'AL-34', 'linked', 'gate', 20)
    await t.db.run(`INSERT INTO defect_queue (org_id, ticket_key, attempts, error) VALUES ($1, 'AL-34', 5, 'x')`, [
      w.orgId,
    ])
    await t.db.run(
      `INSERT INTO org_analysis (org_id, use, model, key_id, key, since)
       VALUES ($1, 'defects', 'bedrock/claude-sonnet-5', 'k', '{}', now())`,
      [w.orgId],
    )
    await sweepDefectsDue(t.db, KEY, log, {
      jiraFor: async () => w.jira,
      githubFor: async () => null,
      modelFor: async () => MODEL,
    })
    const q = await t.db.get<{ attempts: number }>(
      `SELECT attempts FROM defect_queue WHERE org_id = $1 AND ticket_key = 'AL-34'`,
      [w.orgId],
    )
    expect(q?.attempts).toBe(5)
  })

  it('hands the trace the model while defect origin tracking is on', async () => {
    const w = await world([bug('AL-20', 'done', '2026-07-25T00:00:00.000Z')])
    const asked: string[] = []
    await sweepDefectsDue(t.db, KEY, log, {
      jiraFor: async () => w.jira,
      githubFor: async () => w.github,
      modelFor: async (orgId) => {
        asked.push(orgId)
        return null
      },
    })
    expect(asked).toEqual([w.orgId])
  })

  it('traces nothing again for the model while no model can be reached', async () => {
    const w = await world([])
    await row(w.orgId, 'AL-40', 'linked', 'gate', 20)
    await trackingOn(w.orgId)
    // On, but with no gateway or a key that won't open: re-blaming would spend the one re-trace for nothing.
    await sweepDefectsDue(t.db, KEY, log, {
      jiraFor: async () => w.jira,
      githubFor: async () => null,
      modelFor: async () => null,
    })
    expect(await queued(w.orgId)).toEqual([])
  })

  it('asks the model again daily only for two weeks after a bug closed', async () => {
    const w = await world([])
    // Traced since the switch went on, but the model failed: retried a day later, while the close is recent.
    await trackingOn(w.orgId, 30)
    await row(w.orgId, 'AL-41', 'linked', 'gate', 3)
    await row(w.orgId, 'AL-42', 'linked', 'gate', 20)
    await failed(w.orgId, 'AL-41')
    await failed(w.orgId, 'AL-42')
    await sweepDefectsDue(t.db, KEY, log, {
      jiraFor: async () => w.jira,
      githubFor: async () => null,
      modelFor: async () => MODEL,
    })
    expect(await queued(w.orgId)).toEqual(['AL-41'])
  })

  it('traces again for the model what blame alone traced after the switch went on', async () => {
    const w = await world([])
    // A pass that began while the switch was off reads no model, and writes its rows after `since`.
    await trackingOn(w.orgId, 3)
    await row(w.orgId, 'AL-43', 'linked', 'gate', 20)
    await row(w.orgId, 'AL-44', 'untraced', 'none', 20)
    await sweepDefectsDue(t.db, KEY, log, {
      jiraFor: async () => w.jira,
      githubFor: async () => null,
      modelFor: async () => MODEL,
    })
    expect(await queued(w.orgId)).toEqual(['AL-43', 'AL-44'])
  })

  it('traces an unlinked bug again a day later, so a fix PR polled after the trace still links', async () => {
    const closed = daysAgo(3)
    const w = await world([bug('AL-4', 'done', closed)])
    const opts = { jiraFor: async () => w.jira, githubFor: async () => w.github }
    await sweepDefectsDue(t.db, KEY, log, opts)
    expect((await getDefect(t.db, w.orgId, 'AL-4'))!.status).toBe('unlinked')

    // The GitHub poll brings the fix in after the trace; the sweep sees no new change in Jira.
    await upsertPullRequest(t.db, w.orgId, {
      repoOwner: 'acme',
      repoName: 'widgets',
      number: 12,
      state: 'merged',
      mergedAt: closed,
      headRef: 'fix/AL-4',
    })
    w.jira.search = async () => []
    await t.db.run(`UPDATE defects SET updated_at = now() - interval '2 days' WHERE org_id = $1`, [w.orgId])
    await dueAgain(w.orgId)
    await sweepDefectsDue(t.db, KEY, log, opts)
    expect(await getDefect(t.db, w.orgId, 'AL-4')).toMatchObject({ status: 'untraced', fixNumber: 12 })
  })

  it('leaves an unlinked or unblamed row alone once its bug closed, and it was first traced, over 14 days ago', async () => {
    const w = await world([])
    await row(w.orgId, 'AL-5', 'unlinked', null, 20)
    await row(w.orgId, 'AL-6', 'untraced', 'no-blame', 20)
    await sweepDefectsDue(t.db, KEY, log, { jiraFor: async () => w.jira, githubFor: async () => null })
    expect(await queued(w.orgId)).toEqual([])
  })

  it('traces again a fix GitHub failed to blame, however long ago its bug closed, for two weeks', async () => {
    const w = await world([])
    // The first sweep traced bugs closed weeks before; GitHub failed their blames, wholly or in part.
    await row(w.orgId, 'AL-50', 'untraced', 'blame-failed', 25, { tracedDaysAgo: 3 })
    await row(w.orgId, 'AL-51', 'untraced', 'none', 25, { tracedDaysAgo: 3, unblamed: ['src/app.rs'] })
    await row(w.orgId, 'AL-52', 'linked', 'gate', 25, { tracedDaysAgo: 3, unblamed: ['src/app.rs'] })
    // Blamed from every file: nothing to try again.
    await row(w.orgId, 'AL-53', 'untraced', 'none', 25, { tracedDaysAgo: 3 })
    // First traced more than two weeks ago: left as it is.
    await row(w.orgId, 'AL-54', 'untraced', 'blame-failed', 25, { tracedDaysAgo: 20 })
    await sweepDefectsDue(t.db, KEY, log, { jiraFor: async () => w.jira, githubFor: async () => null })
    expect(await queued(w.orgId)).toEqual(['AL-50', 'AL-51', 'AL-52'])
  })

  it('brings back the dead queue row of a failed blame a day after its last try', async () => {
    const w = await world([])
    await row(w.orgId, 'AL-55', 'untraced', 'blame-failed', 3)
    await row(w.orgId, 'AL-56', 'untraced', 'blame-failed', 3)
    await t.db.run(
      `INSERT INTO defect_queue (org_id, ticket_key, attempts, tried_at, error)
       VALUES ($1, 'AL-55', 5, now() - interval '25 hours', 'x'), ($1, 'AL-56', 5, now() - interval '1 hour', 'x')`,
      [w.orgId],
    )
    await sweepDefectsDue(t.db, KEY, log, { jiraFor: async () => w.jira, githubFor: async () => null })
    const q = await t.db.all<{ k: string; attempts: number }>(
      `SELECT ticket_key AS k, attempts FROM defect_queue WHERE org_id = $1 ORDER BY 1`,
      [w.orgId],
    )
    expect(q).toEqual([
      { k: 'AL-55', attempts: 0 },
      { k: 'AL-56', attempts: 5 },
    ])
  })

  it('gives the retry to other rows while dead ones sit in the queue', async () => {
    const w = await world([])
    for (const k of ['AL-10', 'AL-11', 'AL-12', 'AL-13', 'AL-14']) {
      await row(w.orgId, k, 'untraced', 'no-blame', 3)
      await t.db.run(`INSERT INTO defect_queue (org_id, ticket_key, attempts) VALUES ($1, $2, 5)`, [w.orgId, k])
    }
    await row(w.orgId, 'AL-15', 'untraced', 'no-blame', 3)
    await t.db.run(`UPDATE defects SET updated_at = now() - interval '1 day 1 hour' WHERE ticket_key = 'AL-15'`)
    await sweepDefectsDue(t.db, KEY, log, { jiraFor: async () => w.jira, githubFor: async () => null })
    expect(await queued(w.orgId)).toContain('AL-15')
  })

  it('brings a dead queue row back when Jira reports its ticket changed', async () => {
    const w = await world([bug('AL-20', 'done', daysAgo(1))])
    await t.db.run(`INSERT INTO defect_queue (org_id, ticket_key, attempts, error) VALUES ($1, 'AL-20', 5, 'x')`, [
      w.orgId,
    ])
    await sweepDefectsDue(t.db, KEY, log, { jiraFor: async () => w.jira, githubFor: async () => w.github })
    expect((await getDefect(t.db, w.orgId, 'AL-20'))!.status).toBe('unlinked')
    expect(await queued(w.orgId)).toEqual([])
  })
})
