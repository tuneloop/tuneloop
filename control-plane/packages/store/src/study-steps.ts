/**
 * A study's steps, in order, as its page lists them (docs/studies.md, "A study's steps"; AL-295): the harness image,
 * the base image, the recipe agent's run and each repo's image build (docs/sandbox-images.md), its sessions' preps,
 * then its runs. Each says whether it is to come, running, done, failed, or skipped, and when it ran.
 *
 * The first four make things the organization keeps, so a later study finds them made and skips them: a step that
 * ended before the study began reads as skipped. What the study waited on is read from the rows the mining service
 * leaves (migration 067):
 *
 * - the harness image: `harness_images`, the organization's latest for its provider; how it is made (`pull`,
 *   `build`) and when;
 * - the base image: the `base` step of the first request below (`recipe_requests.steps`), Docker's alone;
 * - the recipe agent: each request naming one of the study's repos, made since the study began or still live, and
 *   before the study's first prep of the repo started (a later one held none of its preps); its `agent` step;
 * - the builds: each version of those repos, by the same rule, from its claim (`started_at`);
 * - the preps: each kept session's latest prep; one that ended before the study began was made for another;
 * - the runs: `study_runs`, its own and those it reuses.
 */
import type { DB } from './db'

export type StudyStepState = 'waiting' | 'running' | 'done' | 'skipped' | 'failed'

interface Timed {
  state: StudyStepState
  /** When it began and ended, as far as either is known: null for a step to come, or skipped, or written before 067. */
  since: string | null
  until: string | null
}

export type StudyStep =
  | (Timed & { kind: 'harness'; how: 'pull' | 'build' })
  | (Timed & { kind: 'base' })
  | (Timed & { kind: 'tools'; repos: string[]; round: number; error: string | null })
  | (Timed & { kind: 'build'; repos: string[]; round: number; error: string | null })
  | (Timed & { kind: 'prep'; sessions: number; done: number; failed: number; before: number })
  | (Timed & {
      kind: 'runs'
      sessions: number
      configs: number
      runs: number
      done: number
      failed: number
      reused: number
    })

export interface StudySteps {
  steps: StudyStep[]
  /** Its repos asked for and never built, with nothing still being done for them: their sessions use the base image. */
  defaultImage: string[]
}

/** The providers that make a harness image (the mining service's `harness_image.BUILDS`), and those that pull one. */
const HARNESS = ['docker', 'modal']
const PULLS = ['docker']

/** A time as the page reads it; null for none, or for one it can't read (a step's own, from `steps`). */
const ms = (d: Date | string | null | undefined) => {
  const t = d ? new Date(d).getTime() : NaN
  return Number.isNaN(t) ? null : t
}
const iso = (d: Date | string | null | undefined) => {
  const t = ms(d)
  return t === null ? null : new Date(t).toISOString()
}
const live = (status: string) => status === 'queued' || status === 'running'

interface RequestRow {
  repos: string[]
  round: number
  status: 'queued' | 'running' | 'done' | 'failed'
  error: string | null
  steps: { base?: { since: string; until?: string; pulled?: boolean }; agent?: { since: string } }
  createdAt: Date
  finishedAt: Date | null
}

interface VersionRow {
  repo: string
  round: number | null
  status: 'queued' | 'running' | 'ready' | 'failed'
  error: string | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
}

interface SessionRow {
  repo: string | null
  prep: 'queued' | 'running' | 'ok' | 'failed'
  startedAt: Date | null
  finishedAt: Date | null
}

