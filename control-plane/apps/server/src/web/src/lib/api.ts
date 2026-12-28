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

import type {
  Choice,
  StudyBase,
  StudyEffort,
  StudyEfforts,
  StudyEstimate,
  StudyRule,
  TokenKinds,
  TokenMix,
} from './study-rule'
import type { RubricEdits, StudyRubrics } from './study-rubrics'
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

/** `team-lead`: a member who also sees their team's sessions and numbers (docs/internal/metrics.md §2). */
export type OrgRole = 'owner' | 'admin' | 'team-lead' | 'member'

/** A team, as a member's or the viewer's current one. */
export interface TeamRef {
  id: string
  name: string
}

export type OnboardingStatus = 'in_progress' | 'completed' | 'skipped'

export interface Me {
  user: { id: string; email: string; name: string | null; role: OrgRole; team: TeamRef | null }
  org: {
    id: string
    name: string
    slug: string
    activeConfigVersion: number | null
    routingSource: 'template' | 'forked'
    onboardingStatus: OnboardingStatus
    hasStudies: boolean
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
  /** The team they are on now. */
  team: TeamRef | null
}

export const auth = {
  me: () => api.get<Me>('/api/auth/me'),
  bootstrap: () => api.get<{ anyOrgs: boolean; signupOpen: boolean }>('/api/auth/bootstrap'),
  login: (email: string, password: string) => api.post<Me>('/api/auth/login', { email, password }),
  signup: (input: { email: string; password: string; orgName?: string; name?: string }) =>
    api.post<Me>('/api/auth/signup', input),
  logout: () => api.post<{ ok: true }>('/api/auth/logout'),
}

export interface OnboardingStateResponse {
  status: OnboardingStatus
  hasStudies: boolean
  gatewayOrigin: string
  offersDocker: boolean
  serverNow: string
  imports: {
    uploadsTotal: number
    uploadsPending: number
    sessionsImported: number
    runnableSessions: number
    reposImported: number
    lastUploadAt: string | null
  }
  capture: {
    requestsCaptured: number
  }
}

export const onboarding = {
  status: () => api.get<OnboardingStateResponse>('/api/onboarding/status'),
  skip: () => api.post<{ ok: true; status: OnboardingStatus }>('/api/onboarding/skip'),
  complete: () => api.post<{ ok: true; status: OnboardingStatus }>('/api/onboarding/complete'),
  resume: () => api.post<{ ok: true; status: OnboardingStatus }>('/api/onboarding/resume'),
}

export const members = {
  list: () => api.get<{ members: Member[] }>('/api/members'),
  invite: (email: string, role: OrgRole) =>
    api.post<{ userId: string; email: string; role: OrgRole; expiresAt: string; acceptUrl: string }>(
      '/api/members/invite',
      { email, role },
    ),
  revoke: (userId: string) => api.post<{ ok: true }>('/api/members/invite/revoke', { userId }),
  reissue: (userId: string) =>
    api.post<{ userId: string; email: string; role: OrgRole; expiresAt: string; acceptUrl: string }>(
      '/api/members/invite/reissue',
      { userId },
    ),
  setRole: (userId: string, role: OrgRole) => api.post<{ ok: true }>('/api/members/role', { userId, role }),
  remove: (userId: string) => api.post<{ ok: true }>('/api/members/remove', { userId }),
  /** Put them on a team, or none, from now (docs/internal/metrics.md §2). */
  setTeam: (userId: string, teamId: string | null) => api.post<{ ok: true }>('/api/members/team', { userId, teamId }),
}

// ---- Teams --------------------------------------------------------------------

export interface Team extends TeamRef {
  createdAt: string
  /** People on it now. */
  members: number
}

/** The team picker's value for sessions whose owner was on no team. */
export const NO_TEAM = 'none'

export const teams = {
  list: () => api.get<{ teams: Team[] }>('/api/teams'),
  create: (name: string) => api.post<{ id: string }>('/api/teams', { name }),
  rename: (teamId: string, name: string) => api.post<{ ok: true }>('/api/teams/rename', { teamId, name }),
  remove: (teamId: string) => api.post<{ ok: true }>('/api/teams/delete', { teamId }),
}

/**
 * Whose numbers a page shows (docs/internal/metrics.md §3): a team (an id or
 * `NO_TEAM`), a person, or neither for the whole organization.
 */
export interface MetricScope {
  team: string | null
  userId: string | null
}

// ---- gateway keys -------------------------------------------------------

/** Revoked wins over expired: one of the two was somebody's decision. */
export type KeyState = 'active' | 'expired' | 'revoked'

/**
 * **There is no `key` field, and that is the contract.** Only a sha256 was
 * stored, so no route can return the material -- the one response that carries
 * it is the 201 from `create`, below.
 */
export type KeyKind = 'gateway' | 'import'

export interface GatewayKey {
  id: string
  name: string
  kind: KeyKind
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
  list: () => api.get<{ keys: GatewayKey[]; reconcileSeconds: number; gatewayOrigin?: string }>('/api/keys'),
  /** Every key belongs to the authenticated creator. */
  create: (name: string, expiresInDays: number | null) =>
    api.post<MintedKey & { reconcileSeconds: number }>('/api/keys', { name, expiresInDays }),
  revoke: (id: string) =>
    api.post<{ ok: true; alreadyRevoked: boolean; reconcileSeconds: number }>(
      `/api/keys/${encodeURIComponent(id)}/revoke`,
    ),
}

export interface UserImportStatusResponse {
  serverNow: string
  uploadsTotal: number
  uploadsPending: number
  sessionsImported: number
  runnableSessions: number
  reposImported: number
  lastUploadAt: string | null
  offersDocker: boolean
}

/** Importing a developer's local sessions (docs/internal/local-session-import.md). */
export const imports = {
  /** The client this deployment serves, and the server it uploads to; a 503 when it was built without one. */
  client: () => api.get<{ client: string; server: string; version: string }>('/api/import/client'),
  /** An import token for the viewer, shown once: it can upload sessions and do nothing else. */
  mintToken: () => api.post<{ id: string; prefix: string; token: string }>('/api/import/tokens'),
  /** Live upload & parse progress scoped to the signed-in viewer. */
  status: () => api.get<UserImportStatusResponse>('/api/import/status'),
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
  /** The email or GitHub username your commits are matched by; null for your sign-in email. */
  commitIdentity: () => api.get<{ commitIdentity: string | null }>('/api/account/commit-identity'),
  /** Set it; empty clears it. */
  setCommitIdentity: (commitIdentity: string) =>
    api.post<{ commitIdentity: string | null }>('/api/account/commit-identity', { commitIdentity }),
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
  /** Whether this type can serve user-added traffic models. */
  allows_added_models?: boolean
  /** When non-empty, the wire options an added model on this type may choose between. */
  selectable_wires?: Wire[]
  /** Catalog `id -> upstream_id` mapping for matching user-added models to built-in entries. */
  model_upstreams?: Record<string, string>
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
  /** A custom provider's model only (docs/internal/custom-providers.md). */
  wires?: Wire[] | null
  context1m?: boolean
  body?: Record<string, unknown> | null
  rates?: Rates | null
}

export type Wire = 'anthropic_messages' | 'openai_responses' | 'openai_chat_completions'

/** Per-million-token USD rates. */
export interface Rates {
  input: number
  output: number
  cache_read?: number
  cache_write_5m?: number
  cache_write_1h?: number
}

/** One user-added model on a built-in catalog provider. */
export interface AddedModelInput {
  id: string
  upstreamId: string | null
  wire: Wire | null
  context1m: boolean
  rates: Rates
}

/** The forms that fill a custom provider in. */
export type CustomPreset = 'litellm' | 'openrouter' | 'other'

/** One model a custom gateway's list offered. */
export interface ListedModel {
  id: string
  note: string | null
  rates: Rates | null
  context1m: boolean
}

export interface ModelListing {
  models: ListedModel[]
  source: string | null
  problems: string[]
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
  /** A custom provider's alone; absent or null on every catalog provider. */
  baseUrl?: string | null
  authHeader?: string | null
  headers?: Record<string, string> | null
  wires?: Wire[] | null
  preset?: CustomPreset | null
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

export interface ClassifierRow {
  kind: 'llm' | 'decision'
  model: string | null
  timeoutMs: number
  systemPrompt: string | null
  userTemplate: string | null
  recheckEvery: number | null
  recheckMax: number | null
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
    classifier: ClassifierRow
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
  reorderProviders: (ids: string[]) => api.post<{ ok: true }>('/api/providers/reorder', { ids }),
  /** A custom gateway's model list, read through the gateway. */
  listCustomModels: (body: {
    preset: CustomPreset
    baseUrl: string
    authHeader: string | null
    headers: Record<string, string>
    apiKey: string | null
    providerId: string | null
  }) => api.post<ModelListing>('/api/providers/custom/models', body),

