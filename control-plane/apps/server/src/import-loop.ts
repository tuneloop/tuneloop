/**
 * The parse loop: stored uploads (`session_uploads`) into the gateway's `sessions` and `session_blobs`
 * (docs/internal/local-session-import.md, piece 4).
 *
 * In the control plane's process because the parsers are TypeScript. It claims uploads as `router sessions` claims
 * sessions, under a lease, so two control planes share the work and one that dies mid-parse hands its uploads on.
 * An upload is due until it has been parsed under the current `IMPORT_VERSION`, so a change to the import parses
 * every stored upload again.
 *
 * A session's cost is its calls priced by the gateway (`Validator.price`), since the price table is the gateway's
 * alone. One the gateway can't be asked about, or with no gateway configured, is written with no cost rather than
 * held back: the session is there to study, and its estimate says the cost is unknown.
 */
import { gunzipSync, gzipSync } from 'node:zlib'
import type { FastifyBaseLogger } from 'fastify'
import type { PricedCall, Validator } from '@tuneloop/cp-config'
import {
  buildOpencode,
  documentsOf,
  IMPORT_VERSION,
  opencodeRowsOf,
  parseBundle,
  type FileFormat,
} from '@tuneloop/cp-import/upload'
import type { Document } from '@tuneloop/cp-import'
import { summaryOf } from '@tuneloop/cp-import/summary'
import {
  claimUploads,
  failUpload,
  finishUpload,
  opencodeFamily,
  writeImportedSession,
  type ClaimedUpload,
  type DB,
} from '@tuneloop/cp-store'

export interface ImportLoopOptions {
  /** How long a claim holds: longer than the longest parse. */
  leaseSeconds?: number
  /** Uploads claimed per pass. */
  batch?: number
  /** Tries before an upload is given up on under this version. */
  maxAttempts?: number
  /** The wait between passes that found nothing. */
  idleMs?: number
  /** The gateway, which prices each session's calls; null or absent prices none. */
  pricer?: Pick<Validator, 'price'> | null
}

const DEFAULTS = { leaseSeconds: 600, batch: 5, maxAttempts: 3, idleMs: 5_000 }

/** What one upload came to. */
export interface Parsed {
  sessionIds: string[]
  note: string | null
}

/** One pass: claim what is due and parse it. The number claimed. */
export async function parseDue(db: DB, log: FastifyBaseLogger, options: ImportLoopOptions = {}): Promise<number> {
  const o = { ...DEFAULTS, ...options }
  const claimed = await claimUploads(db, {
    importVersion: IMPORT_VERSION,
    leaseSeconds: o.leaseSeconds,
    limit: o.batch,
  })
  for (const upload of claimed) {
    try {
      const parsed = await parseUpload(db, upload, o.pricer ?? null, log)
      const recorded = await finishUpload(db, upload, { importVersion: IMPORT_VERSION, ...parsed })
      if (!recorded) log.warn({ upload: upload.id }, 'import: the claim lapsed before the parse finished')
      else log.info({ upload: upload.id, sessions: parsed.sessionIds, note: parsed.note }, 'import: parsed')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn({ upload: upload.id, error: message }, 'import: parse failed')
      await failUpload(db, upload, { importVersion: IMPORT_VERSION, error: message, maxAttempts: o.maxAttempts })
    }
  }
  return claimed.length
}

/** Parse one upload and write the sessions it makes. */
export async function parseUpload(
  db: DB,
  upload: ClaimedUpload,
  pricer: Pick<Validator, 'price'> | null = null,
  log?: FastifyBaseLogger,
): Promise<Parsed> {
  let docs: Document[]
  if (upload.format === 'opencode-raw') {
    // A subagent's rows go into its root's document, so the whole family is built, from each session's newest upload.
    const family = await opencodeFamily(db, upload.orgId, upload.sessionKey ?? '')
    if (family.rootKey === null) return { sessionIds: [], note: 'waiting for its parent session to be uploaded' }
    docs = buildOpencode(
      family.members.flatMap((m) => {
        const rows = opencodeRowsOf(bundleOf(m.gz))
        return rows ? [rows] : []
      }),
    )
  } else {
    docs = await documentsOf(upload.format as FileFormat, bundleOf(upload.gz))
  }
  if (!docs.length) return { sessionIds: [], note: 'no session in it' }

  const costs = await costsOf(docs, pricer, log)
  const written: string[] = []
  const kept: string[] = []
  for (const [i, doc] of docs.entries()) {
    const summary = summaryOf(doc)
    const ok = await writeImportedSession(
      db,
      { orgId: upload.orgId, keyId: upload.keyId },
      {
        sessionId: doc.sessionId,
        source: doc.source,
        ...summary,
        costUsd: costs[i] ?? null,
        contentHash: upload.contentHash,
        gz: gzipSync(JSON.stringify(doc)),
      },
    )
    ;(ok ? written : kept).push(doc.sessionId)
  }
  return {
    sessionIds: written,
    note: kept.length
      ? `kept the document already held for ${kept.join(', ')}: captured by the gateway, someone else's, or newer`
      : null,
  }
}

/**
 * Each document's cost: every reply's model and tokens, a subagent's too, priced by the gateway in one call and
 * summed. Null for a document none of whose replies the table prices, and for every one when there is no gateway or
 * it can't be asked.
 */
async function costsOf(
  docs: Document[],
  pricer: Pick<Validator, 'price'> | null,
  log?: FastifyBaseLogger,
): Promise<Array<number | null>> {
  const calls = docs.map((doc) =>
    doc.events.flatMap((e): PricedCall[] =>
      e.kind === 'assistant' && e.model ? [{ model: e.model, usage: e.usage }] : [],
    ),
  )
  const all = calls.flat()
  if (!pricer || all.length === 0) return docs.map(() => null)
  let usd: Array<number | null>
  try {
    usd = await pricer.price(all)
  } catch (error) {
    log?.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'import: its calls could not be priced',
    )
    return docs.map(() => null)
  }
  let at = 0
  return calls.map((mine) => {
    const priced = usd.slice(at, (at += mine.length)).filter((c): c is number => c !== null)
    return priced.length ? priced.reduce((a, b) => a + b, 0) : null
  })
}

function bundleOf(gz: Buffer) {
  const parsed = parseBundle(gunzipSync(gz).toString('utf8'))
  if (!parsed.ok) throw new Error(`invalid bundle: ${parsed.error}`)
  return parsed.bundle
}

/**
 * Run passes until stopped: straight on while there is a backlog, a wait between passes once there isn't, and the
 * same wait after an error (a database restart, say), which is logged and outlived.
 */
export function startImportLoop(
  db: DB,
  log: FastifyBaseLogger,
  options: ImportLoopOptions = {},
): { stop(): Promise<void> } {
  const o = { ...DEFAULTS, ...options }
  let stopping = false
  let wake: (() => void) | null = null
  const run = (async () => {
    while (!stopping) {
      let claimed = 0
      try {
        claimed = await parseDue(db, log, o)
      } catch (error) {
        log.error({ error: error instanceof Error ? error.message : String(error) }, 'import: a pass failed')
      }
      if (claimed >= o.batch || stopping) continue
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, o.idleMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      wake = null
    }
  })()
  return {
    async stop() {
      stopping = true
      wake?.()
      await run
    },
  }
}
