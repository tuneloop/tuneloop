/**
 * Studies (docs/internal/studies.md), in the gateway's `studies`, `study_configs`,
 * `study_sessions` and `study_runs` (repo-root migrations/049_studies.sql).
 *
 * A study is made here in one go: its rule checked, expanded into configs
 * (`study-rule.ts`), and every config's routing draft validated by the
 * gateway before anything is written. Then the drafts, the study and its
 * configs are written in one transaction, so a refusal at any point leaves
 * nothing behind.
 *
 * - **A config stands alone**: the rule's entries and Everything else, with
 *   the published block's settings. None of the published lists are in it.
 * - **A config of one model runs as that model**, as a one-model baseline
 *   does: a rule with no entries makes no draft. A study of models alone
 *   against a one-model baseline (docs/internal/local-session-import.md, piece 9) so
 *   needs no published routing, no classifier and no validator.
 * - **The base routing is a current-routing baseline's**: the published
 *   routing, with its lists replaced by the study's own when it gives them
 *   (subscription models swapped for ones the Mining key is served). It is
 *   the baseline's draft, and a combination whose routing is the base's is
 *   that baseline, so it is not made twice. A one-model baseline has no base,
 *   and no draft for one.
 * - **Every model in every list a run routes on must be one the Mining key is
 *   served**, the base's included when it is the baseline: runs call on that
 *   key alone.
 * - **Sessions chosen by hand** (AL-258) are written with the study,
 *   unlabelled, and refused first when a study can't run one. They run
 *   wherever they started, touched by the rule or not; the range is for the
 *   sessions it picks at random besides, of which it may want none.
 * - **Nothing runs here.** The mining service claims the study, picks and
 *   preps its sessions and queues their runs; the replay loop runs them.
 *   Cancelling stops what hasn't started, and retires the study's drafts.
 * - **A study can be added to** (AL-286): more sessions, or more configs,
 *   unless it was cancelled or failed. Either sends it back to picking, where
 *   the mining service keeps the new sessions and queues every run a kept
 *   session lacks, then runs, judges the pairs not judged yet and rates it
 *   again. Configs are refused for a study whose runs were made at older prep
 *   or grade versions than the mining service runs now (`mining_versions`).
 * - **A run another study made of a kept session the same way is reused**
 *   (AL-245), unless the study is forced to run them all again: each config
 *   carries its identity (`configIdentity`) for the mining service's keep to
 *   match on, and a (session, config) it reuses reads that run, fixed when
 *   it was kept.
 *
 * Every query is scoped by organization as well as by id.
 */
import { createHash } from 'node:crypto'
import { ValidatorUnavailable, type SignalMethod, type ValidationError, type Validator } from '@tuneloop/cp-config'
import { readSignals } from './config-signals'
import type { DB } from './db'
import { githubConnection } from './github'
import { studySteps, type StudySteps } from './study-steps'
import { checkRubrics, withEdits, type RubricEdits, type StudyRubrics } from './study-rubrics'
import { hasImportedRepo } from './repo-bundles'
import { newStudyConfigId, newStudyId } from './ids'
import { REBUILT, sessionTitle, visibleSql, type SessionVisibility } from './sessions'
import { FROM_SIDE, HARNESSES, MAX_PARALLEL, ratingsOf, type CellCheck, type Ratings } from './replay'
import {
  RoutingDraftRefused,
  draftBase,
  insertRoutingDraft,
  validateRoutingDraft,
  type DraftBase,
  type ValidatedDraft,
} from './routing-drafts'
import { miningModels, sandboxSetup } from './sandbox'
import { setOnboardingStatus } from './onboarding'
import {
  DEFAULT_MAX_MESSAGES,
  MAX_NON_ADMIN_ACTIVE_STUDIES,
  MAX_NON_ADMIN_STUDY_RUNS,
  MAX_STUDY_CONFIGS,
  MAX_STUDY_MESSAGES,
  MAX_STUDY_RUNS,
  checkStudyRule,
  effortLabel,
  expandStudy,
  meanSessionCost,
  routesBySignals,
  sameAsBaseline,
  estimateOf,
  configModels,
  REPLAY_FACTOR,
  priceRatio,
  priceRatios,
  plannedMix,
  type TokenKinds,
  type TokenMix,
  replayFactor,
  unservedModels,
  type Baseline,
  type Choice,
  type RoutingBlock,
  type StudyBase,
  type StudyEffort,
  type StudyEfforts,
  type StudyEstimate,
  type StudyRule,
} from './study-rule'

export type StudyStatus = 'selecting' | 'running' | 'judging' | 'done' | 'failed' | 'cancelled'

/** A replay run's settings, without effort: that is each config's own (`StudyConfig.effort`, AL-270). */
export interface StudySettings {
  /** Runs it runs at once. */
  parallel: number
  /** The support agents' gateway models. */
  grader: string
  simulator: string
  environment: string
  /**
   * What its grader and judge are told and asked (`study-rubrics.ts`), fixed when it was made; left out for a study
   * made while the mining service had written no defaults, which its replay loop gives them as it starts.
   */
  rubrics?: StudyRubrics
  /** Non-admin creator scope (`{ userId, teamId }`), restricting random session picks. */
  scope?: SessionVisibility
}

export type StudyBaseline = Baseline

export interface StudyConfig {
  id: string
  role: 'baseline' | 'candidate'
  label: string
  /** The draft it runs on; null for a config of one model. */
  draftId: string | null
  /** The model it runs as, a one-model baseline's or a config's of a rule with no entries; null for a draft. */
  model: string | null
  /** The model id its runs name: the draft's served id, or the model. */
  servedAs: string
  /** What each entry took, of the rule it was made from; null for the baseline. */
  choice: Choice | null
  /** The effort its runs start their harness with (AL-270); null is the harness's own. */
  effort: StudyEffort | null
  /**
   * Its draft's lists, its default and its rules, which the Add configs dialog leaves out a config the study
   * runs already by; null for a config of one model.
   */
  lists: StudyBase | null
}

export interface StudySession {
  sessionId: string
  /** Whether this viewer may inspect the session's prompts, patches, and replay runs (`canOpenSession`). */
  openable: boolean
  /** Its title, else its first prompt (`sessionTitle`); null when `!openable`. */
  title: string | null
  firstPrompt: string | null
  harness: string
  repo: string | null
  startedAt: string | null
  /** Chosen by hand when the study was made (AL-258), not picked at random: kept whether or not the rule touches it. */
  chosen: boolean
  turns: number | null
  touched: number | null
  /** Its prep (the session snapshot and what its runs read): queued until the mining service takes it up. */
  prep: 'queued' | 'running' | 'ok' | 'failed'
  prepError: string | null
  /** The step its prep is on, while it runs (AL-274); null otherwise. */
  prepProgress: StudyPrepProgress | null
  /**
   * What its prep's reference holds, as the study page marks it: how many checkouts its calls changed and files
   * across them, why it is empty, and its flags. Null until a prep that made one.
   */
  reference: {
    checkouts: number
    files: number
    empty: string | null
    flags: Array<{ kind: string; why: string | null }>
  } | null
  /** Each config's run, by config id. */
  runs: Record<string, StudyRunSummary>
}

/**
 * The step a running prep is on, as its worker last wrote it (`study/prep.py` `Steps`): as each step starts, and
 * every 30 seconds after whether or not it changed, so an `at` gone stale says the worker has stopped.
 */
export interface StudyPrepProgress {
  /** snapshot, classify, draft, reference or decisions. */
  step: string
  /** When the step began. */
  since: string | null
  /** When the worker wrote it. */
  at: string
}

/**
 * A gate that would drop a task, met by a whole session and recorded, never
 * acted on (`snapshot.verdict`): `misfit`, `diverged`, `unlanded`,
 * `unreplayable`, `still_wrong` or `start_missing`, with what it found; or a
 * session's own: `missing_ref` (refs its git commands name that its snapshot
 * lacks), `uncovered` (its reference holds too little of what its branches on
 * GitHub changed in its time), `unmirrored_repo` (folders it ran git in that no
 * mirror holds, so its snapshot lacks them).
 */
export interface StudyFlag {
  kind: string
  why: string
  /** The steps it found (misfit, diverged, missing_ref): at most twelve. */
  steps?: Array<{ n: number | string; turn: number; kind: string; path?: string; command?: string; why?: string }>
  /** The calls left out (unreplayable). */
  calls?: Array<{ turn: number; agent: string; tool: string; why: string }>
  /** The files still wrong (still_wrong). */
  files?: string[]
  /** The refs git said it lacks, as the commands named them (missing_ref). */
  refs?: string[]
  /** The folders it ran git in that no mirror holds (unmirrored_repo). */
  folders?: string[]
  /** The landed share and the changed lines it is of (unlanded), or the covered share and its lines (uncovered). */
  kept?: number | null
  lines?: number | null
}

/**
 * One branch's patch in a session's reference (or a detached checkout's):
 * where it is and what it was diffed from. The patch itself is read by
 * itself, by its place.
 */
export interface StudyReferencePatch {
  /**
   * The repo it is of, `owner/name`: a session can change several (AL-223). Null on a prep from before patches
   * named theirs.
   */
  repo: string | null
  /** The checkout that has it when the replay ended, as on the developer's machine; null for a branch none has. */
  checkout: string | null
  /** The branch; null for a checkout with a detached HEAD. */
  branch: string | null
  /**
   * Where the session's own commits on it begin: `start`, its tip when the session started; `made`, the commit it
   * was made at; `upstream`, a commit from origin it took in later (a merge, a pull or a rebase).
   */
  from: 'start' | 'made' | 'upstream'
  /** That commit. */
  base: string | null
  files: string[]
  /** How much of the patch a commit also holds (`kept` of `lines`), or why that couldn't be checked. */
  evidence: { kept: number | null; lines?: number; why?: string } | null
  filesWithoutEvidence: string[]
}

/**
 * A kept session's reference, for its page: the prod session's own changes,
 * rebuilt by replaying its whole main thread from where it started, as a
 * patch per branch its calls moved (the most changed first). What a run
 * is graded against, all of it.
 */
export interface StudySessionReference {
  patches: StudyReferencePatch[]
  /** Why there is no patch: its calls changed nothing. Null when there is one. */
  empty: string | null
  flags: StudyFlag[]
  /** The replay: steps by kind and status, its first divergences, how long it took. */
  summary: Record<string, unknown>
}

/** A session's run under one config, as the study and session pages list it. */
export interface StudyRunSummary {
  id: string
  status: string
  /** Why it stopped; an error's is its error, as a cell's is. */
  reason: string | null
  seconds: number | null
  /** The candidate's calls, the simulated user's and environment agent's together, and the grader's. */
  costs: { agent: number; support: number; grade: number }
  /** Its grade (`study/grade.py`); null when it has none yet, or its grader gave no answer. */
  score: number | null
  verdict: string | null
  /** The study that made it, when this study reuses it (AL-245); null for the study's own. */
  reusedFrom: { studyId: string; studyLabel: string } | null
  /** What it is doing, while it runs (AL-268); null otherwise. */
  progress: StudyRunProgress | null
}

/**
 * What a running run is doing, as its worker last wrote it (`replay/cell.py` `Progress`): as each phase starts, and
 * every 30 seconds after whether or not it changed, so an `at` gone stale says the worker has stopped.
 */
export interface StudyRunProgress {
  /** setup, agent, simulator (deciding what follows an agent run), verifier or grader. */
  phase: string
  /** In an agent or simulator phase: the agent run, and the session's user message it is on of how many. */
  agentRun: number | null
  message: number | null
  messages: number | null
  /** The model calls the relay passed on in the phase: its agent run's, or the grader's; null in one with none. */
  calls: number | null
  /** When the latest relayed call came, in any phase. */
  lastCallAt: string | null
  /** Every model call the run has made so far, the agent's and the grader's (AL-297). */
  modelCalls: number | null
  /** The environment agent's answers so far. */
  answers: number
  /** When this attempt began. */
  since: string | null
  /** When the worker wrote it. */
  at: string
}

/** One of a session's decisions (`study/decisions.py`), which every run of it is graded against. */
export interface StudyDecision {
  id: string
  /** The turn of the session it was made in, as the grader's `session.txt` numbers them. */
  turn: number | null
  decided: string
  made: 'unprompted' | 'reply'
}

/** One judge's verdict on a run, from its side: it was A or B, and the judge preferred it clearly, slightly, not at
 *  all (`tie`), or the other (`slightly_other`, `clearly_other`). */
export interface StudyRunComparison {
  id: string
  /** The study that judged it: the run's own, or one that reuses the run (AL-245). Sides are its configs. */
  study: { id: string; label: string }
  other: { config: string; label: string; run: string }
  side: 'A' | 'B'
  preference: string | null
  criteria: Record<string, { preference: string | null; evidence: string | null }> | null
  analysis: string | null
  judgeModel: string
}

/** A config's own numbers over its graded runs: one per session. */
export interface StudyConfigStat {
  config: string
  sessions: number
  meanScore: number | null
  costPerSession: number | null
  secondsPerSession: number | null
}

