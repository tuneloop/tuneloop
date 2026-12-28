/**
 * A study's steps, in order, as its page lists them (docs/internal/studies.md, "A study's steps"; AL-295): the harness image,
 * the base image, the recipe agent's run and each repo's image build (docs/internal/sandbox-images.md), its sessions' preps,
 * its runs, then their pairwise judging (AL-296). Each says whether it is to come, running, done, failed, or skipped,
 * and when it ran.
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
 * - the builds: each version of those repos, by the same rule, from its claim (`started_at`); and while the agent
 *   still works on a repo, the build its version will be, to come;
 * - the preps: each kept session's latest prep; one that ended before the study began was made for another;
 * - the runs: `study_runs`, its own and those it reuses;
 * - the judging: `study_comparisons`, its own (migration 068 times them) and those between two runs it reads that
 *   an earlier study queued, which it never queues again (the mining service's `judged`).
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
  /** `provider`: where it is kept, this machine's Docker or the organization's Modal workspace. */
  | (Timed & { kind: 'harness'; how: 'pull' | 'build'; provider: string })
  | (Timed & { kind: 'base' })
  | (Timed & { kind: 'tools'; repos: string[]; round: number; error: string | null })
  /** `unbuilt`: its recipe adds nothing to the base image, whose image is then the base itself (AL-299). */
  | (Timed & { kind: 'build'; repos: string[]; round: number; error: string | null; unbuilt: boolean })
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
  | (Timed & { kind: 'judging'; comparisons: number; done: number; failed: number; reused: number })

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
  /** Ready with the base as its image: nothing to build (the mining service's `recipe.changes_the_image`). */
  unbuilt: boolean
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
  study: { createdAt: string; configs: number; status: string },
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
  steps.push(await judging(db, orgId, studyId, study.status))
  return { steps, defaultImage: image.defaultImage }
}

/**
 * The pairwise judging of its runs: its own comparisons, cancelled ones aside, and each pair it reads that another
 * live study judged or is judging, which it waits on rather than queue again, as the mining service's `judged` reads
 * them: two graded runs (`ok`, scored) it reads, its own or those it reuses. Sessions are queued as their own runs end
 * while the study still runs (AL-368), so judging is `running` once a comparison of its own has begun and does not end
 * until the study has moved past `running` (including after sessions or configs are added, AL-286).
 */
