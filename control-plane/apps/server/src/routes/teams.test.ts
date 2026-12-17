/**
 * Teams (docs/internal/metrics.md §2–3), through the routes: who may manage them, who
 * is on which, what a team lead opens, and whose numbers Artifacts shows.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let lead: Session
let x: Session
let y: Session
let loner: Session
let rival: Session

const T0 = new Date('2026-10-20T00:00:00.000Z')

async function key(id: string, who: Session) {
  await h.db.run(
    `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, created_at) VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [id, who.orgId, who.userId, `${id} key`, `tl_${id}`, `hash-${id}`],
  )
}

/** A rebuilt session on `keyId`, with one block costing `cost` charged to `pr`. */
async function session(orgId: string, id: string, keyId: string, cost: number, pr?: string) {
  await h.db.run(
    `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                           started_at, ended_at, cost_usd, cost_source, content_hash, first_prompt)
     VALUES ($1, $2, 'claude-code', $3, $4, $4, $4, $4, $5, 'gateway', 'h', $2)`,
    [orgId, id, keyId, T0, cost],
  )
  await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [
    orgId,
    id,
    gzipSync(JSON.stringify({ sessionId: id, events: [], toolCalls: [], project: {}, raw: {} })),
  ])
  if (!pr) return
  await h.db.run(
    `INSERT INTO usage_facts (org_id, session_id, idx, request_id, ts, cost_usd) VALUES ($1, $2, 0, $3, $4, $5)`,
    [orgId, id, `${id}_r0`, T0, cost],
  )
  await h.db.run(
    `INSERT INTO blocks (org_id, session_id, idx, start_seq, end_seq, boundary_kind) VALUES ($1, $2, 0, 0, 0, 'x')`,
    [orgId, id],
  )
  await h.db.run(`INSERT INTO block_usage (org_id, session_id, usage_idx, block_idx) VALUES ($1, $2, 0, 0)`, [
    orgId,
    id,
  ])
  await h.db.run(
    `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
     VALUES ($1, $2, $3, 'created', 'explicit', 'outcomes-git')`,
    [orgId, id, pr],
  )
  await h.db.run(
    `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer)
     VALUES ($1, $2, 0, $3, 'contributed', 'explicit', 'outcomes-git')`,
    [orgId, id, pr],
  )
}

async function pr(orgId: string, number: number): Promise<string> {
  const id = `pr:o/r:${number}`
  await h.db.run(
    `INSERT INTO artifacts (org_id, id, kind, repo, ident, source, status, created_at, completed_at, producer)
     VALUES ($1, $2, 'pr', 'o/r', $3, 'github', 'merged', $4, $4, 'outcomes-git')`,
    [orgId, id, String(number), T0],
  )
  return id
}

async function post(who: Session, url: string, payload: Record<string, unknown>) {
  return as(h.app, who, { method: 'POST', url, payload })
}

async function get(who: Session, url: string) {
  return as(h.app, who, { method: 'GET', url })
}

