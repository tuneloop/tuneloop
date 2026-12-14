/**
 * Ported from enterprise's `packages/core/src/jira/gateway.test.ts`, less
 * `jiraFromSettings` (enterprise's settings blob; here the config is the
 * organization's `org_jira` row), plus `myself()`. `signIn()`, which finds
 * where a token is taken, is tested with the poll and Settings' check.
 */
import { describe, expect, it } from 'vitest'
import { adfToText, JiraRestGateway, jiraBrowseUrl, jiraSiteUrl } from './jira-gateway'

const CFG = { siteUrl: 'https://acme.atlassian.net', apiEmail: 'bot@acme.io', apiToken: 'tok' }

/** Routes keyed by path (query included where it matters); records every URL. */
function fakeFetch(
  routes: Record<
    string,
    (n: number) => { status?: number; body?: unknown; headers?: Record<string, string>; text?: string }
  >,
) {
  const calls: string[] = []
  const hits: Record<string, number> = {}
  const inits: RequestInit[] = []
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    inits.push(init ?? {})
    const full = String(url)
    calls.push(full)
    const path = full.replace(CFG.siteUrl, '')
    const key = Object.keys(routes).find((k) => path === k || path.startsWith(`${k}?`) || path.startsWith(`${k}&`))
    if (!key) return new Response('{"errorMessages":["no route"]}', { status: 404 })
    hits[key] = (hits[key] ?? 0) + 1
    const r = routes[key]!(hits[key]!)
    return new Response(r.text ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.headers })
  }) as typeof fetch
  return { impl, calls, hits, inits }
}

/** A realistic Jira Cloud issue response. */
function issueBody(over: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) {
  return {
    id: '10943',
    key: 'AL-134',
    fields: {
      summary: '4.5 Jira REST gateway',
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      resolution: null,
      resolutiondate: null,
      issuetype: { name: 'Subtask' },
      priority: { name: 'Medium' },
      labels: ['jira-artifacts'],
      components: [{ name: 'worker' }],
      assignee: { accountId: '712020:abc', displayName: 'Shivtej', emailAddress: 'Shivtej@Acme.IO' },
      reporter: { accountId: '712020:def', displayName: 'Reporter' },
      parent: { key: 'AL-110', fields: { summary: 'Phase 4: Jira connector', issuetype: { name: 'Story' } } },
      updated: '2026-08-04T12:34:56.789+0000',
      ...fields,
    },
    ...over,
  }
}

// `sleep` is injected everywhere a retry is exercised so no test actually waits.
const noSleep = { sleep: async () => {} }

describe('jiraSiteUrl and jiraBrowseUrl', () => {
  it('trims, strips trailing slashes and refuses a URL without a scheme', () => {
    expect(jiraSiteUrl(' https://acme.atlassian.net// ')).toBe('https://acme.atlassian.net')
    expect(jiraSiteUrl('acme.atlassian.net')).toBeNull()
    expect(jiraSiteUrl('  ')).toBeNull()
    expect(jiraSiteUrl(null)).toBeNull()
  })

  it('builds a browse link only from a usable site and a well-formed key', () => {
    expect(jiraBrowseUrl('https://acme.atlassian.net/', 'al-7')).toBe('https://acme.atlassian.net/browse/AL-7')
    expect(jiraBrowseUrl('acme.atlassian.net', 'AL-7')).toBeNull()
    expect(jiraBrowseUrl('https://acme.atlassian.net', 'not a key')).toBeNull()
  })
})

