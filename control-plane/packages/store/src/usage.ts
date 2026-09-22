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
  /** What routing decisions cost. See the module note. */
  classifierUsd: number
  /** Rows carrying no dollar figure at all. **Not zero-cost rows.** */
  unpriced: number
  /** Milliseconds. Null when the window holds no rows. */
  p50DurationMs: number | null
  p95DurationMs: number | null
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
  routeTier: string | null
  routeModel: string | null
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
 * The model a row was actually served on.
 *
 * `route_model` is the gateway id a routing decision chose and is **null on
 * named traffic**, which `010_route.sql` calls load-bearing: `model_requested`
 * keeps whatever the client sent, so the two together say both what was asked
 * for and what answered. Not `model_transport`, which is the provider's own
 * name for it -- `us.anthropic.claude-sonnet-5` against
 * `bedrock-claude-sonnet-5` -- and cannot be compared with a tier list or a
 * pin.
 */
const SERVED_MODEL = `coalesce(route_model, model_requested, '(unnamed)')`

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

export async function usageSummary(
  db: DB,
  orgId: string,
  window: UsageWindow,
): Promise<UsageSummary> {
  const row = await db.get<RawTokens & Record<string, number | null>>(
    `SELECT count(*)::int AS requests,
            count(*) FILTER (WHERE status >= 400)::int AS errors,
            count(*) FILTER (WHERE client_aborted)::int AS "clientAborted",
            ${tokenSums()},
            ${costSums()},
            -- Reported, never folded into either total above: there is no
            -- classifier_cost_basis column, so nothing says which kind it is.
            coalesce(sum(classifier_cost_usd), 0)::float8 AS "classifierUsd",
            percentile_disc(0.5) WITHIN GROUP (ORDER BY duration_ms)::bigint  AS "p50DurationMs",
            percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms)::bigint AS "p95DurationMs"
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
    unpriced: Number(row?.unpriced ?? 0),
    // Null rather than 0 for an empty window: a p95 of zero is a claim about
    // latency, and "no requests" is not one.
    p50DurationMs: row?.p50DurationMs == null ? null : Number(row.p50DurationMs),
    p95DurationMs: row?.p95DurationMs == null ? null : Number(row.p95DurationMs),
  }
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
export async function unpricedReasons(
  db: DB,
  orgId: string,
  window: UsageWindow,
): Promise<UnpricedReason[]> {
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
            route_tier AS "routeTier", route_model AS "routeModel",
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
    cursor
      ? [...params(orgId, window), cursor.receivedAt, cursor.id]
      : params(orgId, window),
  )
}
