/**
 * Boot configuration, from the environment.
 *
 * The split the sister project draws and this one inherits: **environment for
 * boot, database for runtime.** Only what an operator sets to bring the
 * process up lives here. Everything an admin changes -- providers,
 * credentials, routing, keys, members -- is a row, because it is edited from
 * the UI rather than by redeploying. That is the whole premise of the control
 * plane, so the temptation to add "just one" runtime setting here is the
 * temptation to rebuild `router.config.yaml` in a different file format.
 */
import { DEFAULT_BASE_IMAGE, DEPLOYMENT_SANDBOX_PROVIDERS, type DeploymentSandboxProvider } from '@tuneloop/cp-store'

export interface ServerConfig {
  databaseUrl: string
  host: string
  port: number
  /**
   * The origin this control plane is reached at, for invitation links and the
   * CSRF check. Optional: both fall back to the request's own `Host`, which is
   * correct whenever the browser reaches the process directly and wrong only
   * behind a proxy that rewrites it -- which is exactly when an operator knows
   * the external name and this variable exists to be told it.
   */
  publicOrigin: string | null
  /**
   * The gateway's base URL, for the configuration validator.
   *
   * Null disables configuration *editing and publishing* -- reads still work.
   * That is a deliberate degradation rather than a fallback: the validator is
   * the authority on whether a configuration is acceptable, and a control plane
   * that published without asking it would be the second definition of "valid"
   * this design exists to prevent.
   */
  gatewayUrl: string | null
  /**
   * The gateway URL a developer's coding agent reaches from outside the
   * container network (`PUBLIC_GATEWAY_URL`), for onboarding's copy-paste
   * setup snippets. Optional: under compose `TUNELOOP_GATEWAY_URL` is
   * `http://gateway:4318` (Docker internal DNS) while the host reaches
   * `http://localhost:4318`.
   */
  publicGatewayUrl: string | null
  /**
   * The master key: 64 hex characters, the same value the gateway holds.
   *
   * Two jobs since C2, and they are deliberately one variable. It seals every
   * provider credential under the organization's id, and it derives the bearer
   * the gateway's validator expects -- so a deployment where the two processes
   * disagree fails at publish with a sentence saying exactly that, rather than
   * with credentials the gateway cannot open thirty seconds later.
   */
  configKeyHex: string | null
  /**
   * The `router` binary (`ROUTER_BIN`, else `router` on the path), which labels
   * sessions' turns with each organization's classifier for the idle pass
   * (docs/internal/artifacts.md §13). The image carries it; a control plane run without
   * it enriches with no labels, so no review links.
   */
  routerBin: string
  /**
   * The sandbox providers this deployment offers for task replay
   * (docs/internal/session-analytics.md, E5 "Setup"), from `SANDBOX_PROVIDERS`: a comma
   * list of `kubernetes` and `docker`, none when unset. Each needs the
   * deployment's own setup (a gVisor node group and its namespace; a Docker
   * host), so only an operator can say it is there. Modal needs only an
   * organization's own token, and is offered on top of these everywhere.
   */
  sandboxProviders: DeploymentSandboxProvider[]
  /**
   * The image sandboxes start from when an organization names none, shown on
   * the Benchmarks tab: `SANDBOX_BASE_IMAGE`, the same variable the mining
   * service starts them from, else ours (`DEFAULT_BASE_IMAGE`). It must be
   * public: an organization keeps a registry secret only for an image of its own.
   */
  defaultBaseImage: string

  /**
   * Whether to keep `POST /api/auth/signup` open after the first organization
   * exists (`OPEN_SIGNUP=true` or `1`). Off by default so self-hosted
   * deployments close signup after the initial admin creates the organization;
   * subsequent users join via invitation.
   */
  openSignup: boolean
  /**
   * Whether to set `Secure` on the session cookie. On behind TLS, off for
   * plain-HTTP localhost dev -- a `Secure` cookie is never sent over http://,
   * so leaving it on silently breaks login against http://localhost.
   */
  cookieSecure: boolean
  logLevel: string
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const databaseUrl = env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required')
  const port = Number.parseInt(env.PORT ?? '4400', 10)
  return {
    databaseUrl,
    host: env.HOST ?? '0.0.0.0',
    port: Number.isFinite(port) ? port : 4400,
    publicOrigin: env.CONTROL_PLANE_ORIGIN?.replace(/\/+$/, '') || null,
    gatewayUrl: env.TUNELOOP_GATEWAY_URL?.replace(/\/+$/, '') || null,
    publicGatewayUrl: env.PUBLIC_GATEWAY_URL?.trim().replace(/\/+$/, '') || null,
    configKeyHex: env.TUNELOOP_CONFIG_KEY || null,
    routerBin: env.ROUTER_BIN?.trim() || 'router',
    sandboxProviders: parseSandboxProviders(env.SANDBOX_PROVIDERS),
    defaultBaseImage: env.SANDBOX_BASE_IMAGE?.trim() || DEFAULT_BASE_IMAGE,
    openSignup: env.OPEN_SIGNUP === '1' || env.OPEN_SIGNUP?.trim().toLowerCase() === 'true',
    cookieSecure: env.CONTROL_PLANE_COOKIE_INSECURE !== '1',
    logLevel: env.LOG_LEVEL ?? 'info',
  }
}

/**
 * `SANDBOX_PROVIDERS`, each once, in its order. Anything else is refused at
 * boot rather than dropped: a misspelt provider would otherwise offer less
 * than the operator meant, with nothing to say why.
 */
function parseSandboxProviders(raw: string | undefined): DeploymentSandboxProvider[] {
  const offered: DeploymentSandboxProvider[] = []
  for (const part of (raw ?? '').split(',')) {
    const name = part.trim().toLowerCase()
    if (!name) continue
    if (name === 'modal') {
      throw new Error('SANDBOX_PROVIDERS names modal: Modal is always offered, so list only kubernetes and docker')
    }
    if (!(DEPLOYMENT_SANDBOX_PROVIDERS as readonly string[]).includes(name)) {
      throw new Error(`SANDBOX_PROVIDERS names ${JSON.stringify(part.trim())}: it takes kubernetes and docker`)
    }
    if (!offered.includes(name as DeploymentSandboxProvider)) offered.push(name as DeploymentSandboxProvider)
  }
  return offered
}

export function resolveGatewayOrigin(
  requestOrigin: string,
  options: { publicGatewayUrl?: string | null; gatewayUrl?: string | null },
): string {
  const explicit = options.publicGatewayUrl?.trim().replace(/\/+$/, '')
  if (explicit) return explicit

  const internal = options.gatewayUrl?.trim().replace(/\/+$/, '')
  if (internal) {
    try {
      const gw = new URL(internal)
      const req = new URL(requestOrigin)
      const isDockerServiceHost = !gw.hostname.includes('.') && gw.hostname !== 'localhost'
      const isLoopbackViewer = req.hostname === 'localhost' || req.hostname === '127.0.0.1'
      if (isDockerServiceHost && isLoopbackViewer) {
        gw.hostname = req.hostname
        return gw.origin
      }
      return internal
    } catch {
      return internal
    }
  }

  try {
    const req = new URL(requestOrigin)
    req.port = '4318'
    return req.origin
  } catch {
    return 'http://localhost:4318'
  }
}
