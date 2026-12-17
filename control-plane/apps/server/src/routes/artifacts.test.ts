/**
 * The Artifacts tab, end to end through the routes: who sees which PRs and
 * tickets, at whose cost, and the drill-in and drawer chips behind them.
 *
 * The shape is enterprise's cross-user-cost.test.ts (apps/server/src/routes):
 * X built PR #1 for $30 and Y reviewed it for $20. Enterprise shows every
 * viewer the combined $50. Here an owner or an admin does, and each member
 * their own sessions' share (docs/internal/artifacts.md §2): X $30, Y $20. And nobody
 * in another organization sees any of it, though its rows use the same ids.
 *
 * The numbers themselves are pinned in the store's artifacts.test.ts; these
 * pin which scope a route computes them under.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let x: Session
let y: Session
let rival: Session

const JUN = '2026-06-01T00:00:00.000Z'

/** The smallest document the drawer opens. */
function document(sessionId: string) {
  return {
    id: `claude-code:${sessionId}`,
    sessionId,
    source: 'claude-code',
    provider: 'anthropic',
    models: ['claude-opus-5'],
    tokens: { input: 1, output: 1, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
    events: [{ kind: 'user', isSidechain: false, text: 'ship it', blocks: [{ type: 'text', text: 'ship it' }] }],
    toolCalls: [],
    project: {},
    raw: { path: 'gateway', contentHash: 'h' },
  }
}

async function key(who: Session): Promise<string> {
  const id = `k_${who.userId}`
  await h.db.run(
    `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, created_at) VALUES ($1, $2, $3, $1, $1, $1, now())`,
    [id, who.orgId, who.userId],
  )
  return id
}

/** A rebuilt session with one usage row in one block. */
async function session(orgId: string, id: string, keyId: string, cost: number) {
  await h.db.run(
    `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, provider,
                           started_at, ended_at, n_tool_calls, models, cost_usd, content_hash, first_prompt)
     VALUES ($1, $2, 'claude-code', $3, $4, $4, 'anthropic', $4, $4, 0, '{claude-opus-5}', $5, 'h', 'ship it')`,
    [orgId, id, keyId, JUN, cost],
  )
  await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [
    orgId,
    id,
    gzipSync(JSON.stringify(document(id))),
  ])
  await h.db.run(
    `INSERT INTO usage_facts (org_id, session_id, idx, request_id, ts, cost_usd) VALUES ($1, $2, 0, $3, $4, $5)`,
    [orgId, id, `${id}_r0`, JUN, cost],
  )
  await h.db.run(`INSERT INTO block_usage (org_id, session_id, usage_idx, block_idx) VALUES ($1, $2, 0, 0)`, [
    orgId,
    id,
  ])
}

async function pr(orgId: string, number: number, title: string) {
  const id = `pr:o/r:${number}`
  await h.db.run(
    `INSERT INTO artifacts (org_id, id, kind, repo, ident, external_id, title, status, created_at, completed_at)
     VALUES ($1, $2, 'pr', 'o/r', $3, $4, $5, 'merged', $6, $6)`,
    [orgId, id, String(number), `https://github.com/o/r/pull/${number}`, title, JUN],
  )
  await h.db.run(
    `INSERT INTO github_repos (org_id, repo_owner, repo_name) VALUES ($1, 'o', 'r') ON CONFLICT DO NOTHING`,
    [orgId],
  )
  // A repo the App reaches comes with the App, installed.
  await h.db.run(
    `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, client_secret,
                             installation_id, installed_at, created_by)
     VALUES ($1, 1, 'a', 'c', 'o', 'Organization', '{}', '{}', 9, now(), 'u') ON CONFLICT DO NOTHING`,
    [orgId],
  )
  return id
}

