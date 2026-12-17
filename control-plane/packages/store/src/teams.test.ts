/**
 * Teams and their dated memberships (docs/internal/metrics.md §2): a session belongs to
 * the team its owner was on when it started.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createTeam,
  currentTeamOf,
  deleteTeam,
  listTeams,
  renameTeam,
  sessionTeamId,
  NO_TEAM,
  setMemberTeam,
  teamMemberIds,
  TeamNameTaken,
} from './teams'
import { listSessions } from './sessions'
import { deleteMember } from './users'
import { createTestDb, type TestDb } from './test-db'

let t: TestDb
let orgs = 0

beforeAll(async () => {
  t = await createTestDb()
}, 120_000)

afterAll(async () => {
  await t?.close()
})

async function world() {
  const org = `org_team_${++orgs}`
  await t.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [org])
  return {
    org,
    async user(name: string): Promise<string> {
      const id = `${org}_u_${name}`
      await t.db.run(`INSERT INTO users (id, org_id, email, role, status) VALUES ($1, $2, $3, 'member', 'active')`, [
        id,
        org,
        `${name}@${org}.test`,
      ])
      await t.db.run(`INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash) VALUES ($1, $2, $3, $1, $1, $1)`, [
        `${id}_key`,
        org,
        id,
      ])
      return id
    },
    async session(id: string, user: string | null, startedAt: string | Date): Promise<void> {
      await t.db.run(
        `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                               started_at, ended_at, cost_usd, cost_source, content_hash)
         VALUES ($1, $2, 'claude-code', $3, $4, $4, $4, $4, 1, 'gateway', 'h')`,
        [org, id, user ? `${user}_key` : null, startedAt],
      )
      await t.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [
        org,
        id,
        gzipSync('{}'),
      ])
    },
  }
}

/** A moment safely before anything this test writes, and one after. */
const LONG_AGO = '2020-01-01T00:00:00Z'
const later = () => new Date(Date.now() + 60_000)

describe('teams', () => {
  it('are named uniquely within an organization, whatever the case, and listed with their current members', async () => {
    const w = await world()
    const other = await world()
    const a = await createTeam(t.db, w.org, 'Platform')
    await expect(createTeam(t.db, w.org, ' platform ')).rejects.toBeInstanceOf(TeamNameTaken)
    // Another organization may use the name.
    await createTeam(t.db, other.org, 'Platform')
    const u = await w.user('u')
    await setMemberTeam(t.db, w.org, u, a)
    expect(await listTeams(t.db, w.org)).toMatchObject([{ id: a, name: 'Platform', members: 1 }])
    expect((await listTeams(t.db, other.org)).map((x) => x.members)).toEqual([0])
  })

  it('rename refuses a name another team has, and a team of another organization', async () => {
    const w = await world()
    const other = await world()
    const a = await createTeam(t.db, w.org, 'A')
    await createTeam(t.db, w.org, 'B')
    expect(await renameTeam(t.db, w.org, a, 'b')).toBe('taken')
    expect(await renameTeam(t.db, w.org, a, 'Apps')).toBe('ok')
    expect(await renameTeam(t.db, other.org, a, 'Mine')).toBe('missing')
    expect((await listTeams(t.db, w.org)).map((x) => x.name)).toEqual(['Apps', 'B'])
  })
})