/** What judging and rating a study's runs come to. */
export interface StudyResults {
  /** The latest ratings of its pool (`study:<id>`): {metric: {scope: {config: rating}}}, overall only. */
  ratings: Ratings
  stats: StudyConfigStat[]
}

/** Sibling run on the same study and session, for switching models/configs on the run page. */
export interface StudyRunSibling {
  configId: string
  role: 'baseline' | 'candidate'
  label: string
  position: number
  runId: string | null
  status: string | null
  score: number | null
  verdict: string | null
}

/** Top candidate headline for a rated study in `listStudies`. */
export interface StudyListOutcome {
  label: string
  call: 'better' | 'worse' | 'unclear'
  gap: number
  savings: number | null
}

/** One run, for its page: what it ran, how it ended, and what it kept (`replay/cell.py`). */
export interface StudyRunResult {
  id: string
  studyId: string
  studyLabel: string
  sessionId: string
  /** The session's title, else its first prompt (`sessionTitle`). */
  title: string | null
  firstPrompt: string | null
  repo: string | null
  harness: string
  config: Pick<StudyConfig, 'id' | 'role' | 'label' | 'servedAs'>
  status: string
  stoppedReason: string | null
  error: string | null
  seconds: number | null
  costs: { agent: number; support: number; grade: number }
  score: number | null
  verdict: string | null
  /** The grade's gates and criteria, as a cell's are. */
  checks: CellCheck[]
  startedAt: string | null
  finishedAt: string | null
  /** The study's support models. */
  settings: StudySettings
  /** What the run kept: runs, simulator, environment, verifier, settings, grade. */
  detail: Record<string, unknown>
  /** The names of its blobs; read one by name. */
  blobs: string[]
  /** Its session's decisions, from its latest prep made (a run only ever reads a made one): what its grade marks. */
  decisions: StudyDecision[]
  /** The judge's verdicts on it against the study's other configs' runs of the session. */
  comparisons: StudyRunComparison[]
  /** All configs of the viewing study on this session, in position order. */
  siblings: StudyRunSibling[]
  /** What it is doing, while it runs (AL-268); null otherwise. */
  progress: StudyRunProgress | null
  /** Its latest model calls, oldest first, while it runs (AL-297); null otherwise, when its transcript has them. */
  recentCalls: StudyRunCall[] | null
}

/**
 * One model call of a running run, as its worker last wrote it (`replay/cell.py` `Progress`): one step of the agent's
 * loop, or of its grader's. What it asked for is read from its reply as the relay passed it on (`replay/tap.py`).
 */
export interface StudyRunCall {
  at: string
  /** None while it is answered. */
  ended: string | null
  /** The session's message it was on, for the agent's; null for the grader's. */
  message: number | null
  grader: boolean
  /** The gateway's; null until it answers. */
  status: number | null
  /** Why its answer broke off, or the error its stream ended in. */
  error: string | null
  /** The tools its reply called, each by the input that names its target. */
  tools: Array<{ name: string; input: string | null }>
  /** The first line of its reply's text. */
  text: string | null
  outputTokens: number | null
}

export interface StudyListItem {
  id: string
  label: string
  status: StudyStatus
  rule: StudyRule
  baselineModel: string | null
  configs: number
  /** Its candidate configs' labels, in order: what it tries against the baseline. */
  tries: string[]
  /** Those it was given by hand and those it picks at random, together. */
  sessionsWanted: number
  /** Those it was given by hand (AL-258). */
  sessionsChosen: number
  sessionsKept: number
  /** A run per kept session and config, its own or one it reuses. */
  runs: number
  /** Those ended `ok`, the reused included. */
  runsDone: number
  runsFailed: number
  /** Those it reads from another study's run of the session made the same way: not run, not paid for (AL-245). */
  runsReused: number
  /** The runs' calls (the candidate's, the support agents', the grader's), the judge's and the labelling, so far. */
  spentUsd: number
  createdAt: string
  /** Best candidate's summary once rated; null until rated. */
  outcome: StudyListOutcome | null
}

export interface Study extends Omit<StudyListItem, 'configs'> {
  /** The base routing's draft, which a current-routing baseline runs; null with a one-model baseline. */
  baseDraftId: string | null
  /** Skip random picks longer than this many user messages; null when turned off or when no random sessions were sampled. */
  maxMessages: number | null
  since: string | null
  until: string | null
  settings: StudySettings
  /** Every run made again, none reused (AL-245). */
  force: boolean
  shortReason: string | null
  error: string | null
  selectCostUsd: number
  finishedAt: string | null
  createdBy: string
  configs: StudyConfig[]
  sessions: StudySession[]
  /** Sessions labelled so far, kept or not. */
  sessionsLabelled: number
  /** Sessions labelled and not kept, by why. */
  dropped: Record<string, number>
  /** What it has spent and what its runs still to make will cost (`estimateStudy`). */
  estimate: StudyEstimate
  /** What one of its sessions cost, on average: the kept ones', or before any, the chosen's and the range's. */
  meanSessionUsd: number | null
  /** The tokens of the sessions that mean is over. */
  sessionMix: TokenMix
  /** Its comparisons so far: queued or done, judged, failed, and what the judge spent. */
  judging: { comparisons: number; judged: number; failed: number; costUsd: number }
  results: StudyResults
  /** Its steps, in order (AL-295): the images it needs, its sessions' preps, its runs; each with when it ran. */
  steps: StudySteps
}

/** What the New study dialog is offered. */
export interface StudyOptions {
  signals: PoolSignal[]
  models: string[]
  /** The published routing's lists, which a current-routing baseline runs unless the study gives its own; null when it does not route. */
  base: StudyBase | null
  defaults: {
    parallel: number
    support: Pick<StudySettings, 'grader' | 'simulator' | 'environment'> | null
    /** The grading and judging a study starts from: the mining service's, null until its replay loop has started. */
    rubrics: StudyRubrics | null
  }
  /** Sessions in the range a study could pick, and their mean cost. */
  sessions: { pickable: number; meanCostUsd: number | null }
  /**
   * The estimate's other parts: the support agents' and grading's means per study run so far, what a replay costs
   * of its original (`replayFactor`), what each model charges for one token of each kind (one without a price is
   * left out), and the tokens of the range's sessions.
   */
  planning: {
    gradeUsd: number | null
    replayUsd: number | null
    replayFactor: number
    prices: Record<string, TokenKinds>
    rangeMix: TokenMix
  }
  limits: { configs: number; runs: number }
  /** What the organization must do before any study, or null. */
  unready: string | null
  /** What else a study that routes by signals, or runs the current routing, needs (`routesBySignals`), or null. */
  unreadySignals: string | null
}

/** What a study can be added to with (AL-286): the New study dialog's options, over the study's own range. */
export interface StudyAddOptions extends StudyOptions {
  /** Sessions in its range it has not picked yet: the most it can add at random, before the rule's touch. */
  sessionsLeft: number
  /** Message counts of sessions previously skipped only for length (`dropped = 'too_long'`). */
  tooLongTurns: number[]
  /** Why configs can't be added to it, or null. */
  configsRefused: string | null
}

export interface NewStudy {
  orgId: string
  label: string
  rule: StudyRule
  /** The lists a current-routing baseline runs, in place of the published routing's; null keeps those. Refused with a one-model baseline. */
  base: StudyBase | null
  baseline: StudyBaseline
  /** How many it picks at random from the range, besides those chosen: none, when they are all its sessions. */
  sessions: number
  /** Skip random picks longer than this many user messages; null disables the cap; omitted defaults to 15 when `sessions > 0`. */
  maxMessages?: number | null
  /** Sessions chosen by hand (AL-258), anywhere in time: kept whether or not the rule touches them. */
  chosen?: string[]
  since: Date | null
  until: Date | null
  /** Any left out: the organization's mining model, and its `max_sandboxes`. */
  settings: Partial<Omit<StudySettings, 'rubrics'>>
  /** Its grading and judging criteria as the user edited them; left out, the mining service's defaults. */
  rubrics?: RubricEdits
  /** The baseline's effort and the candidates' (AL-270); left out, the harness's own. */
  effort?: Partial<StudyEfforts>
  /** Run every config of every session again, reusing no earlier study's run (AL-245). */
  force?: boolean
  createdBy: string
  /** Non-admin creator visibility, scoping chosen validation and random session picks. */
  visibleTo?: SessionVisibility
}

/** Why a study could not be made: a 400 for what was asked, a 409 for what the organization must do first, a 422 for a config the gateway refused. */
export class StudyRefused extends Error {
  constructor(
    readonly status: 400 | 409 | 422,
    message: string,
    readonly errors: ValidationError[] = [],
  ) {
    super(message)
    this.name = 'StudyRefused'
  }
}

const NOT_PUBLISHED = 'Publish a configuration before making a study: its runs call models through your providers.'
const NO_ROUTING =
  'Your published configuration does not route: a study that routes by signals, or runs the current routing, is made from its routing.'
const NO_CLASSIFIER =
  'Your published configuration has no classifier: a study that routes by signals picks the sessions its rule touches by labelling their turns with it.'
const NO_SETUP =
  'Choose where replay sandboxes run, and a preparation & grading model, above the studies before starting one.'
const NO_RUBRICS =
  'The grading defaults aren’t there yet: they are written when the mining service starts. Make the study with the defaults, or try again once it has started.'
const NO_MINING_MODEL =
  'Choose a preparation & grading model in the sandbox setup above the studies before starting one.'
const NO_REPOS =
  'Import a session repository (Sessions → Import transcripts) or connect the GitHub App (Settings → GitHub) before starting a study.'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** JSON with every object's keys in order, so that equal values are equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isObject(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** A rule as compared: its match's values a set, each in order. */
function ruleAsCompared(rule: unknown): unknown {
  if (!isObject(rule) || !isObject(rule.match)) return rule
  const match = Object.fromEntries(
    Object.entries(rule.match).map(([k, v]) => [k, Array.isArray(v) ? [...new Set(v.map(String))].sort() : v]),
  )
  return { ...rule, match }
}

/**
 * What a config routes by, whichever study made it (AL-245): `model:<model>`
 * for a one-model baseline, else `routing:` and the hash of its draft's
 * compiled routing without the id it is served under, its rules in any order
 * (the narrowest match wins). The mining service's keep reuses another
 * study's run of the session for a config with the same identity, when the
 * rest of what makes a run matches (migrations/056_study_run_reuse.sql). An
 * effort it has follows, `|effort:<rung>` (AL-270); one at the harness's own
 * has none, the identity every config had before.
 */
export function configIdentity(
  config: { model: string } | { routing: Record<string, unknown> },
  effort: StudyEffort | null = null,
): string {
  const suffix = effort ? `|effort:${effort}` : ''
  if ('model' in config) return `model:${config.model}${suffix}`
  const { model_id: _served, ...routing } = config.routing
  if (Array.isArray(routing.rules)) {
    routing.rules = routing.rules
      .map(ruleAsCompared)
      .map((r) => [canonical(r), r] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, r]) => r)
  }
  return `routing:${createHash('sha256').update(canonical(routing)).digest('hex')}${suffix}`
}

async function readiness(db: DB, orgId: string) {
  const [published, setup, github, imported] = await Promise.all([
    db.get<{ compiled: Record<string, unknown> }>(
      `SELECT v.compiled FROM organizations o
         JOIN org_config_versions v ON v.org_id = o.id AND v.version = o.active_config_version
        WHERE o.id = $1`,
      [orgId],
    ),
    sandboxSetup(db, orgId),
    githubConnection(db, orgId),
    hasImportedRepo(db, orgId),
  ])
  const routing = isObject(published?.compiled.routing) ? (published!.compiled.routing as RoutingBlock) : null
  // What every study needs: providers to call, a sandbox and the mining model to run on, and repos to start from.
  const why = !published
    ? NOT_PUBLISHED
    : !setup
      ? NO_SETUP
      : !setup.miningModel || !setup.hasMiningKey
        ? NO_MINING_MODEL
        : !github?.installed && !imported
          ? NO_REPOS
          : null
  // Signal-routed studies need a published classifier to label turns (live
  // auto-routing need not be turned on yet unless the baseline is current routing).
  const signalsWhy = !published ? NOT_PUBLISHED : !isObject(published.compiled.classifier) ? NO_CLASSIFIER : null
  return { why, signalsWhy, setup, routing }
}

type Pricer = Pick<Validator, 'price'>

type MixRow = Record<'usd' | 'input' | 'output' | 'cacheRead' | 'cacheCreate5m' | 'cacheCreate1h', string | null>

const TOKEN_COLUMNS: Record<keyof TokenKinds, string> = {
  input: 'tok_input',
  output: 'tok_output',
  cacheRead: 'tok_cache_read',
  cacheCreate5m: 'tok_cache_create_5m',
  cacheCreate1h: 'tok_cache_create_1h',
}