async function ticket(orgId: string, key: string, parent?: string) {
  await h.db.run(
    `INSERT INTO artifacts (org_id, id, kind, ident, title, status, created_at, completed_at, parent_artifact_id)
     VALUES ($1, $2, 'ticket', $3, $4, 'done', $5, $5, $6)`,
    [orgId, `jira:${key}`, key, `${key} title`, JUN, parent ? `jira:${parent}` : null],
  )
}

/** The session worked the PR: a link, and its block charged. */
async function worked(orgId: string, sessionId: string, prId: string, role: 'created' | 'reviewed') {
  await h.db.run(
    `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
     VALUES ($1, $2, $3, $4, 'explicit', 'outcomes-git')`,
    [orgId, sessionId, prId, role],
  )
  await h.db.run(
    `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer)
     VALUES ($1, $2, 0, $3, $4, 'explicit', 'outcomes-git')`,
    [orgId, sessionId, prId, role === 'created' ? 'contributed' : 'reviewed'],
  )
}

async function get(who: Session, url: string) {
  const res = await as(h.app, who, { method: 'GET', url })
  return { status: res.statusCode, body: res.json() }
}

type Row = { id: string; costUsd: number; shareUsd: number | null; sessions: number; costMeasured: boolean }

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@artifacts.test', orgName: 'Artifacts Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@artifacts.test', role: 'admin' })
  x = await inviteAndAccept(h.app, owner, { email: 'x@artifacts.test', role: 'member' })
  y = await inviteAndAccept(h.app, owner, { email: 'y@artifacts.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-artifacts.test', orgName: 'Rival Artifacts Co' })

  const org = owner.orgId
  await session(org, 's:x', await key(x), 30)
  await session(org, 's:y', await key(y), 20)
  await session(org, 's:owner', await key(owner), 7)
  const pr1 = await pr(org, 1, 'Port the writer')
  const pr2 = await pr(org, 2, "The owner's own")
  await worked(org, 's:x', pr1, 'created')
  await worked(org, 's:y', pr1, 'reviewed')
  await worked(org, 's:owner', pr2, 'created')
  // PR #1 names story AL-1, under epic AL-0.
  await ticket(org, 'AL-0')
  await ticket(org, 'AL-1', 'AL-0')
  await h.db.run(`INSERT INTO pr_ticket (org_id, pr_id, ticket_id, source) VALUES ($1, $2, 'jira:AL-1', 'title')`, [
    org,
    pr1,
  ])

  // The rival organization: the same ids, its own money.
  await session(rival.orgId, 's:x', await key(rival), 1000)
  const rivalPr = await pr(rival.orgId, 1, 'The rival PR')
  await worked(rival.orgId, 's:x', rivalPr, 'created')
  await ticket(rival.orgId, 'AL-1')
  await h.db.run(`INSERT INTO pr_ticket (org_id, pr_id, ticket_id, source) VALUES ($1, $2, 'jira:AL-1', 'title')`, [
    rival.orgId,
    rivalPr,
  ])
}, 120_000)

afterAll(async () => {
  await h?.close()
})

const costs = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.id, r.costUsd]))
/** Under a scope: each row's whole cost and the scope's share of it (docs/internal/metrics.md §3). */
const shares = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.id, [r.costUsd, r.shareUsd]]))

