/**
 * Per-organization usage, read from `requests`.
 *
 * **Fact tables only.** There is no rollup table, no materialized view and no
 * nightly job: every figure here is aggregated at read time from the rows the
 * gateway captured, filtered on `org_id`. That is `docs/control-plane.md`'s
 * instruction and it is the right one at this scale -- a pre-aggregate is a
 * second copy of the truth that goes stale, and the first thing anybody asks
 * of a usage screen is a cut nobody pre-computed.
 *
 * `requests` belongs to the **gateway's** migration ledger; this module only
 * reads it. Nothing here writes to it, and the one schema change C3 needed --
 * an index on `(org_id, received_at)` -- is `migrations/022_requests_org_usage.sql`
 * on the gateway's side, by the ownership-by-reader rule R2 settled.
 *
 * Three properties of that table decide the shape of everything below, and
 * getting any of them wrong produces a number that looks authoritative and is
 * not.
 *
 * **`billed` and `notional` must never be summed.** `cost_basis` says which a
 * figure is: metered credit that is money owed, or a subscription turn that
 * consumed a plan already paid for. `005_cost_basis.sql` puts it plainly --
 * a total that adds them "is neither spend nor usage". So every query here
 * splits them, and there is deliberately no field called `totalCost`.
 *
 * **A missing cost is not zero.** `cost_usd` is null whenever the price table
 * had no entry, or the upstream reported no usage at all, and `cost_absent`
 * says which. `003_cost.sql` cites LiteLLM's own warning that a missing entry
 * makes spend "silently read as free". `sum()` skips nulls, so a bare sum is
 * exactly that bug -- which is why every result carries the count of rows it
 * could not price, and `unpricedReasons` exists to say why.
 *
 * **The classifier's spend is real and lives nowhere else.** A routing
 * decision calls a model, and `007_classifier.sql` notes that call "does not
 * appear as a request row anywhere". `classifier_cost_usd` on the row it
 * decided is the only record of it. It is reported separately rather than
 * folded into either total, because there is no `classifier_cost_basis`
 * column and so nothing says whether it was billed or notional.
 */
import type { DB } from './db'

/**
 * The window a usage question is asked over: half-open, `[from, to)`.
 *
 * Half-open so that consecutive windows tile without double-counting a row
 * that lands exactly on a boundary — which for a day boundary is a real row
 * rather than a theoretical one.
 */
export interface UsageWindow {
  from: Date
  to: Date
}

/** Tokens, by the kinds the capture distinguishes. */
export interface TokenTotals {
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  thinking: number
}

export interface UsageSummary {
  requests: number
  /** `status >= 400`. Distinct from aborted: the client hanging up is not a failure. */
  errors: number
  clientAborted: number
  tokens: TokenTotals
  /** Money owed: `cost_basis = 'billed'`. */
  billedUsd: number
  /** Plan consumption: `cost_basis = 'notional'`. Never added to the above. */
  notionalUsd: number
  /**
   * What classification cost. See the module note. Every call, not only
   * routing decisions: the signals queue worker labels named traffic, and a
   * routed turn the request path did not classify, off the request path, and
   * that spend lands in the same column.
   */
  classifierUsd: number
  /** Rows carrying a classifier call, from either producer. */
  classifierCalls: number
  /**
   * Calls with no cost figure -- a timeout, typically. A per-call cost divides
   * by `classifierCalls - classifierUnpriced`, not by all of them.
   */
  classifierUnpriced: number
  /** Rows carrying no dollar figure at all. **Not zero-cost rows.** */
  unpriced: number
  latency: Latency
}

/**
 * Latency, as the two figures that are actually latency.
 *
 * **Not total duration.** On a streamed coding-agent turn that is mostly how
 * long the answer was: a p50 of five seconds says the replies ran to ~400
 * tokens, not that anything was slow. So what is reported is when the answer
 * started, and how much of the wait before that was ours.
 *
 * Every figure is milliseconds, and null rather than zero when no row
 * qualifies: a p95 of zero is a claim about latency, and "no requests" is not
 * one.
 */