/** A `TokenMix` over the `sessions` rows `s`. */
const MIX = `sum(s.cost_usd) AS usd, ${Object.entries(TOKEN_COLUMNS)
  .map(([as, column]) => `sum(s.${column}) FILTER (WHERE s.cost_usd IS NOT NULL) AS "${as}"`)
  .join(', ')}`

function mixOf(row: MixRow | undefined): TokenMix {
  const n = (x: string | null | undefined) => Number(x ?? 0)
  return {
    usd: n(row?.usd),
    tokens: {
      input: n(row?.input),
      output: n(row?.output),
      cacheRead: n(row?.cacheRead),
      cacheCreate5m: n(row?.cacheCreate5m),
      cacheCreate1h: n(row?.cacheCreate1h),
    },
  }
}

/** How many tokens of a kind are priced to learn its rate: what prices are quoted per. */
const PRICED_TOKENS = 1_000_000

/**
 * What each model charges for one token of each kind; one without a price is left out. The gateway holds the price
 * table, and an estimate is worth giving without it.
 */
async function pricesOf(pricer: Pricer | null, models: string[]): Promise<Record<string, TokenKinds>> {
  if (!pricer || !models.length) return {}
  const kinds = Object.keys(TOKEN_COLUMNS) as Array<keyof TokenKinds>
  const none: TokenKinds = { input: 0, output: 0, cacheRead: 0, cacheCreate5m: 0, cacheCreate1h: 0 }
  let priced: Array<number | null>
  try {
    priced = await pricer.price(
      models.flatMap((model) => kinds.map((kind) => ({ model, usage: { ...none, [kind]: PRICED_TOKENS } }))),
    )
  } catch (error) {
    if (error instanceof ValidatorUnavailable) return {}
    throw error
  }
  return Object.fromEntries(
    models.flatMap((model, i) => {
      const of = priced.slice(i * kinds.length, (i + 1) * kinds.length)
      if (of.some((usd) => usd === null)) return []
      return [
        [model, Object.fromEntries(kinds.map((kind, k) => [kind, of[k]! / PRICED_TOKENS])) as unknown as TokenKinds],
      ]
    }),
  )
}

/**
 * What a replay costs of its original, over the organization's study runs that came out ok (`replayFactor`), but
 * for `except`'s, which that study weighs itself. Never under `REPLAY_FACTOR`: studies differ enough that cheap
 * ones would have the next estimated under what it costs, so only its own runs lower a study's. A run of a config
 * of lists is left out: what it routed to isn't known here.
 */
async function factorOf(db: DB, pricer: Pricer | null, orgId: string, except: string | null = null): Promise<number> {
  const rows = await db.all<{ model: string; runs: number; spent: string } & MixRow>(
    `SELECT c.model, count(*)::int AS runs, sum(r.agent_cost_usd) AS spent, ${MIX}
       FROM study_runs r
       JOIN study_configs c ON c.org_id = r.org_id AND c.study_id = r.study_id AND c.id = r.config_id
       JOIN sessions s ON s.org_id = r.org_id AND s.session_id = r.session_id
      WHERE r.org_id = $1 AND r.study_id IS DISTINCT FROM $2 AND r.status = 'ok' AND c.model IS NOT NULL
        AND r.agent_cost_usd IS NOT NULL AND s.cost_usd > 0
      GROUP BY c.model`,
    [orgId, except],
  )
  const prices = await pricesOf(
    pricer,
    rows.map((row) => row.model),
  )
  const learned = replayFactor({
    runs: rows.reduce((n, row) => n + row.runs, 0),
    spentUsd: rows.reduce((n, row) => n + Number(row.spent), 0),
    originalUsd: rows.reduce(
      (n, row) => n + Number(row.usd) * priceRatio([row.model], priceRatios(mixOf(row), prices)),
      0,
    ),
  })
  return Math.max(learned, REPLAY_FACTOR)
}

/** Sessions a study could pick in the range: mineable (`tr_mineable_sessions`), in a harness replay runs. */
async function pickable(db: DB, orgId: string, since: Date | null, until: Date | null, visible?: SessionVisibility) {
  const params: unknown[] = [orgId, since, until, [...HARNESSES]]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  const join = visible ? `LEFT JOIN api_keys k ON k.id = s.key_id AND k.org_id = s.org_id` : ''
  const vis = visible ? ` AND ${visibleSql(visible, bind)}` : ''
  const row = await db.get<{ n: number; mean: string | number | null } & MixRow>(
    `SELECT count(*)::int AS n, avg(s.cost_usd) AS mean, ${MIX}
       FROM tr_mineable_sessions($1, $2, $3) m
       JOIN sessions s ON s.org_id = $1 AND s.session_id = m.session_id
       ${join}
      WHERE s.source = ANY($4)${vis}`,
    params,
  )
  return {
    sessions: { pickable: row?.n ?? 0, meanCostUsd: row?.mean == null ? null : Number(row.mean) },
    mix: mixOf(row),
  }
}

/**
 * Why each of the chosen sessions can't be run in a study, or null when every
 * one can: what `pickable` counts, anywhere in time. Another organization's
 * session (or one outside `visible`) is one there is not.
 */
async function unrunnable(db: DB, orgId: string, ids: string[], visible?: SessionVisibility): Promise<string | null> {
  if (!ids.length) return null
  const params: unknown[] = [orgId, ids]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  const join = visible ? `LEFT JOIN api_keys k ON k.id = s.key_id AND k.org_id = s.org_id` : ''
  const vis = visible ? ` AND ${visibleSql(visible, bind)}` : ''
  const rows = await db.all<{ id: string; source: string; synthetic: string | null; rebuilt: boolean }>(
    `SELECT s.session_id AS id, s.source, s.synthetic, ${REBUILT} AS rebuilt
       FROM sessions s ${join} WHERE s.org_id = $1 AND s.session_id = ANY($2)${vis}`,
    params,
  )
  const found = new Map(rows.map((r) => [r.id, r]))
  const why = ids.flatMap((id) => {
    const s = found.get(id)
    const reason = !s
      ? 'no such session'
      : !s.rebuilt
        ? 'not rebuilt yet'
        : s.synthetic !== null
          ? 'a replay’s own session'
          : !(HARNESSES as readonly string[]).includes(s.source)
            ? `run in ${s.source}, which replay does not run`
            : null
    return reason ? [`${id} (${reason})`] : []
  })
  return why.length ? `a study can't run ${why.join(', ')}` : null
}

/**
 * The grader's and the replay's own agents' (simulated user, environment) mean cost per study run, over every
 * study's runs that came out ok: a failure's cost says little of what a run costs.
 */
async function supportMeans(db: DB, orgId: string) {
  const row = await db.get<{ grade: string | number | null; replay: string | number | null }>(
    `SELECT AVG(grade_cost_usd) AS grade, AVG(replay_cost_usd) AS replay FROM study_runs
      WHERE org_id = $1 AND status = 'ok'`,
    [orgId],
  )
  return { gradeUsd: num(row?.grade), replayUsd: num(row?.replay) }
}

/** A published signal a study's rule can match: an `llm` one with its declared values. */
export interface PoolSignal {
  name: string
  method: SignalMethod
  values: string[]
}

/**
 * The signals the organization's published configuration labels with. The
 * gateway's compiler leaves out a list equal to its seed (`drop_defaults`,
 * crates/core/src/compile.rs), so a configuration without one published the
 * organization's own rows as they were (signals.md §11).
 */
async function publishedSignals(db: DB, orgId: string): Promise<PoolSignal[]> {
  const row = await db.get<{ signals: unknown }>(
    `SELECT v.compiled -> 'signals' AS signals FROM organizations o
       JOIN org_config_versions v ON v.org_id = o.id AND v.version = o.active_config_version
      WHERE o.id = $1`,
    [orgId],
  )
  if (Array.isArray(row?.signals)) {
    const compiled = row.signals as Array<{ name: string; method: SignalMethod; values?: Array<{ name: string }> }>
    return compiled.map((s) => ({
      name: s.name,
      method: s.method,
      values: s.method === 'llm' ? (s.values ?? []).map((v) => v.name) : [],
    }))
  }
  return (await readSignals(db, orgId)).map((s) => ({
    name: s.name,
    method: s.method,
    values: s.method === 'llm' ? s.values.map((v) => v.value) : [],
  }))
}

const lists = (routing: RoutingBlock | null): StudyBase | null =>
  routing ? { default: routing.default ?? [], rules: routing.rules ?? [] } : null

export async function studyOptions(
  db: DB,
  orgId: string,
  since: Date | null,
  until: Date | null,
  visible?: SessionVisibility,
  pricer: Pricer | null = null,
): Promise<StudyOptions> {
  const { why, signalsWhy, setup, routing } = await readiness(db, orgId)
  const [signals, models, { sessions, mix }, support, factor, rubrics] = await Promise.all([
    publishedSignals(db, orgId),
    miningModels(db, orgId),
    pickable(db, orgId, since, until, visible),
    supportMeans(db, orgId),
    factorOf(db, pricer, orgId),
    rubricDefaults(db),
  ])
  const m = setup?.miningModel ?? null
  return {
    signals,
    models,
    base: lists(routing),
    defaults: {
      parallel: Math.min(setup?.maxSandboxes ?? 4, MAX_PARALLEL),
      support: m ? { grader: m, simulator: m, environment: m } : null,
      rubrics,
    },
    sessions,
    planning: { ...support, replayFactor: factor, prices: await pricesOf(pricer, models), rangeMix: mix },
    limits: { configs: MAX_STUDY_CONFIGS, runs: visible ? MAX_NON_ADMIN_STUDY_RUNS : MAX_STUDY_RUNS },
    unready: why,
    unreadySignals: signalsWhy,
  }
}

/** The grading and judging a new study starts from, as the mining service's replay loop wrote them; null before. */
async function rubricDefaults(db: DB): Promise<StudyRubrics | null> {
  const row = await db.get<{ value: StudyRubrics }>(`SELECT value FROM mining_defaults WHERE name = 'study_rubrics'`)
  return row?.value ?? null
}

/** A config's draft validated by the gateway, or why not: `StudyRefused` naming it, 422 or 409. */
async function validateConfig(
  validator: Pick<Validator, 'validate'> | null,
  base: DraftBase,
  routing: RoutingBlock,
  label: string,
): Promise<ValidatedDraft> {
  if (!validator) {
    throw new ValidatorUnavailable('a study’s drafts are validated by the gateway: set TUNELOOP_GATEWAY_URL')
  }
  try {
    return await validateRoutingDraft(validator, base, routing)
  } catch (error) {
    if (error instanceof RoutingDraftRefused) {
      throw new StudyRefused(error.reason === 'invalid' ? 422 : 409, `${label}: ${error.message}`, error.errors)
    }
    throw error
  }
}

/** A config's identity as its row keeps it (`configIdentity`): its draft's compiled routing, or its model. */
const identityOf = (runs: { draft: ValidatedDraft } | { model: string }, effort: StudyEffort | null) =>
  configIdentity('draft' in runs ? { routing: runs.draft.routing } : runs, effort)