export async function studySteps(
  db: DB,
  orgId: string,
  studyId: string,
  study: { createdAt: string; configs: number },
): Promise<StudySteps> {
  const began = ms(study.createdAt)!
  const [setup, sessions, runs] = await Promise.all([
    db.get<{ provider: string }>(`SELECT provider FROM org_sandbox WHERE org_id = $1`, [orgId]),
    db.all<SessionRow>(
      `SELECT x.repo, coalesce(p.status, 'queued') AS prep, p.started_at AS "startedAt", p.finished_at AS "finishedAt"
         FROM study_sessions x
         LEFT JOIN LATERAL (SELECT status, started_at, finished_at FROM session_prep sp
                             WHERE sp.org_id = x.org_id AND sp.session_id = x.session_id
                             ORDER BY sp.version DESC LIMIT 1) p ON true
        WHERE x.org_id = $1 AND x.study_id = $2 AND x.kept`,
      [orgId, studyId],
    ),
    db.get<{
      runs: number
      done: number
      failed: number
      reused: number
      ended: number
      since: Date | null
      until: Date | null
    }>(
      `SELECT count(*)::int AS runs,
              count(*) FILTER (WHERE status IN ('ok', 'reused'))::int AS done,
              count(*) FILTER (WHERE status = 'error')::int AS failed,
              count(*) FILTER (WHERE status = 'reused')::int AS reused,
              count(*) FILTER (WHERE status NOT IN ('queued', 'running'))::int AS ended,
              min(started_at) AS since, max(finished_at) AS until
         FROM study_runs WHERE org_id = $1 AND study_id = $2`,
      [orgId, studyId],
    ),
  ])
  const steps: StudyStep[] = []
  const provider = setup?.provider ?? null

  if (provider && HARNESS.includes(provider)) steps.push(await harness(db, orgId, provider, began))

  const image = await imageSteps(db, orgId, sessions, began, provider !== null && PULLS.includes(provider))
  steps.push(...image.steps)

  // A prep made before the study began was made for another study of the session: this one never waited on it.
  const before = (s: SessionRow) => s.prep === 'ok' && (ms(s.finishedAt) ?? 0) < began
  const ours = sessions.filter((s) => !before(s))
  const ended = ours.filter((s) => s.prep === 'ok' || s.prep === 'failed')
  const prepDone = sessions.filter((s) => s.prep === 'ok').length
  const prepFailed = sessions.filter((s) => s.prep === 'failed').length
  const prepState: StudyStepState = !sessions.length
    ? 'waiting'
    : !ours.length
      ? 'skipped'
      : ended.length === ours.length
        ? prepDone
          ? 'done'
          : 'failed'
        : ours.some((s) => s.prep !== 'queued')
          ? 'running'
          : 'waiting'
  const starts = ours.map((s) => ms(s.startedAt)).filter((t): t is number => t !== null)
  steps.push({
    kind: 'prep',
    state: prepState,
    since: starts.length ? iso(new Date(Math.min(...starts))) : null,
    until:
      prepState === 'done' || prepState === 'failed'
        ? iso(new Date(Math.max(...ended.map((s) => ms(s.finishedAt) ?? 0))))
        : null,
    sessions: sessions.length,
    done: prepDone,
    failed: prepFailed,
    before: sessions.length - ours.length,
  })

  const r = runs ?? { runs: 0, done: 0, failed: 0, reused: 0, ended: 0, since: null, until: null }
  const runState: StudyStepState = !r.runs
    ? 'waiting'
    : r.reused === r.runs
      ? 'skipped'
      : r.ended === r.runs
        ? r.done
          ? 'done'
          : 'failed'
        : r.since || r.ended
          ? 'running'
          : 'waiting'
  steps.push({
    kind: 'runs',
    state: runState,
    since: iso(r.since),
    until: runState === 'done' || runState === 'failed' ? iso(r.until) : null,
    sessions: sessions.length,
    configs: study.configs,
    runs: r.runs,
    done: r.done,
    failed: r.failed,
    reused: r.reused,
  })
  return { steps, defaultImage: image.defaultImage }
}

/** The organization's harness image for its provider: the latest of its bundles, the one being made, or none yet. */
async function harness(db: DB, orgId: string, provider: string, began: number): Promise<StudyStep> {
  const row = await db.get<{
    status: 'running' | 'ok' | 'failed'
    how: 'pull' | 'build' | null
    startedAt: Date | null
    finishedAt: Date | null
  }>(
    `SELECT status, how, started_at AS "startedAt", finished_at AS "finishedAt" FROM harness_images
      WHERE org_id = $1 AND provider = $2 ORDER BY coalesce(started_at, created_at) DESC LIMIT 1`,
    [orgId, provider],
  )
  const how = row?.how ?? (PULLS.includes(provider) ? 'pull' : 'build')
  if (!row) return { kind: 'harness', how, state: 'waiting', since: null, until: null }
  // One made before 067 says nothing of when: it was there before any study that reads it.
  const earlier = row.status === 'ok' && (ms(row.finishedAt) ?? 0) < began
  if (earlier) return { kind: 'harness', how, state: 'skipped', since: null, until: null }
  return {
    kind: 'harness',
    how,
    state: row.status === 'ok' ? 'done' : row.status,
    since: iso(row.startedAt),
    until: row.status === 'running' ? null : iso(row.finishedAt),
  }
}

/**
 * The base image, the recipe agent's runs and the repos' builds, in the order they were asked for. Steps for repos
 * none of the study's sessions waited on are left out; a study whose repos were all written and built before it
 * began has them skipped. None at all when nothing was ever asked for its repos: the organization can't run the
 * agent, or its sessions start in no repo.
 */
