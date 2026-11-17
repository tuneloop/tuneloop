/**
 * The API client.
 *
 * One `request` so every call handles a refusal the same way: a non-2xx
 * becomes an `ApiError` carrying the status, the server's sentence, and the
 * per-field problems when the server sent any. Forms bind to `fields`; a
 * banner renders `message`.
 *
 * `credentials: 'same-origin'` is the default for same-origin fetch and is
 * written out anyway, because the session cookie is the entire authentication
 * story here and a future move to a different origin should fail loudly at
 * this line rather than quietly at the server.
 */

import type { Headline, Planning, RoutingEvidence } from './replay-rules'
import type { Choice, StudyBase, StudyEffort, StudyEfforts, StudyEstimate, StudyRule } from './study-rule'
export type { Headline, RoutingEvidence, Slice } from './replay-rules'
export interface FieldProblem {
  path: string
  message: string
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields: FieldProblem[] = [],
    /**
     * The whole refused body. A 422 from `/api/config/publish` carries an
     * `errors` array of tagged validator refusals, which a caller renders
     * rather than reduces to one sentence.
     */
    readonly payload: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'ApiError'
  }

  /** The problem for one field, for an inline message under an input. */
  field(path: string): string | undefined {
    return this.fields.find((f) => f.path === path)?.message
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  const payload = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof payload.error === 'string' ? payload.error : `request failed (${res.status})`,
      Array.isArray(payload.fields) ? (payload.fields as FieldProblem[]) : [],
      payload,
    )
  }
  return payload as T
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  /** No body, so no content type: Fastify refuses an empty JSON body. */
  del: <T>(path: string) => request<T>('DELETE', path),
}

export type OrgRole = 'owner' | 'admin' | 'member'

export interface Me {
  user: { id: string; email: string; name: string | null; role: OrgRole }
  org: {
    id: string
    name: string
    slug: string
    activeConfigVersion: number | null
    routingSource: 'template' | 'forked'
  } | null
}

export interface Member {
  id: string
  email: string
  name: string | null
  role: OrgRole
  status: 'pending' | 'active'
  createdAt: string
  activatedAt: string | null
  inviteExpiresAt: string | null
}

export const auth = {
  me: () => api.get<Me>('/api/auth/me'),
  bootstrap: () => api.get<{ anyOrgs: boolean }>('/api/auth/bootstrap'),
  login: (email: string, password: string) => api.post<Me>('/api/auth/login', { email, password }),
  signup: (input: { email: string; password: string; orgName: string; name?: string }) =>
    api.post<Me>('/api/auth/signup', input),
  logout: () => api.post<{ ok: true }>('/api/auth/logout'),
}

export const members = {
  list: () => api.get<{ members: Member[] }>('/api/members'),
  invite: (email: string, role: OrgRole) =>
    api.post<{ userId: string; email: string; role: OrgRole; expiresAt: string; acceptUrl: string }>(
      '/api/members/invite',
      { email, role },
    ),
  revoke: (userId: string) => api.post<{ ok: true }>('/api/members/invite/revoke', { userId }),
  setRole: (userId: string, role: OrgRole) => api.post<{ ok: true }>('/api/members/role', { userId, role }),
  remove: (userId: string) => api.post<{ ok: true }>('/api/members/remove', { userId }),
}

// ---- gateway keys -------------------------------------------------------

/** Revoked wins over expired: one of the two was somebody's decision. */
export type KeyState = 'active' | 'expired' | 'revoked'

/**
 * **There is no `key` field, and that is the contract.** Only a sha256 was
 * stored, so no route can return the material -- the one response that carries
 * it is the 201 from `create`, below.
 */
export interface GatewayKey {
  id: string
  name: string
  prefix: string
  createdAt: string
  /** Null means no expiry. */
  expiresAt: string | null
  revokedAt: string | null
  state: KeyState
  /** Whose key. `email` is null once that user has been removed. */
  user: { id: string; email: string | null; name: string | null }
}

export interface MintedKey extends GatewayKey {
  /** The raw key, exactly once. It is not recoverable afterwards. */
  key: string
}

export const keys = {
  list: () => api.get<{ keys: GatewayKey[]; reconcileSeconds: number }>('/api/keys'),
  /** Every key belongs to the authenticated creator. */
  create: (name: string, expiresInDays: number | null) =>
    api.post<MintedKey & { reconcileSeconds: number }>('/api/keys', { name, expiresInDays }),
  revoke: (id: string) =>
    api.post<{ ok: true; alreadyRevoked: boolean; reconcileSeconds: number }>(
      `/api/keys/${encodeURIComponent(id)}/revoke`,
    ),
}

/** Importing a developer's local sessions (docs/local-session-import.md). */
export const imports = {
  /** The client this deployment serves, and the server it uploads to; a 503 when it was built without one. */
  client: () => api.get<{ client: string; server: string; version: string }>('/api/import/client'),
  /** An import token for the viewer, shown once: it can upload sessions and do nothing else. */
  mintToken: () => api.post<{ id: string; prefix: string; token: string }>('/api/import/tokens'),
}

export const invites = {
  preview: (token: string) =>
    api.get<{ email: string; role: OrgRole; orgName: string; expiresAt: string }>(
      `/api/invites/preview?token=${encodeURIComponent(token)}`,
    ),
  accept: (token: string, password: string, name?: string) =>
    api.post<{ user: { id: string } }>('/api/invites/accept', { token, password, name }),
}

export const org = {
  rename: (name: string) => api.post<{ ok: true }>('/api/org/name', { name }),
}

export const account = {
  rename: (name: string) => api.post<{ ok: true }>('/api/account/name', { name }),
  password: (currentPassword: string, newPassword: string) =>
    api.post<{ ok: true }>('/api/account/password', { currentPassword, newPassword }),
}

// ---- configuration -----------------------------------------------------

export interface Vocabulary {
  harness_prompt: string[]
  /** `llm` and `header`. An organization's signals themselves are its own
   * rows -- the rules editor's chips come from the draft. */
  method: string[]
  /** The answer every `llm` signal has besides the organization's own values
   * (`not-enough-data`): a rule may name it, a signal may not list it. */
  reserved_signal_value: string
  /** What a blank classifier prompt means, to show and to revert to. */
  classifier_defaults: { system_prompt: string; user_template: string }
  wire: string[]
  transport: string[]
  billing: string[]
  credential_kind: string[]
  reasoning_effort: string[]
  /** Every provider type the gateway's catalog knows, for the provider form. */
  provider_type: ProviderType[]
}