/** One of a study's configs, on its draft or as its one model. */
function insertStudyConfig(
  tx: DB,
  orgId: string,
  studyId: string,
  config: {
    position: number
    role: 'baseline' | 'candidate'
    label: string
    runs: { draft: ValidatedDraft } | { model: string }
    choice: Choice | null
    effort: StudyEffort | null
  },
) {
  const { runs } = config
  return tx.run(
    `INSERT INTO study_configs (org_id, study_id, id, role, draft_id, model, identity, choice, label, position, effort)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      orgId,
      studyId,
      newStudyConfigId(),
      config.role,
      'draft' in runs ? runs.draft.id : null,
      'model' in runs ? runs.model : null,
      identityOf(runs, config.effort),
      config.choice ? JSON.stringify(config.choice) : null,
      config.label,
      config.position,
      config.effort,
    ],
  )
}

/**
 * Make a study: check it, validate every config's draft, then write the
 * drafts, the study and its configs together. Throws `StudyRefused`;
 * `ValidatorUnavailable` passes through, as it is thrown when there are drafts
 * to validate and no validator (`validator` null: no gateway configured), and
 * nothing is written either way.
 */
export async function createStudy(
  db: DB,
  validator: Pick<Validator, 'validate' | 'price'> | null,
  input: NewStudy,
): Promise<Study> {
  const { why, signalsWhy, setup, routing: publishedRouting } = await readiness(db, input.orgId)
  if (why) throw new StudyRefused(409, why)
  if (input.visibleTo && input.force) {
    throw new StudyRefused(400, 'only owners and admins can disable run reuse')
  }
  if (input.visibleTo) {
    const active = await db.get<{ n: number }>(
      `SELECT count(*)::int AS n FROM studies
        WHERE org_id = $1 AND created_by = $2 AND status IN ('selecting', 'running', 'judging')`,
      [input.orgId, input.createdBy],
    )
    if ((active?.n ?? 0) >= MAX_NON_ADMIN_ACTIVE_STUDIES) {
      throw new StudyRefused(
        409,
        `You already have ${active!.n} active studies running. Wait for one to finish or cancel it before starting another.`,
      )
    }
  }
  const routingBaseline = 'routing' in input.baseline
  if (routingBaseline && !publishedRouting) {
    throw new StudyRefused(409, NO_ROUTING)
  }
  const usesSignals = routesBySignals(input.rule, input.baseline)
  if (usesSignals && signalsWhy) throw new StudyRefused(409, signalsWhy)
  const offered = await miningModels(db, input.orgId)
  const served = new Set(offered)
  const checked = checkStudyRule(input.rule, await publishedSignals(db, input.orgId), offered)
  if ('error' in checked) throw new StudyRefused(400, checked.error)
  const rule = checked.rule
  if ('model' in input.baseline && !served.has(input.baseline.model)) {
    throw new StudyRefused(400, `the baseline's model is not one this organization serves: ${input.baseline.model}`)
  }
  const m = setup!.miningModel!
  const settings: StudySettings = {
    parallel: input.settings.parallel ?? Math.min(setup!.maxSandboxes, MAX_PARALLEL),
    grader: input.settings.grader ?? m,
    simulator: input.settings.simulator ?? m,
    environment: input.settings.environment ?? m,
    ...(input.visibleTo ? { scope: { userId: input.visibleTo.userId, teamId: input.visibleTo.teamId } } : {}),
  }
  for (const role of ['grader', 'simulator', 'environment'] as const) {
    if (!served.has(settings[role])) {
      throw new StudyRefused(400, `the ${role}'s model is not one this organization serves: ${settings[role]}`)
    }
  }
  const rubrics = await rubricDefaults(db)
  if (input.rubrics) {
    if (!rubrics) throw new StudyRefused(409, NO_RUBRICS)
    const why = checkRubrics(input.rubrics)
    if (why) throw new StudyRefused(400, why)
    settings.rubrics = withEdits(rubrics, input.rubrics)
  } else if (rubrics) {
    settings.rubrics = { ...rubrics, changed: { grading: false, judging: false } }
  }

  if (input.base && !routingBaseline) {
    throw new StudyRefused(400, 'a base routing is what a current-routing baseline runs: a one-model baseline has none')
  }
  // Drafts are made against the published snapshot whenever the study runs the
  // current routing as baseline or expands signal-routing entries into drafts.
  const needsDrafts = routingBaseline || rule.rules.length > 0
  let base: DraftBase | null = null
  if (needsDrafts) {
    try {
      base = await draftBase(db, input.orgId)
    } catch (error) {
      if (error instanceof RoutingDraftRefused) throw new StudyRefused(409, error.message)
      throw error
    }
  }
  // The published block, with the study's lists in place of its own: its EV
  // settings and `model_id` stay the published ones, and every draft carries
  // them. When auto-routing isn't enabled yet, drafts use `tuneloop-auto`.
  const published = (base?.active ?? null) as RoutingBlock | null
  const baseRouting: RoutingBlock | null =
    published && input.base ? { ...published, default: input.base.default, rules: input.base.rules } : published
  const efforts: StudyEfforts = {
    baseline: input.effort?.baseline ?? null,
    candidates: input.effort?.candidates ?? null,
  }
  const draftSeed: RoutingBlock | null =
    baseRouting ?? (!routingBaseline && rule.rules.length > 0 ? { model_id: 'tuneloop-auto' } : null)
  const expanded = expandStudy(draftSeed, rule, efforts).configs
  const unserved = unservedModels(
    [...(routingBaseline && baseRouting ? [baseRouting] : []), ...expanded.map((c) => c.routing)],
    offered,
  )
  if (unserved) throw new StudyRefused(400, unserved)
  const planned = expanded.filter((c) => !sameAsBaseline(c, input.baseline, efforts.baseline))
  if (planned.length === 0) {
    throw new StudyRefused(
      400,
      routingBaseline
        ? 'every combination is the base routing, which is the baseline: nothing to compare'
        : `every model it tries is the baseline's, ${(input.baseline as { model: string }).model}: nothing to compare`,
    )
  }
  if (planned.length > MAX_STUDY_CONFIGS) {
    throw new StudyRefused(
      400,
      `${planned.length} configs: a study runs at most ${MAX_STUDY_CONFIGS} besides its baseline`,
    )
  }
  const chosen = [...new Set(input.chosen ?? [])]
  if (chosen.length + input.sessions === 0) {
    throw new StudyRefused(400, 'a study with no sessions: choose some, or ask for some at random')
  }
  checkMaxMessages(input.maxMessages)
  const maxMessages =
    input.sessions > 0 ? (input.maxMessages === undefined ? DEFAULT_MAX_MESSAGES : input.maxMessages) : null
  const runs = (chosen.length + input.sessions) * (planned.length + 1)
  const maxRuns = input.visibleTo ? MAX_NON_ADMIN_STUDY_RUNS : MAX_STUDY_RUNS
  if (runs > maxRuns) {
    throw new StudyRefused(400, `${runs} runs: a study runs at most ${maxRuns} (sessions × configs)`)
  }
  const cannot = await unrunnable(db, input.orgId, chosen, input.visibleTo)
  if (cannot) throw new StudyRefused(400, cannot)

  // Every draft validated before any is written, one at a time, so the first
  // refusal stops the rest. A config of one model has none.
  const baseDraft = routingBaseline ? await validateConfig(validator, base!, baseRouting!, 'the base routing') : null
  const drafts: Array<ValidatedDraft | null> = []
  for (const config of planned) {
    drafts.push(
      config.model ? null : await validateConfig(validator, base!, config.routing, `the config ${config.label}`),
    )
  }

  const id = newStudyId()
  await db.tx(async (tx) => {
    if (baseDraft) await insertRoutingDraft(tx, base!, baseDraft, `${input.label} · base routing`, input.createdBy)
    for (const [i, draft] of drafts.entries()) {
      if (draft) await insertRoutingDraft(tx, base!, draft, `${input.label} · ${planned[i]!.label}`, input.createdBy)
    }
    await tx.run(
      `INSERT INTO studies (org_id, id, label, rule, base_draft_id, baseline_model, sessions_wanted, max_messages,
                            since, until, settings, force, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        input.orgId,
        id,
        input.label,
        JSON.stringify(rule),
        baseDraft?.id ?? null,
        routingBaseline ? null : (input.baseline as { model: string }).model,
        input.sessions,
        maxMessages,
        input.since,
        input.until,
        JSON.stringify(settings),
        input.force ?? false,
        input.createdBy,
      ],
    )
    // Unlabelled, as a random pick is before it is labelled: the mining service labels these first.
    if (chosen.length) {
      await tx.run(
        `INSERT INTO study_sessions (org_id, study_id, session_id, chosen)
         SELECT $1, $2, unnest($3::text[]), true`,
        [input.orgId, id, chosen],
      )
    }
    const insertConfig = (
      position: number,
      role: 'baseline' | 'candidate',
      label: string,
      runs: { draft: ValidatedDraft } | { model: string },
      choice: Choice | null,
      effort: StudyEffort | null,
    ) => insertStudyConfig(tx, input.orgId, id, { position, role, label, runs, choice, effort })
    const baselineLabel = baseDraft ? 'Base routing' : (input.baseline as { model: string }).model
    await insertConfig(
      0,
      'baseline',
      effortLabel(baselineLabel, efforts.baseline),
      baseDraft ? { draft: baseDraft } : { model: (input.baseline as { model: string }).model },
      null,
      efforts.baseline,
    )
    for (const [i, config] of planned.entries()) {
      const runs = config.model ? { model: config.model } : { draft: drafts[i]! }
      await insertConfig(i + 1, 'candidate', config.label, runs, config.choice, config.effort)
    }
    if (!input.visibleTo) {
      await setOnboardingStatus(tx, input.orgId, 'completed')
    }
  })
  return (await readStudy(db, input.orgId, id, input.visibleTo, validator))!
}

/** Lightweight creator & scope check for authorization before study mutations. */
export async function studyMeta(
  db: DB,
  orgId: string,
  id: string,
): Promise<{ createdBy: string; scope?: SessionVisibility } | undefined> {
  const row = await db.get<{ createdBy: string; scope: SessionVisibility | null }>(
    `SELECT created_by AS "createdBy", settings -> 'scope' AS scope FROM studies WHERE org_id = $1 AND id = $2`,
    [orgId, id],
  )
  if (!row) return undefined
  return { createdBy: row.createdBy, ...(row.scope ? { scope: row.scope } : {}) }
}

// ---- adding to a study (AL-286) ----

// Shown in the Add dialogs as they are (wording confirmed with the user, 2026-11-18).
const CLOSED: Partial<Record<StudyStatus, string>> = {
  cancelled: 'A cancelled study can’t be added to.',
  failed: 'A failed study can’t be added to: start a new one.',
}
// Wording confirmed with the user, 2026-12-01.
const OLDER_VERSIONS =
  'Benchmark setup has changed since this study was run, so new configs can’t be compared fairly. ' +
  'Start a new study to try them.'
const NO_VERSIONS = 'Reading benchmark setup. Please try again in a bit.'

function checkMaxMessages(value: number | null | undefined): void {
  if (value === undefined || value === null) return
  if (!Number.isInteger(value) || value < 1 || value > MAX_STUDY_MESSAGES) {
    throw new StudyRefused(400, `maxMessages must be an integer between 1 and ${MAX_STUDY_MESSAGES}`)
  }
}

interface Addable {
  label: string
  status: StudyStatus
  baselineModel: string | null
  maxMessages: number | null
  since: Date | null
  until: Date | null
  scope: SessionVisibility | null
  /** Those it picks at random, and those it was given by hand: what it means to keep. */
  sessionsWanted: number
  sessionsChosen: number
  configs: number
}

/** A study to add to; undefined for one the organization doesn't have. Refused once cancelled or failed. */
async function addable(db: DB, orgId: string, id: string): Promise<Addable | undefined> {
  const row = await db.get<Addable>(
    `SELECT s.label, s.status, s.baseline_model AS "baselineModel", s.max_messages AS "maxMessages",
            s.since, s.until,
            s.settings -> 'scope' AS scope,
            s.sessions_wanted AS "sessionsWanted",
            (SELECT count(*)::int FROM study_sessions x WHERE x.org_id = s.org_id AND x.study_id = s.id AND x.chosen)
              AS "sessionsChosen",
            (SELECT count(*)::int FROM study_configs c WHERE c.org_id = s.org_id AND c.study_id = s.id) AS configs
       FROM studies s WHERE s.org_id = $1 AND s.id = $2`,
    [orgId, id],
  )
  return row ?? undefined
}

function refuseClosed(study: Addable) {
  const closed = CLOSED[study.status]
  if (closed) throw new StudyRefused(409, closed)
}

/**
 * Why configs can't be added to a study now, or null: some run it reads (its own or one it reuses, ended `ok` or
 * running) was made at another prep or grade version than the mining service makes runs at, as its replay loop
 * wrote them when it started (`mining_versions`, migration 063). A new config's runs, made at the current ones,
 * would be compared with them on another script, reference or rubric. Unknown versions can't be told apart.
 */
async function versionsRefusal(db: DB, orgId: string, id: string): Promise<string | null> {
  const rows = await db.all<{ name: string; version: number }>(
    `SELECT name, version FROM mining_versions WHERE name IN ('study_prep', 'study_grade')`,
  )
  const prep = rows.find((r) => r.name === 'study_prep')?.version
  const grade = rows.find((r) => r.name === 'study_grade')?.version
  if (prep === undefined || grade === undefined) return NO_VERSIONS
  const older = await db.get<{ n: number }>(
    `SELECT count(*)::int AS n FROM study_runs x
       JOIN study_runs u ON u.org_id = x.org_id AND u.id = coalesce(x.reuses, x.id)
      WHERE x.org_id = $1 AND x.study_id = $2 AND u.status IN ('ok', 'running')
        AND (u.prep_version IS DISTINCT FROM $3 OR u.grade_version IS DISTINCT FROM $4)`,
    [orgId, id, prep, grade],
  )
  return older!.n ? OLDER_VERSIONS : null
}

/**
 * Send a study back to picking, as a new one starts: the mining service claims it afresh (no attempts spent, and
 * any claim it held is no longer its), keeps the sessions it has yet to, queues each run a kept session lacks, and
 * moves it on to running, judging and done from there. False when it was cancelled or failed meanwhile.
 */
async function reopen(tx: DB, orgId: string, id: string): Promise<boolean> {
  const row = await tx.get(
    `UPDATE studies SET status = 'selecting', claimed_at = NULL, attempts = 0, finished_at = NULL, error = NULL,
                        short_reason = NULL
      WHERE org_id = $1 AND id = $2 AND status IN ('selecting', 'running', 'judging', 'done')
      RETURNING 1`,
    [orgId, id],
  )
  return Boolean(row)
}

const ENDED_MEANWHILE = 'The study was cancelled or failed meanwhile.'

/** The options for adding to a study: the New study dialog's over its range, and what it has left to add. */
export async function studyAddOptions(
  db: DB,
  orgId: string,
  id: string,
  visible?: SessionVisibility,
  pricer: Pricer | null = null,
): Promise<StudyAddOptions | undefined> {
  const study = await addable(db, orgId, id)
  if (!study) return undefined
  const pickScope = study.scope ?? undefined
  const maxRuns = visible || study.scope ? MAX_NON_ADMIN_STUDY_RUNS : MAX_STUDY_RUNS
  const leftParams: unknown[] = [orgId, study.since, study.until, [...HARNESSES], id]
  const bind = (value: unknown) => {
    leftParams.push(value)
    return `$${leftParams.length}`
  }
  const join = pickScope ? `LEFT JOIN api_keys k ON k.id = s.key_id AND k.org_id = s.org_id` : ''
  const vis = pickScope ? ` AND ${visibleSql(pickScope, bind)}` : ''
  const [options, left, tooLong, configsRefused] = await Promise.all([
    studyOptions(db, orgId, study.since, study.until, pickScope, pricer),
    db.get<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM tr_mineable_sessions($1, $2, $3) m
         JOIN sessions s ON s.org_id = $1 AND s.session_id = m.session_id
         ${join}
        WHERE s.source = ANY($4)${vis}
          AND NOT EXISTS (SELECT 1 FROM study_sessions x
                           WHERE x.org_id = $1 AND x.study_id = $5 AND x.session_id = m.session_id)`,
      leftParams,
    ),
    db.all<{ turns: number }>(
      `SELECT turns::int AS turns FROM study_sessions
        WHERE org_id = $1 AND study_id = $2 AND kept = false AND dropped = 'too_long' AND turns IS NOT NULL
        ORDER BY turns, session_id`,
      [orgId, id],
    ),
    versionsRefusal(db, orgId, id),
  ])
  return {
    ...options,
    limits: { ...options.limits, runs: maxRuns },
    sessionsLeft: left?.n ?? 0,
    tooLongTurns: tooLong.map((r) => r.turns),
    configsRefused,
  }
}