export interface Latency {
  /**
   * Client-observed time to first byte, on successful **streamed** requests
   * only. An unstreamed response's first byte is its whole body, and a failure
   * is not an answer starting. One figure, not split by routing: routed and
   * named traffic go to different models, and the split would show the model
   * mix rather than what routing costs.
   */
  ttftP50Ms: number | null
  ttftP95Ms: number | null
  /**
   * `dispatch_ms` -- arrival to the answering upstream seeing the request --
   * on named traffic, where it is auth, lookup and header work and nothing
   * else.
   */
  namedOverheadP50Ms: number | null
  /**
   * The same on routed traffic, with a p95 because the median hides the
   * classifier: most routed requests reuse the session's decision and never
   * call it, so its cost lives in the tail. Includes the round trip of any
   * option that refused before failover, which also happened before the
   * answering upstream saw the request.
   */
  routedOverheadP50Ms: number | null
  routedOverheadP95Ms: number | null
  /** Routed requests, the denominator for `classified`. */
  routed: number
  /**
   * Routed requests the classifier blocked. See `BLOCKED` for how that is
   * told apart from a worker's label on the same kind of row.
   */
  classified: number
  /** How long it blocked for, over `classified`. */
  classifierP50Ms: number | null
}

export interface DayRow {
  /** `YYYY-MM-DD`, in UTC. */
  day: string
  requests: number
  errors: number
  tokens: TokenTotals
  billedUsd: number
  notionalUsd: number
  unpriced: number
}

export interface ModelRow {
  /** The model actually served. See `SERVED_MODEL`. */
  model: string
  /** Whether the router chose it, rather than the client naming it. */
  routed: number
  requests: number
  errors: number
  tokens: TokenTotals
  billedUsd: number
  notionalUsd: number
  unpriced: number
}

export interface KeyRow {
  keyPrefix: string
  /** From `api_keys`, when the key still exists. Null for one the org deleted. */
  name: string | null
  revoked: boolean
  requests: number
  tokens: TokenTotals
  billedUsd: number
  notionalUsd: number
  unpriced: number
  lastSeen: Date
}

export interface UnpricedReason {
  /** `unknown_model`, `usage_absent`, or the retired `client_credential`. */
  reason: string
  requests: number
  /** So "add this model to the price table" has somewhere to start. */
  models: string[]
}

export interface RequestRow {
  id: string
  receivedAt: Date
  keyPrefix: string
  model: string | null
  routeModel: string | null
  /** Why a routed request was served on what it was (`route_reason`). Null on
   * named traffic. What the per-request badge shows, now that there are no
   * tiers to name. */
  routeReason: string | null
  providerId: string
  status: number
  errorKind: string | null
  clientAborted: boolean
  stream: boolean
  durationMs: number
  ttftMs: number | null
  inputTokens: number
  outputTokens: number
  costUsd: number | null
  costBasis: string | null
  costAbsent: string | null
  harness: string | null
  sessionId: string | null
  taskType: string | null
  predictedComplexity: string | null
  /** Every label on the row, keyed by signal name. `taskType` and
   * `predictedComplexity` are the two seeded ones, read out of this. */
  signals: Record<string, string> | null
}

/**
 * What `model: auto` did: where it sent traffic, and how it decided.
 *
 * Routed rows only -- `route_model IS NOT NULL`, the same line `ModelRow.routed`
 * draws.
 *
 * **`costUsd` sums billed and notional**, against the module note, and on
 * purpose: this is a share -- how the routed spend divides across models -- and
 * a share is the same question whichever way a row is paid for. It lives here
 * and not on `UsageSummary`, whose contract is that no such total exists; a
 * figure for money owed still has to come from `billedUsd`. Unpriced rows are
 * in the request counts and add nothing to the cost.
 */
