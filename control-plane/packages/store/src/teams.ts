/**
 * Teams, and who was on which one when (docs/internal/metrics.md §2).
 *
 * A team is a set of people. Each person is on at most one team at a time, and
 * a session belongs to the team its owner -- the person whose key opened it --
 * was on when it started. Memberships are dated so that a move keeps the past
 * where it was: a person's first assignment covers all their history, and a
 * later move or leaving counts from the moment it is made
 * (`team_memberships`, migration 019).
 *
 * Enterprise (packages/store/src/teams.ts) keeps one `users.team_id` and
 * reads the owner's current team, so a move rewrites both teams' past. It
 * also maps repos to teams, which nothing here reads (docs/internal/metrics.md §3).
 */
import type { DB } from './db'
import { newTeamId } from './ids'

/** The team picker's value for sessions whose owner was on no team. Never a team id: those start `team_`. */
export const NO_TEAM = 'none'

export interface Team {
  id: string
  name: string
  createdAt: string
  /** People on it now. */
  members: number
}

/** A name another team of the organization already has, whatever its case. */
export class TeamNameTaken extends Error {
  constructor() {
    super('another team already has that name')
  }
}

/** A team name as stored: trimmed, inner runs of space kept as typed. */
export function normalizeTeamName(name: string): string {
  return name.trim()
}

function isTaken(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string } | null
  return e?.code === '23505' && e.constraint === 'teams_org_name'
}

/** An organization's teams, by name. */
export async function listTeams(db: DB, orgId: string): Promise<Team[]> {
  const rows = await db.all<{ id: string; name: string; createdAt: Date; members: number }>(
    `SELECT t.id, t.name, t.created_at AS "createdAt",
            (SELECT COUNT(*)::int FROM team_memberships m
              WHERE m.org_id = t.org_id AND m.team_id = t.id AND m.valid_to IS NULL) AS members
       FROM teams t
      WHERE t.org_id = $1
      ORDER BY lower(t.name), t.id`,
    [orgId],
  )
  return rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt).toISOString(), members: Number(r.members) }))
}

/** One team of the organization, or undefined. */
export async function findTeam(
  db: DB,
  orgId: string,
  teamId: string,
): Promise<{ id: string; name: string } | undefined> {
  return db.get<{ id: string; name: string }>(`SELECT id, name FROM teams WHERE org_id = $1 AND id = $2`, [
    orgId,
    teamId,
  ])
}

/** Create a team; its id. Throws `TeamNameTaken`. */
export async function createTeam(db: DB, orgId: string, name: string): Promise<string> {
  const id = newTeamId()
  try {
    await db.run(`INSERT INTO teams (org_id, id, name) VALUES ($1, $2, $3)`, [orgId, id, normalizeTeamName(name)])
  } catch (err) {
    if (isTaken(err)) throw new TeamNameTaken()
    throw err
  }
  return id
}

export async function renameTeam(
  db: DB,
  orgId: string,
  teamId: string,
  name: string,
): Promise<'ok' | 'missing' | 'taken'> {
  try {
    const n = await db.run(`UPDATE teams SET name = $3 WHERE org_id = $1 AND id = $2`, [
      orgId,
      teamId,
      normalizeTeamName(name),
    ])
    return n > 0 ? 'ok' : 'missing'
  } catch (err) {
    if (isTaken(err)) return 'taken'
    throw err
  }
}

/** Delete a team and its memberships: its sessions become No team. */
export async function deleteTeam(db: DB, orgId: string, teamId: string): Promise<boolean> {
  return (await db.run(`DELETE FROM teams WHERE org_id = $1 AND id = $2`, [orgId, teamId])) > 0
}

/** The team a person is on now, or null. */
export async function currentTeamOf(
  db: DB,
  orgId: string,
  userId: string,
): Promise<{ id: string; name: string } | null> {
  const row = await db.get<{ id: string; name: string }>(
    `SELECT t.id, t.name
       FROM team_memberships m JOIN teams t ON t.org_id = m.org_id AND t.id = m.team_id
      WHERE m.org_id = $1 AND m.user_id = $2 AND m.valid_to IS NULL`,
    [orgId, userId],
  )
  return row ?? null
}