describe('the PRs view', () => {
  it('an owner or an admin sees every PR at its combined cost, and the headline over them', async () => {
    for (const who of [owner, admin]) {
      const list = await get(who, '/api/artifacts?kind=pr')
      expect(list.status).toBe(200)
      expect(costs(list.body.artifacts)).toEqual({ 'pr:o/r:1': 50, 'pr:o/r:2': 7 })
      expect(list.body.artifacts.find((r: Row) => r.id === 'pr:o/r:1').sessions).toBe(2)
      const summary = await get(who, '/api/artifacts/summary?kind=pr')
      expect(summary.body).toEqual({ count: 2, costPerUnit: 28.5, estimated: false })
    }
  })

  it("a member sees the PRs their sessions worked, at the whole cost, with their own sessions' share", async () => {
    expect(shares((await get(x, '/api/artifacts?kind=pr')).body.artifacts)).toEqual({ 'pr:o/r:1': [50, 30] })
    expect((await get(x, '/api/artifacts/summary?kind=pr')).body).toEqual({
      count: 1,
      costPerUnit: 30,
      estimated: false,
    })
    expect(shares((await get(y, '/api/artifacts?kind=pr')).body.artifacts)).toEqual({ 'pr:o/r:1': [50, 20] })
    expect((await get(y, '/api/artifacts/summary?kind=pr')).body.costPerUnit).toBe(20)
  })

  it('another organization sees only its own, though the ids are the same', async () => {
    expect(costs((await get(rival, '/api/artifacts?kind=pr')).body.artifacts)).toEqual({ 'pr:o/r:1': 1000 })
    expect((await get(rival, '/api/artifacts/summary?kind=pr')).body.count).toBe(1)
  })

  it('windows the list and the headline by when each PR merged', async () => {
    const before = 'from=2026-05-01T00:00:00.000Z&to=2026-05-31T00:00:00.000Z'
    expect((await get(owner, `/api/artifacts?kind=pr&${before}`)).body.artifacts).toEqual([])
    expect((await get(owner, `/api/artifacts/summary?kind=pr&${before}`)).body).toEqual({
      count: 0,
      costPerUnit: null,
      estimated: false,
    })
    const june = 'from=2026-06-01T00:00:00.000Z&to=2026-06-02T00:00:00.000Z'
    expect((await get(owner, `/api/artifacts/summary?kind=pr&${june}`)).body.count).toBe(2)
  })

  it('refuses a kind it has no view of, and a window that ends before it starts', async () => {
    expect((await get(owner, '/api/artifacts?kind=feature')).status).toBe(400)
    expect((await get(owner, '/api/artifacts/summary')).status).toBe(400)
    expect(
      (await get(owner, '/api/artifacts?kind=pr&from=2026-06-02T00:00:00.000Z&to=2026-06-01T00:00:00.000Z')).status,
    ).toBe(400)
  })
})

// The PRs view is empty without the App: its PR records come from GitHub, and a PR in a repo it doesn't reach is
// hidden. The list says whether the App is there, so the page can say why it's empty.
describe('without the GitHub App', () => {
  it('says the App is installed, and says so per organization', async () => {
    expect((await get(owner, '/api/artifacts?kind=pr')).body.githubConnected).toBe(true)
    const none = await signup(h.app, { email: 'owner@no-github.test', orgName: 'No GitHub Co' })
    expect((await get(none, '/api/artifacts?kind=pr')).body).toEqual({
      artifacts: [],
      totals: { costUsd: 0, shareUsd: null },
      githubConnected: false,
      jiraConnected: false,
      llmSessionsEnabled: false,
      scope: { team: null, userId: null },
    })
    await h.db.run(
      `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, client_secret,
                               created_by)
       VALUES ($1, 2, 'b', 'c', 'acme', 'Organization', '{}', '{}', 'u')`,
      [none.orgId],
    )
    expect((await get(none, '/api/artifacts?kind=pr')).body.githubConnected).toBe(false)
  })
})

describe('the Tickets view', () => {
  it("lists a PR's ticket with the PR's cost, its epic above it, its share sliced as the PRs' are", async () => {
    const tickets = (who: Session) => get(who, '/api/artifacts?kind=ticket').then((r) => costs(r.body.artifacts))
    expect(await tickets(owner)).toEqual({ 'jira:AL-0': 50, 'jira:AL-1': 50 })
    expect(await get(x, '/api/artifacts?kind=ticket').then((r) => shares(r.body.artifacts))).toEqual({
      'jira:AL-0': [50, 30],
      'jira:AL-1': [50, 30],
    })
    expect(await tickets(rival)).toEqual({ 'jira:AL-1': 1000 })
    // Every closed item is a unit for an owner, the epic too, as enterprise
    // counts them; a member's units are the ones their own blocks were
    // charged to, and nothing was charged to the epic itself.
    expect((await get(owner, '/api/artifacts/summary?kind=ticket')).body).toEqual({
      count: 2,
      costPerUnit: 25,
      estimated: false,
    })
    expect((await get(x, '/api/artifacts/summary?kind=ticket')).body).toEqual({
      count: 1,
      costPerUnit: 30,
      estimated: false,
    })
  })
})