export interface AutoRouting {
  requests: number
  costUsd: number
  /** By the model served, most requests first. */
  byModel: Array<{ model: string; requests: number; costUsd: number }>
  /**
   * How each routed request was decided, as four of `route_reason`'s values.
   * The rest -- fallbacks, timeouts, a list that could not take the request --
   * are left out on purpose, so these need not sum to `requests`.
   * `notEnoughData` is a `noRule` whose rule-read signal came back
   * `not-enough-data`: the ask pointed at contents not yet read.
   */
  decisions: { ruleMatched: number; noRule: number; notEnoughData: number; inherited: number }
  /**
   * Every label on a request that made a decision, by signal and value.
   *
   * Over **decisions, not requests**: an inherited turn reuses a decision,
   * and on prod most routed requests (73-93%) are inherited. It usually carries no
   * labels, and when the queue worker wrote some afterwards, counting them
   * would count the session's decision twice.
   */
  signals: Array<{ signal: string; value: string; decisions: number }>
  savings: AutoSavings
}

/**
 * What routed traffic cost, against what it would have cost had every request
 * gone to the default model. **An estimate**: `docs/auto-routing.md` §10 --
 * without a holdout arm the counterfactual is modelled, not measured.
 *
 * The method, and why each piece is there:
 *
 * - **Actual is `cost_usd` as recorded**, so this reconciles with every other
 *   figure on the page. Unpriced rows are left out of both sides.
 * - **Rows served on the default model in force are held at what they cost.**
 *   A request served on Opus 5.5 is the default's choice, and Opus 5.5 is
 *   *cheaper* than Opus 5 -- repricing it would credit routing with a saving it
 *   did not make. Matched on the model, whichever provider served it, since
 *   there are no tiers to match on (docs/tierless-routing.md).
 * - **Everything else is repriced at Opus 5 rates, token for token**, output
 *   included: it assumes Opus would have written as much.
 * - **The cache split is corrected at switches only.** A request whose
 *   lineage (session and subagent) had just been served by a different model
 *   rebuilt a prefix that staying put would have read, so the counterfactual
 *   reads it -- provided the previous call was within the cache TTL and the
 *   prompt did not shrink. That correction also charges an escalation's
 *   rebuild back on Opus to routing. It is applied at switches and nowhere
 *   else because re-splitting every row "as if warm" failed calibration on
 *   prod: on unswitched sessions, where the counterfactual must equal what
 *   was paid, it overpredicted by 38%.
 *
 * Hardcoded to one organization's shape for now: the default model is Opus 5
 * before 24 September 2026 and Opus 5.5 from then on ([`DEFAULT_MODELS`]),
 * each row priced at the one in force when it was received. Both prod orgs
 * actually moved their default to Opus 5.5 on the 23rd; the
 * cutoff is a round date until the gateway records the default per row. A
 * lineage's first request in the window has no predecessor to compare with,
 * so a switch across the window's start is missed.
 */
export interface AutoSavings {
  /** The default models in force over the window, oldest first. */
  defaultModels: string[]
  /** Priced routed requests, the rows both figures cover. */
  requests: number
  actualUsd: number
  /** The counterfactual. What was saved is this less `actualUsd`. */
  defaultUsd: number
}

/**
 * The default model over time, oldest first, each in force from `from` until
 * the next. Catalog ids; USD per million tokens, from
 * `crates/core/data/models.json`.
 */
const DEFAULT_MODELS = [
  {
    from: new Date(0),
    model: 'claude-opus-5',
    rates: { input: 5, output: 25, write5m: 6.25, write1h: 10, read: 0.5 },
  },
  {
    from: new Date('2026-09-24T00:00:00Z'),
    model: 'claude-opus-5-5',
    rates: { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 },
  },
]

/** The default models in force at some point in `[from, to)`. */
function defaultModelsIn(window: UsageWindow): string[] {
  return DEFAULT_MODELS.filter(
    (d, i) => d.from < window.to && (DEFAULT_MODELS[i + 1]?.from ?? Infinity) > window.from,
  ).map((d) => d.model)
}

/** SQL for one rate of the default model in force at the row's `received_at`. */
function defaultRate(key: keyof (typeof DEFAULT_MODELS)[number]['rates']): string {
  const later = DEFAULT_MODELS.slice(1).reverse()
  const arms = later.map((d) => `WHEN received_at >= '${d.from.toISOString()}' THEN ${d.rates[key]}`)
  return `(CASE ${arms.join(' ')} ELSE ${DEFAULT_MODELS[0]!.rates[key]} END)`
}

