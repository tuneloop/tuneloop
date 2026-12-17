/**
 * The Jira poll (docs/internal/artifacts.md §7), against a fake Jira behind `fetch`: it
 * signs in first, through the site or Atlassian's API as the token needs; a
 * ticket first linked is read whole, one already read is read again only when
 * Jira changed it, a key Jira won't show keeps its links and is asked about
 * again a day later, and parents and epics are climbed to. The writes follow
 * enterprise's snapshot path: status may move backwards, and a reopen clears
 * `completed_at`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MasterKey } from '@tuneloop/cp-config'
import { saveJira } from '@tuneloop/cp-store/jira'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import { pollJiraDue } from './jira-poll'

const SILENT = { info() {}, warn() {}, error() {}, debug() {} } as never
const KEY = MasterKey.fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
const SITE = 'https://acme.atlassian.net'
const ORG = 'org_jira_a'
const OTHER = 'org_jira_b'
const CLOUD_ID = 'cloud-acme'
const SCOPE_MESSAGE = 'The API token is missing a scope. It needs read:jira-work and read:jira-user.'

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

interface IssueSpec {
  category?: 'new' | 'indeterminate' | 'done'
  status?: string
  resolution?: string
  resolved?: string
  updated?: string
  created?: string
  parent?: string
  type?: string
  summary?: string
  assignee?: string
  points?: number
}

/** An issue as Jira Cloud's REST API returns it. */
function issueBody(key: string, s: IssueSpec) {
  return {
    id: '1',
    key,
    fields: {
      summary: s.summary ?? `${key} summary`,
      status: { name: s.status ?? 'To Do', statusCategory: { key: s.category ?? 'new' } },
      resolution: s.resolution ? { name: s.resolution } : null,
      resolutiondate: s.resolved ?? null,
      issuetype: { name: s.type ?? 'Story' },
      assignee: s.assignee ? { accountId: 'acc', displayName: s.assignee } : null,
      parent: s.parent
        ? { key: s.parent, fields: { summary: `${s.parent} summary`, issuetype: { name: 'Epic' } } }
        : undefined,
      updated: s.updated ?? minutesAgo(60),
      created: s.created ?? '2026-11-01T00:00:00.000+0000',
      ...(s.points !== undefined ? { customfield_10016: s.points } : {}),
    },
  }
}

/**
 * Jira, as far as the poll sees it: who the token signs in as, JQL `key in (...)`, optionally
 * `AND updated >= "-Nm"`, and single issues, at the site and through Atlassian's API
 * (`api.atlassian.com/ex/jira/<cloudId>`).
 */