describe('memberships', () => {
  it("a person's first team covers all their history", async () => {
    const w = await world()
    const u = await w.user('u')
    await w.session('old', u, LONG_AGO)
    const a = await createTeam(t.db, w.org, 'A')
    expect(await sessionTeamId(t.db, w.org, 'old')).toBeNull()
    await setMemberTeam(t.db, w.org, u, a)
    expect(await sessionTeamId(t.db, w.org, 'old')).toBe(a)
    expect(await currentTeamOf(t.db, w.org, u)).toMatchObject({ id: a, name: 'A' })
  })

  it('a move counts from the moment it is made: earlier sessions stay with the old team', async () => {
    const w = await world()
    const u = await w.user('u')
    const a = await createTeam(t.db, w.org, 'A')
    const b = await createTeam(t.db, w.org, 'B')
    await setMemberTeam(t.db, w.org, u, a)
    await w.session('before', u, LONG_AGO)
    await setMemberTeam(t.db, w.org, u, b)
    await w.session('after', u, later())
    expect(await sessionTeamId(t.db, w.org, 'before')).toBe(a)
    expect(await sessionTeamId(t.db, w.org, 'after')).toBe(b)
    expect(await teamMemberIds(t.db, w.org, a)).toEqual([])
    expect(await teamMemberIds(t.db, w.org, b)).toEqual([u])
  })

  it('leaving a team counts from then too, and joining again does not take back the gap', async () => {
    const w = await world()
    const u = await w.user('u')
    const a = await createTeam(t.db, w.org, 'A')
    await setMemberTeam(t.db, w.org, u, a)
    await w.session('on', u, LONG_AGO)
    await setMemberTeam(t.db, w.org, u, null)
    expect(await currentTeamOf(t.db, w.org, u)).toBeNull()
    expect(await sessionTeamId(t.db, w.org, 'on')).toBe(a)
    // A session started while on no team stays No team after rejoining.
    const left = await t.db.get<{ at: Date }>(
      `SELECT valid_to AS at FROM team_memberships WHERE org_id = $1 AND user_id = $2`,
      [w.org, u],
    )
    await w.session('off', u, new Date(left!.at.getTime() + 1))
    await new Promise((r) => setTimeout(r, 20))
    await setMemberTeam(t.db, w.org, u, a)
    expect(await sessionTeamId(t.db, w.org, 'off')).toBeNull()
    expect(await sessionTeamId(t.db, w.org, 'on')).toBe(a)
  })

  it('assigning the team someone is already on changes nothing', async () => {
    const w = await world()
    const u = await w.user('u')
    const a = await createTeam(t.db, w.org, 'A')
    await setMemberTeam(t.db, w.org, u, a)
    await setMemberTeam(t.db, w.org, u, a)
    const rows = await t.db.all<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM team_memberships WHERE org_id = $1 AND user_id = $2`,
      [w.org, u],
    )
    expect(rows[0]!.n).toBe(1)
  })

  it('refuses a person or a team of another organization', async () => {
    const w = await world()
    const other = await world()
    const u = await w.user('u')
    const theirs = await createTeam(t.db, other.org, 'Theirs')
    const stranger = await other.user('s')
    expect(await setMemberTeam(t.db, w.org, u, theirs)).toBe('no-team')
    expect(await setMemberTeam(t.db, w.org, stranger, null)).toBe('no-user')
    expect(await currentTeamOf(t.db, w.org, u)).toBeNull()
  })

  it("deleting a team makes its sessions No team, and frees its members' next team to cover their history", async () => {
    const w = await world()
    const u = await w.user('u')
    await w.session('s', u, LONG_AGO)
    const a = await createTeam(t.db, w.org, 'A')
    await setMemberTeam(t.db, w.org, u, a)
    expect(await deleteTeam(t.db, w.org, a)).toBe(true)
    expect(await sessionTeamId(t.db, w.org, 's')).toBeNull()
    const b = await createTeam(t.db, w.org, 'B')
    await setMemberTeam(t.db, w.org, u, b)
    expect(await sessionTeamId(t.db, w.org, 's')).toBe(b)
  })

  it('removing a person keeps their past sessions with their team, and takes them off it', async () => {
    const w = await world()
    const u = await w.user('u')
    await w.session('s', u, LONG_AGO)
    const a = await createTeam(t.db, w.org, 'A')
    await setMemberTeam(t.db, w.org, u, a)
    expect(await deleteMember(t.db, w.org, u)).toBe(true)
    expect(await sessionTeamId(t.db, w.org, 's')).toBe(a)
    expect(await teamMemberIds(t.db, w.org, a)).toEqual([])
    expect((await listTeams(t.db, w.org))[0]).toMatchObject({ id: a, members: 0 })
  })

  it('a session with no key belongs to no team', async () => {
    const w = await world()
    await w.session('keyless', null, LONG_AGO)
    expect(await sessionTeamId(t.db, w.org, 'keyless')).toBeNull()
  })
})

describe('the Sessions list by team', () => {
  async function three() {
    const w = await world()
    const x = await w.user('x')
    const y = await w.user('y')
    const z = await w.user('z')
    const a = await createTeam(t.db, w.org, 'A')
    await setMemberTeam(t.db, w.org, x, a)
    await setMemberTeam(t.db, w.org, y, a)
    await w.session('s:x', x, LONG_AGO)
    await w.session('s:y', y, LONG_AGO)
    await w.session('s:z', z, LONG_AGO)
    await w.session('s:none', null, LONG_AGO)
    return { w, x, y, z, a }
  }
  const ids = async (org: string, opts: Parameters<typeof listSessions>[2]) =>
    (await listSessions(t.db, org, opts)).map((r) => r.id).sort()

  it("lists a team's sessions, and No team's", async () => {
    const { w, a } = await three()
    expect(await ids(w.org, { teamId: a })).toEqual(['s:x', 's:y'])
    expect(await ids(w.org, { teamId: NO_TEAM })).toEqual(['s:none', 's:z'])
  })

  it("shows a team lead their team's sessions and their own, and a member only their own", async () => {
    const { w, x, z, a } = await three()
    // Z leads A without being on it: what decides is the team they lead, passed in.
    expect(await ids(w.org, { visibleTo: { userId: z, teamId: a } })).toEqual(['s:x', 's:y', 's:z'])
    expect(await ids(w.org, { visibleTo: { userId: x, teamId: null } })).toEqual(['s:x'])
  })
})
