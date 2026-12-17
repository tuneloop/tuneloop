/**
 * Teams (docs/internal/metrics.md §2): an organization's teams, and the owners' and
 * admins' controls over them. Who is on which is `/api/members/team`.
 *
 * Every role may list them, as every role may list the members: the team
 * picker and the member list show them. Only owners and admins create,
 * rename and delete them; enterprise's team leads managed their own team's
 * membership, which here would hand a lead the history of whoever they added.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  canManageTeams,
  createTeam,
  deleteTeam,
  listTeams,
  renameTeam,
  TeamNameTaken,
  type PgHandle,
} from '@tuneloop/cp-store'
import { policyViewerOf } from '../auth-hook'

export interface TeamDeps {
  db: PgHandle
}

const Name = z.string().trim().min(1, 'a team needs a name').max(64, 'a team name is at most 64 characters')
const CreateBody = z.object({ name: Name })
const RenameBody = z.object({ teamId: z.string().min(1), name: Name })
const DeleteBody = z.object({ teamId: z.string().min(1) })

export function registerTeamRoutes(app: FastifyInstance, deps: TeamDeps): void {
  /** Gate: owners and admins only. Sends the 403 and returns false. */
  function requireManage(request: FastifyRequest, reply: FastifyReply): boolean {
    if (!canManageTeams(policyViewerOf(request))) {
      reply.code(403).send({ error: 'only an admin or owner can manage teams' })
      return false
    }
    return true
  }

  function bad(reply: FastifyReply, error: z.ZodError) {
    return reply.code(400).send({ error: error.issues[0]?.message ?? 'invalid request' })
  }

  app.get('/api/teams', async (request) => {
    return { teams: await listTeams(deps.db, policyViewerOf(request).orgId) }
  })

  app.post('/api/teams', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = CreateBody.safeParse(request.body ?? {})
    if (!body.success) return bad(reply, body.error)
    try {
      const id = await createTeam(deps.db, policyViewerOf(request).orgId, body.data.name)
      return reply.code(201).send({ id })
    } catch (err) {
      if (err instanceof TeamNameTaken) return reply.code(409).send({ error: err.message })
      throw err
    }
  })

  app.post('/api/teams/rename', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = RenameBody.safeParse(request.body ?? {})
    if (!body.success) return bad(reply, body.error)
    const done = await renameTeam(deps.db, policyViewerOf(request).orgId, body.data.teamId, body.data.name)
    if (done === 'missing') return reply.code(404).send({ error: 'no such team' })
    if (done === 'taken') return reply.code(409).send({ error: new TeamNameTaken().message })
    return reply.send({ ok: true })
  })

  /** Delete a team and its memberships: its people and their sessions become No team. */
  app.post('/api/teams/delete', async (request, reply) => {
    if (!requireManage(request, reply)) return
    const body = DeleteBody.safeParse(request.body ?? {})
    if (!body.success) return bad(reply, body.error)
    if (!(await deleteTeam(deps.db, policyViewerOf(request).orgId, body.data.teamId))) {
      return reply.code(404).send({ error: 'no such team' })
    }
    return reply.send({ ok: true })
  })
}