/** SQL for the catalog id of the default model in force at the row's `received_at`. */
function defaultModel(): string {
  const later = DEFAULT_MODELS.slice(1).reverse()
  const arms = later.map((d) => `WHEN received_at >= '${d.from.toISOString()}' THEN '${d.model}'`)
  return `(CASE ${arms.join(' ')} ELSE '${DEFAULT_MODELS[0]!.model}' END)`
}

/** SQL for whether the row was served on the default model in force: its
 * gateway id, with any `provider/` namespace removed, is that catalog id. */
const ON_DEFAULT_MODEL = `regexp_replace(route_model, '^.*/', '') = ${defaultModel()}`

/** `route_reason`s that are a decision being made now. */
const DECIDED = `route_reason IN ('rule_matched', 'no_rule', 'not_enough_data')`

const ROUTED = `route_model IS NOT NULL`

export async function autoRouting(db: DB, orgId: string, window: UsageWindow): Promise<AutoRouting> {
  const writeRate = `(share_1h * ${defaultRate('write1h')} + (1 - share_1h) * ${defaultRate('write5m')})`
  const [totals, byModel, signals, savings] = await Promise.all([
    db.get<Record<string, number>>(
      `SELECT count(*)::int AS requests,
              coalesce(sum(cost_usd), 0)::float8 AS "costUsd",
              count(*) FILTER (WHERE route_reason = 'rule_matched')::int AS "ruleMatched",
              count(*) FILTER (WHERE route_reason = 'no_rule')::int AS "noRule",
              count(*) FILTER (WHERE route_reason = 'not_enough_data')::int AS "notEnoughData",
              count(*) FILTER (WHERE route_reason = 'inherited')::int AS inherited
         FROM requests WHERE ${SCOPE} AND ${ROUTED}`,
      params(orgId, window),
    ),
    db.all<Record<string, unknown>>(
      `SELECT route_model AS model, count(*)::int AS requests,
              coalesce(sum(cost_usd), 0)::float8 AS "costUsd"
         FROM requests WHERE ${SCOPE} AND ${ROUTED}
        GROUP BY 1 ORDER BY count(*) DESC, 1`,
      params(orgId, window),
    ),
    db.all<Record<string, unknown>>(
      `SELECT s.key AS signal, s.value, count(*)::int AS decisions
         FROM requests, jsonb_each_text(signals) AS s
        WHERE ${SCOPE} AND ${ROUTED} AND ${DECIDED}
        GROUP BY 1, 2 ORDER BY 1, count(*) DESC, 2`,
      params(orgId, window),
    ),
    db.get<Record<string, number>>(
      `WITH lineage AS (
         SELECT route_model, received_at, cost_usd, input_tokens, output_tokens,
                cache_read_tokens AS rd, cache_creation_tokens AS wr,
                cache_creation_5m AS w5, cache_creation_1h AS w1h,
                lag(route_model) OVER w AS prev_model,
                lag(received_at) OVER w AS prev_at,
                lag(cache_read_tokens + cache_creation_tokens) OVER w AS prev_cached,
                bool_or(cache_creation_1h > 0) OVER (PARTITION BY coalesce(session_id, id), agent_id)
                  AS uses_1h
           FROM requests
          WHERE ${SCOPE} AND ${ROUTED} AND cost_usd IS NOT NULL
            AND input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens > 0
         WINDOW w AS (PARTITION BY coalesce(session_id, id), agent_id ORDER BY received_at, id)
       ), switched AS (
         SELECT *,
                prev_model IS NOT NULL AND prev_model <> route_model
                  AND received_at - prev_at
                      <= CASE WHEN uses_1h THEN interval '1 hour' ELSE interval '5 minutes' END
                  AND rd + wr >= prev_cached AS warm,
                CASE WHEN w5 + w1h > 0 THEN w1h::float8 / (w5 + w1h)
                     WHEN uses_1h THEN 1.0 ELSE 0.0 END AS share_1h
           FROM lineage
       ), split AS (
         SELECT *,
                CASE WHEN warm THEN greatest(prev_cached, rd) ELSE rd END AS rd_cf,
                CASE WHEN warm THEN rd + wr - greatest(prev_cached, rd) ELSE wr END AS wr_cf
           FROM switched
       )
       SELECT count(*)::int AS requests,
              coalesce(sum(cost_usd), 0)::float8 AS "actualUsd",
              coalesce(sum(CASE WHEN ${ON_DEFAULT_MODEL}
                THEN cost_usd + ((rd_cf - rd) * ${defaultRate('read')} + (wr_cf - wr) * ${writeRate}) / 1e6
                ELSE (input_tokens * ${defaultRate('input')} + rd_cf * ${defaultRate('read')}
                      + wr_cf * ${writeRate} + output_tokens * ${defaultRate('output')}) / 1e6
              END), 0)::float8 AS "defaultUsd"
         FROM split`,
      params(orgId, window),
    ),
  ])
  const share = (row: Record<string, unknown>) => ({
    requests: Number(row.requests),
    costUsd: Number(row.costUsd),
  })
  return {
    requests: Number(totals?.requests ?? 0),
    costUsd: Number(totals?.costUsd ?? 0),
    byModel: byModel.map((row) => ({ model: String(row.model), ...share(row) })),
    decisions: {
      ruleMatched: Number(totals?.ruleMatched ?? 0),
      noRule: Number(totals?.noRule ?? 0),
      notEnoughData: Number(totals?.notEnoughData ?? 0),
      inherited: Number(totals?.inherited ?? 0),
    },
    signals: signals.map((row) => ({
      signal: String(row.signal),
      value: String(row.value),
      decisions: Number(row.decisions),
    })),
    savings: {
      defaultModels: defaultModelsIn(window),
      requests: Number(savings?.requests ?? 0),
      actualUsd: Number(savings?.actualUsd ?? 0),
      defaultUsd: Number(savings?.defaultUsd ?? 0),
    },
  }
}

