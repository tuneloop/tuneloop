/**
 * First-run admin onboarding routes (`docs/internal/onboarding.md` §5.2).
 *
 * Owners and admins only (`canEditConfig`): onboarding configures providers,
 * sandboxes, and studies for the whole organization.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  canEditConfig,
  readOnboardingState,
  setOnboardingStatus,
  type DB,
  type DeploymentSandboxProvider,
  type OnboardingStatus,
} from '@tuneloop/cp-store'
import { viewerOf } from '../auth-hook'
import { resolveGatewayOrigin } from '../config'

export interface OnboardingDeps {
  db: DB
  publicOrigin: string | null
  publicGatewayUrl: string | null
  gatewayUrl: string | null
  sandboxProviders?: readonly DeploymentSandboxProvider[]
}

function originOf(request: FastifyRequest, publicOrigin: string | null): string {
  if (publicOrigin) return publicOrigin
  const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? request.protocol
  return `${proto}://${request.headers.host ?? 'localhost'}`
}

export function registerOnboardingRoutes(app: FastifyInstance, deps: OnboardingDeps): void {
  function viewer(request: FastifyRequest) {
    const v = viewerOf(request)
    return { userId: v.id, orgId: v.orgId, role: v.role }
  }

  app.get('/api/onboarding/status', async (request, reply) => {
    const v = viewer(request)
    if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
    const state = await readOnboardingState(deps.db, v.orgId)
    const gatewayOrigin = resolveGatewayOrigin(originOf(request, deps.publicOrigin), {
      publicGatewayUrl: deps.publicGatewayUrl,
      gatewayUrl: deps.gatewayUrl,
    })
    const offersDocker = (deps.sandboxProviders ?? []).includes('docker')
    return reply.send({ ...state, gatewayOrigin, offersDocker })
  })

  function transition(path: string, status: OnboardingStatus) {
    app.post(path, async (request, reply) => {
      const v = viewer(request)
      if (!canEditConfig(v)) return reply.code(403).send({ error: 'not permitted' })
      await setOnboardingStatus(deps.db, v.orgId, status)
      return reply.send({ ok: true, status })
    })
  }

  transition('/api/onboarding/skip', 'skipped')
  transition('/api/onboarding/complete', 'completed')
  transition('/api/onboarding/resume', 'in_progress')
}