  setCredential: (id: string, body: CredentialBody) =>
    api.post<{ credentialSet: true; credentialKind: CredentialKind }>(`/api/providers/${id}/credential`, body),
  clearCredential: (id: string) => api.post<{ credentialSet: false }>(`/api/providers/${id}/credential/delete`),

  enableRouting: () => api.post<{ created: boolean }>('/api/routing/enable'),
  disableRouting: () => api.post<{ ok: true }>('/api/routing/disable'),
  updateRouting: (body: unknown) => api.post<{ ok: true }>('/api/routing', body),

  createRule: (body: unknown) => api.post<{ id: string }>('/api/rules', body),
  updateRule: (id: string, body: unknown) => api.post<{ ok: true }>(`/api/rules/${id}`, body),
  deleteRule: (id: string) => api.post<{ ok: true }>(`/api/rules/${id}/delete`),
  reorderRules: (ids: string[]) => api.post<{ ok: true }>('/api/rules/reorder', { ids }),
  createSignal: (body: unknown) => api.post<{ id: string }>('/api/signals', body),
  seedSignals: () => api.post<{ ok: true; added: number }>('/api/signals/seed'),
  updateSignal: (id: string, body: unknown) => api.post<{ ok: true }>(`/api/signals/${id}`, body),
  deleteSignal: (id: string) => api.post<{ ok: true }>(`/api/signals/${id}/delete`),
  updateClassifier: (body: {
    kind: 'llm' | 'decision'
    model: string | null
    timeoutMs: number
    recheckEvery: number | null
    recheckMax: number | null
  }) => api.post<{ ok: true }>('/api/classifier', body),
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

export const usage = {
  report: (window: { from: string; to: string }) =>
    api.get<UsageReport>(`/api/usage?from=${encodeURIComponent(window.from)}&to=${encodeURIComponent(window.to)}`),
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
  /** `'gateway'` when rebuilt from live gateway captures; `'import'` when uploaded from local transcripts. */
  costSource?: 'gateway' | 'import'
  /** Its tokens, over the requests `costUsd` is of. */
  tokens: TokenKinds
  /** Attributed spend on `artifact_id` when filtered by an artifact; null when link-only. */
  artifactCostUsd?: number | null
  repo?: string | null
  branch?: string | null
  cwd?: string | null
  /** Whether a Benchmark study can replay this session. */
  runnable?: boolean
  owner: SessionOwner | null
  /** Why it isn't developer work (a replay, the mining model), as its client declared; null when it is. */
  synthetic: string | null
}

export interface SessionCursor {
  beforeAt: string
  beforeId: string
  beforeVal?: number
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
  /** On a `system` turn: where the history was rewound, compacted or broken, or a background task reported (`background_task`, its report the text). */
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
  /** Its PRs and tickets, each by its strongest link: the drawer's chips. */
  artifacts: SessionArtifact[]
}

export interface FileEdit {
  path: string
  op: 'edit' | 'multiedit' | 'write'
  hunks: { del: string; ins: string }[]
  ts?: string
  turn: number
  userTurn: number
}

export type SessionSort = 'started' | 'cost' | 'tools'
export type SessionSortDir = 'asc' | 'desc'

export interface SessionListTotals {
  count: number
  costUsd: number
  artifactCostUsd?: number
  hasAnySessions: boolean
  pendingCaptures: number
}

export interface SessionListFacets {
  sources: string[]
  repos: string[]
  hasGateway: boolean
  hasImported: boolean
}

export interface SessionListResponse {
  sessions: SessionListItem[]
  nextCursor: SessionCursor | null
  nextOffset?: number | null
  hidden: { sessions: number; costUsd: number } | null
  totals?: SessionListTotals
  facets?: SessionListFacets
}

export interface SessionQuery {
  from?: string
  to?: string
  ids?: string
  q?: string
  /** `me`, or a user id. */
  user?: string
  source?: string
  repo?: string
  cost_source?: 'gateway' | 'import'
  /** `1`: only sessions a study can run, for the New study dialog to choose from. */
  runnable?: '1'
  /** `1`: only sessions imported from a developer's machine, for `?new=imported` to start a study of. */
  imported?: '1'
  /** `1`: sessions that aren't developer work as well, which the list leaves out otherwise. */
  synthetic?: '1'
  /** A team id, or `none`: owners and admins only. */
  team?: string
  /** The Artifacts page's drill-in: the sessions with work charged to this PR or ticket, by its id. */
  artifact_id?: string
  /** `1`: with `artifact_id`, to it or anything under it in the ticket tree. */
  artifact_subtree?: '1'
  /** `1`: with `artifact_id`, include `session_artifacts` links even without charged blocks. */
  artifact_linked?: '1'
  sort?: SessionSort
  dir?: SessionSortDir
  /** `1`: include `totals` and `facets` on the first page (`Sessions` tab). */
  meta?: '1'
  limit?: string
  offset?: string
}

export const sessions = {
  list: (query: SessionQuery, cursor?: SessionCursor | null) => {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) if (v) params.set(k, String(v))
    if (cursor) {
      params.set('beforeAt', cursor.beforeAt)
      params.set('beforeId', cursor.beforeId)
      if (cursor.beforeVal !== undefined) params.set('beforeVal', String(cursor.beforeVal))
    }
    return api.get<SessionListResponse>(`/api/sessions?${params}`)
  },
  get: (id: string) => api.get<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`),
  files: (id: string) => api.get<{ edits: FileEdit[] }>(`/api/sessions/${encodeURIComponent(id)}/files`),
}

// ---- Artifacts --------------------------------------------------------------
// The server's `packages/store/src/artifacts.ts`.

export type ArtifactKind = 'pr' | 'ticket'

export interface ArtifactRow {
  /** `pr:owner/repo:N` or `jira:KEY`. */
  id: string
  kind: ArtifactKind
  title: string | null
  /** A PR's number, a ticket's key. */
  ident: string | null
  /** A PR's `owner/name`. */
  repo: string | null
  status: string | null
  source: string | null
  /** A PR's URL, a ticket's browse URL. */
  externalId: string | null
  createdAt: string | null
  completedAt: string | null
  lastActivityAt: string | null
  parentId: string | null
  /** A PR's changed lines. */
  complexity: number | null
  complexityBasis: string | null
  sessions: number
  linkedSessions: number
  /** The whole cost, from every session. 0 when not measured. */
  costUsd: number
  costMeasured: boolean
  /** Under a scope (a team, or a member's own), its sessions' part of the cost; null when not scoped. */
  shareUsd: number | null
  shareMeasured: boolean
  /** Some of the cost is an imported session's estimate. */
  costEstimated: boolean
  storyPoints: number | null
  issueType: string | null
  parentKey: string | null
}

export interface ArtifactSummary {
  count: number
  /** Null when nothing counts. */
  costPerUnit: number | null
  estimated: boolean
}

export interface SessionArtifact {
  id: string
  kind: ArtifactKind
  title: string | null
  ident: string | null
  status: string | null
  repo: string | null
  externalId: string | null
  role: string
  source: string | null
  artifactSource: string | null
  parentArtifactId: string | null
  issuetype: string | null
  storyPoints: number | null
}

function artifactQuery(
  kind: ArtifactKind,
  window: { from?: string; to?: string },
  team?: string,
  includeActive?: boolean,
): string {
  const params = new URLSearchParams({ kind })
  if (window.from) params.set('from', window.from)
  if (window.to) params.set('to', window.to)
  if (team) params.set('team', team)
  if (includeActive) params.set('include_active', '1')
  return params.toString()
}

export interface ArtifactListResponse {
  artifacts: ArtifactRow[]
  totals: { costUsd: number; shareUsd: number | null }
  githubConnected: boolean
  jiraConnected: boolean
  llmSessionsEnabled: boolean
  scope: MetricScope
}

export const artifacts = {
  /** `team`: an owner's or admin's pick; anyone else's scope is their own, and `scope` says what was applied. */
  list: (kind: ArtifactKind, window: { from?: string; to?: string }, team?: string, includeActive?: boolean) =>
    api.get<ArtifactListResponse>(`/api/artifacts?${artifactQuery(kind, window, team, includeActive)}`),
  summary: (kind: ArtifactKind, window: { from?: string; to?: string }, team?: string) =>
    api.get<ArtifactSummary>(`/api/artifacts/summary?${artifactQuery(kind, window, team)}`),
}

// ---- Replay -----------------------------------------------------------------
// What a study's runs share with the server's `packages/store/src/replay.ts`
// and the mining service's `replay/cell.py`.

export type Harness = 'claude-code' | 'codex' | 'opencode' | 'pi' | 'antigravity'
export type Effort = 'low' | 'medium' | 'high'

/** A published signal a study's rule can match: an `llm` one with its declared values. */
export interface PoolSignal {
  name: string
  method: 'llm' | 'header'
  values: string[]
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

/** One of a run's blobs, as text: at most a million characters of it. */
export interface TaskBlob {
  text: string
  bytes: number
  truncated: boolean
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

/** When the PR poll last read the organization's pull requests, and what went wrong, if anything. */
export interface GithubPullsStatus {
  polledAt: string | null
  error: string | null
}

/** What Settings shows of GitHub. */
export interface GithubShown {
  github: GithubConnection | null
  link: GithubLinkOut | null
  pulls: GithubPullsStatus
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

// ---- Jira -------------------------------------------------------------------

/** The organization's Jira site, as Settings shows it. Its API token is never sent back. */
export interface JiraConnection {
  siteUrl: string
  email: string
  setAt: string
  setBy: string | null
  /** When tickets were last updated from Jira. */
  polledAt: string | null
  pollError: string | null
}

export const jira = {
  get: () => api.get<{ jira: JiraConnection | null }>('/api/jira'),
  /** Connect, or replace the connection: all three each time. */
  set: (input: { siteUrl: string; email: string; apiToken: string }) =>
    api.post<{ jira: JiraConnection | null }>('/api/jira', input),
  /** Sign in to Jira with what is kept, and say who as. */
  check: () => api.post<{ ok: true; account: string | null }>('/api/jira/check'),
  disconnect: () => api.post<{ disconnected: boolean }>('/api/jira/disconnect'),
}

// ---- Analysis ---------------------------------------------------------------
// The server's `routes/analysis.ts`: Settings → Analysis (docs/internal/artifacts.md §13, docs/internal/metrics.md §6).

/** The two switches: session enrichment, and defect origin tracking. */
export type AnalysisUse = 'sessions' | 'defects'

/** A switch while it is on. */
export interface AnalysisSetup {
  /** The gateway model it asks. */
  model: string
  /** Enrichment: sessions active since are enriched. Defect origin tracking: when it was turned on. */
  since: string
  /** Whether its key is stored. The key itself is never sent back. */
  hasKey: boolean
  updatedAt: string
}

export interface AnalysisShown {
  /** Null while it is off. */
  sessions: AnalysisSetup | null
  defects: AnalysisSetup | null
  /** What either may ask: models the published configuration serves on a credential of its own. */
  models: string[]
  /** The one offered when a switch is turned on; null when the admin must choose. */
  defaultModel: string | null
  /** How far back the backfill offered when turning session enrichment on reaches. */
  backfillDays: number
}

export const analysis = {
  get: () => api.get<AnalysisShown>('/api/analysis'),
  /** Turn a switch on, or change its model. `backfill` counts only when turning session enrichment on. */
  save: (use: AnalysisUse, input: { model: string; backfill: boolean }) =>
    api.put<AnalysisShown>(`/api/analysis/${use}`, input),
  /** Turn a switch off, revoking its key. */
  turnOff: (use: AnalysisUse) => api.del<{ deleted: boolean }>(`/api/analysis/${use}`),
}

// ---- Sandboxes --------------------------------------------------------------

/** Where an organization's sandboxes run (docs/internal/session-analytics.md, E5 "Setup"). */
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
  /** The judge panel; empty: the mining model alone. */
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
  /** Each provider's sandboxes at once when a save names no count: one on Docker, which is one machine. */
  defaultMaxSandboxes: Record<SandboxProvider, number>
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
  /** Left out, the provider's own (`defaultMaxSandboxes`). */
  maxSandboxes?: number
  /** One of `miningModels`. */
  miningModel: string
  /** The judge panel, each one of `miningModels`; empty for the mining model alone. */
  judges?: string[]
}

export const sandbox = {
  get: () => api.get<SandboxShown>('/api/sandbox'),
  /** Choose or change the setup. Every save clears the last check: the mining service checks again. */
  save: (input: SandboxInput) => api.put<SandboxShown>('/api/sandbox', input),
  remove: () => api.del<{ deleted: boolean }>('/api/sandbox'),
}

// ---- Sandbox recipe ---------------------------------------------------------
// The server's `packages/store/src/recipe.ts` (docs/internal/sandbox-images.md, AL-289): a recipe per repo.

export type RecipeStatus = 'queued' | 'running' | 'ready' | 'failed'

export interface RecipeVersion {
  version: number
  status: RecipeStatus
  writtenBy: { agent: boolean; name: string | null }
  dockerfile: string
  install: string
  note: { status: 'done' | 'blocked'; note: string } | null
  error: string | null
  provider: string
  baseImage: string
  imageRef: string | null
  createdAt: string
  finishedAt: string | null
}

export interface RepoRecipe {
  repo: string
  current: RecipeVersion | null
  latest: RecipeVersion | null
  versions: {
    version: number
    status: RecipeStatus
    writtenBy: { agent: boolean; name: string | null }
    error: string | null
    createdAt: string
    finishedAt: string | null
  }[]
  asking: { reason: 'study' | 'failed' | 'asked'; status: 'queued' | 'running'; createdAt: string } | null
  /** Why the last request for it wrote it no version, when none came since. */
  unwritten: string | null
  /** From its session snapshots since its current version was built. */
  failedSteps: { sessionId: string; step: string; at: string }[]
}

export interface RecipeShown {
  repos: RepoRecipe[]
}

export const sandboxRecipe = {
  get: () => api.get<RecipeShown>('/api/sandbox/recipe'),
  /** A new version of the repo's recipe, queued to build. */
  save: (input: { repo: string; dockerfile: string; install: string }) =>
    api.post<RecipeShown>('/api/sandbox/recipe', input),
  /** Ask the recipe agent to write the repo again, from the start. */
  again: (repo: string) => api.post<RecipeShown>('/api/sandbox/recipe/again', { repo }),
}

// ---- Studies ----------------------------------------------------------------
// The server's `packages/store/src/studies.ts` (docs/internal/studies.md).

export type StudyStatus = 'selecting' | 'running' | 'judging' | 'done' | 'failed' | 'cancelled'

export interface StudySettings {
  parallel: number
  grader: string
  simulator: string
  environment: string
  /** What its grader and judge are told and asked, fixed when it was made; left out for a study made before. */
  rubrics?: StudyRubrics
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
  /** Its draft's lists, which Add configs leaves out one the study runs already by; null for one model. */
  lists: StudyBase | null
}

export interface StudySession {
  sessionId: string
  /** Whether this viewer may inspect the session's prompts, patches, and replay runs. */
  openable: boolean
  /** Its title, else its first prompt; null when `!openable`. */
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
    flags: Array<{ kind: string; why: string | null }>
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
  /** Every model call the run has made so far, the agent's and the grader's. */
  modelCalls: number | null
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

/** One judge's verdict on a run, from its side. */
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
  siblings: StudyRunSibling[]
  /** What it is doing, while it runs; null otherwise. */
  progress: StudyRunProgress | null
  /** Its latest model calls, oldest first, while it runs; null otherwise, when its transcript has them all. */
  recentCalls: StudyRunCall[] | null
}

/** One model call of a running run: one step of the agent's loop, or of its grader's. */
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
  outcome: StudyListOutcome | null
}

export interface Study extends Omit<StudyListItem, 'configs'> {
  /** Null with a one-model baseline, which runs no base routing. */
  baseDraftId: string | null
  /** Skip random picks longer than this many user messages; null when turned off or chosen-only. */
  maxMessages: number | null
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
  meanSessionUsd: number | null
  /** The tokens of the sessions that mean is over. */
  sessionMix: TokenMix
  /** Its comparisons so far: queued or done, judged, failed, and what the judge spent. */
  judging: { comparisons: number; judged: number; failed: number; costUsd: number }
  results: {
    /** {metric: {scope: {config: rating}}}, overall only. */
    ratings: Record<string, Record<string, Record<string, SideRating>>>
    stats: StudyConfigStat[]
  }
  /** Its steps, in order (AL-295): the images it needs, its sessions' preps, its runs; each with when it ran. */
  steps: StudySteps
}

export type StudyStepState = 'waiting' | 'running' | 'done' | 'skipped' | 'failed'

interface StudyStepTimes {
  state: StudyStepState
  /** When it began and ended, as far as either is known: null for a step to come, or skipped. */
  since: string | null
  until: string | null
}

/** One of a study's steps (cp-store's `study-steps.ts`). */
export type StudyStep =
  | (StudyStepTimes & { kind: 'harness'; how: 'pull' | 'build'; provider: string })
  | (StudyStepTimes & { kind: 'base' })
  | (StudyStepTimes & { kind: 'tools'; repos: string[]; round: number; error: string | null })
  | (StudyStepTimes & { kind: 'build'; repos: string[]; round: number; error: string | null; unbuilt: boolean })
  | (StudyStepTimes & { kind: 'prep'; sessions: number; done: number; failed: number; before: number })
  | (StudyStepTimes & {
      kind: 'runs'
      sessions: number
      configs: number
      runs: number
      done: number
      failed: number
      reused: number
    })
  | (StudyStepTimes & { kind: 'judging'; comparisons: number; done: number; failed: number; reused: number })

export interface StudySteps {
  steps: StudyStep[]
  /** Its repos asked for and never built: their sessions use the default image. */
  defaultImage: string[]
}

export interface StudyOptions {
  signals: PoolSignal[]
  models: string[]
  /** The published routing's lists: what the dialog's base starts as. */
  base: StudyBase | null
  defaults: {
    parallel: number
    support: Pick<StudySettings, 'grader' | 'simulator' | 'environment'> | null
    /** The grading and judging a study starts from; null until the mining service has started. */
    rubrics: StudyRubrics | null
  }
  sessions: { pickable: number; meanCostUsd: number | null }
  /** `prices`: what each model charges for one token of each kind; `rangeMix`: the range's sessions' tokens. */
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
  /** What else routing by signals, or a current-routing baseline, needs: a routing and a classifier; or null. */
  unreadySignals: string | null
}

/** What adding to a study can take (AL-286): the New study options over its range, and what is left. */
export interface StudyAddOptions extends StudyOptions {
  /** Sessions in its range it has not picked yet. */
  sessionsLeft: number
  /** Message counts of sessions previously skipped only for length (`dropped = 'too_long'`). */
  tooLongTurns: number[]
  /** Why configs can't be added to it, or null. */
  configsRefused: string | null
}

export interface NewStudy {
  label: string
  rule: StudyRule
  /** The lists every config is built from; left out, the published routing's. */
  base?: StudyBase
  baseline: { routing: true } | { model: string }
  /** How many to pick at random from the range, besides those chosen: none, when they are all its sessions. */
  sessions: number
  /** Skip random picks longer than this many user messages; null disables the cap. */
  maxMessages?: number | null
  /** Sessions chosen by hand, anywhere in time: run whether or not the rule touches them. */
  chosen?: string[]
  since?: string
  until?: string
  settings?: Partial<Omit<StudySettings, 'rubrics'>>
  /** Its grading and judging criteria as edited; left out, the defaults. */
  rubrics?: RubricEdits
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
  addOptions: (id: string) => api.get<StudyAddOptions>(`/api/studies/${encodeURIComponent(id)}/options`),
  addSessions: (id: string, input: { chosen: string[]; sessions: number; maxMessages?: number | null }) =>
    api.post<{ study: Study }>(`/api/studies/${encodeURIComponent(id)}/sessions`, input),
  addConfigs: (id: string, input: { rule: StudyRule }) =>
    api.post<{ study: Study }>(`/api/studies/${encodeURIComponent(id)}/configs`, input),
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
  get: (id: string, studyId?: string | null) =>
    api.get<{ run: StudyRunResult }>(
      `/api/study-runs/${encodeURIComponent(id)}${studyId ? `?study=${encodeURIComponent(studyId)}` : ''}`,
    ),
  blob: (id: string, name: string) =>
    api.get<TaskBlob>(`/api/study-runs/${encodeURIComponent(id)}/blob?name=${encodeURIComponent(name)}`),
  transcript: (id: string) =>
    api.get<{ turns: TranscriptTurn[]; subagents: SubagentInfo[] }>(
      `/api/study-runs/${encodeURIComponent(id)}/transcript`,
    ),
}

// ---- Metrics ----------------------------------------------------------------
// The server's routes/metrics.ts (docs/internal/metrics.md §4, §5).

export type MetricWindow = '7' | '14' | '30' | '90' | 'all' | 'custom'
export type PrSize = 'trivial' | 'small' | 'medium' | 'large' | 'xl'

export interface CostThroughputPoint {
  bucket: string
  count: number
  spend: number
  costPerUnit: number | null
}

export interface CostGroup {
  key: string
  label: string
  count: number
  spend: number
  costPerUnit: number | null
}

export interface CostKpiPair {
  current: ArtifactSummary
  previous: ArtifactSummary | null
}

export interface CostArtifactMetric {
  kind: ArtifactKind
  days: MetricWindow
  bucket: 'day' | 'week' | 'month'
  complexity: PrSize[] | null
  itypes: string[] | null
  by: ShipGroupBy | null
  /** The Jira issue types closed in the window, for the Type filter. Tickets only. */
  itypeOptions: Array<{ key: string; label: string; count: number }>
  window: { from?: string; to?: string } | null
  kpi: CostKpiPair
  tile: { pr: CostKpiPair; ticket: CostKpiPair }
  burn: Array<{ bucket: string; spend: number; attributedSpend: number; shippedSpend: number }>
  throughput: CostThroughputPoint[]
  breakdown: CostGroup[]
  series: Array<{ key: string; label: string; points: CostThroughputPoint[] }>
  buckets: string[]
  scope: MetricScope
}

export interface CostArtifactItem {
  id: string
  ident: string | null
  externalId: string | null
  repo: string | null
  title: string | null
  status: string | null
  wontDo: boolean
  complexity: number | null
  issueType: string | null
  spend: number
  sessions: number
  lastTs: string | null
}

export interface UnconvertedRow {
  id: string
  ident: string | null
  externalId: string | null
  repo: string | null
  title: string | null
  status: string | null
  wontDo: boolean
  spend: number
  sessions: number
  lastTs: string | null
}

export interface MetricQuery {
  kind: ArtifactKind
  days: MetricWindow
  from?: string
  to?: string
  team?: string
  complexity?: PrSize[]
  itypes?: string[]
  by?: ShipGroupBy
}

/** Time to ship (docs/internal/metrics.md §5): a median in hours, null with nothing shipped. */
export interface ShipStat {
  hours: number | null
  count: number
}

export interface ShipKpi {
  current: ShipStat
  previous: ShipStat | null
}

export interface ShipPoint {
  bucket: string
  count: number
  hours: number | null
}

/** What time to ship's and cost's breakdown splits by: a PR's repo or size, a ticket's Jira type. */
export type ShipGroupBy = 'repo' | 'size' | 'type'

export interface TimeToShipMetric {
  kind: ArtifactKind
  days: MetricWindow
  bucket: 'day' | 'week' | 'month'
  complexity: PrSize[] | null
  itypes: string[] | null
  by: ShipGroupBy | null
  /** The Jira types of the tickets shipped in the window, for the Type filter. Tickets only. */
  itypeOptions: Array<{ key: string; label: string; count: number }>
  window: { from?: string; to?: string } | null
  kpi: ShipKpi
  /** The other kind's headline, unfiltered, for the tile. */
  other: ShipKpi & { kind: ArtifactKind }
  tile: { pr: ShipKpi; ticket: ShipKpi }
  points: ShipPoint[]
  buckets: string[]
  /** Fastest first. A size key is a `PrSize` or `none`. */
  breakdown: Array<{ key: string; label: string; hours: number | null; count: number }>
  series: Array<{ key: string; label: string; points: ShipPoint[] }>
  scope: MetricScope
}

export interface ShippedItem {
  id: string
  kind: ArtifactKind
  ident: string | null
  repo: string | null
  title: string | null
  externalId: string | null
  issueType: string | null
  complexity: number | null
  startedAt: string
  completedAt: string
  hours: number
}

function metricQuery(q: MetricQuery, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ kind: q.kind, days: q.days, ...extra })
  if (q.from) params.set('from', q.from)
  if (q.to) params.set('to', q.to)
  if (q.team) params.set('team', q.team)
  if (q.complexity?.length) params.set('complexity', q.complexity.join(','))
  if (q.itypes) params.set('itypes', q.itypes.join(','))
  if (q.by) params.set('by', q.by)
  return params.toString()
}

/** Defect rate (docs/internal/metrics.md §6): W, in days, or none. */
export type DefectLookback = '7' | '14' | '30' | '90' | 'none'
/** What defect rate's breakdown splits by: the agent, the PR's size, its repository. */
export type DefectGroupBy = 'harness' | 'complexity' | 'repo'

export interface DefectRatePoint {
  bucket: string
  num: number
  denom: number
  rate: number | null
  maturing: boolean
}

export interface DefectRateKpi {
  rate: number | null
  num: number
  denom: number
}

export interface DefectPrSide {
  repo: string
  number: number
  title: string | null
  url: string | null
  mergedAt: string | null
  author: string | null
  harness: string | null
}

export interface DefectSummary {
  ticketKey: string
  ticketTitle: string | null
  ticketUrl: string | null
  priority: string | null
  status: 'linked' | 'untraced' | 'unlinked'
  aiIntroduced: boolean
  originSource: string | null
  category: string | null
  ticketCreatedAt: string | null
  ticketClosedAt: string | null
  latentDays: number | null
  timeToFixDays: number | null
  origin: DefectPrSide | null
  originCommit: {
    repo: string
    sha: string
    message: string | null
    url: string | null
    committedAt: string | null
  } | null
  fix: DefectPrSide | null
}

export interface DefectArtifactBug {
  ticketKey: string
  ticketTitle: string | null
  ticketUrl: string | null
  daysToDefect: number | null
}

export interface DefectArtifactRow {
  repo: string
  number: number
  title: string | null
  url: string | null
  author: string | null
  complexity: number
  cxBand: PrSize
  harness: string
  mergedAt: string
  defectRef: string
  bugs: DefectArtifactBug[]
  category: string | null
  daysToDefect: number | null
}

export interface DefectRateMetric {
  days: MetricWindow
  bucket: 'day' | 'week' | 'month'
  by: DefectGroupBy | null
  lookback: number | null
  kpi: { current: DefectRateKpi; previous: DefectRateKpi }
  tileKpi: { current: DefectRateKpi; previous: DefectRateKpi }
  buckets: string[]
  points: DefectRatePoint[]
  series: Array<{ label: string; points: DefectRatePoint[] }>
  breakdown: Array<{ label: string; num: number; denom: number; rate: number | null }>
  counts: { linked: number; untraced: number; unlinked: number }
  medianLatentDays: number | null
  medianTimeToFixDays: number | null
  defects: DefectSummary[]
  artifacts: DefectArtifactRow[]
  scope: MetricScope
  githubConnected: boolean
  jiraConnected: boolean
  llmDefectsEnabled: boolean
}

/** One bug's whole chain, as the store keeps it. */
export interface DefectDetail {
  ticketKey: string
  status: 'linked' | 'untraced' | 'unlinked'
  originKind: 'pr' | 'commit' | null
  originSource: 'traced' | 'inferred' | null
  tracedLines: number
  aiIntroduced: boolean
  originHarness: string | null
  originSessionId: string | null
  fixSessionId: string | null
  originSessionOpenable: boolean
  fixSessionOpenable: boolean
  /** The model's answer, when defect origin tracking asked it: a veto's confirms / disputes, or the agent's pick. */
  llmVerdict: { verdict: 'confirms' | 'disputes' | 'picked' | 'none'; rationale?: string } | null
  /** The model's read of the bug itself. */
  llmInsight: { category: string; rootCause: string; preventability: string } | null
  originCandidates: Array<{
    number: number
    sha?: string | null
    lines: number
    title?: string | null
    introducedLines?: Array<{ path: string; text: string }>
    contextDiff?: string | null
    culpritBlocks?: Array<{
      path: string
      startLine: number
      endLine: number
      why: string
      lines: Array<{ no: number; text: string; traced?: boolean }>
    }>
  }>
}

export interface DefectQuery {
  days: MetricWindow
  from?: string
  to?: string
  lookback: DefectLookback
  team?: string
  by?: DefectGroupBy
}

function defectQuery(q: DefectQuery): string {
  const p = new URLSearchParams({ days: q.days, lookback: q.lookback })
  if (q.from) p.set('from', q.from)
  if (q.to) p.set('to', q.to)
  if (q.team) p.set('team', q.team)
  if (q.by) p.set('by', q.by)
  return p.toString()
}

export const metrics = {
  defectRate: (q: DefectQuery) => api.get<DefectRateMetric>(`/api/metrics/defect-rate?${defectQuery(q)}`),
  /** The headline alone, for the tile while another metric is open. */
  defectKpi: (q: DefectQuery) =>
    api.get<{ current: DefectRateKpi; previous: DefectRateKpi; lookback: number | null }>(
      `/api/metrics/defect-rate/kpi?${defectQuery(q)}`,
    ),
  defect: (key: string, team?: string) =>
    api.get<{ defect: DefectDetail }>(
      `/api/metrics/defects/${encodeURIComponent(key)}${team ? `?team=${encodeURIComponent(team)}` : ''}`,
    ),
  costArtifact: (q: MetricQuery) => api.get<CostArtifactMetric>(`/api/metrics/cost-artifact?${metricQuery(q)}`),
  /** Both kinds' headlines, unfiltered, for the tile while another metric is open. */
  costKpi: (q: { days: MetricWindow; from?: string; to?: string; team?: string }) => {
    const p = new URLSearchParams({ days: q.days })
    if (q.from) p.set('from', q.from)
    if (q.to) p.set('to', q.to)
    if (q.team) p.set('team', q.team)
    return api.get<{
      current: ArtifactSummary
      previous: ArtifactSummary | null
      pr: CostKpiPair
      ticket: CostKpiPair
      scope: MetricScope
    }>(`/api/metrics/cost-artifact/kpi?${p}`)
  },
  costItems: (q: MetricQuery, opts: { status?: 'shipped' | 'unmerged'; limit?: number } = {}) =>
    api.get<{ rows: CostArtifactItem[]; totalRows: number; totalSpend: number }>(
      `/api/metrics/cost-artifact/items?${metricQuery(q, {
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.limit ? { limit: String(opts.limit) } : {}),
      })}`,
    ),
  unconverted: (q: MetricQuery, limit?: number) =>
    api.get<{ rows: UnconvertedRow[]; totalRows: number; totalSpend: number }>(
      `/api/metrics/cost-artifact/unconverted?${metricQuery(q, limit ? { limit: String(limit) } : {})}`,
    ),
  timeToShip: (q: MetricQuery) => api.get<TimeToShipMetric>(`/api/metrics/time-to-ship?${metricQuery(q)}`),
  /** Both kinds' headlines, unfiltered, for the tile while another metric is open. */
  timeToShipKpi: (q: { days: MetricWindow; from?: string; to?: string; team?: string }) => {
    const p = new URLSearchParams({ days: q.days })
    if (q.from) p.set('from', q.from)
    if (q.to) p.set('to', q.to)
    if (q.team) p.set('team', q.team)
    return api.get<{ pr: ShipKpi; ticket: ShipKpi; scope: MetricScope }>(`/api/metrics/time-to-ship/kpi?${p}`)
  },
  shipped: (q: MetricQuery, opts: { sort?: 'shipped' | 'time'; limit?: number } = {}) =>
    api.get<{ rows: ShippedItem[]; totalRows: number }>(
      `/api/metrics/time-to-ship/shipped?${metricQuery(q, {
        ...(opts.sort ? { sort: opts.sort } : {}),
        ...(opts.limit ? { limit: String(opts.limit) } : {}),
      })}`,
    ),
}