/** One provider type: what the type fixes, as far as the form needs to know. */
export interface ProviderType {
  id: string
  transport: string
  billing: string
  /** Forwards the caller's own credential, so one of its own is optional. */
  allow_client_credential: boolean
  /** Set on a type reached at the customer's own resource (Azure AI Foundry):
   * the form asks for its address, and this is what one looks like. */
  endpoint_example: string | null
  /** Each enabled model may carry this account's own name for it -- an Azure
   * deployment name. */
  custom_upstream_ids: boolean
  /** Catalog model ids, in catalog order: the form's checkboxes. */
  models: string[]
  /** The ones a `decision` classifier can name: they have a decision API. */
  decision_models: string[]
  /** The ones that serve no traffic: offered only as a decision classifier. */
  decision_only_models: string[]
}

export type BareAliasFallback = 'none' | 'same_billing' | 'any'

/** The `kind` tag on a sealed credential, as the gateway's vocabulary serves it. */
export type CredentialKind = 'api_key' | 'bedrock_bearer' | 'aws'

/**
 * What a credential form sends. camelCase, because it never reaches Rust -- the
 * sealed shapes on the server are snake_case for exactly that reason.
 */
export type CredentialBody =
  | { kind: 'api_key'; key: string }
  | { kind: 'bedrock_bearer'; token: string }
  | { kind: 'aws'; accessKey: string; secretKey: string; sessionToken: string | null }

/** A catalog model enabled on a provider. What it is -- upstream id, wire,
 * capabilities -- is the catalog's, not the row's. */
export interface ModelRow {
  id: string
  modelId: string
  /** This account's name for the model, where the type lets it name one. */
  upstreamId: string | null
  position: number
}

export interface ProviderRow {
  id: string
  providerKey: string
  providerType: string
  region: string | null
  endpoint: string | null
  /**
   * **There is no `credential` field, and that is the contract.** No API path
   * returns one -- not the plaintext, not the ciphertext. What the surface can
   * say about material nobody can look at is that it is there, what kind it is,
   * which master key sealed it, and who set it when.
   */
  credentialSet: boolean
  credentialKind: CredentialKind | null
  credentialKeyVersion: number | null
  credentialSetAt: string | null
  credentialSetBy: string | null
  position: number
  models: ModelRow[]
}

export interface AliasRow {
  id: string
  aliasId: string
  context1m: boolean
  position: number
  options: Array<{ model: string; position: number }>
}

/** One row of the bare-name table the gateway's compiler produced. */
export interface AliasReport {
  id: string
  source: 'generated' | 'hand_written'
  options: string[]
  owner_position?: number
  fallback?: BareAliasFallback
}

/** A model in a list -- a rule's, or the default -- at its place in the
 * fallback order. Rank is not stored: it is each model's output price, which
 * publishing writes into the snapshot (`routing.rank_prices`). */
export interface ListModelRow {
  model: string
  position: number
}

export interface RuleMatchRow {
  signalName: string
  patterns: string[]
  position: number
}

export interface RuleRow {
  id: string
  /** In fallback order. */
  models: ListModelRow[]
  matchHarnessPrompt: string[]
  matches: RuleMatchRow[]
  position: number
}

export type SignalMethod = 'llm' | 'header'

export interface SignalRow {
  id: string
  name: string
  method: SignalMethod
  description: string
  position: number
  values: Array<{ value: string; description: string; position: number }>
}

export interface RoutingRow {
  modelId: string
  horizonCalls: number
  outputTokensPerCall: number
  switchThresholdUsd: number
  healthCooldownMs: number
  /** `llm`: any model, asked for a structured answer. `decision`: a model
   * with a decision API (OpenAI's gpt-6-luna, TypeSafe's Jev). */
  classifierKind: 'llm' | 'decision'
  classifierModel: string | null
  classifierTimeoutMs: number
  /** Null is not chosen: on exactly when a provider forwards callers' own
   * subscriptions. */
  useSubscriptionModelsFirst: boolean | null
  /** Null is the gateway's default template. */
  classifierSystemPrompt: string | null
  classifierUserTemplate: string | null
  /** A turn short of data is re-run on every `every`th continuation, at most
   * `max` times -- always. Null is the gateway's own number (2, and 3). */
  classifierRecheckEvery: number | null
  classifierRecheckMax: number | null
}

export interface VersionRow {
  version: number
  publishedBy: string | null
  publishedAt: string
  label: string | null
  active: boolean
  /** Whether its rows were kept, so rolling back to it restores them. A version
   * published before they were cannot be rolled back to. */
  restorable: boolean
}

/** The three places a configuration is edited. */
export type ConfigSection = 'providers' | 'signals' | 'routing'

export interface Draft {
  rows: {
    providers: ProviderRow[]
    aliases: AliasRow[]
    bareAliasFallback: BareAliasFallback
    routing: RoutingRow | null
    /** `routing.default`, in fallback order. Empty while routing is off. */
    defaultModels: ListModelRow[]
    rules: RuleRow[]
    signals: SignalRow[]
  }
  compiled: Record<string, unknown>
  routingSource: 'template' | 'forked'
  activeConfigVersion: number | null
  templateVersion: number | null
  versions: VersionRow[]
  /** The sections publishing would change, against the running version. Empty
   * when the draft is what is running. */
  unpublished: ConfigSection[]
}

export interface ValidationError {
  kind: string
  message: string
  [field: string]: unknown
}

/** What `POST /api/config/import` answers with, at each of its four stages. */
export interface ImportResult {
  ok?: boolean
  dryRun?: boolean
  applied?: {
    providers: {
      created: string[]
      updated: string[]
      removed: string[]
      credentialsKept: string[]
      credentialsMissing: string[]
    } | null
    aliases: number | null
    routing: { rules: number } | null
  } | null
  warnings?: string[]
  /**
   * The gateway's verdict on the result. **Reported, not enforced** -- a draft
   * is allowed to be invalid, and Publish is the gate. `ok: false` here after
   * pasting a pre-R5 file usually means a credential nobody has set yet.
   */
  validation?: { ok: boolean; errors: ValidationError[] }
  compiled?: Record<string, unknown>
}

/** A dry run of publishing: the verdict, and what publishing would store. */
export interface ValidateResult {
  ok: boolean
  errors: ValidationError[]
  /** The expanded snapshot when accepted; the authored document otherwise. */
  compiled: Record<string, unknown>
  aliases: AliasReport[]
  warnings: string[]
}