export interface StudySessionsToAdd {
  orgId: string
  id: string
  /** Chosen by hand: anywhere in time, kept touched or not, as a new study's are. */
  chosen: string[]
  /** How many more to pick at random from its range. */
  sessions: number
  /** Updated message cap when `sessions > 0`; null disables the cap. */
  maxMessages?: number | null
  visibleTo?: SessionVisibility
}

/**
 * Add sessions to a study (AL-286): those chosen by hand, written unlabelled, and how many more it picks at random
 * from its own range; then it picks again. A session it dropped before is taken back as chosen; one it holds
 * (kept, or still to be labelled) is refused. Refusals write nothing. Undefined for no such study.
 */
export async function addStudySessions(db: DB, input: StudySessionsToAdd): Promise<Study | undefined> {
  const study = await addable(db, input.orgId, input.id)
  if (!study) return undefined
  refuseClosed(study)
  const { why } = await readiness(db, input.orgId)
  if (why) throw new StudyRefused(409, why)
  const chosen = [...new Set(input.chosen)]
  if (chosen.length + input.sessions === 0) {
    throw new StudyRefused(400, 'no sessions to add: choose some, or ask for some at random')
  }
  checkMaxMessages(input.maxMessages)
  // Check caller visibility & runnability first so unopenable ids never leak their titles via `held`.
  const cannot = await unrunnable(db, input.orgId, chosen, input.visibleTo)
  if (cannot) throw new StudyRefused(400, cannot)
  const held = await db.all<{ title: string | null; id: string }>(
    `SELECT ${sessionTitle('s')} AS title, x.session_id AS id FROM study_sessions x
       LEFT JOIN sessions s ON s.org_id = x.org_id AND s.session_id = x.session_id
      WHERE x.org_id = $1 AND x.study_id = $2 AND x.session_id = ANY($3) AND (x.kept OR x.labelled_at IS NULL)
      ORDER BY x.session_id`,
    [input.orgId, input.id, chosen],
  )
  if (held.length) {
    throw new StudyRefused(400, `Already in this study: ${held.map((r) => r.title ?? r.id).join(', ')}.`)
  }
  const runs = (study.sessionsWanted + study.sessionsChosen + chosen.length + input.sessions) * study.configs
  const maxRuns = input.visibleTo || study.scope ? MAX_NON_ADMIN_STUDY_RUNS : MAX_STUDY_RUNS
  if (runs > maxRuns) {
    throw new StudyRefused(400, `${runs} runs: a study runs at most ${maxRuns} (sessions × configs)`)
  }

  const nextMaxMessages =
    input.sessions > 0
      ? input.maxMessages !== undefined
        ? input.maxMessages
        : study.sessionsWanted > 0
          ? study.maxMessages
          : DEFAULT_MAX_MESSAGES
      : study.maxMessages

  await db.tx(async (tx) => {
    if (!(await reopen(tx, input.orgId, input.id))) throw new StudyRefused(409, ENDED_MEANWHILE)
    if (input.sessions > 0) {
      await tx.run(
        `UPDATE studies SET sessions_wanted = sessions_wanted + $3, max_messages = $4 WHERE org_id = $1 AND id = $2`,
        [input.orgId, input.id, input.sessions, nextMaxMessages],
      )
      if (nextMaxMessages === null) {
        await tx.run(
          `DELETE FROM study_sessions
            WHERE org_id = $1 AND study_id = $2 AND kept = false AND dropped = 'too_long'`,
          [input.orgId, input.id],
        )
      } else {
        await tx.run(
          `DELETE FROM study_sessions
            WHERE org_id = $1 AND study_id = $2 AND kept = false AND dropped = 'too_long' AND turns <= $3`,
          [input.orgId, input.id, nextMaxMessages],
        )
      }
    }
    if (chosen.length) {
      // A dropped one is labelled again, as chosen: then it is kept touched or not.
      await tx.run(
        `INSERT INTO study_sessions (org_id, study_id, session_id, chosen)
         SELECT $1, $2, unnest($3::text[]), true
         ON CONFLICT (org_id, study_id, session_id) DO UPDATE
           SET chosen = true, kept = NULL, dropped = NULL, dropped_detail = NULL, turns = NULL, touched = NULL,
               labelled_at = NULL, picked_at = now()`,
        [input.orgId, input.id, chosen],
      )
    }
  })
  return readStudy(db, input.orgId, input.id, input.visibleTo)
}

export interface StudyConfigsToAdd {
  orgId: string
  id: string
  /** As a new study's: several models on an entry are a config each, every combination made. */
  rule: StudyRule
  createdBy: string
  visibleTo?: SessionVisibility
}

/** A draft's routing as it was made, served under the id it was made from rather than the draft's own. */
function asMade(routing: RoutingBlock, draftId: string): RoutingBlock {
  const served = typeof routing.model_id === 'string' ? routing.model_id : ''
  return { ...routing, model_id: served.endsWith(`-${draftId}`) ? served.slice(0, -draftId.length - 1) : served }
}

/**
 * Add configs to a study (AL-286): the rule's combinations, as a new study's are made, less any it runs already
 * (the same identity) and any that is its baseline. They take the study's own routing settings, its base's or a
 * candidate draft's, not today's published ones, so they differ from its other configs by their lists alone;
 * and its candidates' effort. Then it picks again, which queues their runs of every kept session. Refused when
 * its runs were made at older versions (`versionsRefusal`). Refusals write nothing. Undefined for no such study.
 */
export async function addStudyConfigs(
  db: DB,
  validator: Pick<Validator, 'validate'> | null,
  input: StudyConfigsToAdd,
): Promise<Study | undefined> {
  const study = await addable(db, input.orgId, input.id)
  if (!study) return undefined
  refuseClosed(study)
  const { why, signalsWhy } = await readiness(db, input.orgId)
  if (why) throw new StudyRefused(409, why)
  const baseline: Baseline = study.baselineModel ? { model: study.baselineModel } : { routing: true }
  if (routesBySignals(input.rule, baseline) && signalsWhy) throw new StudyRefused(409, signalsWhy)
  const versions = await versionsRefusal(db, input.orgId, input.id)
  if (versions) throw new StudyRefused(409, versions)
  const offered = await miningModels(db, input.orgId)
  const checked = checkStudyRule(input.rule, await publishedSignals(db, input.orgId), offered)
  if ('error' in checked) throw new StudyRefused(400, checked.error)
  const rule = checked.rule

  const existing = await db.all<{
    role: 'baseline' | 'candidate'
    draftId: string | null
    identity: string | null
    effort: StudyEffort | null
    position: number
    routing: RoutingBlock | null
  }>(
    `SELECT c.role, c.draft_id AS "draftId", c.identity, c.effort, c.position, d.routing
       FROM study_configs c
       LEFT JOIN routing_drafts d ON d.org_id = c.org_id AND d.id = c.draft_id
      WHERE c.org_id = $1 AND c.study_id = $2
      ORDER BY c.position`,
    [input.orgId, input.id],
  )
  const efforts: StudyEfforts = {
    baseline: existing.find((c) => c.role === 'baseline')?.effort ?? null,
    candidates: existing.find((c) => c.role === 'candidate')?.effort ?? null,
  }
  // A rule with entries makes drafts, on the study's own settings: its base's (whose lists a combination that
  // is the baseline has too), else a candidate draft's. A study with no draft yet takes the published block's.
  let base: DraftBase | null = null
  let block: RoutingBlock | null = null
  if (rule.rules.length) {
    try {
      base = await draftBase(db, input.orgId)
    } catch (error) {
      if (error instanceof RoutingDraftRefused) throw new StudyRefused(409, error.message)
      throw error
    }
    const made = existing.find((c) => c.role === 'baseline' && c.draftId) ?? existing.find((c) => c.draftId)
    block = made
      ? asMade(made.routing!, made.draftId!)
      : ((base.active ?? { model_id: 'tuneloop-auto' }) as RoutingBlock)
  }
  const planned = expandStudy(block, rule, efforts).configs.filter(
    (c) => !sameAsBaseline(c, baseline, efforts.baseline),
  )
  if (planned.length === 0) throw new StudyRefused(400, 'Every config here is the baseline: nothing to add.')
  const unserved = unservedModels(
    planned.map((c) => c.routing),
    offered,
  )
  if (unserved) throw new StudyRefused(400, unserved)

  const have = new Set(existing.map((c) => c.identity).filter((x): x is string => x !== null))
  const adding: Array<{ config: (typeof planned)[number]; runs: { draft: ValidatedDraft } | { model: string } }> = []
  for (const config of planned) {
    const runs = config.model
      ? { model: config.model }
      : { draft: await validateConfig(validator, base!, config.routing, `the config ${config.label}`) }
    const identity = identityOf(runs, config.effort)
    if (have.has(identity)) continue
    have.add(identity)
    adding.push({ config, runs })
  }
  if (adding.length === 0) throw new StudyRefused(400, 'Every config here is one the study already runs.')
  const candidates = existing.filter((c) => c.role === 'candidate').length + adding.length
  if (candidates > MAX_STUDY_CONFIGS) {
    throw new StudyRefused(400, `${candidates} configs: a study runs at most ${MAX_STUDY_CONFIGS} besides its baseline`)
  }
  const runs = (study.sessionsWanted + study.sessionsChosen) * (existing.length + adding.length)
  const maxRuns = input.visibleTo || study.scope ? MAX_NON_ADMIN_STUDY_RUNS : MAX_STUDY_RUNS
  if (runs > maxRuns) {
    throw new StudyRefused(400, `${runs} runs: a study runs at most ${maxRuns} (sessions × configs)`)
  }

  const after = Math.max(...existing.map((c) => c.position))
  await db.tx(async (tx) => {
    if (!(await reopen(tx, input.orgId, input.id))) throw new StudyRefused(409, ENDED_MEANWHILE)
    for (const [i, { config, runs }] of adding.entries()) {
      if ('draft' in runs) {
        await insertRoutingDraft(tx, base!, runs.draft, `${study.label} · ${config.label}`, input.createdBy)
      }
      await insertStudyConfig(tx, input.orgId, input.id, {
        position: after + 1 + i,
        role: 'candidate',
        label: config.label,
        runs,
        choice: config.choice,
        effort: config.effort,
      })
    }
  })
  return readStudy(db, input.orgId, input.id, input.visibleTo)
}

interface StudyRow {
  id: string
  label: string
  status: StudyStatus
  rule: StudyRule
  baseDraftId: string | null
  baselineModel: string | null
  sessionsWanted: number
  maxMessages: number | null
  since: Date | null
  until: Date | null
  settings: StudySettings
  force: boolean
  shortReason: string | null
  error: string | null
  selectCostUsd: string | number
  createdBy: string
  createdAt: Date
  finishedAt: Date | null
  configs: number
  tries: string[]
  sessionsChosen: number
  sessionsKept: number
  runs: number
  runsDone: number
  runsFailed: number
  runsReused: number
  runCostUsd: string | number | null
  comparisons: number
  judged: number
  judgeFailed: number
  judgeCostUsd: string | number | null
}