function fakeJira() {
  const fake = {
    /**
     * The token, as Jira takes it (seen 2026-11-30): the site signs in only a token without scopes, and Atlassian's
     * API only one with. Where a token isn't taken, sign-in answers 401 but everything else answers as to no one: a
     * search finds nothing, and every issue "does not exist".
     */
    token: 'classic' as 'classic' | 'scoped' | 'scoped-without-user' | 'refused',
    /** The host of each call after the site's tenant lookup. */
    hosts: [] as string[],
    issues: new Map<string, IssueSpec>(),
    /** A status the single GET answers with for a key, in place of the issue. */
    refuse: new Map<string, number>(),
    /** A status every search answers with. */
    searchRefused: null as number | null,
    /** Validate as Jira does by default: a search naming a key no issue has answers 400 whole. */
    strict: false,
    /** Run on every single GET: a test's way of making one slow. */
    onGet: null as (() => void) | null,
    jql: [] as string[],
    gets: [] as string[],
    auth: [] as string[],
    impl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const api = url.host === 'api.atlassian.com'
      let path = url.pathname
      if (api) {
        const m = /^\/ex\/jira\/([^/]+)(\/.*)$/.exec(path)
        if (!m || m[1] !== CLOUD_ID) return new Response('{}', { status: 404 })
        path = m[2]!
      } else if (path === '/_edge/tenant_info') {
        return Response.json({ cloudId: CLOUD_ID })
      }
      fake.hosts.push(url.host)
      fake.auth.push(String((init?.headers as Record<string, string>)?.authorization))
      const taken = fake.token !== 'refused' && (api ? fake.token !== 'classic' : fake.token === 'classic')
      if (path === '/rest/api/3/myself') {
        if (!taken) return Response.json({ errorMessages: ['Client must be authenticated'] }, { status: 401 })
        if (fake.token === 'scoped-without-user') {
          return Response.json({ code: 401, message: 'Unauthorized; scope does not match' }, { status: 401 })
        }
        return Response.json({ accountId: 'acc-bot', displayName: 'Acme Bot' })
      }
      if (path === '/rest/api/3/search/jql') {
        const jql = url.searchParams.get('jql')!
        fake.jql.push(jql)
        if (!taken) return Response.json({ issues: [], isLast: true })
        if (fake.searchRefused) return new Response('{}', { status: fake.searchRefused })
        const keys = /key in \(([^)]*)\)/.exec(jql)![1]!.split(',')
        if (fake.strict && keys.some((k) => !fake.issues.has(k))) {
          return Response.json(
            { errorMessages: ["An issue with key 'X' does not exist for field 'key'."] },
            { status: 400 },
          )
        }
        const since = /updated >= "-(\d+)m"/.exec(jql)
        const floor = since ? Date.now() - Number(since[1]) * 60_000 : -Infinity
        const issues = keys.flatMap((k) => {
          const s = fake.issues.get(k)
          return s && Date.parse(s.updated ?? minutesAgo(60)) >= floor ? [issueBody(k, s)] : []
        })
        return Response.json({ issues, isLast: true })
      }
      const m = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path)
      if (m) {
        const k = decodeURIComponent(m[1]!)
        fake.gets.push(k)
        fake.onGet?.()
        if (!taken)
          return new Response('{"errorMessages":["Issue does not exist or you do not have permission"]}', {
            status: 404,
          })
        const refused = fake.refuse.get(k)
        if (refused) return new Response('{}', { status: refused })
        const s = fake.issues.get(k)
        return s ? Response.json(issueBody(k, s)) : new Response('{"errorMessages":["no such issue"]}', { status: 404 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch,
  }
  return fake
}

let t: TestDb

beforeAll(async () => {
  t = await createTestDb()
  for (const [id, slug] of [
    [ORG, 'jira-a'],
    [OTHER, 'jira-b'],
  ]) {
    await t.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $2)`, [id, slug])
  }
})
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  for (const table of ['org_jira', 'artifacts', 'session_artifacts', 'pr_ticket', 'jira_missing_keys']) {
    await t.db.run(`DELETE FROM ${table}`)
  }
  await saveJira(t.db, KEY, ORG, { siteUrl: SITE, email: 'bot@acme.io', apiToken: 'secret-token' }, null)
})

const poll = (jira: ReturnType<typeof fakeJira>) =>
  pollJiraDue(t.db, KEY, SILENT, { fetchImpl: jira.impl, sleep: async () => {} })
/** Make every organization due again, as the interval passing would. */
const later = () => t.db.run(`UPDATE org_jira SET claimed_at = claimed_at - interval '1 hour'`)

async function linked(orgId: string, key: string) {
  await t.db.run(
    `INSERT INTO artifacts (org_id, id, kind, ident, source, producer) VALUES ($1, $2, 'ticket', $3, 'jira', 'pr-ticket')`,
    [orgId, `jira:${key}`, key],
  )
}
const ticket = (key: string, orgId = ORG) =>
  t.db.get<{
    status: string | null
    title: string | null
    owner: string | null
    complexity: number | null
    complexity_basis: string | null
    external_id: string | null
    parent_artifact_id: string | null
    completed_at: Date | null
    created_at: Date | null
    details: Record<string, unknown> | null
  }>(
    `SELECT status, title, owner, complexity, complexity_basis, external_id, parent_artifact_id, completed_at,
            created_at, details
       FROM artifacts WHERE org_id = $1 AND id = $2`,
    [orgId, `jira:${key}`],
  )

describe('a ticket first linked', () => {
  it('is read whole: status, assignee, points, its parent and its browse link', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', {
      category: 'indeterminate',
      status: 'In Progress',
      assignee: 'Dana',
      points: 3,
      parent: 'AL-10',
      summary: 'Fix the retry',
    })
    jira.issues.set('AL-10', { type: 'Epic' })
    await linked(ORG, 'AL-1')
    expect(await poll(jira)).toEqual([ORG])

    const t1 = await ticket('AL-1')
    expect(t1).toMatchObject({
      status: 'in_progress',
      title: 'Fix the retry',
      owner: 'Dana',
      complexity: 3,
      complexity_basis: 'story_points',
      external_id: `${SITE}/browse/AL-1`,
      parent_artifact_id: 'jira:AL-10',
      completed_at: null,
    })
    expect(new Date(t1!.created_at!).toISOString()).toBe('2026-11-01T00:00:00.000Z')
    expect(t1!.details).toMatchObject({ issue_key: 'AL-1', issuetype: 'Story', assignee_display_name: 'Dana' })
    expect(typeof t1!.details!.source_updated_at).toBe('string')
    // Basic auth, with the token opened from its seal.
    expect(jira.auth[0]).toBe(`Basic ${Buffer.from('bot@acme.io:secret-token').toString('base64')}`)
  })

  it('climbs to its parent and its epic, giving each a row', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', { type: 'Subtask', parent: 'AL-10' })
    jira.issues.set('AL-10', { type: 'Story', parent: 'AL-100' })
    jira.issues.set('AL-100', { type: 'Epic', category: 'done', resolved: '2026-11-20T00:00:00.000+0000' })
    await linked(ORG, 'AL-1')
    await poll(jira)
    expect(await ticket('AL-10')).toMatchObject({ parent_artifact_id: 'jira:AL-100', title: 'AL-10 summary' })
    const epic = await ticket('AL-100')
    expect(epic).toMatchObject({ status: 'done', parent_artifact_id: null })
    expect(epic!.details).toMatchObject({ issuetype: 'Epic' })
    expect(new Date(epic!.completed_at!).toISOString()).toBe('2026-11-20T00:00:00.000Z')
  })

  // Jira answers 404 alike for a key it doesn't know and one this account can't see, so a 404 is no reason to drop
  // anything: the ticket stays as it would without Jira, its key alone.
  it('keeps its links when Jira won’t show the key, and is asked about again a day later', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', {})
    await linked(ORG, 'AL-1')
    await linked(ORG, 'AL-404')
    await t.db.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
       VALUES ($1, 's1', 'jira:AL-404', 'contributed', 'derived', 'outcomes-ticket')`,
      [ORG],
    )
    await t.db.run(
      `INSERT INTO pr_ticket (org_id, pr_id, ticket_id, source) VALUES ($1, 'pr:a/b:1', 'jira:AL-404', 'title')`,
      [ORG],
    )
    await poll(jira)
    // The batch left it out, so one GET asked why, and Jira said 404.
    expect(jira.gets).toEqual(['AL-404'])
    expect(await ticket('AL-404')).toMatchObject({ status: null, title: null })
    expect(await t.db.all(`SELECT 1 FROM session_artifacts WHERE artifact_id = 'jira:AL-404'`)).toHaveLength(1)
    expect(await t.db.all(`SELECT 1 FROM pr_ticket WHERE ticket_id = 'jira:AL-404'`)).toHaveLength(1)
    expect(await t.db.all(`SELECT org_id, key FROM jira_missing_keys`)).toEqual([{ org_id: ORG, key: 'AL-404' }])
    expect(await ticket('AL-1')).toMatchObject({ title: 'AL-1 summary' })

    // Within the day it isn't asked about again.
    jira.gets.length = 0
    jira.jql.length = 0
    await later()
    await poll(jira)
    expect(jira.gets).toEqual([])
    expect(jira.jql.some((q) => q.includes('AL-404'))).toBe(false)

    // A day on, the account has been let see it.
    jira.issues.set('AL-404', { summary: 'Found' })
    await t.db.run(`UPDATE jira_missing_keys SET checked_at = checked_at - interval '25 hours'`)
    await later()
    await poll(jira)
    expect(await ticket('AL-404')).toMatchObject({ title: 'Found' })
  })

  it('is kept when Jira won’t show it, which is not the same as not knowing it', async () => {
    const jira = fakeJira()
    jira.refuse.set('AL-5', 403)
    await linked(ORG, 'AL-5')
    await poll(jira)
    expect(await ticket('AL-5')).toMatchObject({ status: null })
    expect(await t.db.all(`SELECT key FROM jira_missing_keys`)).toEqual([])
  })
})