export const config = {
  vocabulary: () => api.get<Vocabulary>('/api/config/vocabulary'),
  /** `dryRun` writes, validates and rolls back, so the preview is produced by
   * the same path that would apply it rather than by a second one. */
  import: (source: string, dryRun: boolean) => api.post<ImportResult>('/api/config/import', { source, dryRun }),
  draft: () => api.get<Draft>('/api/config/draft'),
  validate: () => api.post<ValidateResult>('/api/config/validate'),
  publish: (label: string | null) =>
    api.post<{ version: number; aliases: AliasReport[]; warnings: string[] }>('/api/config/publish', {
      label,
    }),
  setBareAliasFallback: (bareAliasFallback: BareAliasFallback) =>
    api.post<{ ok: true }>('/api/config/aliasing', { bareAliasFallback }),
  rollback: (version: number) => api.post<{ ok: true }>('/api/config/rollback', { version }),

  createProvider: (body: unknown) => api.post<{ id: string }>('/api/providers', body),
  updateProvider: (id: string, body: unknown) => api.post<{ ok: true }>(`/api/providers/${id}`, body),
  deleteProvider: (id: string) => api.post<{ ok: true }>(`/api/providers/${id}/delete`),

  setCredential: (id: string, body: CredentialBody) =>
    api.post<{ credentialSet: true; credentialKind: CredentialKind }>(`/api/providers/${id}/credential`, body),
  clearCredential: (id: string) => api.post<{ credentialSet: false }>(`/api/providers/${id}/credential/delete`),

  enableRouting: () => api.post<{ created: boolean }>('/api/routing/enable'),
  disableRouting: () => api.post<{ ok: true }>('/api/routing/disable'),
  updateRouting: (body: unknown) => api.post<{ ok: true }>('/api/routing', body),

  createRule: (body: unknown) => api.post<{ id: string }>('/api/rules', body),
  updateRule: (id: string, body: unknown) => api.post<{ ok: true }>(`/api/rules/${id}`, body),
  deleteRule: (id: string) => api.post<{ ok: true }>(`/api/rules/${id}/delete`),
  createSignal: (body: unknown) => api.post<{ id: string }>('/api/signals', body),
  updateSignal: (id: string, body: unknown) => api.post<{ ok: true }>(`/api/signals/${id}`, body),
  deleteSignal: (id: string) => api.post<{ ok: true }>(`/api/signals/${id}/delete`),
  updateClassifierPrompt: (body: { systemPrompt: string | null; userTemplate: string | null }) =>
    api.post<{ ok: true }>('/api/routing/classifier-prompt', body),
}

// ---- usage --------------------------------------------------------------

export interface TokenTotals {
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  thinking: number
}

/**
 * **There is no total spend, and there is not meant to be.** `billedUsd` is
 * money owed and `notionalUsd` is a subscription plan's consumption; the
 * gateway's own `005_cost_basis.sql` says a figure that adds them "is neither
 * spend nor usage". `unpriced` is the count of rows carrying no figure at all,
 * which is why the two sums above are not the whole story either.
 */
export interface UsageSummary {
  requests: number
  errors: number
  clientAborted: number
  tokens: TokenTotals
  billedUsd: number
  notionalUsd: number
  /**
   * What classification cost, from the request path and the signals queue
   * worker alike. Folded into neither figure above.
   */
  classifierUsd: number
  classifierCalls: number
  /** Calls with no cost figure; a per-call cost excludes them. */
  classifierUnpriced: number
  unpriced: number
  latency: UsageLatency
}

/**
 * Time to first token and what the gateway added before it; deliberately not
 * total duration, which measures how long the answer was. Milliseconds, and
 * null when no row qualifies. The store's `Latency` says what each one counts.
 */
export interface UsageLatency {
  ttftP50Ms: number | null
  ttftP95Ms: number | null
  namedOverheadP50Ms: number | null
  routedOverheadP50Ms: number | null
  routedOverheadP95Ms: number | null
  routed: number
  classified: number
  classifierP50Ms: number | null
}

export interface UsageDay {
  day: string
  requests: number
  errors: number
  tokens: TokenTotals
  billedUsd: number
  notionalUsd: number
  unpriced: number
}

export interface UsageModel {
  model: string
  routed: number
  requests: number
  errors: number
  tokens: TokenTotals
  billedUsd: number
  notionalUsd: number
  unpriced: number
}

export interface UsageKey {
  keyPrefix: string
  name: string | null
  revoked: boolean
  requests: number
  tokens: TokenTotals
  billedUsd: number
  notionalUsd: number
  unpriced: number
  lastSeen: string
}

export interface UnpricedReason {
  reason: string
  requests: number
  models: string[]
}

/**
 * What `model: auto` did. `costUsd` sums billed and notional -- a share of
 * routed spend, not money owed; see the store's `AutoRouting`.
 */
export interface UsageAuto {
  requests: number
  costUsd: number
  /** By the model served, most requests first. */
  byModel: Array<{ model: string; requests: number; costUsd: number }>
  /** Three of `route_reason`'s values; need not sum to `requests`. */
  decisions: { ruleMatched: number; noRule: number; notEnoughData: number; inherited: number }
  /** Over decisions, not requests. */
  signals: Array<{ signal: string; value: string; decisions: number }>
  /** An estimate; the store's `AutoSavings` says how it is made. */
  savings: { defaultModels: string[]; requests: number; actualUsd: number; defaultUsd: number }
}

export interface UsageReport {
  window: { from: string; to: string }
  summary: UsageSummary
  auto: UsageAuto
  byDay: UsageDay[]
  byModel: UsageModel[]
  byKey: UsageKey[]
  unpriced: UnpricedReason[]
}