/**
 * The model a row was actually served on.
 *
 * `route_model` is the gateway id a routing decision chose and is **null on
 * named traffic**, which `010_route.sql` calls load-bearing: `model_requested`
 * keeps whatever the client sent, so the two together say both what was asked
 * for and what answered. Not `model_transport`, which is the provider's own
 * name for it -- `us.anthropic.claude-sonnet-5` against
 * `bedrock-claude-sonnet-5` -- and cannot be compared with a routing list or a
 * pin.
 */
const SERVED_MODEL = `coalesce(route_model, model_requested, '(unnamed)')`

/**
 * A classifier call the request waited for.
 *
 * No column says which producer wrote `classifier_ms` -- the queue worker's
 * write-back fills the same one -- so this reads it off the structure. The
 * request path's call happens before dispatch, and `Timings::classified` nests
 * it inside `dispatch_ms`, so it can never exceed it. The worker's runs after
 * the fact and is unrelated to dispatch: on prod its labels on inherited
 * routed turns run ~700ms against a dispatch of a few. Named traffic never
 * runs the request-path classifier, so `route_model` rules it out first.
 */
const BLOCKED = `route_model IS NOT NULL AND classifier_ms <= dispatch_ms`

/** The window predicate, and the only place `org_id` is applied. */
const SCOPE = `org_id = $1 AND received_at >= $2 AND received_at < $3`

interface RawTokens {
  tokensInput: number
  tokensOutput: number
  tokensCacheRead: number
  tokensCacheCreation: number
  tokensThinking: number
}

function tokensOf(row: RawTokens): TokenTotals {
  return {
    input: Number(row.tokensInput),
    output: Number(row.tokensOutput),
    cacheRead: Number(row.tokensCacheRead),
    cacheCreation: Number(row.tokensCacheCreation),
    thinking: Number(row.tokensThinking),
  }
}

/**
 * The token and cost fragments every aggregate is built from, so the three
 * hazards in the module note are stated once rather than in six queries.
 *
 * Taking the table alias as an argument rather than being a constant that a
 * join has to rewrite: `usageByKey` joins `api_keys`, and a fragment patched
 * with a regular expression at the call site is a fragment whose next edit
 * silently stops being patched.
 *
 * `filter (where …)` rather than `sum(case …)`, because it makes "billed only"
 * a property of the aggregate rather than an expression somebody can copy
 * without noticing its condition came along.
 */