describe('JiraRestGateway.issue', () => {
  it('parses status, resolution, assignee email, story points and parent', async () => {
    const f = fakeFetch({
      // Points keyed by the OPAQUE custom field id, which is how REST returns them.
      '/rest/api/3/issue/AL-134': () => ({ body: issueBody({}, { customfield_10016: 3 }) }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const issue = await gw.issue('AL-134')
    expect(issue).toMatchObject({
      key: 'AL-134',
      state: 'in_progress',
      title: '4.5 Jira REST gateway',
      updatedAt: '2026-08-04T12:34:56.789Z',
    })
    expect(issue!.details).toMatchObject({
      project: 'AL',
      issue_key: 'AL-134',
      issuetype: 'Subtask',
      priority: 'Medium',
      labels: ['jira-artifacts'],
      components: ['worker'],
      assignee_account_id: '712020:abc',
      assignee_display_name: 'Shivtej',
      assignee_email: 'shivtej@acme.io',
      reporter_display_name: 'Reporter',
      parent_key: 'AL-110',
      parent_issuetype: 'Story',
      parent_summary: 'Phase 4: Jira connector',
      story_points: 3,
    })
    expect(issue!.details.reporter_email).toBeUndefined()
    // Authenticated with Basic email:token, not a bearer.
    expect(f.inits[0]!.headers).toMatchObject({
      authorization: `Basic ${Buffer.from('bot@acme.io:tok').toString('base64')}`,
    })
  })

  it('asks for the story-point field, or the value can never arrive', async () => {
    const f = fakeFetch({ '/rest/api/3/issue/AL-134': () => ({ body: issueBody() }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await gw.issue('AL-134')
    expect(f.calls[0]).toContain('customfield_10016')
    const f2 = fakeFetch({ '/rest/api/3/search/jql': () => ({ body: { issues: [issueBody()], isLast: true } }) })
    const gw2 = new JiraRestGateway(CFG, { fetchImpl: f2.impl })
    await gw2.search('project = AL')
    expect(decodeURIComponent(f2.calls[0]!)).toContain('customfield_10016')
  })

  it('reads points on an EPIC as well as a ticket', async () => {
    const f = fakeFetch({
      '/rest/api/3/issue/AL-106': () => ({
        body: issueBody({ key: 'AL-106' }, { issuetype: { name: 'Epic' }, customfield_10016: 13 }),
      }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const issue = await gw.issue('AL-106')
    expect(issue).toMatchObject({ key: 'AL-106' })
    expect(issue!.details.issuetype).toBe('Epic')
    expect(issue!.details.story_points).toBe(13)
  })

  it('leaves story_points ABSENT when the project has no points field', async () => {
    const f = fakeFetch({ '/rest/api/3/issue/AL-134': () => ({ body: issueBody() }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const issue = await gw.issue('AL-134')
    expect(issue!.details.story_points).toBeUndefined()
    expect('story_points' in issue!.details).toBe(false)
  })

  it('keeps a genuine ZERO estimate, which is not the same as unestimated', async () => {
    const f = fakeFetch({ '/rest/api/3/issue/AL-134': () => ({ body: issueBody({}, { customfield_10016: 0 }) }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    expect((await gw.issue('AL-134'))!.details.story_points).toBe(0)
  })

  it('maps a done-category issue with a negative resolution to wont_do and carries resolvedAt', async () => {
    const f = fakeFetch({
      '/rest/api/3/issue/AL-1': () => ({
        body: issueBody(
          { key: 'AL-1' },
          {
            status: { name: 'Wont do', statusCategory: { key: 'done' } },
            resolution: { name: "Won't Do" },
            resolutiondate: '2026-08-01T09:00:00.000+0530',
          },
        ),
      }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const issue = await gw.issue('AL-1')
    expect(issue).toMatchObject({ key: 'AL-1', state: 'wont_do', resolvedAt: '2026-08-01T03:30:00.000Z' })
  })

  it('reports an epic as an ordinary issue, with the type in details', async () => {
    const f = fakeFetch({
      '/rest/api/3/issue/AL-106': () => ({ body: issueBody({ key: 'AL-106' }, { issuetype: { name: 'Epic' } }) }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const issue = await gw.issue('AL-106')
    expect(issue).toMatchObject({ key: 'AL-106' })
    expect(issue!.details).toMatchObject({ issuetype: 'Epic' })
  })

  it('returns null on 404 — absence is an answer, not a failure', async () => {
    const f = fakeFetch({
      '/rest/api/3/issue/AL-999': () => ({ status: 404, body: { errorMessages: ['Issue does not exist'] } }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    expect(await gw.issue('AL-999')).toBeNull()
  })

  it('throws with the status on 401/403/500 so callers keep the ticket', async () => {
    for (const status of [401, 403, 500]) {
      const f = fakeFetch({ '/rest/api/3/issue/AL-2': () => ({ status, body: { errorMessages: ['nope'] } }) })
      const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl, ...noSleep })
      await expect(gw.issue('AL-2')).rejects.toMatchObject({ name: 'JiraApiError', status })
    }
  })

  it('retries once through a 429 Retry-After pause, then gives up', async () => {
    const waits: number[] = []
    const f = fakeFetch({
      '/rest/api/3/issue/AL-3': (n) =>
        n === 1 ? { status: 429, headers: { 'retry-after': '2' } } : { body: issueBody({ key: 'AL-3' }) },
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl, sleep: async (ms) => void waits.push(ms) })
    expect(await gw.issue('AL-3')).toMatchObject({ key: 'AL-3' })
    expect(waits).toEqual([2000])
    expect(f.hits['/rest/api/3/issue/AL-3']).toBe(2)

    // Still limited after the one retry → surface it rather than hammering.
    const always = fakeFetch({ '/rest/api/3/issue/AL-4': () => ({ status: 429, headers: { 'retry-after': '1' } }) })
    const gw2 = new JiraRestGateway(CFG, { fetchImpl: always.impl, ...noSleep })
    await expect(gw2.issue('AL-4')).rejects.toMatchObject({ status: 429 })
    expect(always.hits['/rest/api/3/issue/AL-4']).toBe(2)
  })

  it('caps and defaults a missing or garbage Retry-After', async () => {
    for (const [header, expected] of [
      [undefined, 1000],
      ['not-a-number', 1000],
      ['9999', 60_000],
    ] as const) {
      const waits: number[] = []
      const f = fakeFetch({
        '/rest/api/3/issue/AL-5': (n) =>
          n === 1
            ? { status: 429, ...(header ? { headers: { 'retry-after': header } } : {}) }
            : { body: issueBody({ key: 'AL-5' }) },
      })
      const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl, sleep: async (ms) => void waits.push(ms) })
      await gw.issue('AL-5')
      expect(waits).toEqual([expected])
    }
  })

  it('throws rather than reporting absence when a 200 body has no issue key', async () => {
    const f = fakeFetch({ '/rest/api/3/issue/AL-6': () => ({ body: { unexpected: true } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await expect(gw.issue('AL-6')).rejects.toThrow(/no usable issue key/)
  })

  it('url-encodes the key and asks for an explicit field set', async () => {
    const f = fakeFetch({ '/rest/api/3/issue/AL%2F1': () => ({ status: 404 }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await gw.issue('AL/1')
    expect(f.calls[0]).toContain('/rest/api/3/issue/AL%2F1?fields=')
    expect(f.calls[0]).toContain('resolutiondate')
    expect(f.calls[0]).toContain('parent')
  })
})

describe('JiraRestGateway.search', () => {
  const page = (start: number, n: number) => Array.from({ length: n }, (_, i) => issueBody({ key: `AL-${start + i}` }))

  // `/search/jql`, not the removed `/rest/api/3/search` (Atlassian CHANGE-2046):
  // anything still calling the old one falls through fakeFetch's 404.
  const JQL = '/rest/api/3/search/jql'

  it('walks every page by feeding nextPageToken back, and stops on isLast', async () => {
    const pages = [
      { issues: page(1, 2), nextPageToken: 'tok-2', isLast: false },
      { issues: page(3, 2), nextPageToken: 'tok-3', isLast: false },
      { issues: page(5, 2), isLast: true },
    ]
    const f = fakeFetch({ [JQL]: (n) => ({ body: pages[n - 1] ?? { issues: [], isLast: true } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const found = await gw.search('assignee = "a@b.c"', { pageSize: 2 })
    expect(found.map((i) => i.key)).toEqual(['AL-1', 'AL-2', 'AL-3', 'AL-4', 'AL-5', 'AL-6'])
    expect(f.hits[JQL]).toBe(3)
    expect(new URL(f.calls[0]!).searchParams.get('jql')).toBe('assignee = "a@b.c"')
    expect(new URL(f.calls[0]!).searchParams.has('nextPageToken')).toBe(false)
    expect(new URL(f.calls[1]!).searchParams.get('nextPageToken')).toBe('tok-2')
    expect(new URL(f.calls[2]!).searchParams.get('nextPageToken')).toBe('tok-3')
  })

  it('stops at maxPages so a pathological JQL cannot sweep a site', async () => {
    const f = fakeFetch({
      [JQL]: (n) => ({ body: { issues: page(n * 10, 2), nextPageToken: `t${n}`, isLast: false } }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const found = await gw.search('project = AL', { pageSize: 2, maxPages: 3 })
    expect(found).toHaveLength(6)
    expect(f.hits[JQL]).toBe(3)
  })

  it('stops when a page comes back without a token, even if isLast is missing', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: page(1, 50) } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    expect(await gw.search('project = AL', { pageSize: 50 })).toHaveLength(50)
    expect(f.hits[JQL]).toBe(1)
  })

  it('trusts a short page even when a token says there is more', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: page(1, 1), nextPageToken: 'never-ending' } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    expect(await gw.search('project = AL', { pageSize: 50 })).toHaveLength(1)
    expect(f.hits[JQL]).toBe(1)
  })

  it('clamps pageSize to Jira`s 100 so the short-page stop stays correct', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: page(1, 1) } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await gw.search('project = AL', { pageSize: 500 })
    expect(f.calls[0]).toContain('maxResults=100')
  })

  it('drops an unusable row without losing the rest of the page', async () => {
    const f = fakeFetch({
      [JQL]: (n) =>
        n === 1
          ? { body: { issues: [issueBody({ key: 'AL-1' }), { fields: {} }, issueBody({ key: 'AL-2' })] } }
          : { body: { issues: [] } },
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    expect((await gw.search('project = AL', { pageSize: 3 })).map((i) => i.key)).toEqual(['AL-1', 'AL-2'])
  })

  it('returns empty on an empty first page or a 404 endpoint', async () => {
    const empty = fakeFetch({ [JQL]: () => ({ body: { issues: [] } }) })
    expect(await new JiraRestGateway(CFG, { fetchImpl: empty.impl }).search('project = NOPE')).toEqual([])

    const missing = fakeFetch({ [JQL]: () => ({ status: 404 }) })
    expect(await new JiraRestGateway(CFG, { fetchImpl: missing.impl }).search('project = NOPE')).toEqual([])
  })
})

describe('JiraRestGateway.issuesByKeys', () => {
  const JQL = '/rest/api/3/search/jql'
  const jqlOf = (call: string) => new URL(call).searchParams.get('jql')

  it('asks for every key in ONE request and maps them by key', async () => {
    const f = fakeFetch({
      [JQL]: () => ({ body: { issues: [issueBody({ key: 'AL-1' }), issueBody({ key: 'AL-2' })], isLast: true } }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const found = await gw.issuesByKeys(['AL-1', 'AL-2'])
    expect([...found.keys()]).toEqual(['AL-1', 'AL-2'])
    expect(found.get('AL-1')?.key).toBe('AL-1')
    expect(f.hits[JQL]).toBe(1)
    expect(jqlOf(f.calls[0]!)).toBe('key in (AL-1,AL-2)')
  })

  it('upper-cases and de-duplicates, so a repeated key costs nothing extra', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: [issueBody({ key: 'AL-1' })], isLast: true } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const found = await gw.issuesByKeys(['al-1', ' AL-1 ', 'AL-1'])
    expect(jqlOf(f.calls[0]!)).toBe('key in (AL-1)')
    expect(found.get('AL-1')?.key).toBe('AL-1')
  })

  it('drops a malformed key rather than letting it 400 the whole batch', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: [issueBody({ key: 'AL-1' })], isLast: true } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await gw.issuesByKeys(['AL-1', 'not a key', 'AL-', ''])
    expect(jqlOf(f.calls[0]!)).toBe('key in (AL-1)')
  })

  it('leaves a key the site did not return ABSENT — it never invents a null', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: [issueBody({ key: 'AL-1' })], isLast: true } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    const found = await gw.issuesByKeys(['AL-1', 'AL-99999'])
    expect(found.has('AL-99999')).toBe(false)
    expect(found.size).toBe(1)
  })

  it('chunks past 100 keys, since one page cannot answer more', async () => {
    const keys = Array.from({ length: 150 }, (_, i) => `AL-${i + 1}`)
    const f = fakeFetch({ [JQL]: (n) => ({ body: { issues: [issueBody({ key: `AL-${n}` })], isLast: true } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await gw.issuesByKeys(keys)
    expect(f.hits[JQL]).toBe(2)
    expect(jqlOf(f.calls[0]!)?.split(',')).toHaveLength(100)
    expect(jqlOf(f.calls[1]!)?.split(',')).toHaveLength(50)
  })

  it('narrows each batch by an extra JQL clause, for the poll’s re-read of recent changes', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: [], isLast: true } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await gw.issuesByKeys(['AL-1', 'AL-2'], 'updated >= "-25m"')
    expect(jqlOf(f.calls[0]!)).toBe('key in (AL-1,AL-2) AND updated >= "-25m"')
  })

  it('makes no request at all when nothing is askable', async () => {
    const f = fakeFetch({ [JQL]: () => ({ body: { issues: [] } }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    expect(await gw.issuesByKeys([])).toEqual(new Map())
    expect(await gw.issuesByKeys(['nope', '  '])).toEqual(new Map())
    expect(f.hits[JQL]).toBeUndefined()
  })
})

describe('JiraRestGateway.myself', () => {
  it('answers who the email and token sign in as', async () => {
    const f = fakeFetch({
      '/rest/api/3/myself': () => ({ body: { accountId: '712020:bot', displayName: 'Tuneloop bot', active: true } }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    expect(await gw.myself()).toEqual({ accountId: '712020:bot', displayName: 'Tuneloop bot' })
    expect(f.inits[0]!.headers).toMatchObject({
      authorization: `Basic ${Buffer.from('bot@acme.io:tok').toString('base64')}`,
    })
  })

  it('throws with the status when Jira refuses the token', async () => {
    const f = fakeFetch({ '/rest/api/3/myself': () => ({ status: 401, text: 'Unauthorized' }) })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl })
    await expect(gw.myself()).rejects.toMatchObject({ name: 'JiraApiError', status: 401 })
  })
})

describe('adfToText', () => {
  it('keeps the URL of a smart link and of a linked phrase, which hold no text of their own', () => {
    const url = 'https://github.com/acme/widgets/pull/12'
    // As Jira Cloud stores a pasted PR link (a smart link) and a phrase linked to one.
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Fixed in ' },
            { type: 'inlineCard', attrs: { url } },
          ],
        },
        { type: 'blockCard', attrs: { url: `${url}#files` } },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'text', text: 'the fix', marks: [{ type: 'link', attrs: { href: url } }] },
          ],
        },
      ],
    }
    const text = adfToText(doc)
    // A paragraph's runs join on a line break; the fix words stay within reach of the URL.
    expect(text).toMatch(/Fixed in\s+https:\/\/github\.com\/acme\/widgets\/pull\/12/)
    expect(text).toContain(`${url}#files`)
    expect(text).toContain(`the fix ${url}`)
  })
})

describe('issueTypes', () => {
  it('returns unique non-empty issue type names from /rest/api/3/issuetype', async () => {
    const f = fakeFetch({
      '/rest/api/3/issuetype': () => ({
        body: [
          { id: '1', name: 'Bug' },
          { id: '2', name: 'Defect' },
          { id: '3', name: 'Bug' },
          { id: '4', name: '  ' },
          { id: '5', name: 'Story' },
        ],
      }),
    })
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl, sleep: async () => {} })
    expect(await gw.issueTypes()).toEqual(['Bug', 'Defect', 'Story'])
  })

  it('returns an empty list on 404', async () => {
    const f = fakeFetch({})
    const gw = new JiraRestGateway(CFG, { fetchImpl: f.impl, sleep: async () => {} })
    expect(await gw.issueTypes()).toEqual([])
  })
})