/** Everyone's current team, by user id: the member list's column. */
export async function currentTeams(db: DB, orgId: string): Promise<Map<string, { id: string; name: string }>> {
  const rows = await db.all<{ userId: string; id: string; name: string }>(
    `SELECT m.user_id AS "userId", t.id, t.name
       FROM team_memberships m JOIN teams t ON t.org_id = m.org_id AND t.id = m.team_id
      WHERE m.org_id = $1 AND m.valid_to IS NULL`,
    [orgId],
  )
  return new Map(rows.map((r) => [r.userId, { id: r.id, name: r.name }]))
}

/** The people on a team now. */
export async function teamMemberIds(db: DB, orgId: string, teamId: string): Promise<string[]> {
  const rows = await db.all<{ userId: string }>(
    `SELECT user_id AS "userId" FROM team_memberships
      WHERE org_id = $1 AND team_id = $2 AND valid_to IS NULL ORDER BY user_id`,
    [orgId, teamId],
  )
  return rows.map((r) => r.userId)
}

/**
 * Put a person on a team, or on none (`teamId` null), from now.
 *
 * Their current membership, if any, closes now, and the new one opens now --
 * unless this is the first team they have ever been on, which covers all
 * their history. Joining the team they are on already changes nothing. In
 * one transaction, with the person's row locked, so two changes at once
 * can't leave them on two teams.
 */
export async function setMemberTeam(
  db: DB,
  orgId: string,
  userId: string,
  teamId: string | null,
): Promise<'ok' | 'no-user' | 'no-team'> {
  return db.tx(async (tx) => {
    const user = await tx.get(`SELECT 1 FROM users WHERE id = $1 AND org_id = $2 FOR UPDATE`, [userId, orgId])
    if (!user) return 'no-user'
    if (teamId && !(await findTeam(tx, orgId, teamId))) return 'no-team'
    const current = await tx.get<{ teamId: string }>(
      `SELECT team_id AS "teamId" FROM team_memberships WHERE org_id = $1 AND user_id = $2 AND valid_to IS NULL`,
      [orgId, userId],
    )
    if ((current?.teamId ?? null) === teamId) return 'ok'
    const before = await tx.get(`SELECT 1 FROM team_memberships WHERE org_id = $1 AND user_id = $2 LIMIT 1`, [
      orgId,
      userId,
    ])
    if (current) {
      await tx.run(
        `UPDATE team_memberships SET valid_to = now() WHERE org_id = $1 AND user_id = $2 AND valid_to IS NULL`,
        [orgId, userId],
      )
    }
    if (teamId) {
      await tx.run(
        `INSERT INTO team_memberships (org_id, user_id, team_id, valid_from)
         VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)`,
        [orgId, userId, teamId, Boolean(before)],
      )
    }
    return 'ok'
  })
}

/**
 * The team a session belongs to, as a SQL expression over its `sessions` row
 * `alias`: its owner's team when it started, or null. A session with no key,
 * or whose owner was on no team then, has none. `n` suffixes the inner
 * aliases, so the expression nests.
 *
 * A session with no start matches only a membership open at both ends.
 */
export function sessionTeamSql(alias: string, n = ''): string {
  const k = `stk${n}`
  const m = `stm${n}`
  return `(SELECT ${m}.team_id
             FROM api_keys ${k}
             JOIN team_memberships ${m} ON ${m}.org_id = ${k}.org_id AND ${m}.user_id = ${k}.user_id
            WHERE ${k}.org_id = ${alias}.org_id AND ${k}.id = ${alias}.key_id
              AND (${m}.valid_from IS NULL OR ${m}.valid_from <= ${alias}.started_at)
              AND (${m}.valid_to IS NULL OR ${m}.valid_to > ${alias}.started_at)
            LIMIT 1)`
}

/** One session's team, or null: `sessionTeamSql` for a single row. */
export async function sessionTeamId(db: DB, orgId: string, sessionId: string): Promise<string | null> {
  const row = await db.get<{ teamId: string | null }>(
    `SELECT ${sessionTeamSql('s')} AS "teamId" FROM sessions s WHERE s.org_id = $1 AND s.session_id = $2`,
    [orgId, sessionId],
  )
  return row?.teamId ?? null
}