describe('a ticket already read', () => {
  it('is read again only when Jira changed it, and a reopen clears completed_at', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', {
      category: 'done',
      status: 'Done',
      resolution: 'Done',
      resolved: minutesAgo(90),
      updated: minutesAgo(90),
    })
    await linked(ORG, 'AL-1')
    await poll(jira)
    expect(await ticket('AL-1')).toMatchObject({ status: 'done' })
    expect((await ticket('AL-1'))!.completed_at).not.toBeNull()

    // Re-read with a window back to the last pass, plus a margin.
    jira.jql.length = 0
    await later()
    await poll(jira)
    expect(jira.jql).toHaveLength(1)
    expect(jira.jql[0]).toMatch(/^key in \(AL-1\) AND updated >= "-\d+m"$/)
    expect(await ticket('AL-1')).toMatchObject({ status: 'done' })

    // Reopened in Jira: status moves backwards and completed_at is cleared.
    jira.issues.set('AL-1', { category: 'indeterminate', status: 'In Progress', updated: minutesAgo(0) })
    await later()
    await poll(jira)
    expect(await ticket('AL-1')).toMatchObject({ status: 'in_progress', completed_at: null })
  })

  // Jira validates `key in (...)` strictly by default: one key naming no issue (a typo, a project that never existed
  // or was removed) refuses the whole search, which would stop every pass for the organization.
  it('survives a key Jira refuses the whole search for, which is kept unread while the rest are read', async () => {
    const jira = fakeJira()
    jira.strict = true
    jira.issues.set('AL-1', { summary: 'One' })
    jira.issues.set('AL-2', { summary: 'Two' })
    for (const k of ['AL-1', 'NOPE-9', 'AL-2']) await linked(ORG, k)
    await poll(jira)
    expect(await ticket('AL-1')).toMatchObject({ title: 'One' })
    expect(await ticket('AL-2')).toMatchObject({ title: 'Two' })
    expect(await ticket('NOPE-9')).toMatchObject({ status: null, title: null })
    expect(await t.db.get(`SELECT key FROM jira_missing_keys WHERE org_id = $1`, [ORG])).toEqual({ key: 'NOPE-9' })
    expect(await t.db.get(`SELECT poll_error FROM org_jira WHERE org_id = $1`, [ORG])).toEqual({ poll_error: null })

    // Later Jira loses AL-1 (its project removed): the re-read is refused whole too, and the rest still re-read.
    // AL-1 keeps what was last read of it.
    jira.issues.delete('AL-1')
    jira.issues.set('AL-2', { summary: 'Two, renamed', updated: minutesAgo(0) })
    await later()
    await poll(jira)
    expect(await ticket('AL-1')).toMatchObject({ title: 'One' })
    expect(await ticket('AL-2')).toMatchObject({ title: 'Two, renamed' })
  })

  // The window is relative to when the query runs, and reading unread tickets first can take minutes.
  it('re-reads back to the last good pass however long reading new tickets took first', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', { updated: minutesAgo(90) })
    await linked(ORG, 'AL-1')
    await poll(jira)
    // The last good pass began 10 minutes ago; AL-1 was closed a minute after it.
    await t.db.run(`UPDATE org_jira SET polled_at = now() - interval '10 minutes'`)
    jira.issues.set('AL-1', { category: 'done', status: 'Done', resolution: 'Done', updated: minutesAgo(9) })
    // A new ticket Jira's search doesn't find is asked about alone, and that takes 8 minutes.
    await linked(ORG, 'SLOW-1')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      jira.onGet = () => vi.setSystemTime(Date.now() + 8 * 60_000)
      await later()
      await poll(jira)
    } finally {
      vi.useRealTimers()
    }
    expect(await ticket('AL-1')).toMatchObject({ status: 'done' })
  })

  // Jira's own issue is the authority on its parent: one taken out of its epic leaves it, and its spend stops rolling
  // up there.
  it('leaves its old parent when Jira says it has none', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-5', { parent: 'AL-1', updated: minutesAgo(90) })
    jira.issues.set('AL-1', { type: 'Epic', updated: minutesAgo(90) })
    await linked(ORG, 'AL-5')
    await poll(jira)
    expect(await ticket('AL-5')).toMatchObject({ parent_artifact_id: 'jira:AL-1' })

    jira.issues.set('AL-5', { updated: minutesAgo(0) })
    await later()
    await poll(jira)
    const now = (await ticket('AL-5'))!
    expect(now.parent_artifact_id).toBeNull()
    expect(now.details).not.toHaveProperty('parent_key')
  })

  it('never takes an older snapshot over a newer one', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', { category: 'indeterminate', updated: minutesAgo(5) })
    await linked(ORG, 'AL-1')
    await poll(jira)
    await t.db.run(
      `UPDATE artifacts SET details = details || jsonb_build_object('source_updated_at', $1::text) WHERE id = 'jira:AL-1'`,
      [new Date(Date.now() + 3_600_000).toISOString()],
    )
    jira.issues.set('AL-1', { category: 'done', updated: minutesAgo(1) })
    await later()
    await poll(jira)
    expect(await ticket('AL-1')).toMatchObject({ status: 'in_progress' })
  })

  it('sets no completed_at for a ticket closed without shipping', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', { category: 'done', status: 'Wont do', resolution: 'Done', resolved: minutesAgo(5) })
    await linked(ORG, 'AL-1')
    await poll(jira)
    expect(await ticket('AL-1')).toMatchObject({ status: 'wont_do', completed_at: null })
  })
})