export interface UsageRequest {
  id: string
  receivedAt: string
  keyPrefix: string
  model: string | null
  routeModel: string | null
  /** `route_reason`: why a routed request was served on what it was. */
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

export interface RequestCursor {
  beforeAt: string
  beforeId: string
}

export const usage = {
  report: (window: { from: string; to: string }) =>
    api.get<UsageReport>(`/api/usage?from=${encodeURIComponent(window.from)}&to=${encodeURIComponent(window.to)}`),
  requests: (window: { from: string; to: string }, cursor?: RequestCursor | null) =>
    api.get<{ requests: UsageRequest[]; nextCursor: RequestCursor | null }>(
      `/api/usage/requests?from=${encodeURIComponent(window.from)}&to=${encodeURIComponent(window.to)}` +
        (cursor
          ? `&beforeAt=${encodeURIComponent(cursor.beforeAt)}&beforeId=${encodeURIComponent(cursor.beforeId)}`
          : ''),
    ),
}

// ---- Sessions ---------------------------------------------------------------

export interface SessionOwner {
  id: string
  name: string | null
  email: string
}

export interface SessionListItem {
  id: string
  /** Its title, else the developer's first prompt. */
  title: string | null
  /** The developer's first prompt. */
  firstPrompt: string | null
  startedAt: string | null
  endedAt: string | null
  source: string
  models: string[]
  nToolCalls: number | null
  /** Every request in the session, side calls included, billed and notional together. */
  costUsd: number | null
  owner: SessionOwner | null
  /** Why it isn't developer work (a replay, the mining model), as its client declared; null when it is. */
  synthetic: string | null
}

export interface SessionCursor {
  beforeAt: string
  beforeId: string
}

export interface TranscriptTool {
  name: string
  action: string
  ok: boolean
  idx?: number
  target?: string
  command?: string
  output?: string
  hunks?: { del: string; ins: string }[]
  fileDiffs?: Array<{ path: string; hunks: { del: string; ins: string }[] }>
  error?: string
  agentId?: string
}

export interface TranscriptTurn {
  role: 'user' | 'assistant' | 'system'
  /** A prompt's: the captured request that first carried it. */
  requestId?: string
  ts?: string
  sidechain: boolean
  agentId?: string
  text: string
  /** An assistant turn's thinking, where the recording has its text. */
  thinking?: string
  tools: TranscriptTool[]
  /** On a `system` turn: where the history was rewound, compacted or broken. */
  mark?: string
  /** On a `history_branch` mark: the turn the new branch continues from (global index; -1 for the start). */
  fork?: number
  /** Part of a branch a rewind left, which the conversation did not go on with. */
  abandoned?: boolean
}

export interface SubagentInfo {
  agentId: string
  agentType?: string
  description?: string
  toolUseId?: string
}

export interface SessionDetail {
  session: SessionListItem & {
    provider: string | null
    tokens: { input: number; output: number; cacheCreate5m: number; cacheCreate1h: number; cacheRead: number }
  }
  transcript: { turns: TranscriptTurn[]; subagents: SubagentInfo[] }
  /** How many distinct files the session changed: the Files tab's count. */
  files: number
}

export interface FileEdit {
  path: string
  op: 'edit' | 'multiedit' | 'write'
  hunks: { del: string; ins: string }[]
  ts?: string
  turn: number
  userTurn: number
}

export interface SessionQuery {
  from?: string
  to?: string
  q?: string
  /** `me`, or a user id. */
  user?: string
  /** `1`: only sessions a study can run, for the New study dialog to choose from. */
  runnable?: '1'
  /** `1`: only sessions imported from a developer's machine, for the Import tab to start a study of. */
  imported?: '1'
  /** `1`: sessions that aren't developer work as well, which the list leaves out otherwise. */
  synthetic?: '1'
}

export const sessions = {
  list: (query: SessionQuery, cursor?: SessionCursor | null) => {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) if (v) params.set(k, v)
    if (cursor) {
      params.set('beforeAt', cursor.beforeAt)
      params.set('beforeId', cursor.beforeId)
    }
    return api.get<{ sessions: SessionListItem[]; nextCursor: SessionCursor | null }>(`/api/sessions?${params}`)
  },
  get: (id: string) => api.get<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`),
  files: (id: string) => api.get<{ edits: FileEdit[] }>(`/api/sessions/${encodeURIComponent(id)}/files`),
}

// ---- Datasets ---------------------------------------------------------------

export type DatasetStatus = 'queued' | 'running' | 'ready' | 'done' | 'failed'

/** Each signal a dataset filters on, and the values a task's label for it must be one of. */
export type DatasetFilters = Record<string, string[]>

export interface DatasetListItem {
  id: string
  name: string
  /** Tasks asked for: reused, and mined for the rest. */
  size: number
  status: DatasetStatus
  /** What its tasks' labels must be; null for every task. */
  filters: DatasetFilters | null
  /** Its mining round: a dataset short once its tasks have all ended is mined again. */
  round: number
  /** Why it was done short of its size. */
  shortReason: string | null
  error: string | null
  /** What labelling its sessions cost, on the organization's classifier. */
  spentUsd: number
  /** What its mining model's calls cost, as the gateway priced them. */
  modelSpentUsd: number
  createdAt: string
  finishedAt: string | null
  createdBy: { id: string; name: string | null; email: string } | null
  /** The range its sessions started in; null at either end is open. */
  since: string | null
  until: string | null
  /** Whose sessions, for a dataset made before the builder dropped it. */
  owners: string[] | null
  sessions: number
  segmented: number
  candidates: number
  /** Tasks whose snapshot was made, and whose draft was. */
  snapshotted: number
  drafted: number
  /** Frozen tasks it holds: at most `size`, fewer when it was done short. */
  tasks: number
  /** Those it reused, frozen for another dataset or before it was made. */
  reused: number
  /** Those frozen tasks by type. */
  byType: Record<string, number>
  /** Its task replays: the sides with a graded cell on its tasks, what its runs spent, and its routing headline. */
  replay: { sides: string[]; spentUsd: number; headline: Headline | null }
}

/** A frozen task a dataset holds. */
export interface DatasetTask {
  id: string
  title: string
  taskType: string
  complexity: string | null
  repo: string
  sessionId: string
  /** `main`, or the subagent whose run it is. */
  agentId: string
  turns: number | null
  verdict: string | null
  frozenAt: string
  /** Models and harnesses with a cell for it done or on its way, from any run. */
  taken: Taken[]
}

/** The first stage a task has not done (`tr_task_progress`, migration 039). */
export type TaskStage = 'snapshot' | 'draft' | 'verify' | 'fix' | 'freeze' | 'frozen'
/** What came of it there. */
export type TaskStatus =
  'waiting' | 'running' | 'retrying' | 'gave_up' | 'dropped' | 'out_of_rounds' | 'unchanged' | 'frozen'

/** One of a dataset's tasks in mining: a candidate, or a span a fix made of one, and where it stands. */
export interface TaskProgress {
  taskKey: string
  sessionId: string
  agentId: string
  firstRequestId: string
  lastRequestId: string
  turns: number
  taskType: string
  labels: Record<string, string>
  origin: 'labels' | 'fix'
  firstPrompt: string | null
  stage: TaskStage
  status: TaskStatus
  ended: boolean
  /** Why, from the stage it stands at. */
  reasons: string[]
  /** A verifier's drop: the failed drop checks and the criteria judged drop. */
  droppedBy: string[] | null
  verdictSummary: string | null
  /** The frozen task, once this dataset holds it. */
  taskId: string | null
  /** Reused: frozen for another dataset or before this one was made. */
  reused: boolean
}

export interface DatasetDetail {
  dataset: DatasetListItem
  tasks: DatasetTask[]
  progress: TaskProgress[]
  /** Task replay runs started on it, newest first. */
  runs: ReplayRun[]
  /** Its ratings, routing evidence, each side's stats and each task's latest scores. */
  replay: DatasetReplay
}

export interface NewDataset {
  name: string
  size: number
  /** Sessions started at or after this instant (ISO); open when absent. */
  since?: string
  /** Sessions started before this instant (ISO); open when absent. */
  until?: string
  filters?: DatasetFilters
  /** Frozen tasks to hold from the start, from its pool. */
  tasks?: string[]
}

/** A frozen task a dataset being made could reuse. */
export interface PoolTask {
  id: string
  title: string
  taskType: string
  labels: Record<string, string>
  repo: string
  sessionId: string
  startedAt: string
}

/** A published signal a dataset can filter on: an `llm` one with its declared values. */
export interface PoolSignal {
  name: string
  method: 'llm' | 'header'
  values: string[]
}

/** What a dataset being made is built from (`GET /api/datasets/pool`). */
export interface DatasetPool {
  tasks: PoolTask[]
  signals: PoolSignal[]
  /** Sessions in the range mining could pick that no dataset has picked yet. */
  unmined: number
}

export const datasets = {
  list: () => api.get<{ datasets: DatasetListItem[] }>('/api/datasets'),
  get: (id: string) => api.get<DatasetDetail>(`/api/datasets/${encodeURIComponent(id)}`),
  create: (input: NewDataset) => api.post<{ dataset: DatasetListItem }>('/api/datasets', input),
  pool: (range: { since?: string; until?: string } = {}) => {
    const query = new URLSearchParams(Object.entries(range).filter((e): e is [string, string] => !!e[1]))
    return api.get<DatasetPool>(`/api/datasets/pool${query.size ? `?${query}` : ''}`)
  },
}

// ---- Task replay runs -----------------------------------------------------------
// The server's `packages/store/src/replay.ts` (docs/task-replay.md §4).

export type Harness = 'claude-code' | 'codex' | 'opencode' | 'pi'
export type Effort = 'low' | 'medium' | 'high'
export type RunStatus = 'queued' | 'running' | 'judging' | 'done' | 'failed' | 'cancelled'

export interface Taken {
  model: string
  harness: Harness
}

export interface RunSettings {
  effort: Effort | null
  parallel: number
  grader: string
  simulator: string
  environment: string
}

export interface ReplayRun {
  id: string
  label: string
  status: RunStatus
  harness: Harness
  models: string[]
  settings: RunSettings
  force: boolean
  cells: number
  done: number
  failed: number
  /** Its comparisons that failed or were cancelled: judged again if it is resumed. */
  unjudged: number
  spentUsd: number
  error: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  createdBy: { id: string; name: string | null; email: string } | null
  failures: Array<{ cellId: string; taskId: string; title: string; model: string; reason: string }>
}

export interface RunOptions {
  harnesses: Harness[]
  models: string[]
  defaults: {
    harness: Harness
    parallel: number
    support: Pick<RunSettings, 'grader' | 'simulator' | 'environment'> | null
  }
  unready: string | null
  /** What a run's cost is estimated from: the averages of what the organization's cells cost so far. */
  planning: Planning
}

export interface NewRuns {
  harness: Harness
  models: string[]
  effort?: Effort | null
  parallel?: number
  support?: Partial<Pick<RunSettings, 'grader' | 'simulator' | 'environment'>>
  force?: boolean
  label?: string
}

export const runs = {
  options: (dataset: string) => api.get<RunOptions>(`/api/datasets/${encodeURIComponent(dataset)}/run-options`),
  start: (dataset: string, input: NewRuns) =>
    api.post<{ runs: Array<{ id: string; tasks: number; models: string[] }> }>(
      `/api/datasets/${encodeURIComponent(dataset)}/runs`,
      input,
    ),
  cancel: (run: string) => api.post<{ run: ReplayRun }>(`/api/replay-runs/${encodeURIComponent(run)}/cancel`),
  resume: (run: string) => api.post<{ run: ReplayRun }>(`/api/replay-runs/${encodeURIComponent(run)}/resume`),
}

// ---- Replay results -----------------------------------------------------------
// The server's `packages/store/src/replay.ts`. What a cell kept (`detail`) is the
// mining service's own, in its snake_case (`mining/src/tuneloop_mining/replay/cell.py`).

export type CellStatus = 'queued' | 'running' | 'ok' | 'error' | 'cancelled'

/** What a cell cost, as the gateway priced its calls. */
export interface CellCosts {
  agent: number
  grade: number
  replay: number
}

/** One cell on a task's page: a model's replay of it, in a harness, in a run. */
export interface TaskResult {
  cellId: string
  runId: string
  runLabel: string
  model: string
  harness: Harness
  status: CellStatus
  /** Null on a cell that is not `ok`, or one left ungraded. */
  score: number | null
  verdict: string | null
  seconds: number | null
  costs: CellCosts
  reason: string | null
  startedAt: string | null
  finishedAt: string | null
}

/** A grade's gate, score or criterion row (`score.evaluate`). */
export interface CellCheck {
  name: string
  kind: 'deterministic' | 'judge' | 'criterion'
  score: number
  weight: number
  passed: boolean
  detail: string
  informational: boolean
}

/** One cell, for its result page; its blobs by name. */
export interface CellResult extends TaskResult {
  taskId: string
  title: string
  taskType: string
  complexity: string | null
  repo: string
  datasetId: string
  datasetName: string
  settings: RunSettings
  stoppedReason: string | null
  error: string | null
  checks: CellCheck[]
  detail: Record<string, unknown>
  blobs: string[]
  /** The judge's verdicts on it against other sides. */
  comparisons: CellComparison[]
}

/** One judge's verdict on a cell, from its side: this cell was A or B, and the judge preferred it clearly, slightly,
 *  not at all (`tie`), or the other (`slightly_other`, `clearly_other`). */
export interface CellComparison {
  id: string
  other: string
  otherCellId: string
  side: 'A' | 'B'
  preference: string | null
  criteria: Record<string, { preference: string | null; evidence: string | null }> | null
  analysis: string | null
  judgeModel: string
}

// A side is a model in a harness, keyed `<harness>/<model>`.

/** A side's rating in one metric and scope: Elo with its 90% interval, its judged record, and its cells' mean score. */
export interface SideRating {
  elo: number
  low: number | null
  high: number | null
  wins: number
  ties: number
  losses: number
  score?: number | null
}

/** {metric: {scope: {side: rating}}}: metrics pairwise, per-cell, combined; scopes overall, a type, `complexity:<c>`. */
export type Ratings = Record<string, Record<string, Record<string, SideRating>>>

/** A side's own numbers over its latest graded cell per task. */
export interface SideStat {
  side: string
  model: string
  harness: Harness
  tasks: number
  meanScore: number | null
  costPerTask: number | null
  secondsPerTask: number | null
}

export interface DatasetReplay {
  ratings: Ratings
  routing: RoutingEvidence[]
  stats: { overall: SideStat[]; byComplexity: Record<string, SideStat[]> }
  /** Each task's latest graded cell per side. */
  scores: Record<string, Record<string, { score: number; cellId: string }>>
}

export const cells = {
  get: (id: string) => api.get<CellResult>(`/api/replay-cells/${encodeURIComponent(id)}`),
  blob: (id: string, name: string) =>
    api.get<TaskBlob>(`/api/replay-cells/${encodeURIComponent(id)}/blob?name=${encodeURIComponent(name)}`),
  transcript: (id: string) =>
    api.get<{ turns: TranscriptTurn[]; subagents: SubagentInfo[] }>(
      `/api/replay-cells/${encodeURIComponent(id)}/transcript`,
    ),
}

// ---- Frozen tasks -------------------------------------------------------------
// The server's `packages/store/src/tasks.ts`. The parts mining defines are its
// own, in its snake_case (`mining/src/tuneloop_mining/spec.py`, `freeze.py`).

/** A later user message the replay plays. */
export interface ReplayMessage {
  request_id: string
  user: string
  replying_to: string
  answers: Array<{ question: string; answer: string }>
}

/** An outside call recorded for playback. */
export interface CapturedCall {
  tool_id: string
  turn: number | null
  in_task: boolean
  kind: string
  detail: string
  write: boolean
  state_dependent: boolean
  error: boolean
  call: string
  result_chars: number
  /** Why its output is never played back, or "". */
  withheld: string
  input: string | null
  input_blob: string | null
  output_blob: string | null
  output_chars: number
  found: boolean
}

export interface TaskReference {
  kind: 'code' | 'text' | 'claims' | 'review'
  status: string
  data: Record<string, unknown>
}

export interface TaskVerification {
  verdict: string | null
  verify_version: number | null
  model: string | null
  summary: string | null
  criteria: Record<string, string>
  complexity: { level: string; why: string } | null
  task_type: { type: string; why: string } | null
}

export interface FrozenTask {
  id: string
  title: string
  taskType: string
  complexity: string | null
  labels: Record<string, string>
  repo: string
  harness: string | null
  frozenAt: string
  frozenBy: string
  taskKey: string
  source: { sessionId: string; agentId: string; firstRequestId: string; lastRequestId: string; turns: number }
  input: string
  inputIssues: Array<{ kind: string; detail: string }>
  replay: ReplayMessage[]
  cwd: string | null
  checkouts: Array<{ path: string; repo: string; base: string | null }>
  started: string | null
  snapshot: { provider: string | null; ref: string | null }
  capturedCalls: CapturedCall[]
  reference: TaskReference
  verification: TaskVerification | null
}

export interface StartingState {
  checkouts: Array<{ path: string; files: number; deleted: number }>
  outside: string[]
  skipped: string[]
  uncertainFiles: string[]
}

export interface Criterion {
  verdict: string
  evidence: string[]
  fixes: Array<{ action: string; detail: string; turns: number[] }>
}

interface Step {
  taskKey: string
  at: string
}

export type ProvenanceStep =
  | (Step & {
      kind: 'draft'
      status: string
      stages: string[]
      model: string | null
      inputTokens: number
      outputTokens: number
      seconds: number | null
      reasons: string[]
    })
  | (Step & {
      kind: 'verify'
      version: number
      verifyVersion: number
      status: string
      verdict: string | null
      model: string | null
      inputTokens: number
      outputTokens: number
      seconds: number | null
      reasons: string[]
    })
  | (Step & {
      kind: 'fix'
      version: number
      round: number
      status: string
      model: string | null
      inputTokens: number
      outputTokens: number
      seconds: number | null
      reasons: string[]
      actions: Array<{ action: string; detail: string; turns: number[] }>
      result: Record<string, unknown>
      span: { taskKey: string; firstRequestId: string; lastRequestId: string; turns: number } | null
    })
  | (Step & { kind: 'freeze'; by: string })

export interface TaskDetail {
  task: FrozenTask
  datasets: Array<{ id: string; name: string }>
  startingState: StartingState | null
  findings: { summary?: string; criteria?: Record<string, Criterion> } | null
  provenance: ProvenanceStep[]
  /** Every cell that started on it, in any run, newest first. */
  results: TaskResult[]
}

/** One of a task's blobs, as text: at most a million characters of it. */
export interface TaskBlob {
  text: string
  bytes: number
  truncated: boolean
}

export const tasks = {
  get: (id: string) => api.get<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`),
  blob: (id: string, digest: string) =>
    api.get<TaskBlob>(`/api/tasks/${encodeURIComponent(id)}/blobs/${encodeURIComponent(digest)}`),
}

