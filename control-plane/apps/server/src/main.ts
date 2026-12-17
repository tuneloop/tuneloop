/**
 * The control plane's entry point.
 *
 * It does not migrate. `migrate-cli.ts` is a separate entry in the same image,
 * run once and gating the rest -- the pattern the gateway already uses for
 * `router migrate`. A server that migrates on boot races every other replica
 * of itself, and the first thing it would race on is a table it does not own.
 */
import { blobWriterFromEnv } from '@tuneloop/cp-config/blob-store'
import {
  deriveValidatorToken,
  httpBlobReader,
  httpValidator,
  MasterKey,
  type BlobReader,
  type Validator,
} from '@tuneloop/cp-config'
import { githubClient, openDb } from '@tuneloop/cp-store'
import { buildApp } from './app'
import { loadServerConfig } from './config'
import { startGithubPoll } from './github-poll'
import { startAnalysisLoop } from './analysis-loop'
import { analysisModelFor, jiraFor, startEnrichLoop } from './enrich-loop'
import { routerLabeller } from './router-labels'
import { startImportLoop } from './import-loop'
import { startJiraPoll } from './jira-poll'
import { startDefectLoop } from './defect-loop'

const config = loadServerConfig()
const db = openDb(config.databaseUrl)

// Null when either half is missing. The control plane then serves the
// configuration surface read-only and refuses every write with a 503 naming the
// two variables, which is better than editing against a vocabulary nobody
// checked and publishing a document nobody validated.
let validator: Validator | null = null
// The gateway's blob store, on the same token: a frozen task's patch and its
// recorded calls' outputs. Without it the task page says it cannot show them.
let blobs: BlobReader | null = null

// Parsed once, at boot, and deliberately not caught: a malformed key is a
// deployment fault, and a process that started with one would refuse every
// credential write later with something that reads like a bug.
const configKey = config.configKeyHex ? MasterKey.fromHex(config.configKeyHex) : null
if (!configKey) {
  console.warn('credentials cannot be sealed: set TUNELOOP_CONFIG_KEY')
}

if (config.gatewayUrl && config.configKeyHex) {
  validator = httpValidator({
    baseUrl: config.gatewayUrl,
    token: deriveValidatorToken(config.configKeyHex),
  })
  blobs = httpBlobReader({
    baseUrl: config.gatewayUrl,
    token: deriveValidatorToken(config.configKeyHex),
  })
} else {
  console.warn('configuration editing is disabled: set TUNELOOP_GATEWAY_URL and TUNELOOP_CONFIG_KEY')
}

// The blob store itself, for the repos an import sends; the gateway's variables, so the two share it.
const blobWriter = blobWriterFromEnv()
if (!blobWriter) console.warn('imported repos are refused: set BLOB_S3_BUCKET or ROUTER_BLOB_DIR as the gateway has it')

const app = await buildApp({
  db,
  validator,
  blobs,
  blobWriter,
  configKey,
  openSignup: config.openSignup,
  cookieSecure: config.cookieSecure,
  publicOrigin: config.publicOrigin,
  publicGatewayUrl: config.publicGatewayUrl,
  gatewayUrl: config.gatewayUrl,
  sandboxProviders: config.sandboxProviders,
  defaultBaseImage: config.defaultBaseImage,
  logLevel: config.logLevel,
})

// Uploaded sessions into documents (docs/internal/local-session-import.md), beside the API.
const imports = startImportLoop(db, app.log, { pricer: validator })
// Each rebuilt session's usage rows, blocks and PR links (docs/internal/artifacts.md §3). It prices an imported session's
// replies as the import did, so it takes the same gateway.
const analysis = startAnalysisLoop(db, app.log, { pricer: validator })

// GitHub's PRs into the PR record (docs/internal/artifacts.md §4). It mints tokens from
// each organization's sealed App key, so it needs the key to run at all.
const githubPoll = configKey ? startGithubPoll(db, configKey, githubClient(), app.log) : null
// Jira's tickets into their artifacts (§7), with each organization's sealed token.
const jiraPoll = configKey ? startJiraPoll(db, configKey, app.log) : null
// Closed Jira bugs, traced to the PRs whose lines their fixes removed (docs/internal/metrics.md §6): Jira's token and a GitHub
// App token, both sealed, and the Defect tracking key for organizations that turned on defect origin tracking.
const defects = configKey
  ? startDefectLoop(db, configKey, app.log, {
      modelFor: analysisModelFor(db, configKey, config.gatewayUrl, app.log, {}, 'defects'),
    })
  : null
// Each idle session's labels, review links and ticket charges (§13), for organizations that turned it on. It opens
// each one's Analysis key and Jira token, and `router labels` its classifier's credential, so it needs the key.
const enrich = configKey
  ? startEnrichLoop(
      db,
      {
        labeller: routerLabeller({ bin: config.routerBin }),
        modelFor: analysisModelFor(db, configKey, config.gatewayUrl, app.log),
        jiraFor: jiraFor(db, configKey, app.log),
      },
      app.log,
    )
  : null

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    app.log.info(`${signal} -- closing`)
    void app
      .close()
      .then(() =>
        Promise.all([
          imports.stop(),
          analysis.stop(),
          githubPoll?.stop(),
          jiraPoll?.stop(),
          defects?.stop(),
          enrich?.stop(),
        ]),
      )
      .then(() => db.close())
      .then(() => process.exit(0))
  })
}

await app.listen({ host: config.host, port: config.port })
