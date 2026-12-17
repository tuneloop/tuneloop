/**
 * A session's main-thread turns labelled with its organization's own
 * classifier, by `router labels` (crates/cli/src/labels.rs), for the idle pass's
 * review inference (docs/internal/artifacts.md §13). The classifier is the gateway's --
 * its question, prompt, turn reading, model and sealed credential -- so the
 * control plane runs the command, as the mining service does, rather than
 * keeping a second copy that could drift.
 *
 * `--keep-answers`: a turn some question already answered keeps its answer, so
 * an organization that edits its signals isn't charged to label everything
 * again. `--main-thread`: blocks are the main thread's. `--no-wait`: while a
 * study is labelling the organization, the command answers busy at once rather
 * than waiting behind it.
 *
 * The command reads the database, the blob store and the sealing key from the
 * environment the control plane already has (`DATABASE_URL`, `BLOB_S3_BUCKET` or
 * `ROUTER_BLOB_DIR`, `TUNELOOP_CONFIG_KEY`).
 */
import { execFile } from 'node:child_process'
import type { Labels } from '@tuneloop/cp-analysis/enterprise/processors/enrich-session'

export type LabelsAnswer =
  /**
   * Each main-thread turn's labels, by the request (or imported message) that
   * opened it; null for a turn nobody labelled. A message that opened no turn is
   * not here.
   */
  | { kind: 'labelled'; labels: Map<string, Labels | null>; spentUsd: number }
  /** Why the organization's turns can't be labelled: no classifier, nothing published, no binary. */
  | { kind: 'refused'; reason: string }
  /** Another run is labelling the organization; ask again later. */
  | { kind: 'busy' }

export type Labeller = (orgId: string, sessionId: string) => Promise<LabelsAnswer>

/** What one run of a command printed and how it ended. */
export interface Ran {
  stdout: string
  stderr: string
  /** Null when it ran to its end; the spawn's error code (`ENOENT`) or the exit's otherwise. */
  code: string | number | null
}

export type Runner = (bin: string, args: string[], timeoutMs: number) => Promise<Ran>

/** `execFile`, as a `Runner`: never rejects, whatever the command did. */
export const execRunner: Runner = (bin, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        const code = error ? ((error as NodeJS.ErrnoException).code ?? 'failed') : null
        resolve({ stdout: String(stdout), stderr: String(stderr), code })
      },
    )
  })

export function routerLabeller(o: { bin: string; timeoutMs?: number; run?: Runner }): Labeller {
  const run = o.run ?? execRunner
  return async (orgId, sessionId) => {
    const args = ['labels', '--org', orgId, '--sessions', sessionId, '--keep-answers', '--main-thread', '--no-wait']
    const ran = await run(o.bin, args, o.timeoutMs ?? 15 * 60_000)
    // No binary on this machine (a control plane run outside its image): the
    // same as no classifier, so ticket runs still go ahead.
    if (ran.code === 'ENOENT') return { kind: 'refused', reason: `${o.bin} is not installed here` }
    if (ran.code !== null) {
      throw new Error(`router labels failed (${ran.code}): ${ran.stderr.trim().slice(-300)}`)
    }
    return parseLabels(ran.stdout, sessionId)
  }
}

/** What `router labels` printed, for one session. */
export function parseLabels(stdout: string, sessionId: string): LabelsAnswer {
  const out = JSON.parse(stdout) as {
    refused?: string
    busy?: string
    spent_usd?: number
    sessions?: Record<string, Record<string, Labels | null>>
  }
  if (typeof out.refused === 'string') return { kind: 'refused', reason: out.refused }
  if (out.busy !== undefined) return { kind: 'busy' }
  const labels = new Map<string, Labels | null>(Object.entries(out.sessions?.[sessionId] ?? {}))
  return { kind: 'labelled', labels, spentUsd: out.spent_usd ?? 0 }
}
