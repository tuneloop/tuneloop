/**
 * The control plane's entry point.
 *
 * It does not migrate. `migrate-cli.ts` is a separate entry in the same image,
 * run once and gating the rest -- the pattern the gateway already uses for
 * `router migrate`. A server that migrates on boot races every other replica
 * of itself, and the first thing it would race on is a table it does not own.
 */
import { openDb } from '@tuneloop/cp-store'
import { buildApp } from './app'
import { loadServerConfig } from './config'

const config = loadServerConfig()
const db = openDb(config.databaseUrl)

const app = await buildApp({
  db,
  cookieSecure: config.cookieSecure,
  publicOrigin: config.publicOrigin,
  logLevel: config.logLevel,
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    app.log.info(`${signal} -- closing`)
    void app
      .close()
      .then(() => db.close())
      .then(() => process.exit(0))
  })
}

await app.listen({ host: config.host, port: config.port })