const STUDY_COLUMNS = `
  s.id, s.label, s.status, s.rule, s.base_draft_id AS "baseDraftId", s.baseline_model AS "baselineModel",
  s.sessions_wanted AS "sessionsWanted", s.max_messages AS "maxMessages", s.since, s.until, s.settings, s.force,
  s.short_reason AS "shortReason",
  s.error, s.select_cost_usd AS "selectCostUsd", s.created_by AS "createdBy", s.created_at AS "createdAt",
  s.finished_at AS "finishedAt",
  (SELECT count(*)::int FROM study_configs c WHERE c.org_id = s.org_id AND c.study_id = s.id) AS configs,
  (SELECT coalesce(array_agg(c.label ORDER BY c.position), '{}') FROM study_configs c
    WHERE c.org_id = s.org_id AND c.study_id = s.id AND c.role = 'candidate') AS tries,
  (SELECT count(*)::int FROM study_sessions x WHERE x.org_id = s.org_id AND x.study_id = s.id AND x.chosen)
    AS "sessionsChosen",
  (SELECT count(*)::int FROM study_sessions x WHERE x.org_id = s.org_id AND x.study_id = s.id AND x.kept)
    AS "sessionsKept",
  r.runs, r.done AS "runsDone", r.failed AS "runsFailed", r.reused AS "runsReused", r.cost AS "runCostUsd",
  j.comparisons, j.judged, j.failed AS "judgeFailed", j.cost AS "judgeCostUsd"`

/** A reused row is done (only an `ok` run is reused) and cost the study nothing: its run's costs are its maker's. */
const STUDY_FROM = `
  FROM studies s
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS runs,
           count(*) FILTER (WHERE status IN ('ok', 'reused'))::int AS done,
           count(*) FILTER (WHERE status = 'error')::int AS failed,
           count(*) FILTER (WHERE status = 'reused')::int AS reused,
           sum(coalesce(agent_cost_usd, 0) + coalesce(replay_cost_usd, 0) + coalesce(grade_cost_usd, 0)) AS cost
      FROM study_runs u WHERE u.org_id = s.org_id AND u.study_id = s.id
  ) r ON true
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE status <> 'cancelled')::int AS comparisons,
           count(*) FILTER (WHERE status = 'ok')::int AS judged,
           count(*) FILTER (WHERE status = 'error')::int AS failed,
           sum(coalesce(cost_usd, 0)) AS cost
      FROM study_comparisons k WHERE k.org_id = s.org_id AND k.study_id = s.id
  ) j ON true`

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null)

function listItem(row: StudyRow, outcome: StudyListOutcome | null = null): StudyListItem {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    rule: row.rule,
    baselineModel: row.baselineModel,
    configs: row.configs,
    tries: row.tries,
    // `sessions_wanted` is those it picks at random (057).
    sessionsWanted: row.sessionsWanted + row.sessionsChosen,
    sessionsChosen: row.sessionsChosen,
    sessionsKept: row.sessionsKept,
    runs: row.runs,
    runsDone: row.runsDone,
    runsFailed: row.runsFailed,
    runsReused: row.runsReused,
    spentUsd: Number(row.runCostUsd ?? 0) + Number(row.judgeCostUsd ?? 0) + Number(row.selectCostUsd),
    createdAt: iso(row.createdAt)!,
    outcome,
  }
}

const CALL_RANK: Record<StudyListOutcome['call'], number> = { better: 2, unclear: 1, worse: 0 }

async function listOutcomes(db: DB, orgId: string, studyIds: string[]): Promise<Map<string, StudyListOutcome>> {
  const out = new Map<string, StudyListOutcome>()
  if (!studyIds.length) return out
  const pools = studyIds.map((id) => `study:${id}`)
  const ratingRows = await db.all<{
    pool: string
    ratings: Record<string, { elo: number; low: number | null; high: number | null }>
  }>(
    `SELECT DISTINCT ON (pool) pool, ratings
       FROM replay_ratings
      WHERE org_id = $1 AND pool = ANY($2::text[]) AND metric = 'combined' AND scope = 'overall'
      ORDER BY pool, computed_at DESC`,
    [orgId, pools],
  )
  if (!ratingRows.length) return out
  const ratedIds = ratingRows.map((r) => r.pool.slice('study:'.length))
  const [configRows, costRows] = await Promise.all([
    db.all<{ studyId: string; id: string; role: 'baseline' | 'candidate'; label: string }>(
      `SELECT study_id AS "studyId", id, role, label
         FROM study_configs
        WHERE org_id = $1 AND study_id = ANY($2::text[])
        ORDER BY study_id, position`,
      [orgId, ratedIds],
    ),
    db.all<{ studyId: string; config: string; cost: string | number | null }>(
      `SELECT x.study_id AS "studyId", x.config_id AS config, avg(r.agent_cost_usd) AS cost
         FROM study_runs x
         JOIN study_runs r ON r.org_id = x.org_id AND r.id = coalesce(x.reuses, x.id)
        WHERE x.org_id = $1 AND x.study_id = ANY($2::text[]) AND r.status = 'ok' AND r.score IS NOT NULL
        GROUP BY x.study_id, x.config_id`,
      [orgId, ratedIds],
    ),
  ])
  const configsByStudy = new Map<string, typeof configRows>()
  for (const c of configRows)
    (configsByStudy.get(c.studyId) ?? configsByStudy.set(c.studyId, []).get(c.studyId)!).push(c)
  const costsByStudy = new Map<string, Map<string, number | null>>()
  for (const c of costRows) {
    ;(costsByStudy.get(c.studyId) ?? costsByStudy.set(c.studyId, new Map()).get(c.studyId)!).set(c.config, num(c.cost))
  }
  for (const rr of ratingRows) {
    const studyId = rr.pool.slice('study:'.length)
    const configs = configsByStudy.get(studyId) ?? []
    const base = configs.find((c) => c.role === 'baseline')
    const at = base ? rr.ratings[base.id] : undefined
    if (!at) continue
    const costs = costsByStudy.get(studyId)
    const baseCost = base ? (costs?.get(base.id) ?? null) : null
    const candidates = configs
      .filter((c) => c.role === 'candidate')
      .flatMap((c) => {
        const r = rr.ratings[c.id]
        if (!r) return []
        const low = r.low != null ? r.low - at.elo : null
        const high = r.high != null ? r.high - at.elo : null
        const call: StudyListOutcome['call'] =
          low != null && low > 0 ? 'better' : high != null && high < 0 ? 'worse' : 'unclear'
        const mine = costs?.get(c.id) ?? null
        const savings = mine != null && baseCost ? Math.round((1 - mine / baseCost) * 1000) / 1000 : null
        return [{ label: c.label, call, gap: Math.round(r.elo - at.elo), savings, elo: r.elo }]
      })
    candidates.sort(
      (a, b) =>
        CALL_RANK[b.call] - CALL_RANK[a.call] || b.elo - a.elo || (b.savings ?? -Infinity) - (a.savings ?? -Infinity),
    )
    if (candidates[0]) {
      const { elo: _, ...best } = candidates[0]
      out.set(studyId, best)
    }
  }
  return out
}

export async function listStudies(db: DB, orgId: string): Promise<StudyListItem[]> {
  const rows = await db.all<StudyRow>(
    `SELECT ${STUDY_COLUMNS} ${STUDY_FROM} WHERE s.org_id = $1 ORDER BY s.created_at DESC, s.id`,
    [orgId],
  )
  const outcomes = await listOutcomes(
    db,
    orgId,
    rows.map((r) => r.id),
  )
  return rows.map((r) => listItem(r, outcomes.get(r.id) ?? null))
}

/**
 * A study's estimate: its done runs at what they cost, and each still to make at its session's own cost, at its
 * config's prices and scaled to a replay, by this study's own runs as they add up. A kept session whose prep
 * failed makes no runs, and sessions not picked yet count at the mean.
 */
async function estimateStudy(input: {
  pricer: Pricer | null
  row: StudyRow
  configs: Array<{ id: string; role: string; model: string | null; lists: StudyBase | null }>
  sessions: Array<{ sessionId: string; costUsd: string | number | null; prep: StudySession['prep'] }>
  runs: Array<RunSummaryRow & { sessionId: string; configId: string }>
  mean: number | null
  mix: TokenMix
  support: { gradeUsd: number | null; replayUsd: number | null }
  orgFactor: number
}): Promise<StudyEstimate> {
  const { row, configs, sessions, mean, support } = input
  // A current-routing baseline runs what the sessions ran: their own cost.
  const modelsOf = (c: (typeof configs)[number]) => configModels(c.model, c.role === 'candidate' ? c.lists : null)
  const ratios = priceRatios(input.mix, await pricesOf(input.pricer, [...new Set(configs.flatMap(modelsOf))]))
  const ratio = new Map(configs.map((c) => [c.id, priceRatio(modelsOf(c), ratios)]))
  const cost = new Map(sessions.map((s) => [s.sessionId, num(s.costUsd)]))

  const spent = { runs: 0, agentsUsd: 0, supportUsd: 0, otherUsd: 0 }
  spent.otherUsd = Number(row.judgeCostUsd ?? 0) + Number(row.selectCostUsd)
  const seen = { runs: 0, spentUsd: 0, originalUsd: 0 }
  const ended = new Set<string>()
  for (const r of input.runs) {
    if (r.status === 'queued' || r.status === 'running') continue
    ended.add(`${r.sessionId} ${r.configId}`)
    if (r.reusedFrom) continue // another study's, which paid for it
    spent.runs += 1
    spent.agentsUsd += Number(r.agent ?? 0)
    spent.supportUsd += Number(r.support ?? 0) + Number(r.grade ?? 0)
    const original = cost.get(r.sessionId)
    if (r.status !== 'ok' || r.agent == null || !original) continue
    seen.runs += 1
    seen.spentUsd += Number(r.agent)
    seen.originalUsd += original * ratio.get(r.configId)!
  }

  const rest = { runs: 0, originalUsd: mean === null ? null : 0 }
  const more = (runs: number, usd: number) => {
    rest.runs += runs
    if (rest.originalUsd !== null) rest.originalUsd += usd
  }
  if (row.status === 'selecting' || row.status === 'running') {
    for (const s of sessions) {
      if (s.prep === 'failed') continue
      for (const c of configs) {
        if (!ended.has(`${s.sessionId} ${c.id}`)) more(1, (cost.get(s.sessionId) ?? mean ?? 0) * ratio.get(c.id)!)
      }
    }
  }
  if (row.status === 'selecting') {
    const unpicked = Math.max(row.sessionsWanted + row.sessionsChosen - row.sessionsKept, 0)
    for (const c of configs) more(unpicked, unpicked * (mean ?? 0) * ratio.get(c.id)!)
  }
  return estimateOf({ spent, rest, replayFactor: replayFactor(seen, input.orgFactor), ...support })
}

/**
 * The latest prep of the kept session `x` (`study_sessions`), as `p`: shared
 * by every study that runs the session, and made again under a newer prep
 * version, which only the mining service knows. It writes the new version's
 * row, `queued`, as a study keeps the session (053), so this is never an
 * older version's while the new one waits.
 */
const LATEST_PREP = `LEFT JOIN LATERAL (
           SELECT status, error, reference, progress, progress_at FROM session_prep sp
            WHERE sp.org_id = x.org_id AND sp.session_id = x.session_id
            ORDER BY sp.version DESC LIMIT 1
         ) p ON true`