// ---- GitHub -----------------------------------------------------------------

/** The organization's GitHub App, as Settings shows it. */
export interface GithubConnection {
  appId: number
  appSlug: string
  ownerLogin: string
  ownerType: string
  installed: boolean
  installedAt: string | null
  createdAt: string
}

/** A repo the App's installation reaches. */
export interface GithubRepo {
  fullName: string
  private: boolean
  archived: boolean
  defaultBranch: string
}

/** A setup link still out: when it was made and when it lapses. Its token is shown only once. */
export interface GithubLinkOut {
  createdAt: string
  expiresAt: string
}

/** What Settings shows of GitHub. */
export interface GithubShown {
  github: GithubConnection | null
  link: GithubLinkOut | null
}

export const github = {
  get: () => api.get<GithubShown>('/api/github'),
  /** Look the installation up as the App, rather than wait for GitHub's redirect. */
  check: () => api.post<GithubShown>('/api/github/check'),
  /** Make a setup link for someone who can register the App; replaces any still out. */
  createLink: () => api.post<{ url: string; expiresAt: string }>('/api/github/links'),
  revokeLink: () => api.post<{ revoked: boolean }>('/api/github/links/revoke'),
  /** Public: what a setup link says. */
  previewLink: (link: string) =>
    api.get<{ org: string; by: string; expiresAt: string }>(
      `/api/github/links/preview?link=${encodeURIComponent(link)}`,
    ),
  /** Public: begin the manifest flow from a setup link. */
  setupFromLink: (link: string, githubOrg: string | null) =>
    api.post<{ action: string; manifest: Record<string, unknown> }>('/api/github/links/setup', { link, githubOrg }),
  /** The repos the installation reaches, and how many in all. */
  repos: () => api.get<{ repos: GithubRepo[]; total: number }>('/api/github/repos'),
  /** The manifest to post to GitHub, and where. */
  setup: (githubOrg: string | null) =>
    api.post<{ action: string; manifest: Record<string, unknown> }>('/api/github/setup', { githubOrg }),
  disconnect: () => api.post<{ disconnected: boolean }>('/api/github/disconnect'),
}

