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
    configKeyHex: env.TUNELOOP_CONFIG_KEY || null,
    cookieSecure: env.CONTROL_PLANE_COOKIE_INSECURE !== '1',
    logLevel: env.LOG_LEVEL ?? 'info',
  }
}