describe('signing in', () => {
  async function withLinks() {
    await linked(ORG, 'AL-1')
    await t.db.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
       VALUES ($1, 's1', 'jira:AL-1', 'contributed', 'derived', 'outcomes-ticket')`,
      [ORG],
    )
  }
  const pollError = async () =>
    (await t.db.get<{ poll_error: string | null }>(`SELECT poll_error FROM org_jira WHERE org_id = $1`, [ORG]))!
      .poll_error

  // On 2026-11-30 a token the site wouldn't take had every issue answer 404, and the poll dropped every ticket.
  it('comes first: a token Jira refuses records why, and nothing is asked or changed', async () => {
    const jira = fakeJira()
    jira.token = 'refused'
    jira.issues.set('AL-1', {})
    await withLinks()
    await poll(jira)
    expect(await pollError()).toBe('Jira refused the email and API token (401). Check them, or make a new token.')
    expect(jira.jql).toEqual([])
    expect(jira.gets).toEqual([])
    expect(await ticket('AL-1')).toBeDefined()
    expect(await t.db.all(`SELECT 1 FROM session_artifacts WHERE artifact_id = 'jira:AL-1'`)).toHaveLength(1)
    expect(await t.db.all(`SELECT key FROM jira_missing_keys`)).toEqual([])
  })

  it('goes through Atlassian’s API with a token the site won’t take, as a token with scopes is', async () => {
    const jira = fakeJira()
    jira.token = 'scoped'
    jira.issues.set('AL-1', { summary: 'Through the API' })
    await withLinks()
    await poll(jira)
    expect(await pollError()).toBeNull()
    expect(await ticket('AL-1')).toMatchObject({ title: 'Through the API' })
    // The site's sign-in is tried first; everything after goes through the API.
    expect(jira.hosts[0]).toBe('acme.atlassian.net')
    expect(new Set(jira.hosts.slice(1))).toEqual(new Set(['api.atlassian.com']))
  })

  it('says which scopes a token needs when it lacks one', async () => {
    const jira = fakeJira()
    jira.token = 'scoped-without-user'
    jira.issues.set('AL-1', {})
    await withLinks()
    await poll(jira)
    expect(await pollError()).toBe(SCOPE_MESSAGE)
    expect(jira.gets).toEqual([])
    expect(await ticket('AL-1')).toBeDefined()
  })
})

describe('the poll', () => {
  it('is not due again within the interval, and polls nobody without a connection', async () => {
    const jira = fakeJira()
    expect(await poll(jira)).toEqual([ORG])
    expect(await poll(jira)).toEqual([])
    await t.db.run(`DELETE FROM org_jira`)
    await later()
    expect(await poll(jira)).toEqual([])
  })

  it('records when it last read Jira, and what went wrong without moving that time', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', {})
    await linked(ORG, 'AL-1')
    await poll(jira)
    const first = await t.db.get<{ polled_at: Date; poll_error: string | null }>(
      `SELECT polled_at, poll_error FROM org_jira WHERE org_id = $1`,
      [ORG],
    )
    expect(first!.poll_error).toBeNull()
    expect(first!.polled_at).not.toBeNull()

    jira.searchRefused = 401
    await later()
    await poll(jira)
    const second = await t.db.get<{ polled_at: Date; poll_error: string | null }>(
      `SELECT polled_at, poll_error FROM org_jira WHERE org_id = $1`,
      [ORG],
    )
    expect(second!.poll_error).toBe('Jira refused the email and API token (401). Check them, or make a new token.')
    expect(new Date(second!.polled_at).getTime()).toBe(new Date(first!.polled_at).getTime())
  })

  it('reads one organization’s tickets with its own site, and leaves another’s alone', async () => {
    const jira = fakeJira()
    jira.issues.set('AL-1', { summary: 'ours' })
    await linked(ORG, 'AL-1')
    await linked(OTHER, 'AL-1')
    await poll(jira)
    expect(await ticket('AL-1')).toMatchObject({ title: 'ours' })
    expect(await ticket('AL-1', OTHER)).toMatchObject({ title: null, details: null })
  })
})