// ---- Sandboxes --------------------------------------------------------------

/** Where an organization's sandboxes run (docs/session-analytics.md, E5 "Setup"). */
export type SandboxProvider = 'kubernetes' | 'docker' | 'modal'

/** The organization's sandbox setup, as the Benchmarks tab shows it. */
export interface SandboxSetup {
  provider: SandboxProvider
  modalTokenId: string | null
  /** Whether a Modal token secret is stored. The secret itself is never sent back. */
  hasModalSecret: boolean
  /** Modal's only, with an image of the organization's own: the Secret in its Modal workspace that pulls it. */
  modalRegistrySecret: string | null
  /** An image of the organization's own; null starts sandboxes from the deployment's (`defaultBaseImage`). */
  baseImage: string | null
  maxSandboxes: number
  /** The gateway model every mining step asks; null for a setup saved before there was one. */
  miningModel: string | null
  /** Whether a Mining key is stored. The key itself is never sent back. */
  hasMiningKey: boolean
  /** Task replay's judge panel; empty: the mining model alone. */
  judges: string[]
  /** The mining service's last check that the provider and the model answer, and what failed. */
  checkedAt: string | null
  checkError: string | null
  updatedAt: string
}

export interface SandboxShown {
  /** What this deployment offers, then Modal, which every deployment does. */
  offered: SandboxProvider[]
  /** The image sandboxes start from when an organization names none: ours, public, unless the deployment names another. */
  defaultBaseImage: string
  setup: SandboxSetup | null
  /** The models mining may ask: the published configuration's, on credentials of its own. */
  miningModels: string[]
}