/** One study, with its configs, its kept sessions and their runs; undefined for one the organization doesn't have. */
export async function readStudy(
  db: DB,
  orgId: string,
  id: string,
  visible?: SessionVisibility,
  pricer: Pricer | null = null,
): Promise<Study | undefined> {
  const row = await db.get<StudyRow>(`SELECT ${STUDY_COLUMNS} ${STUDY_FROM} WHERE s.org_id = $1 AND s.id = $2`, [
    orgId,
    id,
  ])
  if (!row) return undefined
  const sessParams: unknown[] = [orgId, id]
  const bindSess = (value: unknown) => {
    sessParams.push(value)
    return `$${sessParams.length}`
  }
  const openableJoin = visible ? `LEFT JOIN api_keys k ON k.id = s.key_id AND k.org_id = s.org_id` : ''
  const openableExpr = visible ? visibleSql(visible, bindSess) : 'true'
  const pickScope = row.settings.scope ?? undefined
  const [configs, sessions, runs, counts, keptRow, chosenRows, ratings, stats, ranged, support, orgFactor, steps] =
    await Promise.all([
      db.all<{
        id: string
        role: 'baseline' | 'candidate'
        label: string
        draftId: string | null
        model: string | null
        servedAs: string | null
        choice: Choice | null
        effort: StudyEffort | null
        lists: StudyBase | null
      }>(
        // A draft's lists as a rule writes them, a match and its models, whatever else compiling adds.
        `SELECT c.id, c.role, c.label, c.draft_id AS "draftId", c.model, c.choice, c.effort,
                d.routing ->> 'model_id' AS "servedAs",
                CASE WHEN d.id IS NOT NULL THEN jsonb_build_object(
                  'default', coalesce(d.routing -> 'default', '[]'),
                  'rules', coalesce((SELECT jsonb_agg(jsonb_build_object('match', e.r -> 'match', 'models', e.r -> 'models')
                                                      ORDER BY e.n)
                                       FROM jsonb_array_elements(coalesce(d.routing -> 'rules', '[]'))
                                            WITH ORDINALITY AS e(r, n)), '[]')
                ) END AS lists
           FROM study_configs c
           LEFT JOIN routing_drafts d ON d.org_id = c.org_id AND d.id = c.draft_id
          WHERE c.org_id = $1 AND c.study_id = $2
          ORDER BY c.position`,
        [orgId, id],
      ),
      db.all<{
        sessionId: string
        costUsd: string | number | null
        openable: boolean
        title: string | null
        firstPrompt: string | null
        harness: string | null
        repo: string | null
        startedAt: Date | null
        chosen: boolean
        turns: number | null
        touched: number | null
        prep: StudySession['prep']
        prepError: string | null
        prepProgress: Record<string, unknown> | null
        prepProgressAt: Date | null
        reference: StudySession['reference']
      }>(
        // Its flags without their detail, which the session's own page reads. Its prep's progress only while the
        // prep runs: what an ended one last wrote is left in its row.
        `SELECT x.session_id AS "sessionId", s.cost_usd AS "costUsd", (${openableExpr}) AS openable,
                ${sessionTitle('s')} AS title, s.first_prompt AS "firstPrompt",
                s.source AS harness, s.repo,
                s.started_at AS "startedAt", x.chosen, x.turns, x.touched,
                coalesce(p.status, 'queued') AS prep, p.error AS "prepError",
                CASE WHEN p.status = 'running' THEN p.progress END AS "prepProgress",
                p.progress_at AS "prepProgressAt",
                CASE WHEN p.reference IS NOT NULL THEN jsonb_build_object(
                  'checkouts', jsonb_array_length(coalesce(p.reference -> 'patches', '[]')),
                  'files', (SELECT coalesce(sum(jsonb_array_length(coalesce(c -> 'files', '[]'))), 0)::int
                              FROM jsonb_array_elements(coalesce(p.reference -> 'patches', '[]')) c),
                  'empty', p.reference -> 'empty',
                  'flags', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', f -> 'kind', 'why', f -> 'why'))
                                       FROM jsonb_array_elements(p.reference -> 'flags') f), '[]')
                ) END AS reference
           FROM study_sessions x
           LEFT JOIN sessions s ON s.org_id = x.org_id AND s.session_id = x.session_id
           ${openableJoin}
           ${LATEST_PREP}
          WHERE x.org_id = $1 AND x.study_id = $2 AND x.kept
          ORDER BY x.labelled_at, x.session_id`,
        sessParams,
      ),
      db.all<RunSummaryRow & { sessionId: string; configId: string }>(
        `SELECT x.session_id AS "sessionId", x.config_id AS "configId", ${RUN_SUMMARY}, ${REUSED_FROM} ${READS}`,
        [orgId, id],
      ),
      db.all<{ dropped: string | null; kept: boolean | null; n: number }>(
        `SELECT dropped, kept, count(*)::int AS n FROM study_sessions
          WHERE org_id = $1 AND study_id = $2 AND labelled_at IS NOT NULL
          GROUP BY dropped, kept`,
        [orgId, id],
      ),
      db.get<{ mean: string | number | null } & MixRow>(
        `SELECT avg(s.cost_usd) AS mean, ${MIX} FROM study_sessions x
           JOIN sessions s ON s.org_id = x.org_id AND s.session_id = x.session_id
          WHERE x.org_id = $1 AND x.study_id = $2 AND x.kept`,
        [orgId, id],
      ),
      db.all<MixRow>(
        `SELECT s.cost_usd AS usd, ${Object.entries(TOKEN_COLUMNS)
          .map(([as, column]) => `s.${column} AS "${as}"`)
          .join(', ')} FROM study_sessions x
           LEFT JOIN sessions s ON s.org_id = x.org_id AND s.session_id = x.session_id
          WHERE x.org_id = $1 AND x.study_id = $2 AND x.chosen`,
        [orgId, id],
      ),
      ratingsOf(db, orgId, `study:${id}`),
      db.all<{
        config: string
        sessions: number
        meanScore: string | number | null
        costPerSession: string | number | null
        secondsPerSession: string | number | null
      }>(
        // Over the graded runs it reads: a run that ended in an error, or that no grader answered for, has no grade.
        `SELECT x.config_id AS config, count(*)::int AS sessions, avg(r.score) AS "meanScore",
                avg(r.agent_cost_usd) AS "costPerSession", avg(r.seconds) AS "secondsPerSession"
           ${READS} AND r.status = 'ok' AND r.score IS NOT NULL
          GROUP BY x.config_id ORDER BY avg(r.score) DESC, x.config_id`,
        [orgId, id],
      ),
      row.sessionsKept ? null : pickable(db, orgId, row.since, row.until, pickScope),
      supportMeans(db, orgId),
      factorOf(db, pricer, orgId, id),
      studySteps(db, orgId, id, {
        createdAt: iso(row.createdAt)!,
        configs: row.configs,
        status: row.status,
      }),
    ])
  const byRun = new Map<string, Record<string, StudyRunSummary>>()
  for (const r of runs) {
    ;(byRun.get(r.sessionId) ?? byRun.set(r.sessionId, {}).get(r.sessionId)!)[r.configId] = runSummary(r)
  }
  const dropped: Record<string, number> = {}
  for (const c of counts)
    if (c.kept === false) dropped[c.dropped ?? 'dropped'] = (dropped[c.dropped ?? 'dropped'] ?? 0) + c.n
  const chosen = chosenRows.map((c) => ({ costUsd: num(c.usd), tokens: mixOf(c).tokens }))
  const mean =
    num(keptRow?.mean) ??
    meanSessionCost({
      chosenUsd: chosen.map((c) => c.costUsd),
      atRandom: row.sessionsWanted,
      rangeMeanUsd: ranged?.sessions.meanCostUsd ?? null,
    })
  const mix = ranged
    ? plannedMix({
        chosen,
        atRandom: row.sessionsWanted,
        rangeMeanUsd: ranged.sessions.meanCostUsd,
        rangeMix: ranged.mix,
      })
    : mixOf(keptRow)
  const estimate = await estimateStudy({
    pricer,
    row,
    configs,
    sessions,
    runs,
    mean,
    mix,
    support,
    orgFactor,
  })
  return {
    ...listItem(row),
    baseDraftId: row.baseDraftId,
    maxMessages: row.maxMessages,
    since: iso(row.since),
    until: iso(row.until),
    settings: row.settings,
    force: row.force,
    shortReason: row.shortReason,
    error: row.error,
    selectCostUsd: Number(row.selectCostUsd),
    finishedAt: iso(row.finishedAt),
    createdBy: row.createdBy,
    configs: configs.map((c) => ({ ...c, servedAs: c.model ?? c.servedAs ?? '' })),
    sessions: sessions.map(({ prepProgressAt, openable, costUsd: _, ...s }) => {
      const canOpen = Boolean(openable)
      const rawRuns = byRun.get(s.sessionId) ?? {}
      const runsMap: Record<string, StudyRunSummary> = canOpen
        ? rawRuns
        : Object.fromEntries(Object.entries(rawRuns).map(([cid, run]) => [cid, { ...run, reason: null }]))
      return {
        ...s,
        openable: canOpen,
        title: canOpen ? s.title : null,
        firstPrompt: canOpen ? s.firstPrompt : null,
        prepError: canOpen ? s.prepError : null,
        reference: s.reference
          ? canOpen
            ? s.reference
            : {
                ...s.reference,
                empty: null,
                flags: s.reference.flags.map((f) => ({ kind: f.kind, why: null })),
              }
          : null,
        harness: s.harness ?? 'unknown',
        startedAt: iso(s.startedAt),
        prepProgress: prepProgressOf(s.prepProgress, prepProgressAt),
        runs: runsMap,
      }
    }),
    sessionsLabelled: counts.reduce((n, c) => n + c.n, 0),
    dropped,
    estimate,
    meanSessionUsd: mean,
    sessionMix: mix,
    judging: {
      comparisons: row.comparisons,
      judged: row.judged,
      failed: row.judgeFailed,
      costUsd: Number(row.judgeCostUsd ?? 0),
    },
    results: {
      ratings,
      stats: stats.map((x) => ({
        config: x.config,
        sessions: x.sessions,
        meanScore: rounded(num(x.meanScore), 4),
        costPerSession: rounded(num(x.costPerSession), 4),
        secondsPerSession: rounded(num(x.secondsPerSession), 1),
      })),
    },
    steps,
  }
}

const rounded = (x: number | null, n: number) => (x === null ? null : Math.round(x * 10 ** n) / 10 ** n)

interface RunSummaryRow {
  id: string
  status: string
  stoppedReason: string | null
  error: string | null
  seconds: string | number | null
  agent: string | number | null
  support: string | number | null
  grade: string | number | null
  score: number | null
  verdict: string | null
  reusedFrom?: StudyRunSummary['reusedFrom']
  progress: Record<string, unknown> | null
  progressAt: Date | null
}

/** A run's summary columns, from `study_runs` under the alias `r`. Its progress only while it runs: what an ended
 *  run last wrote is left in its row. */
const RUN_SUMMARY = `r.id, r.status, r.stopped_reason AS "stoppedReason", r.error, r.seconds,
  r.agent_cost_usd AS agent, r.replay_cost_usd AS support, r.grade_cost_usd AS grade, r.score, r.verdict,
  CASE WHEN r.status = 'running' THEN r.progress END AS progress, r.progress_at AS "progressAt"`

/**
 * Each of study `$2`'s (session, config), as `x`, and the run it reads, as `r`: its own, or the one it reuses
 * (AL-245), made by the study `o`.
 */
const READS = `FROM study_runs x
  JOIN study_runs r ON r.org_id = x.org_id AND r.id = coalesce(x.reuses, x.id)
  JOIN studies o ON o.org_id = r.org_id AND o.id = r.study_id
 WHERE x.org_id = $1 AND x.study_id = $2`

/** The study that made the run `READS` reads, when it is another's. */
const REUSED_FROM = `CASE WHEN x.reuses IS NOT NULL
  THEN jsonb_build_object('studyId', r.study_id, 'studyLabel', o.label) END AS "reusedFrom"`

const num = (x: string | number | null | undefined) => (x == null ? null : Number(x))

function runSummary(r: RunSummaryRow): StudyRunSummary {
  return {
    id: r.id,
    status: r.status,
    reason: r.status === 'error' ? (r.error ?? r.stoppedReason) : r.stoppedReason,
    seconds: num(r.seconds),
    costs: { agent: Number(r.agent ?? 0), support: Number(r.support ?? 0), grade: Number(r.grade ?? 0) },
    score: r.score === null ? null : Number(r.score),
    verdict: r.verdict,
    reusedFrom: r.reusedFrom ?? null,
    progress: progressOf(r.progress, r.progressAt),
  }
}

/** The worker's snapshot, its times in its clock's seconds. */
function progressOf(p: Record<string, unknown> | null, at: Date | null): StudyRunProgress | null {
  if (!p || !at) return null
  const n = (x: unknown) => (typeof x === 'number' ? x : null)
  return {
    phase: typeof p.phase === 'string' ? p.phase : 'setup',
    agentRun: n(p.agent_run),
    message: n(p.message),
    messages: n(p.messages),
    calls: n(p.calls),
    lastCallAt: time(p.last_call_at),
    modelCalls: n(p.model_calls),
    answers: n(p.answers) ?? 0,
    since: time(p.since),
    at: new Date(at).toISOString(),
  }
}

/** A time the worker wrote, in its clock's seconds. */
const time = (x: unknown) => (typeof x === 'number' ? new Date(x * 1000).toISOString() : null)

/** The worker's latest calls (`Progress._row`): each row as it wrote it, its times in its clock's seconds. */
function recentCallsOf(x: unknown): StudyRunCall[] {
  if (!Array.isArray(x)) return []
  const n = (v: unknown) => (typeof v === 'number' ? v : null)
  const s = (v: unknown) => (typeof v === 'string' ? v : null)
  return x.flatMap((c: Record<string, unknown>): StudyRunCall[] => {
    const at = time(c?.at)
    if (!at) return []
    return [
      {
        at,
        ended: time(c.ended),
        message: n(c.message),
        grader: c.grader === true,
        status: n(c.status),
        error: s(c.error),
        tools: Array.isArray(c.tools)
          ? c.tools.flatMap((t: Record<string, unknown>) =>
              typeof t?.name === 'string' ? [{ name: t.name, input: s(t.input) }] : [],
            )
          : [],
        text: s(c.text),
        outputTokens: n(c.output_tokens),
      },
    ]
  })
}

/** The prep worker's snapshot (`study/prep.py` `Steps`). */
function prepProgressOf(p: Record<string, unknown> | null, at: Date | null): StudyPrepProgress | null {
  if (!p || !at) return null
  return {
    step: typeof p.step === 'string' ? p.step : 'snapshot',
    since: time(p.since),
    at: new Date(at).toISOString(),
  }
}