async function imageSteps(
  db: DB,
  orgId: string,
  sessions: SessionRow[],
  began: number,
  pulls: boolean,
): Promise<{ steps: StudyStep[]; defaultImage: string[] }> {
  const repos = [...new Set(sessions.map((s) => s.repo).filter((r): r is string => !!r))].sort()
  if (!repos.length) return { steps: [], defaultImage: [] }
  const [requests, versions] = await Promise.all([
    db.all<RequestRow>(
      `SELECT repos, round, status, error, steps, created_at AS "createdAt", finished_at AS "finishedAt"
         FROM recipe_requests WHERE org_id = $1 AND repos ?| $2::text[] ORDER BY created_at, id`,
      [orgId, repos],
    ),
    db.all<VersionRow>(
      `SELECT repo, round, status, error, created_at AS "createdAt", started_at AS "startedAt",
              finished_at AS "finishedAt"
         FROM sandbox_recipes WHERE org_id = $1 AND repo = ANY($2::text[]) ORDER BY created_at, version`,
      [orgId, repos],
    ),
  ])

  // Until when a row could hold up a repo's preps: its first prep this study began. Rows made after held none.
  const until = new Map<string, number>()
  for (const repo of repos) {
    const of = sessions.filter((s) => s.repo === repo)
    const waited = of.filter((s) => !(s.prep === 'ok' && (ms(s.finishedAt) ?? 0) < began))
    if (!waited.length) {
      until.set(repo, -Infinity) // every one prepped for another study: nothing waited
      continue
    }
    const starts = waited.map((s) => ms(s.startedAt)).filter((t): t is number => t !== null && t >= began)
    until.set(repo, starts.length ? Math.min(...starts) : Infinity)
  }
  const held = (repo: string, row: { createdAt: Date; status: string }) => {
    const at = ms(row.createdAt)!
    return (at >= began || live(row.status)) && at < (until.get(repo) ?? -Infinity)
  }

  const ours: Array<{ at: number; step: StudyStep }> = []
  let base: StudyStep | null = null
  for (const q of requests) {
    const named = q.repos.filter((r) => repos.includes(r)).sort()
    if (!named.some((r) => held(r, q))) continue
    const s = q.steps ?? {}
    if (pulls && !base) {
      base = s.base
        ? {
            kind: 'base',
            state: !s.base.until ? (live(q.status) ? 'running' : 'failed') : s.base.pulled ? 'done' : 'skipped',
            since: s.base.pulled === false ? null : iso(s.base.since),
            until: s.base.pulled === false ? null : iso(s.base.until),
          }
        : live(q.status)
          ? { kind: 'base', state: 'waiting', since: null, until: null }
          : null
    }
    const state: StudyStepState =
      q.status === 'failed' ? 'failed' : q.status === 'done' ? 'done' : s.agent ? 'running' : 'waiting'
    ours.push({
      at: ms(q.createdAt)!,
      step: {
        kind: 'tools',
        state,
        since: iso(s.agent?.since),
        until: state === 'done' || state === 'failed' ? iso(q.finishedAt) : null,
        repos: named,
        round: q.round,
        error: q.error,
      },
    })
  }
  for (const v of versions) {
    if (!held(v.repo, v)) continue
    const state: StudyStepState =
      v.status === 'ready' ? 'done' : v.status === 'failed' ? 'failed' : v.status === 'running' ? 'running' : 'waiting'
    ours.push({
      at: ms(v.createdAt)!,
      step: {
        kind: 'build',
        state,
        since: iso(v.startedAt),
        until: state === 'done' || state === 'failed' ? iso(v.finishedAt) : null,
        repos: [v.repo],
        round: v.round ?? 1,
        error: v.error,
      },
    })
  }
  ours.sort((a, b) => a.at - b.at)

  const ready = new Set(versions.filter((v) => v.status === 'ready').map((v) => v.repo))
  const busy = (repo: string) =>
    requests.some((q) => q.repos.includes(repo) && live(q.status)) ||
    versions.some((v) => v.repo === repo && live(v.status))
  const asked = (repo: string) => requests.some((q) => q.repos.includes(repo))
  const defaultImage = repos.filter((r) => asked(r) && !ready.has(r) && !busy(r))

  if (ours.length) return { steps: [...(base ? [base] : []), ...ours.map((o) => o.step)], defaultImage }
  // Nothing done for them while the study waited: written and built before it began, or never.
  const before = repos.filter((r) => asked(r) || versions.some((v) => v.repo === r))
  if (!before.length) return { steps: [], defaultImage }
  const skipped = (kind: 'base') => ({ kind, state: 'skipped' as const, since: null, until: null })
  const built = before.filter((r) => ready.has(r))
  return {
    steps: [
      ...(pulls ? [skipped('base')] : []),
      { kind: 'tools', state: 'skipped', since: null, until: null, repos: before, round: 1, error: null },
      ...(built.length
        ? [
            {
              kind: 'build' as const,
              state: 'skipped' as const,
              since: null,
              until: null,
              repos: built,
              round: 1,
              error: null,
            },
          ]
        : []),
    ],
    defaultImage,
  }
}