let teamA: string
let teamB: string
let pr1: string

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@teams.test', orgName: 'Teams Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@teams.test', role: 'admin' })
  lead = await inviteAndAccept(h.app, owner, { email: 'lead@teams.test', role: 'team-lead' })
  x = await inviteAndAccept(h.app, owner, { email: 'x@teams.test', role: 'member' })
  y = await inviteAndAccept(h.app, owner, { email: 'y@teams.test', role: 'member' })
  loner = await inviteAndAccept(h.app, owner, { email: 'loner@teams.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-teams.test', orgName: 'Rival Teams Co' })
  for (const [k, who] of [
    ['k_lead', lead],
    ['k_x', x],
    ['k_y', y],
    ['k_loner', loner],
  ] as const) {
    await key(k, who)
  }
  await h.db.run(`INSERT INTO github_repos (org_id, repo_owner, repo_name) VALUES ($1, 'o', 'r')`, [owner.orgId])
  pr1 = await pr(owner.orgId, 1)
  await session(owner.orgId, 's_lead', 'k_lead', 1, pr1)
  await session(owner.orgId, 's_x', 'k_x', 30, pr1)
  await session(owner.orgId, 's_y', 'k_y', 20, pr1)
  await session(owner.orgId, 's_loner', 'k_loner', 5)
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('managing teams', () => {
  it('an owner or admin creates, renames and deletes them; a name is unique, whatever its case', async () => {
    const made = await post(admin, '/api/teams', { name: 'Platform' })
    expect(made.statusCode).toBe(201)
    teamA = (made.json() as { id: string }).id
    expect((await post(owner, '/api/teams', { name: 'platform' })).statusCode).toBe(409)
    teamB = ((await post(owner, '/api/teams', { name: 'Apps' })).json() as { id: string }).id
    const tmp = ((await post(owner, '/api/teams', { name: 'Temp' })).json() as { id: string }).id
    expect((await post(owner, '/api/teams/rename', { teamId: tmp, name: 'Apps' })).statusCode).toBe(409)
    expect((await post(owner, '/api/teams/rename', { teamId: tmp, name: 'Scratch' })).statusCode).toBe(200)
    expect((await post(owner, '/api/teams/delete', { teamId: tmp })).statusCode).toBe(200)
    expect((await post(owner, '/api/teams/delete', { teamId: tmp })).statusCode).toBe(404)
    expect((await post(owner, '/api/teams', { name: '   ' })).statusCode).toBe(400)
  })

  it('a team lead or member may list them, and may not change them', async () => {
    const listed = await get(x, '/api/teams')
    expect(listed.statusCode).toBe(200)
    expect((listed.json() as { teams: Array<{ name: string }> }).teams.map((t) => t.name)).toEqual(['Apps', 'Platform'])
    expect((await post(lead, '/api/teams', { name: 'Mine' })).statusCode).toBe(403)
    expect((await post(x, '/api/teams/rename', { teamId: teamA, name: 'Ours' })).statusCode).toBe(403)
    expect((await post(lead, '/api/members/team', { userId: x.userId, teamId: teamA })).statusCode).toBe(403)
  })

  it('another organization sees none of them and cannot touch them', async () => {
    expect((await get(rival, '/api/teams')).json()).toEqual({ teams: [] })
    expect((await post(rival, '/api/teams/rename', { teamId: teamA, name: 'Taken' })).statusCode).toBe(404)
    expect((await post(rival, '/api/teams/delete', { teamId: teamA })).statusCode).toBe(404)
    expect((await post(rival, '/api/members/team', { userId: x.userId, teamId: null })).statusCode).toBe(404)
  })
})

describe('who is on which team', () => {
  it('an admin puts people on teams, and the member list and /me say so', async () => {
    expect((await post(admin, '/api/members/team', { userId: lead.userId, teamId: teamA })).statusCode).toBe(200)
    expect((await post(admin, '/api/members/team', { userId: x.userId, teamId: teamA })).statusCode).toBe(200)
    expect((await post(owner, '/api/members/team', { userId: y.userId, teamId: teamB })).statusCode).toBe(200)
    const members = (await get(x, '/api/members')).json() as {
      members: Array<{ email: string; team: { id: string; name: string } | null }>
    }
    const teamOf = (email: string) => members.members.find((m) => m.email === email)?.team?.name ?? null
    expect([teamOf('x@teams.test'), teamOf('y@teams.test'), teamOf('loner@teams.test')]).toEqual([
      'Platform',
      'Apps',
      null,
    ])
    const me = (await get(lead, '/api/auth/me')).json() as { user: { role: string; team: { name: string } | null } }
    expect(me.user).toMatchObject({ role: 'team-lead', team: { name: 'Platform' } })
  })

  it('refuses a team of another organization, and an unknown person', async () => {
    const theirs = ((await post(rival, '/api/teams', { name: 'Theirs' })).json() as { id: string }).id
    expect((await post(owner, '/api/members/team', { userId: x.userId, teamId: theirs })).statusCode).toBe(404)
    expect((await post(owner, '/api/members/team', { userId: 'usr_nobody', teamId: teamA })).statusCode).toBe(404)
  })
})