function tokenSums(t = ''): string {
  const c = (column: string) => `coalesce(sum(${t}${column}), 0)::bigint`
  return `${c('input_tokens')}          AS "tokensInput",
          ${c('output_tokens')}         AS "tokensOutput",
          ${c('cache_read_tokens')}     AS "tokensCacheRead",
          ${c('cache_creation_tokens')} AS "tokensCacheCreation",
          ${c('thinking_tokens')}       AS "tokensThinking"`
}

/**
 * **`billed` and `notional` are never added together**, and there is
 * deliberately no `totalUsd` for somebody to reach for. See the module note.
 * `unpriced` rides alongside because `sum()` skips nulls, so a bare sum of
 * `cost_usd` reads an unpriced model as free.
 */
function costSums(t = ''): string {
  return `coalesce(sum(${t}cost_usd) FILTER (WHERE ${t}cost_basis = 'billed'), 0)::float8   AS "billedUsd",
          coalesce(sum(${t}cost_usd) FILTER (WHERE ${t}cost_basis = 'notional'), 0)::float8 AS "notionalUsd",
          count(*) FILTER (WHERE ${t}cost_usd IS NULL)::int                                 AS "unpriced"`
}

function params(orgId: string, window: UsageWindow): unknown[] {
  return [orgId, window.from, window.to]
}

export async function usageSummary(db: DB, orgId: string, window: UsageWindow): Promise<UsageSummary> {
  const row = await db.get<RawTokens & Record<string, number | null>>(
    `SELECT count(*)::int AS requests,
            count(*) FILTER (WHERE status >= 400)::int AS errors,
            count(*) FILTER (WHERE client_aborted)::int AS "clientAborted",
            ${tokenSums()},
            ${costSums()},
            -- Reported, never folded into either total above: there is no
            -- classifier_cost_basis column, so nothing says which kind it is.
            coalesce(sum(classifier_cost_usd), 0)::float8 AS "classifierUsd",
            count(*) FILTER (WHERE classifier_ms IS NOT NULL OR classifier_cost_usd IS NOT NULL)::int
              AS "classifierCalls",
            count(*) FILTER (WHERE classifier_ms IS NOT NULL AND classifier_cost_usd IS NULL)::int
              AS "classifierUnpriced",
            -- Latency; see the Latency interface. percentile_disc skips nulls, so a row
            -- that never dispatched or never got a first byte drops out rather
            -- than counting as zero.
            percentile_disc(0.5) WITHIN GROUP (ORDER BY ttft_ms)
              FILTER (WHERE stream AND status < 400)::bigint AS "ttftP50Ms",
            percentile_disc(0.95) WITHIN GROUP (ORDER BY ttft_ms)
              FILTER (WHERE stream AND status < 400)::bigint AS "ttftP95Ms",
            percentile_disc(0.5) WITHIN GROUP (ORDER BY dispatch_ms)
              FILTER (WHERE route_model IS NULL)::bigint AS "namedOverheadP50Ms",
            percentile_disc(0.5) WITHIN GROUP (ORDER BY dispatch_ms)
              FILTER (WHERE route_model IS NOT NULL)::bigint AS "routedOverheadP50Ms",
            percentile_disc(0.95) WITHIN GROUP (ORDER BY dispatch_ms)
              FILTER (WHERE route_model IS NOT NULL)::bigint AS "routedOverheadP95Ms",
            count(*) FILTER (WHERE route_model IS NOT NULL)::int AS routed,
            count(*) FILTER (WHERE ${BLOCKED})::int AS classified,
            percentile_disc(0.5) WITHIN GROUP (ORDER BY classifier_ms)
              FILTER (WHERE ${BLOCKED})::bigint AS "classifierP50Ms"
       FROM requests WHERE ${SCOPE}`,
    params(orgId, window),
  )
  return {
    requests: Number(row?.requests ?? 0),
    errors: Number(row?.errors ?? 0),
    clientAborted: Number(row?.clientAborted ?? 0),
    tokens: tokensOf(row as RawTokens),
    billedUsd: Number(row?.billedUsd ?? 0),
    notionalUsd: Number(row?.notionalUsd ?? 0),
    classifierUsd: Number(row?.classifierUsd ?? 0),
    classifierCalls: Number(row?.classifierCalls ?? 0),
    classifierUnpriced: Number(row?.classifierUnpriced ?? 0),
    unpriced: Number(row?.unpriced ?? 0),
    latency: {
      ttftP50Ms: ms(row?.ttftP50Ms),
      ttftP95Ms: ms(row?.ttftP95Ms),
      namedOverheadP50Ms: ms(row?.namedOverheadP50Ms),
      routedOverheadP50Ms: ms(row?.routedOverheadP50Ms),
      routedOverheadP95Ms: ms(row?.routedOverheadP95Ms),
      routed: Number(row?.routed ?? 0),
      classified: Number(row?.classified ?? 0),
      classifierP50Ms: ms(row?.classifierP50Ms),
    },
  }
}