export interface SandboxInput {
  provider: SandboxProvider
  modalTokenId?: string
  /** Left out, the stored secret is kept. */
  modalTokenSecret?: string
  /** Only with a `baseImage` of the organization's own; left out, it is pulled anonymously. */
  modalRegistrySecret?: string
  /** Left out, sandboxes start from the deployment's. */
  baseImage?: string
  maxSandboxes?: number
  /** One of `miningModels`. */
  miningModel: string
  /** Task replay's judge panel, each one of `miningModels`; empty for the mining model alone. */
  judges?: string[]
}

export const sandbox = {
  get: () => api.get<SandboxShown>('/api/sandbox'),
  /** Choose or change the setup. Every save clears the last check: the mining service checks again. */
  save: (input: SandboxInput) => api.put<SandboxShown>('/api/sandbox', input),
  remove: () => api.del<{ deleted: boolean }>('/api/sandbox'),
}

// ---- Studies ----------------------------------------------------------------
// The server's `packages/store/src/studies.ts` (docs/studies.md).

export type StudyStatus = 'selecting' | 'running' | 'judging' | 'done' | 'failed' | 'cancelled'

export interface StudySettings {
  parallel: number
  grader: string
  simulator: string
  environment: string
}

export interface StudyConfig {
  id: string
  role: 'baseline' | 'candidate'
  label: string
  draftId: string | null
  model: string | null
  /** The model id its runs name: a draft's served id, or the one-model baseline's model. */
  servedAs: string
  choice: Choice | null
  /** The effort its runs start their harness with; null is the harness's own. */
  effort: StudyEffort | null
}

export interface StudySession {
  sessionId: string
  /** Its title, else its first prompt. */
  title: string | null
  firstPrompt: string | null
  harness: string
  repo: string | null
  startedAt: string | null
  /** Chosen by hand when the study was made, not picked at random: kept whether or not the rule touches it. */
  chosen: boolean
  turns: number | null
  touched: number | null
  prep: 'queued' | 'running' | 'ok' | 'failed'
  prepError: string | null
  /** The step its prep is on, while it runs (AL-274); null otherwise. */
  prepProgress: StudyPrepProgress | null
  /** What its prep's reference holds, as the study page marks it; null until a prep that made one. */
  reference: {
    checkouts: number
    files: number
    empty: string | null
    flags: Array<Pick<StudyFlag, 'kind' | 'why'>>
  } | null
  /** Each config's run, by config id. */
  runs: Record<string, StudyRunSummary>
}

/** A gate that would drop a task, met by a whole session and recorded, never acted on. */
export interface StudyFlag {
  kind: string
  why: string
  steps?: Array<{ n: number | string; turn: number; kind: string; path?: string; command?: string; why?: string }>
  calls?: Array<{ turn: number; agent: string; tool: string; why: string }>
  files?: string[]
  folders?: string[]
  kept?: number | null
  lines?: number | null
}

/** One branch's patch in a session's reference (or a detached checkout's): where it is and what it was diffed from. */
export interface StudyReferencePatch {
  /** Its repo, `owner/name` (a session can change several); null on an older prep. */
  repo: string | null
  /** The checkout that has it at the end; null for a branch no checkout has. */
  checkout: string | null
  branch: string | null
  /** `start`: from its tip when the session started; `made`: from where it was made; `upstream`: from a commit from origin it took in. */
  from: 'start' | 'made' | 'upstream'
  base: string | null
  files: string[]
  evidence: { kept: number | null; lines?: number; why?: string } | null
  filesWithoutEvidence: string[]
}

/** A kept session's reference: the prod session's own changes, replayed, a patch per branch it changed. */
export interface StudySessionReference {
  patches: StudyReferencePatch[]
  empty: string | null
  flags: StudyFlag[]
  summary: Record<string, unknown>
}

/** A session's run under one config. */
export interface StudyRunSummary {
  id: string
  status: string
  /** Why it stopped; an error's is its error. */
  reason: string | null
  seconds: number | null
  /** The candidate's calls, the simulated user's and environment agent's together, and the grader's. */
  costs: { agent: number; support: number; grade: number }
  /** Its grade; null when it has none yet, or its grader gave no answer. */
  score: number | null
  verdict: string | null
  /** The study that made it, when this study reuses it; null for the study's own. */
  reusedFrom: { studyId: string; studyLabel: string } | null
  /** What it is doing, while it runs (AL-268); null otherwise. */
  progress: StudyRunProgress | null
}

