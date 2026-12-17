/**
 * Settings → Jira: an organization's Jira Cloud site, reached with a service
 * account's email and API token (docs/internal/artifacts.md §7). The Jira poll reads its
 * tickets through it.
 *
 * The token is sealed under the organization's id with TUNELOOP_CONFIG_KEY, as
 * provider credentials and the GitHub App's key are, and **never returned**:
 * what Settings reads back is the site, the email, who set it and when, and when
 * the poll last read tickets. Saving takes all three fields each time, since the
 * form has nothing else to keep. Owners and admins only (`canEditConfig`).
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { MasterKey } from '@tuneloop/cp-config'
import { canEditConfig, looksLikeEmail, type DB } from '@tuneloop/cp-store'
import {
  disconnectJira,
  jiraConfigOf,
  jiraConnection,
  jiraProblem,
  normalizeJiraSite,
  saveJira,
} from '@tuneloop/cp-store/jira'
import { JiraRestGateway } from '@tuneloop/cp-store/jira-gateway'
import { viewerOf } from '../auth-hook'
import { parseOr400 } from './validate'

export interface JiraDeps {
  db: DB
  configKey: MasterKey | null
  /** Jira's transport; a fake in tests. */
  fetchImpl?: typeof fetch
}

const setSchema = z.object({
  siteUrl: z
    .string()
    .transform((s) => normalizeJiraSite(s))
    .refine((s): s is string => s !== null, 'a Jira Cloud site, such as https://your-team.atlassian.net'),
  email: z
    .string()
    .trim()
    .max(320)
    .refine((e) => looksLikeEmail(e), 'the email of the Atlassian account the API token belongs to'),
  apiToken: z.string().trim().min(1, 'an API token is required').max(4096),
})

const NO_KEY = { error: 'TUNELOOP_CONFIG_KEY is not set, so the Jira API token cannot be kept' }

export function registerJiraRoutes(app: FastifyInstance, deps: JiraDeps): void {
  function viewer(request: Parameters<typeof viewerOf>[0]) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.get('/api/jira', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ jira: await jiraConnection(deps.db, v.orgId) })
  })

  app.post('/api/jira', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey) return reply.code(503).send(NO_KEY)
    const body = parseOr400(setSchema, request.body, reply)
    if (!body) return
    await saveJira(deps.db, deps.configKey, v.orgId, body, v.userId)
    return reply.send({ jira: await jiraConnection(deps.db, v.orgId) })
  })

  // Sign in to Jira with what is kept, and say who as.
  app.post('/api/jira/check', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    if (!deps.configKey) return reply.code(503).send(NO_KEY)
    const config = await jiraConfigOf(deps.db, deps.configKey, v.orgId)
    if (!config) return reply.code(409).send({ error: 'Jira is not connected' })
    try {
      const me = await new JiraRestGateway(config, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}).signIn()
      return reply.send({ ok: true, account: me.displayName })
    } catch (error) {
      const problem = jiraProblem(error)
      if (!problem) request.log.warn({ err: error }, 'the Jira check failed')
      return reply.code(502).send({ error: problem ?? 'Jira could not be checked. Try again.' })
    }
  })

  app.post('/api/jira/disconnect', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    return reply.send({ disconnected: await disconnectJira(deps.db, v.orgId) })
  })
}