/** Null stays null: see `Latency` on why a missing percentile is not zero. */
function ms(value: number | null | undefined): number | null {
  return value == null ? null : Number(value)
}

/**
 * The series, in UTC.
 *
 * `at time zone 'UTC'` explicitly rather than relying on the session's
 * `TimeZone`, which a connection pool does not guarantee and which would make
 * the same window return different day boundaries from two replicas. The UI
 * says UTC because of this line.
 *
 * Days with no traffic are **absent rather than zero-filled**: the gap is the
 * honest shape of the data, and a caller that wants a dense axis can fill it
 * knowing it did.
 */
export async function usageByDay(db: DB, orgId: string, window: UsageWindow): Promise<DayRow[]> {
  const rows = await db.all<RawTokens & Record<string, unknown>>(
    `SELECT to_char(date_trunc('day', received_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            count(*)::int AS requests,
            count(*) FILTER (WHERE status >= 400)::int AS errors,
            ${tokenSums()},
            ${costSums()}
       FROM requests WHERE ${SCOPE}
      GROUP BY 1 ORDER BY 1`,
    params(orgId, window),
  )
  return rows.map((row) => ({
    day: String(row.day),
    requests: Number(row.requests),
    errors: Number(row.errors),
    tokens: tokensOf(row),
    billedUsd: Number(row.billedUsd),
    notionalUsd: Number(row.notionalUsd),
    unpriced: Number(row.unpriced),
  }))
}

export async function usageByModel(db: DB, orgId: string, window: UsageWindow): Promise<ModelRow[]> {
  const rows = await db.all<RawTokens & Record<string, unknown>>(
    `SELECT ${SERVED_MODEL} AS model,
            count(*)::int AS requests,
            -- How much of this model's traffic the router chose, rather than a
            -- client naming it. A null route_model is exactly "named traffic".
            count(*) FILTER (WHERE route_model IS NOT NULL)::int AS routed,
            count(*) FILTER (WHERE status >= 400)::int AS errors,
            ${tokenSums()},
            ${costSums()}
       FROM requests WHERE ${SCOPE}
      GROUP BY 1 ORDER BY count(*) DESC`,
    params(orgId, window),
  )
  return rows.map((row) => ({
    model: String(row.model),
    routed: Number(row.routed),
    requests: Number(row.requests),
    errors: Number(row.errors),
    tokens: tokensOf(row),
    billedUsd: Number(row.billedUsd),
    notionalUsd: Number(row.notionalUsd),
    unpriced: Number(row.unpriced),
  }))
}

/**
 * Spend by key.
 *
 * A **left** join to `api_keys`, and the direction matters: `requests` is an
 * append-only fact table with no foreign key to anything, on purpose, so that
 * deleting a key never deletes the evidence of what it spent. A key that is
 * gone leaves rows whose `name` is null and whose prefix is still the only
 * thing that identifies it — which R2 already named as the cost of `019`'s
 * delete. Reporting them as "(unknown key)" rather than dropping them is what
 * keeps the by-key totals reconcilable with the summary.
 *
 * The join carries `org_id` as well as the prefix. A prefix is not unique
 * across organizations, and joining on it alone would let one organization's
 * key name appear beside another's traffic.
 */