describe("a team lead's sessions", () => {
  it("lists their team's sessions and their own, and no one else's", async () => {
    const res = await get(lead, '/api/sessions')
    expect(res.statusCode).toBe(200)
    expect((res.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id).sort()).toEqual([
      's_lead',
      's_x',
    ])
  })

  it("opens a teammate's session, and another team's is a 404", async () => {
    expect((await get(lead, '/api/sessions/s_x')).statusCode).toBe(200)
    expect((await get(lead, '/api/sessions/s_y')).statusCode).toBe(404)
    expect((await get(x, '/api/sessions/s_lead')).statusCode).toBe(404)
  })

  it('narrows to a teammate, and is refused anyone else', async () => {
    const mine = await get(lead, `/api/sessions?user=${x.userId}`)
    expect((mine.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)).toEqual(['s_x'])
    expect((await get(lead, `/api/sessions?user=${y.userId}`)).statusCode).toBe(403)
  })

  it('an admin narrows the list to a team, or to No team', async () => {
    const ids = async (q: string) =>
      ((await get(admin, `/api/sessions?${q}`)).json() as { sessions: Array<{ id: string }> }).sessions
        .map((s) => s.id)
        .sort()
    expect(await ids(`team=${teamA}`)).toEqual(['s_lead', 's_x'])
    expect(await ids('team=none')).toEqual(['s_loner'])
  })

  it("a drill-in tells a viewer what the sessions they can't open spent on the artifact", async () => {
    const q = `artifact_id=${encodeURIComponent(pr1)}`
    const asX = (await get(x, `/api/sessions?${q}`)).json() as { sessions: Array<{ id: string }>; hidden: unknown }
    expect(asX.sessions.map((s) => s.id)).toEqual(['s_x'])
    expect(asX.hidden).toEqual({ sessions: 2, costUsd: 21 })
    const asLead = (await get(lead, `/api/sessions?${q}`)).json() as { hidden: unknown }
    expect(asLead.hidden).toEqual({ sessions: 1, costUsd: 20 })
    expect(((await get(admin, `/api/sessions?${q}`)).json() as { hidden: unknown }).hidden).toBeNull()
    // No session of theirs touched it, so it isn't theirs to ask about: Artifacts doesn't list it for them either.
    expect(((await get(loner, `/api/sessions?${q}`)).json() as { hidden: unknown }).hidden).toBeNull()
  })
})

describe('Artifacts, by team', () => {
  type Row = { id: string; costUsd: number; shareUsd: number | null }
  const rows = async (who: Session, q = '') =>
    (await get(who, `/api/artifacts?kind=pr${q}`)).json() as { artifacts: Row[]; scope: unknown }

  it("an admin picks a team: what its sessions touched, at the whole cost, with the team's share", async () => {
    const a = await rows(admin, `&team=${teamA}`)
    expect(a.artifacts.map((r) => [r.id, r.costUsd, r.shareUsd])).toEqual([[pr1, 51, 31]])
    expect(a.scope).toEqual({ team: teamA, userId: null })
    expect((await rows(admin, '&team=none')).artifacts).toEqual([])
    expect((await rows(admin)).artifacts.map((r) => [r.costUsd, r.shareUsd])).toEqual([[51, null]])
  })

  it('a team lead gets their team whatever they ask for; a member, themselves', async () => {
    const l = await rows(lead, `&team=${teamB}`)
    expect(l.scope).toEqual({ team: teamA, userId: null })
    expect(l.artifacts.map((r) => [r.costUsd, r.shareUsd])).toEqual([[51, 31]])
    const m = await rows(y, `&team=${teamA}`)
    expect(m.scope).toEqual({ team: null, userId: y.userId })
    expect(m.artifacts.map((r) => [r.costUsd, r.shareUsd])).toEqual([[51, 20]])
  })
})