describe('Sessions →', () => {
  const drill = (who: Session, query: string) =>
    get(who, `/api/sessions?${query}`).then((r) => r.body.sessions.map((s: { id: string }) => s.id).sort())

  it("lists the sessions with blocks charged to the PR, within the viewer's own visibility", async () => {
    expect(await drill(owner, 'artifact_id=pr:o/r:1')).toEqual(['s:x', 's:y'])
    expect(await drill(x, 'artifact_id=pr:o/r:1')).toEqual(['s:x'])
    expect(await drill(rival, 'artifact_id=pr:o/r:1')).toEqual(['s:x'])
    const row = (await get(owner, '/api/sessions?artifact_id=pr:o/r:1')).body.sessions.find(
      (s: { id: string }) => s.id === 's:y',
    )
    expect(row.costUsd).toBe(20)
  })

  it("over a ticket's subtree when asked", async () => {
    expect(await drill(owner, 'artifact_id=jira:AL-0')).toEqual([])
    expect(await drill(owner, 'artifact_id=jira:AL-0&artifact_subtree=1')).toEqual(['s:x', 's:y'])
    expect(await drill(y, 'artifact_id=jira:AL-0&artifact_subtree=1')).toEqual(['s:y'])
  })

  it('reports per-session artifactCostUsd and includes link-only sessions with artifact_linked=1', async () => {
    // s:owner links to pr:o/r:1 as reviewer without any charged block on it.
    await h.db.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
       VALUES ($1, 's:owner', 'pr:o/r:1', 'reviewed', 'explicit', 'outcomes-git')`,
      [owner.orgId],
    )
    try {
      const res = await get(owner, '/api/sessions?artifact_id=pr:o/r:1&artifact_linked=1')
      const byId = Object.fromEntries(
        res.body.sessions.map((s: { id: string; costUsd: number; artifactCostUsd: number | null }) => [
          s.id,
          [s.costUsd, s.artifactCostUsd],
        ]),
      )
      expect(byId).toEqual({
        's:x': [30, 30],
        's:y': [20, 20],
        's:owner': [7, null],
      })
      // Member x cannot open s:y or s:owner, so hidden counts both when artifact_linked=1.
      const xRes = await get(x, '/api/sessions?artifact_id=pr:o/r:1&artifact_linked=1')
      expect(xRes.body.hidden).toEqual({ sessions: 2, costUsd: 20 })
    } finally {
      await h.db.run(
        `DELETE FROM session_artifacts WHERE org_id = $1 AND session_id = 's:owner' AND artifact_id = 'pr:o/r:1'`,
        [owner.orgId],
      )
    }
  })
})

describe("the drawer's chips", () => {
  it("returns the session's PRs and tickets with its detail", async () => {
    const res = await get(x, '/api/sessions/s:x')
    expect(res.status).toBe(200)
    expect(res.body.artifacts.map((a: { id: string; role: string }) => [a.id, a.role])).toEqual([
      ['jira:AL-1', 'contributed'],
      ['pr:o/r:1', 'created'],
    ])
    expect((await get(rival, '/api/sessions/s:x')).body.artifacts.map((a: { id: string }) => a.id)).toEqual([
      'jira:AL-1',
      'pr:o/r:1',
    ])
    expect((await get(rival, '/api/sessions/s:x')).body.artifacts[1].ident).toBe('1')
    expect((await get(owner, '/api/sessions/s:owner')).body.artifacts.map((a: { id: string }) => a.id)).toEqual([
      'pr:o/r:2',
    ])
  })
})