export async function usageByKey(db: DB, orgId: string, window: UsageWindow): Promise<KeyRow[]> {
  const rows = await db.all<RawTokens & Record<string, unknown>>(
    `SELECT r.key_prefix AS "keyPrefix",
            k.name,
            (k.revoked_at IS NOT NULL) AS revoked,
            count(*)::int AS requests,
            ${tokenSums('r.')},
            ${costSums('r.')},
            max(r.received_at) AS "lastSeen"
       FROM requests r
       LEFT JOIN api_keys k ON k.prefix = r.key_prefix AND k.org_id = r.org_id
      WHERE r.org_id = $1 AND r.received_at >= $2 AND r.received_at < $3
      GROUP BY 1, 2, 3 ORDER BY count(*) DESC`,
    params(orgId, window),
  )
  return rows.map((row) => ({
    keyPrefix: String(row.keyPrefix),
    name: (row.name as string | null) ?? null,
    revoked: Boolean(row.revoked),
    requests: Number(row.requests),
    tokens: tokensOf(row),
    billedUsd: Number(row.billedUsd),
    notionalUsd: Number(row.notionalUsd),
    unpriced: Number(row.unpriced),
    lastSeen: row.lastSeen as Date,
  }))
}

/**
 * Why the unpriced rows are unpriced, and which models they were.
 *
 * This is the companion the summary's `unpriced` count needs to be actionable.
 * `unknown_model` has a fix — add the model to `crates/core/data/models.json`
 * — and `usage_absent` does not, because the upstream reported nothing to
 * price. Naming the models is what turns "142 requests could not be priced"
 * into a change somebody can make.
 */
export async function unpricedReasons(db: DB, orgId: string, window: UsageWindow): Promise<UnpricedReason[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT coalesce(cost_absent, '(unrecorded)') AS reason,
            count(*)::int AS requests,
            -- Capped: a reason with four hundred distinct models is a fault in
            -- the price table, not a list anybody reads.
            (array_agg(DISTINCT ${SERVED_MODEL}))[1:20] AS models
       FROM requests
      WHERE ${SCOPE} AND cost_usd IS NULL
      GROUP BY 1 ORDER BY count(*) DESC`,
    params(orgId, window),
  )
  return rows.map((row) => ({
    reason: String(row.reason),
    requests: Number(row.requests),
    models: (row.models as string[]) ?? [],
  }))
}

/**
 * The rows themselves, newest first.
 *
 * The point of a fact table is that you can look at the facts, so this is not
 * an afterthought under the charts: an aggregate that looks wrong is only
 * checkable against the rows behind it. Keyset paginated on
 * `(received_at, id)` rather than `OFFSET`, because a fact table is being
 * appended to while somebody reads page four.
 *
 * `record` — the whole `CaptureRecord` jsonb — is deliberately **not**
 * selected. It is the widest column in the table and holds request shape a
 * usage screen has no use for.
 */
export async function recentRequests(
  db: DB,
  orgId: string,
  window: UsageWindow,
  options: { limit?: number; before?: { receivedAt: Date; id: string } } = {},
): Promise<RequestRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
  const cursor = options.before
  return db.all<RequestRow>(
    `SELECT id, received_at AS "receivedAt", key_prefix AS "keyPrefix",
            ${SERVED_MODEL} AS model,
            route_model AS "routeModel", route_reason AS "routeReason",
            provider_id AS "providerId", status, error_kind AS "errorKind",
            client_aborted AS "clientAborted", stream,
            duration_ms AS "durationMs", ttft_ms AS "ttftMs",
            input_tokens AS "inputTokens", output_tokens AS "outputTokens",
            cost_usd AS "costUsd", cost_basis AS "costBasis", cost_absent AS "costAbsent",
            harness, session_id AS "sessionId",
            signals->>'task_type' AS "taskType", signals->>'complexity' AS "predictedComplexity",
            signals
       FROM requests
      WHERE ${SCOPE}
        ${cursor ? 'AND (received_at, id) < ($4, $5)' : ''}
      ORDER BY received_at DESC, id DESC
      LIMIT ${limit}`,
    cursor ? [...params(orgId, window), cursor.receivedAt, cursor.id] : params(orgId, window),
  )
}