async function judging(db: DB, orgId: string, studyId: string, status: string): Promise<StudyStep> {
  const rows = await db.all<{
    own: boolean
    runA: string
    runB: string
    status: 'queued' | 'running' | 'ok' | 'error'
    startedAt: Date | null
    finishedAt: Date | null
  }>(
    `WITH mine AS (
       SELECT u.id FROM study_runs x JOIN study_runs u ON u.org_id = x.org_id AND u.id = coalesce(x.reuses, x.id)
        WHERE x.org_id = $1 AND x.study_id = $2 AND u.status = 'ok' AND u.score IS NOT NULL)
     SELECT j.study_id = $2 AS own, j.run_a AS "runA", j.run_b AS "runB", j.status, j.started_at AS "startedAt",
            j.finished_at AS "finishedAt"
       FROM study_comparisons j JOIN studies js ON js.org_id = j.org_id AND js.id = j.study_id
      WHERE j.org_id = $1
        AND (j.study_id = $2 AND j.status <> 'cancelled'
             OR j.study_id <> $2 AND (j.status = 'ok'
                  OR j.status IN ('queued', 'running') AND js.status IN ('selecting', 'running', 'judging'))
                AND j.run_a IN (SELECT id FROM mine) AND j.run_b IN (SELECT id FROM mine))
      ORDER BY j.created_at, j.id`,
    [orgId, studyId],
  )
  const pair = (j: { runA: string; runB: string }) => [j.runA, j.runB].sort().join(' ')
  const own = rows.filter((j) => j.own)
  const ownPairs = new Set(own.map(pair))
  // A pair judged before, once, however many studies judged it: done once any of them is.
  const before = new Map<string, boolean>()
  for (const j of rows) {
    if (j.own || ownPairs.has(pair(j))) continue
    before.set(pair(j), (before.get(pair(j)) ?? false) || j.status === 'ok')
  }
  const reusedDone = [...before.values()].filter(Boolean).length
  const ownEnded = own.filter((j) => j.status === 'ok' || j.status === 'error')
  const comparisons = own.length + before.size
  const done = own.filter((j) => j.status === 'ok').length + reusedDone
  const failed = own.filter((j) => j.status === 'error').length
  const ended = ownEnded.length + reusedDone
  const starts = own.map((j) => ms(j.startedAt)).filter((t): t is number => t !== null)
  const state: StudyStepState =
    status === 'selecting' || status === 'running'
      ? starts.length || ownEnded.length
        ? 'running'
        : 'waiting'
      : !comparisons
        ? status === 'done'
          ? 'skipped'
          : 'waiting'
        : ended === comparisons
          ? !own.length
            ? 'skipped'
            : done
              ? 'done'
              : 'failed'
          : starts.length || ownEnded.length
            ? 'running'
            : 'waiting'
  const ends = ownEnded.map((j) => ms(j.finishedAt)).filter((t): t is number => t !== null)
  return {
    kind: 'judging',
    state,
    since: state !== 'waiting' && state !== 'skipped' && starts.length ? iso(new Date(Math.min(...starts))) : null,
    until: (state === 'done' || state === 'failed') && ends.length ? iso(new Date(Math.max(...ends))) : null,
    comparisons,
    done,
    failed,
    reused: before.size,
  }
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
  if (!row) return { kind: 'harness', how, provider, state: 'waiting', since: null, until: null }
  // One made before 067 says nothing of when: it was there before any study that reads it.
  const earlier = row.status === 'ok' && (ms(row.finishedAt) ?? 0) < began
  if (earlier) return { kind: 'harness', how, provider, state: 'skipped', since: null, until: null }
  return {
    kind: 'harness',
    how,
    provider,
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
              finished_at AS "finishedAt", coalesce(status = 'ready' AND image_ref = base_image, false) AS unbuilt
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
    // While the agent works, the build each repo's version will have, to come (AL-296). The agent writes its
    // versions as the request ends, so a version made since the request is that build, read before the request's end.
    if (!live(q.status)) continue
    for (const repo of named) {
      if (!held(repo, q) || versions.some((v) => v.repo === repo && ms(v.createdAt)! >= ms(q.createdAt)!)) continue
      ours.push({
        at: ms(q.createdAt)!,
        step: {
          kind: 'build',
          state: 'waiting',
          since: null,
          until: null,
          repos: [repo],
          round: q.round,
          error: null,
          unbuilt: false,
        },
      })
    }
  }
  for (const v of versions) {
    if (!held(v.repo, v)) continue
    const state: StudyStepState = v.unbuilt
      ? 'skipped'
      : v.status === 'ready'
        ? 'done'
        : v.status === 'failed'
          ? 'failed'
          : v.status === 'running'
            ? 'running'
            : 'waiting'
    ours.push({
      at: ms(v.createdAt)!,
      step: {
        kind: 'build',
        state,
        since: v.unbuilt ? null : iso(v.startedAt),
        until: state === 'done' || state === 'failed' ? iso(v.finishedAt) : null,
        repos: [v.repo],
        round: v.round ?? 1,
        error: v.error,
        unbuilt: v.unbuilt,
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
  // Each repo's current version (its latest ready one): built, or the base itself.
  const current = new Map(versions.filter((v) => v.status === 'ready').map((v) => [v.repo, v]))
  const built = before.filter((r) => ready.has(r))
  const builds = [false, true]
    .map((unbuilt) => ({ unbuilt, repos: built.filter((r) => current.get(r)!.unbuilt === unbuilt) }))
    .filter((b) => b.repos.length)
    .map(({ unbuilt, repos }) => ({
      kind: 'build' as const,
      state: 'skipped' as const,
      since: null,
      until: null,
      repos,
      round: 1,
      error: null,
      unbuilt,
    }))
  return {
    steps: [
      ...(pulls ? [skipped('base')] : []),
      { kind: 'tools', state: 'skipped', since: null, until: null, repos: before, round: 1, error: null },
      ...builds,
    ],
    defaultImage,
  }
}