/** The step a running prep is on, as its worker last wrote it: as each step starts, and every 30 seconds after. */
export interface StudyPrepProgress {
  /** snapshot, classify, draft, reference or decisions. */
  step: string
  /** When the step began. */
  since: string | null
  /** When the worker wrote it: gone stale, the worker has stopped. */
  at: string
}

/** What a running run is doing, as its worker last wrote it: as each phase starts, and every 30 seconds after. */
export interface StudyRunProgress {
  /** setup, agent, simulator (deciding what follows an agent run), verifier or grader. */
  phase: string
  /** In an agent or simulator phase: the agent run, and the session's user message it is on of how many. */
  agentRun: number | null
  message: number | null
  messages: number | null
  /** The model calls relayed in the phase: its agent run's, or the grader's; null in one with none. */
  calls: number | null
  /** When the latest relayed call came, in any phase. */
  lastCallAt: string | null
  answers: number
  /** When this attempt began. */
  since: string | null
  /** When the worker wrote it: gone stale, the worker has stopped. */
  at: string
}

/** One of a session's decisions, which every run of it is graded against. */
export interface StudyDecision {
  id: string
  turn: number | null
  decided: string
  made: 'unprompted' | 'reply'
}

/** One judge's verdict on a run, from its side (as a cell's `CellComparison`). */
export interface StudyRunComparison {
  id: string
  /** The study that judged it: the run's own, or one that reuses the run. Sides are its configs. */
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

/** One run, for its page: what it ran, how it ended, and what it kept (`replay/cell.py`). */
export interface StudyRunResult {
  id: string
  studyId: string
  studyLabel: string
  sessionId: string
  /** The session's title, else its first prompt. */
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
  checks: CellCheck[]
  startedAt: string | null
  finishedAt: string | null
  settings: StudySettings
  detail: Record<string, unknown>
  blobs: string[]
  /** Its session's decisions: what its grade marks. */
  decisions: StudyDecision[]
  comparisons: StudyRunComparison[]
  /** What it is doing, while it runs; null otherwise. */
  progress: StudyRunProgress | null
}

export interface StudyListItem {
  id: string
  label: string
  status: StudyStatus
  rule: StudyRule
  baselineModel: string | null
  configs: number
  /** Those it was given by hand and those it picks at random, together. */
  sessionsWanted: number
  /** Those it was given by hand. */
  sessionsChosen: number
  sessionsKept: number
  /** A run per kept session and config, its own or one it reuses. */
  runs: number
  /** Those ended ok, the reused included. */
  runsDone: number
  runsFailed: number
  /** Those it reads from another study's run of the session made the same way: not run, not paid for. */
  runsReused: number
  spentUsd: number
  createdAt: string
}

export interface Study extends Omit<StudyListItem, 'configs'> {
  /** Null with a one-model baseline, which runs no base routing. */
  baseDraftId: string | null
  since: string | null
  until: string | null
  settings: StudySettings
  /** Every run made again, none reused. */
  force: boolean
  shortReason: string | null
  error: string | null
  selectCostUsd: number
  finishedAt: string | null
  createdBy: string
  configs: StudyConfig[]
  sessions: StudySession[]
  sessionsLabelled: number
  dropped: Record<string, number>
  estimate: StudyEstimate
  /** Its comparisons so far: queued or done, judged, failed, and what the judge spent. */
  judging: { comparisons: number; judged: number; failed: number; costUsd: number }
  results: {
    /** {metric: {scope: {config: rating}}}, overall only. */
    ratings: Record<string, Record<string, Record<string, SideRating>>>
    stats: StudyConfigStat[]
  }
}

export interface StudyOptions {
  signals: PoolSignal[]
  models: string[]
  /** The published routing's lists: what the dialog's base starts as. */
  base: StudyBase | null
  defaults: { parallel: number; support: Pick<StudySettings, 'grader' | 'simulator' | 'environment'> | null }
  sessions: { pickable: number; meanCostUsd: number | null }
  planning: { gradeUsd: number | null; replayUsd: number | null }
  limits: { configs: number; runs: number }
  /** What the organization must do before any study, or null. */
  unready: string | null
  /** What else routing by signals, or a current-routing baseline, needs: a routing and a classifier; or null. */
  unreadySignals: string | null
}

export interface NewStudy {
  label: string
  rule: StudyRule
  /** The lists every config is built from; left out, the published routing's. */
  base?: StudyBase
  baseline: { routing: true } | { model: string }
  /** How many to pick at random from the range, besides those chosen: none, when they are all its sessions. */
  sessions: number
  /** Sessions chosen by hand, anywhere in time: run whether or not the rule touches them. */
  chosen?: string[]
  since?: string
  until?: string
  settings?: Partial<StudySettings>
  /** The baseline's effort and every candidate's; null or left out, the harness's own. */
  effort?: Partial<StudyEfforts>
  /** Run every config of every session again, reusing no earlier study's run of it. */
  force?: boolean
}

export const studies = {
  list: () => api.get<{ studies: StudyListItem[] }>('/api/studies'),
  get: (id: string) => api.get<{ study: Study }>(`/api/studies/${encodeURIComponent(id)}`),
  options: (range: { since?: string; until?: string } = {}) => {
    const query = new URLSearchParams(Object.entries(range).filter((e): e is [string, string] => !!e[1]))
    return api.get<StudyOptions>(`/api/studies/options${query.size ? `?${query}` : ''}`)
  },
  create: (input: NewStudy) => api.post<{ study: Study }>('/api/studies', input),
  cancel: (id: string) => api.post<{ cancelled: true }>(`/api/studies/${encodeURIComponent(id)}/cancel`),
  reference: (id: string, session: string) =>
    api.get<{ reference: StudySessionReference | null }>(
      `/api/studies/${encodeURIComponent(id)}/sessions/${encodeURIComponent(session)}/reference`,
    ),
  referencePatch: (id: string, session: string, n: number) =>
    api.get<TaskBlob>(
      `/api/studies/${encodeURIComponent(id)}/sessions/${encodeURIComponent(session)}/reference/patches/${n}`,
    ),
}

export const studyRuns = {
  get: (id: string) => api.get<{ run: StudyRunResult }>(`/api/study-runs/${encodeURIComponent(id)}`),
  blob: (id: string, name: string) =>
    api.get<TaskBlob>(`/api/study-runs/${encodeURIComponent(id)}/blob?name=${encodeURIComponent(name)}`),
  transcript: (id: string) =>
    api.get<{ turns: TranscriptTurn[]; subagents: SubagentInfo[] }>(
      `/api/study-runs/${encodeURIComponent(id)}/transcript`,
    ),
}