/** One run of the organization's, for its page; undefined when it has none by that id (or viewer cannot open its session). */
export async function readStudyRun(
  db: DB,
  orgId: string,
  id: string,
  contextStudyId?: string | null,
  visible?: SessionVisibility,
): Promise<StudyRunResult | undefined> {
  const params: unknown[] = [orgId, id]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  const visJoin = visible ? `LEFT JOIN api_keys k ON k.id = x.key_id AND k.org_id = x.org_id` : ''
  const visWhere = visible ? ` AND ${visibleSql(visible, bind, 'x', 'k')}` : ''
  const row = await db.get<
    RunSummaryRow & {
      studyId: string
      studyLabel: string
      sessionId: string
      title: string | null
      firstPrompt: string | null
      repo: string | null
      harness: string
      configId: string
      role: 'baseline' | 'candidate'
      configLabel: string
      servedAs: string | null
      startedAt: Date | null
      finishedAt: Date | null
      settings: StudySettings
      detail: Record<string, unknown> | null
      blobs: Record<string, string> | null
      checks: CellCheck[] | null
      decisions: StudyDecision[] | null
      recentCalls: unknown
    }
  >(
    `SELECT ${RUN_SUMMARY}, r.checks,
            (SELECT p.decisions FROM session_prep p WHERE p.org_id = r.org_id AND p.session_id = r.session_id
                AND p.status = 'ok' ORDER BY p.version DESC LIMIT 1) AS decisions,
            r.study_id AS "studyId", s.label AS "studyLabel", r.session_id AS "sessionId",
            ${sessionTitle('x')} AS title, x.first_prompt AS "firstPrompt", x.repo, r.harness, c.id AS "configId", c.role, c.label AS "configLabel",
            coalesce(c.model, d.routing ->> 'model_id') AS "servedAs", r.started_at AS "startedAt",
            r.finished_at AS "finishedAt", s.settings, r.detail, r.blobs,
            CASE WHEN r.status = 'running' THEN r.recent_calls END AS "recentCalls"
       FROM study_runs r
       JOIN studies s ON s.org_id = r.org_id AND s.id = r.study_id
       JOIN study_configs c ON c.org_id = r.org_id AND c.study_id = r.study_id AND c.id = r.config_id
       LEFT JOIN routing_drafts d ON d.org_id = c.org_id AND d.id = c.draft_id
       LEFT JOIN sessions x ON x.org_id = r.org_id AND x.session_id = r.session_id
       ${visJoin}
      WHERE r.org_id = $1 AND r.id = $2${visWhere}`,
    params,
  )
  if (!row) return undefined
  const ctx =
    contextStudyId && contextStudyId !== row.studyId
      ? await db.get<{
          studyId: string
          studyLabel: string
          settings: StudySettings
          configId: string
          role: 'baseline' | 'candidate'
          configLabel: string
          servedAs: string | null
        }>(
          `SELECT s.id AS "studyId", s.label AS "studyLabel", s.settings,
                  c.id AS "configId", c.role, c.label AS "configLabel",
                  coalesce(c.model, d.routing ->> 'model_id') AS "servedAs"
             FROM study_runs x
             JOIN studies s ON s.org_id = x.org_id AND s.id = x.study_id
             JOIN study_configs c ON c.org_id = x.org_id AND c.study_id = x.study_id AND c.id = x.config_id
             LEFT JOIN routing_drafts d ON d.org_id = c.org_id AND d.id = c.draft_id
            WHERE x.org_id = $1 AND x.study_id = $2 AND x.session_id = $3 AND coalesce(x.reuses, x.id) = $4
            ORDER BY c.position LIMIT 1`,
          [orgId, contextStudyId, row.sessionId, id],
        )
      : null
  const activeStudyId = ctx?.studyId ?? row.studyId
  // Its own study's comparisons, and those of any study that reuses it, each with that study's configs as sides.
  const [judged, siblingRows] = await Promise.all([
    db.all<{
      id: string
      study_id: string
      study_label: string
      run_a: string
      run_b: string
      side_a: string
      side_b: string
      label_a: string
      label_b: string
      preference: string | null
      criteria: StudyRunComparison['criteria']
      analysis: string | null
      judge_model: string
    }>(
      `SELECT j.id, j.study_id, js.label AS study_label, j.run_a, j.run_b, j.side_a, j.side_b, a.label AS label_a,
              b.label AS label_b, j.preference, j.criteria, j.analysis, j.judge_model
         FROM study_comparisons j
         JOIN studies js ON js.org_id = j.org_id AND js.id = j.study_id
         JOIN study_configs a ON a.org_id = j.org_id AND a.study_id = j.study_id AND a.id = j.side_a
         JOIN study_configs b ON b.org_id = j.org_id AND b.study_id = j.study_id AND b.id = j.side_b
        WHERE j.org_id = $1 AND (j.run_a = $2 OR j.run_b = $2) AND j.status = 'ok'
        ORDER BY j.finished_at, j.id`,
      [orgId, id],
    ),
    db.all<{
      configId: string
      role: 'baseline' | 'candidate'
      label: string
      position: number
      runId: string | null
      status: string | null
      score: number | null
      verdict: string | null
    }>(
      `SELECT c.id AS "configId", c.role, c.label, c.position,
              r.id AS "runId", r.status, r.score, r.verdict
         FROM study_configs c
         LEFT JOIN study_runs x
           ON x.org_id = c.org_id AND x.study_id = c.study_id AND x.config_id = c.id AND x.session_id = $3
         LEFT JOIN study_runs r
           ON r.org_id = x.org_id AND r.id = coalesce(x.reuses, x.id)
        WHERE c.org_id = $1 AND c.study_id = $2
        ORDER BY c.position`,
      [orgId, activeStudyId, row.sessionId],
    ),
  ])
  const comparisons = judged.map((c): StudyRunComparison => {
    const mine = c.run_a === id ? 0 : 1
    return {
      id: c.id,
      study: { id: c.study_id, label: c.study_label },
      other:
        mine === 0
          ? { config: c.side_b, label: c.label_b, run: c.run_b }
          : { config: c.side_a, label: c.label_a, run: c.run_a },
      side: mine === 0 ? 'A' : 'B',
      preference: c.preference ? (FROM_SIDE[c.preference]?.[mine] ?? null) : null,
      criteria: c.criteria,
      analysis: c.analysis,
      judgeModel: c.judge_model,
    }
  })
  const summary = runSummary(row)
  return {
    id: row.id,
    studyId: activeStudyId,
    studyLabel: ctx?.studyLabel ?? row.studyLabel,
    sessionId: row.sessionId,
    title: row.title,
    firstPrompt: row.firstPrompt,
    repo: row.repo,
    harness: row.harness,
    config: {
      id: ctx?.configId ?? row.configId,
      role: ctx?.role ?? row.role,
      label: ctx?.configLabel ?? row.configLabel,
      servedAs: (ctx ? ctx.servedAs : row.servedAs) ?? '',
    },
    status: row.status,
    stoppedReason: row.stoppedReason,
    error: row.error,
    seconds: num(row.seconds),
    costs: summary.costs,
    score: summary.score,
    verdict: summary.verdict,
    checks: row.checks ?? [],
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    settings: ctx?.settings ?? row.settings,
    detail: row.detail ?? {},
    blobs: Object.keys(row.blobs ?? {}),
    decisions: Array.isArray(row.decisions) ? row.decisions : [],
    comparisons,
    siblings: siblingRows.map((s) => ({
      configId: s.configId,
      role: s.role,
      label: s.label,
      position: s.position,
      runId: s.runId,
      status: s.status,
      score: s.score === null ? null : Number(s.score),
      verdict: s.verdict,
    })),
    progress: summary.progress,
    recentCalls: summary.progress ? recentCallsOf(row.recentCalls) : null,
  }
}

/** The digest of a blob a run's row names; null when it names none by that name, or there is no such run (or viewer cannot open its session). */
export async function studyRunBlobDigest(
  db: DB,
  orgId: string,
  id: string,
  name: string,
  visible?: SessionVisibility,
): Promise<string | null> {
  const params: unknown[] = [orgId, id, name]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  const visJoin = visible
    ? `LEFT JOIN sessions x ON x.org_id = r.org_id AND x.session_id = r.session_id
       LEFT JOIN api_keys k ON k.id = x.key_id AND k.org_id = x.org_id`
    : ''
  const visWhere = visible ? ` AND ${visibleSql(visible, bind, 'x', 'k')}` : ''
  const row = await db.get<{ digest: string | null }>(
    `SELECT r.blobs ->> $3 AS digest FROM study_runs r ${visJoin} WHERE r.org_id = $1 AND r.id = $2${visWhere}`,
    params,
  )
  return row?.digest ?? null
}

/** What the mining service's prep keeps in `session_prep.reference` (`study/prep.py`). */
interface StoredReference {
  patches?: Array<{
    repo?: string | null
    checkout: string | null
    branch?: string | null
    from: 'start' | 'made' | 'upstream'
    base?: string | null
    files?: string[]
    evidence?: StudyReferencePatch['evidence']
    files_without_evidence?: string[]
    patch_blob?: string
  }>
  empty?: string | null
  flags?: StudyFlag[]
  summary?: Record<string, unknown>
}

function keptSessionFrom(visible: SessionVisibility | undefined, bind: (value: unknown) => string): string {
  const visJoin = visible
    ? `LEFT JOIN sessions s ON s.org_id = x.org_id AND s.session_id = x.session_id
       LEFT JOIN api_keys k ON k.id = s.key_id AND k.org_id = s.org_id`
    : ''
  const visWhere = visible ? ` AND ${visibleSql(visible, bind)}` : ''
  return `FROM study_sessions x ${visJoin} ${LATEST_PREP}
    WHERE x.org_id = $1 AND x.study_id = $2 AND x.session_id = $3 AND x.kept${visWhere}`
}

/**
 * A kept session's reference, from its latest prep; null when that prep made
 * none (it is running, failed, or is from before references), undefined when
 * the study did not keep the session or the organization has no such study (or viewer cannot open the session).
 */
export async function readStudySessionReference(
  db: DB,
  orgId: string,
  studyId: string,
  sessionId: string,
  visible?: SessionVisibility,
): Promise<StudySessionReference | null | undefined> {
  const params: unknown[] = [orgId, studyId, sessionId]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  const row = await db.get<{ reference: StoredReference | null }>(
    `SELECT p.reference ${keptSessionFrom(visible, bind)}`,
    params,
  )
  if (!row) return undefined
  const r = row.reference
  if (!r) return null
  return {
    patches: (r.patches ?? []).map((c) => ({
      repo: c.repo ?? null,
      checkout: c.checkout,
      branch: c.branch ?? null,
      from: c.from,
      base: c.base ?? null,
      files: c.files ?? [],
      evidence: c.evidence ?? null,
      filesWithoutEvidence: c.files_without_evidence ?? [],
    })),
    empty: r.empty ?? null,
    flags: r.flags ?? [],
    summary: r.summary ?? {},
  }
}

/**
 * The digest of one of a kept session's reference patches, by its place
 * (`patches[n]`); null when there is none there, or the study did not keep
 * the session (or viewer cannot open the session).
 */
export async function studySessionPatchDigest(
  db: DB,
  orgId: string,
  studyId: string,
  sessionId: string,
  n: number,
  visible?: SessionVisibility,
): Promise<string | null> {
  const params: unknown[] = [orgId, studyId, sessionId, n]
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }
  const row = await db.get<{ digest: string | null }>(
    `SELECT p.reference -> 'patches' -> $4::int ->> 'patch_blob' AS digest ${keptSessionFrom(visible, bind)}`,
    params,
  )
  return row?.digest ?? null
}

/**
 * Cancel a live study: its queued runs too, and its drafts retired. A running
 * run sees the cancel at its next lease renewal and stops. False for a study
 * the organization doesn't have, or one already over.
 */
export async function cancelStudy(db: DB, orgId: string, id: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const study = await tx.get<{ base: string | null }>(
      `UPDATE studies SET status = 'cancelled', finished_at = now()
        WHERE org_id = $1 AND id = $2 AND status IN ('selecting', 'running', 'judging')
        RETURNING base_draft_id AS base`,
      [orgId, id],
    )
    if (!study) return false
    await tx.run(
      `UPDATE study_runs SET status = 'cancelled', finished_at = now()
        WHERE org_id = $1 AND study_id = $2 AND status = 'queued'`,
      [orgId, id],
    )
    await tx.run(
      `UPDATE study_comparisons SET status = 'cancelled', finished_at = now()
        WHERE org_id = $1 AND study_id = $2 AND status = 'queued'`,
      [orgId, id],
    )
    await tx.run(
      `UPDATE routing_drafts SET retired_at = now()
        WHERE org_id = $1 AND retired_at IS NULL
          AND (id = $2 OR id IN (SELECT draft_id FROM study_configs WHERE org_id = $1 AND study_id = $3))`,
      [orgId, study.base, id],
    )
    return true
  })
}
