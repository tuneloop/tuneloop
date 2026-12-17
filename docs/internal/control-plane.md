# Control plane for tuneloop-router

Status (2026-12-11): built. C0–C5 and R0–R6 are done, and R5's key cutover has
happened. [Where it stands](#where-it-stands-2026-12-11) is the current state.
Everything after it is the design and build log, kept as history: where today
differs, a **Superseded** note says how and names the doc that records it.

## Where it stands (2026-12-11)

### Roles

Four, ranked owner > admin > team-lead > member
(`control-plane/packages/store/src/policy.ts`; team-lead from control-plane
migration 019, #259). Org isolation is absolute at every role.

- **Owner:** everything an admin can do, plus renaming the organization
  (`POST /api/org/name`) and granting the owner role or acting on an owner.
  `canManageOrg` also names billing, deleting the organization and
  transferring ownership; no route does those yet.
- **Admin:** edits and publishes the configuration (`canEditConfig`), and
  with the same gate the sandbox setup, GitHub and Jira, and analysis
  settings. Invites, changes and removes members other than owners; manages
  teams; revokes any key; opens every session; manages any study, and alone
  may turn off run reuse on one (`force`).
- **Team lead:** a member who also opens their current team's sessions and
  reads Artifacts and Metrics for that team (`resolveMetricScope`). A team
  lead on no team is a member.
- **Member:** reads the configuration, the sandbox setup, usage and the key
  list; opens their own sessions (those on their own keys); reads Artifacts
  and Metrics for themselves; reads every study, creates studies of the
  sessions they can open (#297), and cancels or adds to their own.

### Keys

- **Every key belongs to a user** (`api_keys.user_id`, gateway migration 026;
  [session-analytics.md](session-analytics.md) E0). Anyone mints keys, and
  only for themselves: the mint route takes no user id. A holder revokes
  their own; owners and admins revoke any. Removing a member revokes their
  keys.
- **Two kinds** (`api_keys.kind`, gateway migration 060): `gateway` keys,
  which the gateway loads, and `import` tokens for the transcript import
  ([local-session-import.md](local-session-import.md)), which it never loads.
- **No reconcile wait.** Publishing, minting or revoking a key, saving the
  sandbox setup and creating a study call `POST /internal/config/reconcile`
  (#273), so the gateway reloads at once. Its 30 s pass is the fallback.

### Tabs

| Tab | What it holds | Docs |
|---|---|---|
| Sessions | captured and imported sessions, and the Import transcripts dialog | [sessions-ux.md](sessions-ux.md), [local-session-import.md](local-session-import.md), [session-analytics.md](session-analytics.md) |
| Artifacts | the PRs and tickets sessions worked on, and what each cost | [artifacts.md](artifacts.md), [artifacts-ux.md](artifacts-ux.md) |
| Metrics | cost per shipped artifact, time to ship, defect rate | [metrics.md](metrics.md), [metrics-ux.md](metrics-ux.md) |
| Benchmarks | studies, and the replay sandbox setup | [studies.md](studies.md), [benchmarks-ux.md](benchmarks-ux.md) |
| Gateway | sub-tabs Providers, Signals, Routing, Versions, Keys and Usage, and the bar that publishes | [gateway-ux.md](gateway-ux.md), [signals.md](signals.md), [tierless-routing.md](tierless-routing.md), [provider-types-and-catalog.md](provider-types-and-catalog.md), [custom-providers.md](custom-providers.md) |
| Settings | sub-tabs Organization, Teams and Your account; Integrations and Analysis for owners and admins | [settings-ux.md](settings-ux.md) |

An owner or admin of a new organization gets first-run onboarding in place of
the tabs until it is finished or skipped ([onboarding.md](onboarding.md)).

## Context

The gateway today is a single-tenant appliance. Its entire configuration surface is one 533-line
`router.config.yaml` (three keys: `providers:`, `routing:`, `classifier:`) read once at boot with no
hot reload, plus `ROUTER_API_KEYS` as a comma-separated env var. Tenancy does not exist as data
anywhere — no column, no request-context field. It exists only as the string constant
`CacheScope::SELF_HOSTED` (`crates/core/src/cache.rs:319`), passed as the first argument to three key
constructors at ten call sites.

We want a TypeScript control plane (API + frontend) that makes the gateway multi-tenant, with all
configuration in Postgres and no `config.yaml` or `ROUTER_API_KEYS`. Onboarding an organization — its
providers, credentials, models, routing tiers and rules, gateway keys, and users — must be
self-service through a web UI, not a redeploy.

**Self-hosted is not a special case.** A self-hosted deployment creates an organization exactly like
a hosted one does. There is no single-tenant mode, no "am I hosted?" flag, no dual-path branching,
and no migration that seeds an org. `CacheScope::SELF_HOSTED` is deleted rather than kept as a
fallback.

Three properties of the existing code shape the work:

- **The tenancy seam is already built.** `PinKey::new(tenant, ..)`, `HealthKey::new(tenant, ..)` and
  `CacheScope` (over `(tenant, provider_id, upstream_model)`) all already take `tenant: &str` first.
  `cache.rs` documents the intent: *"A multi-tenant deployment must pass the account id instead;
  passing this there would merge every customer into one cache."* Health is already keyed
  per-credential, so one org's rate limit cannot blind another.
- **`Credential` does not change at all.** `config.rs:410-447` already holds plaintext material in
  four variants behind a redacting `Debug`; decryption produces the same `String`s. So `Registry`,
  `Resolved`, `credential_plan`, `outbound_for`, `relay` and `sign_bedrock` are untouched — the whole
  ~550-line outbound/relay half of `app.rs` needs no change. This is the best news in the assessment.
- **Config validation is non-trivial, lives in Rust, and is a pure function.** `Routing::check` /
  `check_servable` / `check_models` / `resolve_credential` enforce ~15 invariants (a model may appear
  in at most one tier; overlapping rules must be comparable; `effort:` on a tier option parses *only
  to be refused*) and depend on nothing but the config document. The gateway currently refuses to
  boot if any fail; multi-tenant, one org's bad config must not take the process down.

## Decisions taken

| Decision | Choice |
|---|---|
| How the gateway reads config | Versioned compiled snapshot in Postgres; gateway polls for version changes |
| Where validation lives | Rust authoritative, exposed as a stateless endpoint; zod in the API for field-level UX |
| Frontend | React + Vite + Tailwind + shadcn/ui, served as static assets by Fastify |
| Tenant provider credentials | AES-256-GCM in Postgres, master key from env, shared with the gateway |
| Bootstrap | First signup becomes owner of the first org; gateway boots with zero orgs and serves 401 |
| Routing config scope | Platform-managed default template; an org that edits anything forks its own copy |
| Request capture | Add `requests.org_id`, carried on `CaptureRecord` + spool frame; nothing pre-aggregated |
| Self-hosted | Not a special case. Same code path, same orgs, same signup flow. |
| Classify worker | One `Worker` per org, claims filtered by `org_id` |
| Upgrade path | No seeded org. Existing `api_keys` rows are deleted; keys are re-minted after signup. |

> **Superseded for the classify worker** (#72, 2026-10-19). Nothing classifies
> continuously: `router classify` is a one-off Job (`deploy/k8s/classify-job.yaml`)
> that reads the organizations once, labels the last day and exits. The per-org
> claim is unchanged (R6).

## Architecture

Three layers, each with exactly one job.

### 1. Normalized tables — the editing surface

Control plane only. **The gateway never reads these.** This is where foreign keys, uniqueness
constraints, and "rename this provider" belong.

```
organizations(id, name, slug, active_config_version, routing_source, created_at)
    routing_source: 'template' | 'forked'
users(id, org_id, email, password_hash, role, status, created_at, activated_at)
    role: 'owner' | 'admin' | 'member'   status: 'pending' | 'active'
    -- since control-plane 019: role also 'team-lead'
auth_sessions(id, user_id, created_at, expires_at, last_seen_at)
invites(id, org_id, email, token_hash, role, invited_by, created_at, expires_at, accepted_at)

api_keys(id, org_id, user_id, kind, name, prefix, hash, created_at, expires_at, revoked_at)
    -- the gateway's ledger (R2). user_id: gateway 026, the key's holder.
    -- kind: 'gateway' | 'import', gateway 060.

org_providers(id, org_id, provider_key, wire, transport, base_url, region,
              credential jsonb,            -- SealedCredential; see the crypto contract
              allow_client_credential, strip_path_prefix, optional, billing, price_list, position)
org_provider_models(id, provider_id, model_id, upstream_id, context_1m,
                    supports_effort, supports_adaptive_thinking,
                    supports_native_structured_output, supports_mid_conversation_system,
                    reasoning_effort_levels, max_input_tokens, position)

org_routing(org_id, model_id, default_tier, horizon_calls, output_tokens_per_call,
            switch_threshold_usd, health_cooldown_ms, classifier_model, classifier_timeout_ms,
            use_subscription_models_first)   -- null: the gateway's compiler decides
org_tiers(id, org_id, tier_id, position)
org_tier_options(id, tier_id, model, position)
org_routing_rules(id, org_id, tier_id, match_task_type[], match_harness_prompt[],
                  match_complexity[], position)

system_routing_template(...)   -- same shape as org_routing/tiers/rules, one platform-managed copy
```

> **Superseded for providers** by `docs/internal/provider-types-and-catalog.md`. Migration
> `007_typed_providers.sql` replaced the provider columns with `provider_type` and `region`, reduced
> `org_provider_models` to a catalog id and a position (capabilities are the catalog's, declared
> once per model), and added `org_aliases`, `org_alias_options` and `org_alias_settings`. The two
> choices below still describe why the original columns were typed.

> **Superseded for custom providers** by [custom-providers.md](custom-providers.md).
> Control-plane migration `017_custom_providers.sql` brought back `base_url`,
> `wires` and per-model rates on `org_providers` and `org_provider_models`,
> for the one provider type whose author writes them: a gateway of the
> customer's own, such as a LiteLLM proxy or an OpenRouter account.

> **Superseded for routing** by [tierless-routing.md](tierless-routing.md)
> (2026-11-09). Migration `014_tierless_routing.sql` replaced `org_tiers`,
> `org_tier_options`, `org_routing.default_tier` and `org_routing_rules.tier_id`
> with `org_rule_models (rule_id, model, position)` and
> `org_default_models (org_id, model, position)`, and rewrote the template in
> the new shape.

> **Superseded for rule matchers** by [signals.md](signals.md). Control-plane
> migration `008_signals.sql` made `task_type` and `complexity` the first two
> rows of an organization's own signals (`org_signals`, `org_signal_values`),
> and moved a rule's matches to `org_rule_matches`, keyed by signal name.
> `match_harness_prompt` stays a column over a closed Rust enum.

> **Superseded for the classifier** by control-plane migration
> `025_decouple_signals.sql` (#291). The `classifier_*` columns left
> `org_routing` for `org_classifier`, so an organization can publish signals
> and a classifier without turning on routing.

Two deliberate choices:

- **Capability columns are nullable booleans, not a JSONB blob.** This kills a real hazard:
  `ModelSpec` is `#[serde(untagged)]` with `#[serde(flatten)] capabilities`, so a typo'd capability
  field silently degrades the whole entry to a bare model name. There is a dedicated regression test
  (`capability_flags_survive_the_untagged_flatten`, `crates/core/src/config.rs`). Typed columns
  cannot express that bug.
- **Absent means permissive**, matching the Rust polarity: `NULL` capability means "no known
  restriction", `NULL max_input_tokens` means unbounded. The UI must make that explicit, because the
  recorded failure mode is an *omitted* capability attracting traffic a model cannot serve.

### 2. `org_config_versions` — published, immutable, validated

```
org_config_versions(org_id, version, compiled jsonb, published_by, published_at, label,
                    PRIMARY KEY (org_id, version))
```

`organizations.active_config_version` is the pointer; **rollback is one UPDATE.** A composite FK
`(id, active_config_version) -> org_config_versions(org_id, version)` prevents the pointer naming a
version that was never published.

> **AL-255:** the control plane also keeps the rows each version was published from, in its own
> `config_version_sources`. Rolling back from the UI restores them along with the pointer, so the
> draft is the running configuration again rather than one Publish from undoing the rollback; and
> the draft endpoint compares the rows with the running version's to say which sections are
> unpublished. A version published without them (before AL-255, or by `router publish`) can't be
> restored from the UI.

The load-bearing property: `compiled` is the **existing `Config` struct as JSON** — same field names,
same `Provider` / `ModelSpec` / `Routing` / `Classifier` shapes — with the five `*_env` fields
replaced by one sealed credential. So on the Rust side this is a sibling of the existing loader, and
`resolve`, `Registry::build`, `check_models`, `routing.check` and `check_servable` are untouched:

```rust
impl Config {
    pub fn load(path: &Path) -> Result<Self, ConfigError>                 // exists
    pub fn from_json(v: &serde_json::Value) -> Result<Self, ConfigError>  // new
}
```

That reuse is the entire reason to prefer a snapshot over having the gateway read normalized rows.

### 3. The gateway holds compiled config in memory, per org

```rust
pub struct OrgRuntime { version: i64, registry: Registry, routing: Option<Routing>, classifier: Option<Classifier> }

pub enum OrgState {
    Live(Arc<OrgRuntime>),
    Stale  { runtime: Arc<OrgRuntime>, wanted: i64, error: String, since_ms: u64 },
    Broken { wanted: i64, error: String, since_ms: u64 },
}

pub struct Orgs(Arc<RwLock<HashMap<OrgId, OrgState>>>);   // new crates/gateway/src/orgs.rs
```

`Live` and `Stale` both serve traffic from the same `Arc`; only `Broken` refuses. Three states rather
than "absent means degraded" because the never-loaded case — a brand-new org, or one whose first
publish was malformed — must be explicitly refusable rather than an accidental map miss, and because
`healthz` and the log need a reason string.

### Why not read Postgres on the request path

Staleness and dual representation genuinely go away. Rollback and replay do not (both need version
history regardless). Three things get worse: Postgres becomes a hard dependency of the data plane;
validation moves from publish-time to request-time, so a bad config surfaces deep inside `route_to`
instead of as a red field in the UI; and document-level invariants like "a model appears in at most
one tier" become violable by interleaved reads even when every row is individually valid.

And in practice you would cache — nothing ships five joins before every forward, especially in a
gateway that measures `dispatch_ms` as a headline metric and compiles globs to ranked regexes in
`Registry::build`. Once you cache, staleness is back with no invalidation story. **The snapshot
version is that invalidation token, made explicit.** In steady state the reconcile query fetches zero
snapshots.

## Validation

The authority is a stateless endpoint on the gateway, because the checks depend on nothing but the
document:

Shipped in C1 as `crates/core/src/validate.rs` behind two gateway routes, with a bearer derived
from `TUNELOOP_CONFIG_KEY`. The sketch below wrote `tiers: ["t2","t3"]`; what shipped follows
`RoutingError`'s own field names (`first` / `second`), because an endpoint with its own vocabulary
is a second vocabulary to maintain.

```
POST /internal/config/validate   { compiled: <candidate> }     Bearer <derived>
GET  /internal/config/vocabulary                               Bearer <derived>
  -> { ok: true }
  -> { ok: false, errors: [
       { kind: "ModelInTwoTiers",     model: "claude-sonnet-5", tiers: ["t2","t3"] },
       { kind: "AmbiguousRules",      first: 2, second: 4, overlap: "coding:plan/routine" },
       { kind: "UnservableTierModel", model: "glm-5.3" },
       { kind: "WrongCredentialKind", provider: "bedrock", found: "api_key", expected: "bedrock_bearer | aws" }
     ]}
```

> **Superseded for routing** by [tierless-routing.md](tierless-routing.md)
> (2026-11-09). `ModelInTwoTiers` is gone, `UnservableTierModel` is now
> `UnservableListModel`, and an error that names a list gives it as
> `rule: <index>`, or `null` for the default.

Publish flow:

```
POST /api/config/publish
  1. zod parse the edit                     -> 400 with field paths
  2. compile normalized rows -> Config JSON
  3. POST to the Rust validator             -> 422 with structured errors
  4. INSERT org_config_versions             (immutable)
  5. UPDATE organizations.active_config_version
  6. gateway picks it up within 30s
```

> **Superseded for the 30 s lag** (#273). After step 5, publish calls the
> gateway's `POST /internal/config/reconcile`, which runs a reconcile pass at
> once; the 30 s pass is the fallback. The internal routes are no longer two:
> `/internal/config/parse` (C5) and `/internal/config/reconcile` joined them,
> among others (`crates/gateway/src/app.rs`).

Because it is pure it can later be compiled to WASM and called in-process, removing the network hop
without changing the contract. And it is the *same function* the gateway runs, so drift is
structurally impossible rather than merely discouraged.

`RoutingError` and `ConfigError` are currently `thiserror` enums formatted for a terminal; each
variant needs a tagged JSON representation so the UI can attach an error to the right field. Also
**serve `TaskType::ALL`, `Complexity::ALL` and `HarnessPrompt::ALL` from this endpoint** — they are
closed Rust enums that rule validation is written against, so the UI must offer exactly what the
validator accepts.

> **Superseded for `TaskType` and `Complexity`** by [signals.md](signals.md). They became rows an
> organization edits, so the vocabulary no longer serves them and a rule is checked against the
> document's own `signals:` at publish (`crates/core/src/validate.rs`). `HarnessPrompt::ALL` is
> still served.

## Crypto contract

**This is the highest-risk detail in the project.** Node's `crypto` returns the GCM auth tag
*separately*; RustCrypto's `aes-gcm` expects it *appended* to the ciphertext. A mismatch is a silent,
total failure to decrypt every credential in every org. Pin it with a test vector produced by the
TypeScript side and checked into the Rust tree (with a throwaway key committed beside it) **before
the gateway reads its first snapshot.**

```
TUNELOOP_CONFIG_KEY : 64 hex chars (32 bytes, AES-256)
nonce               : 24 hex chars (12 bytes), fresh per seal
ciphertext          : hex of (ciphertext || 16-byte GCM tag)   -- Node must Buffer.concat explicitly
aad                 : the org_id, so a snapshot cannot be replayed under another org
key_version         : int, for rotation
```

AAD is the `org_id` alone and not `org_id || version`, because a credential is sealed when the
provider is saved — before any version exists.

The sealed credential is a **payload-carrying enum, not a flat `{kind, ciphertext}`**:

```rust
enum SealedCredential {
    ApiKey(Sealed),
    BedrockBearer(Sealed),
    Aws { access_key: Sealed, secret_key: Sealed, session_token: Option<Sealed> },
}
```

Three reasons: the two `WrongCredentialKind` guards (`config.rs:605-612`, `:641-661`) become `match`
arms on `(transport, credential)` with compiler-enforced exhaustiveness rather than runtime `if`s;
the AWS triple is structurally complete or absent, which deletes the `has_aws` half-set check at
`config.rs:600`; and `found`/`expected` stay `&'static str`, so only the strings change — from
env-var names to kind names. **The invariant survives with no loss of precision.**

One behavioural change to state plainly: these guards used to be a boot-time `bail!` because an
operator wrote the file. Now the control plane writes it, so a violated guard marks that one org
`Broken` and keeps its previous snapshot. The control plane rejects it at publish; the gateway's
check becomes a snapshot rejection.

`aes-gcm` is a **new direct dependency of `crates/core`** — no AEAD exists there today (`sha2`,
`hmac`, `base64`, `getrandom` only; `ring` is transitive via rustls and not a core dep).

## Repository and stack

New app inside this repo, single deployable, mirroring the sister project's shape:

```
control-plane/
  apps/server/            Fastify 5 API + serves the built SPA from /client/   (C0)
  apps/server/src/web/    React + Vite + Tailwind + shadcn/ui                  (C0)
  packages/store/         pg, migrations, policy                               (C0)
  packages/config/        zod schemas + the normalized-rows -> Config JSON compiler   (C1)
  packages/import/        transcripts -> session documents      (local-session-import.md)
  packages/import-client/ the `tuneloop-import` CLI it serves   (local-session-import.md)
  packages/analysis/      a session's blocks, PRs and tickets   (artifacts.md)
```

Borrowed from `~/projects/tuneloop-enterprise` nearly verbatim:

| What | From |
|---|---|
| `AppDeps` + `buildApp(deps)` + `register*Routes(app, deps)`, global `setErrorHandler` masking 5xx | `apps/server/src/app.ts` |
| `onRequest` guard keyed on `request.routeOptions.url` (matched pattern, not `request.url` — closes percent-encoding bypasses) | `apps/server/src/auth-hook.ts` |
| One module owning cookie name + flags | `apps/server/src/routes/session-cookie.ts` |
| argon2id `OPTS`, cached dummy-hash timing equalizer, one generic 401 for all login failures | `packages/store/src/auth.ts`, `routes/auth.ts` |
| Session rows, throttled `last_seen_at`, `u.status = 'active'` join (suspension is instant) | `packages/store/src/auth-sessions.ts` |
| Pure policy module + SQL mirrors; silent clamping instead of 403 | `packages/store/src/policy.ts`, `session-access-sql.ts` |
| `requireX(..) -> boolean` gates, 403-before-404 ordering (anti-enumeration) | `apps/server/src/routes/team.ts` |
| `claimPendingUser` under an advisory lock, first-user-becomes-admin | `packages/store/src/users.ts` |
| Numbered `.sql` + `schema_migrations`, each file in its own transaction | `packages/store/src/migrate.ts` |
| Per-test-file schema isolation against real Postgres; `app.inject()` route tests | `packages/store/src/test-db.ts`, `routes/auth.test.ts` |
| `secretMatches` (hash both sides, then `timingSafeEqual`) and `bearer()` | `apps/server/src/routes/ingest.ts` |
| Env-for-boot / DB-for-runtime config split | `apps/server/src/config.ts` |
| One image, multiple entrypoints, one-shot `migrate` gating the rest | `deploy/` |
| The `TBD.md` gap-ledger practice | `TBD.md` |

Deliberately **not** borrowed:

- **The vanilla TS SPA.** That repo's `PLAN.md` §10 records it as a V0 punt and its `TBD.md` flags
  `state.me` captured once at boot as a bug class. A control plane is form-heavy — per-model
  capability booleans, tier ordering, rule matchers — which is where a component library and
  react-hook-form pay for themselves.
- **`toPg(sql)`**, the `?` → `$1` rewriter. A SQLite carry-over; write `$1` directly.
- **`TEXT` timestamps, `TEXT` JSON, `INTEGER` booleans** — also SQLite carry-overs, called out in
  that repo's own `001_init.sql`. Use `TIMESTAMPTZ`, `JSONB`, `BOOLEAN`.
- **`describe.skipIf(!hasTestDb)` with no CI.** That combination reports green while verifying none
  of the authz surface. Provision Postgres in CI; make a missing test DB a hard failure.
- **Duplicate migration numbers** (that repo has 013, 017, 018×3, 019, 022, 023 from parallel
  branches). Enforce unique numbering.

Built fresh: zod validation, a typed client generated from the zod schemas, invite tokens with an
accept URL, per-org API keys, CSRF defence beyond `SameSite=Lax`, and the config compiler.

## Policy model

Simpler than the sister project's, because **org isolation is absolute** — no cross-org visibility at
any role, no sharing, no access requests. Every scoped query carries `where org_id = $1`; the pure
policy module only decides *within* an org.

```ts
export interface Viewer { userId: string; orgId: string; role: OrgRole }
// 'owner'  — billing, delete org, transfer ownership
// 'admin'  — providers, routing, keys, invites, members
// 'member' — read config, read own usage; no secrets, no key minting
```

> **Superseded** by [Roles](#roles) and [Keys](#keys) above. There are four roles (team-lead joined
> in control-plane migration 019), every role reads the organization's usage, and every role mints
> keys for itself.

The `publicSettings()` habit from `admin.ts` is mandatory: a provider serializes as
`{ credentialSet: true }`, never ciphertext and never plaintext. **No API path returns a credential.**

---

# Work

Two tracks. The control plane can be built before the gateway changes; the join point is R4, which
needs the control plane able to publish a snapshot the gateway accepts.

## Control-plane track

### C0 — Skeleton — **done**

Nine things landed differently from the sketch below.

- **"First signup becomes owner of the first org" became "every signup creates an organization."**
  The sketch's phrasing describes a bootstrap *mode*, and this document's own decision — *self-hosted
  is not a special case* — forbids one. So signup takes an organization name, creates the org and its
  owner in one transaction, and the first signup is notable only for being first.
  `/api/auth/bootstrap` exists and answers a count, which the sign-in page reads to lead with "create
  your organization" instead of "sign in"; it changes wording and nothing a route does.

  > **Superseded** (#274, #275): the organization name is optional and defaults to `Personal`. On a
  > deployment with no organization yet, signup asks for an email and a password alone and leads
  > into first-run onboarding ([onboarding.md](onboarding.md)); an owner renames it under Settings.
- **`organizations` is not in this migration set**, which R2 had already settled and `TBD.md` had
  already recorded. C0 *depends on* it: `users.org_id` references it, `migrate-cli` refuses a database
  where it is missing with that sentence rather than letting a foreign key fail three files later, and
  the test harness applies the gateway's own `migrations/*.sql` first — from the repository root,
  under the gateway's ledger name and the gateway's keys. A test database is therefore the real
  two-ledger arrangement rather than a simplified one.
- **`TBD.md` had the ledger-collision mechanism wrong, and the test now says why.** The two runners
  would *not* collide on a key: the gateway records a bare stem (`001_init`) and this one records a
  filename (`001_users.sql`), so they would coexist in one table by accident. What actually breaks
  under a shared name is the *shape* — `schema_migrations(version …)` against `(name …)`. A
  `CREATE TABLE IF NOT EXISTS` keeps whichever ran first, and the other runner's insert then fails on
  a column that does not exist, with half a migration set applied.
  `shows what sharing the gateway ledger name would do` demonstrates it, so the reason the names
  differ is an executable fact rather than a belief about primary keys.
- **An invitation mints a `pending` row in `users`, not only a token row.** This is what makes
  `users.status` load-bearing rather than decorative: the member list is one query instead of a union,
  the role an admin chose is decided once and stored where it will be read, and accepting is
  `update … where status = 'pending'`, which two concurrent accepts cannot both win. Withdrawing an
  invitation deletes that pending row and the token cascades with it.
- **CSRF defence shipped here rather than being carried.** The borrowed pattern rests entirely on
  `SameSite=Lax` and its own ledger records that as accepted risk; a control plane that mints gateway
  keys is the wrong place to accept it, because any host under the same registrable domain counts as
  same-site. `csrf.ts` refuses a mutating request whose `Origin` names somewhere else, and refuses
  `Sec-Fetch-Site: cross-site` outright. **The absent-`Origin` case is allowed on purpose** — every
  browser has sent `Origin` on cross-origin form posts for years, so a request without one is not a
  browser with an ambient cookie, and refusing it would break every non-browser caller for nothing.
- **The public API surface is an explicit list of paths, not a set of prefixes.** The hook this is
  borrowed from exempts `/api/auth/` and `/api/ingest/` wholesale, and its own comment flags the
  consequence: any future route under one of those prefixes is public from the moment it is
  registered. A list makes going public a line in a diff.
- **Addresses are unique deployment-wide, not per organization.** Login presents an email and a
  password and nothing else, so two rows sharing an address make "which account is this"
  unanswerable without also asking for an organization at the sign-in form. The cost is real: one
  person cannot hold accounts in two organizations on one address, and inviting an address that
  belongs elsewhere is refused with a sentence that deliberately does not name the other
  organization. `TBD.md` carries it.
- **Signup is open**, which on a self-hosted deployment means a stranger who can reach the port can
  create an organization of their own. What they get is an empty one — no providers, no credentials,
  no keys, and no query in this codebase that reaches across `org_id`. That is an argument, not a
  control, so `TBD.md` carries it too.
- **The end-to-end run found a packaging bug the test suite structurally could not.** `argon2` is
  external to the server bundle (a native addon cannot be bundled) but was a dependency of
  `packages/store` only, so `node dist/main.js` could not resolve it under pnpm's strict linking. The
  tests run from source through vitest's aliases and never touch `dist/`; only starting the built
  server finds this.

The organization id is minted here and is not an internal detail — it reaches `requests.org_id`, every
pin, cache and health key, and the AAD of every sealed credential. The key constructors length-prefix
their parts, so no character is unsafe there; what decides the shape is everywhere *else* it is read.
Hence `org_` plus sixteen Crockford symbols, lower-case, with no character that misreads aloud.

*Coverage:* 70 tests across six files — the routes through `app.inject()` against a real Postgres
schema per file, plus pure suites for the policy module and the CSRF decision. `createTestDb`
**throws** when no database is configured rather than skipping, which is the one thing this document
asks for by name: the sister project's `describe.skipIf` with no CI reports green while verifying none
of the authorization surface. The isolation suite was confirmed red against two sabotages — the org
filter removed from `findOrgUser` (beta's owner promotes and removes alpha's member, 200 where 404 is
required) and from `listMembers` (beta's member list shows alpha's people).

---

*The sketch this milestone was taken from:*

Scaffold `control-plane/`. Migrations for `organizations`, `users`, `auth_sessions`, `invites`.
Signup (first-user-becomes-owner), login, logout, `/api/auth/me`, invite create + accept. React shell
with auth gate, org settings, member list. Route tests via `app.inject()` against a real Postgres
schema per test file.
**Verify:** sign up, invite a second user, accept via the invite URL, log in as them, confirm they
cannot reach another org's rows at any role.

### C1 — Config editing surface + compiler — **done**

Ten things landed differently from the sketch below.

- **The verdict alone was not enough, and that was established by breaking it.** The fixture below
  started out asserting only what the validator *said* about each compiled document. Renaming
  `upstream_id` to `upstreamId` in the TypeScript compiler left all 24 cases passing, with every
  Bedrock model silently losing its inference-profile id — which the upstream answers with a 404 on
  the first request. `ModelSpec`'s mapped arm carries a `#[serde(flatten)]` capability map, and
  **serde cannot combine `flatten` with `deny_unknown_fields`**, so an unrecognised key is absorbed
  rather than refused and the entry stays valid while meaning something else. This is the hazard the
  typed capability columns were chosen for, reappearing one layer up. Each case now carries `facts`
  derived by the TypeScript side from the **rows**, and the Rust test asserts the parsed document
  still says them. Confirmed red against the same rename.
- **The validator opens nothing.** `config::structural_opener` substitutes a placeholder for every
  sealed blob, so `/internal/config/validate` needs neither a master key nor an organization id and
  is stateless in the way this document claims. That is not a skipped check: whether a blob decrypts
  is a property of a *key*, not of a document, and the only party that can answer holds it. Every
  structural guard stays live — `WrongCredentialKind` reads the credential's variant, never its
  material. The gap it leaves is real and in `TBD.md`: sealing under the wrong key produces a
  snapshot this accepts and the gateway then refuses.
- **The validator's bearer is derived from `TUNELOOP_CONFIG_KEY`, not a second secret.**
  `ConfigKey::derive_token` is HMAC-SHA256 with a domain-separating label; a second shared secret
  would be one more thing to generate, distribute and rotate in step, and one more thing a
  deployment ends up running without. The endpoint is authenticated at all because compiling globs
  to ranked regexes is real work, and an unauthenticated endpoint on the data plane that does it on
  request is a lever anyone who can reach the port may pull. Pinned across both languages in
  `sealed-vectors.json`, beside the AEAD vectors — the risk is far lower than the GCM tag's, and
  "it is obviously the same on both sides" is what would have been said about that too.
- **`system_routing_template` is one JSONB row, not a mirror of the four routing tables.** It is
  never edited through the UI and *cannot be validated on its own* — it names models only an
  organization's own providers can serve — so the only operation is forking it. Mirroring four
  tables would double every future column change for a table nobody edits, to turn one parse into
  one `INSERT ... SELECT`.
- **"An org that edits anything forks its own copy" became an eager copy.** Enabling routing writes
  the template's tiers and rules into the organization's rows straight away, and `routing_source`
  records where they came from rather than where to read them from. The lazy reading would put a
  second data path inside `compile`, the one function in this system that must have exactly one job,
  and the routing screen would show a ladder that exists nowhere with a "fork to edit" button in
  front of every control. What `routing_source` still buys is the thing the sketch asked for: an
  organization still marked `'template'` can be offered a newer one, and a `'forked'` one is not.
- **The seeded template drops the Bedrock fallback options.** The shipped `router.config.yaml`
  listed each tier as the Anthropic id followed by the Bedrock alias for the same model, which is
  the right ladder for a deployment holding both providers and an immediate `UnservableTierModel`
  for a new organization holding neither. A template every new org fails to publish is not a
  default.
- **`serde_path_to_error` is a new dependency of `crates/core`**, so a parse failure says
  `providers[0].api_key_env` rather than `unknown field api_key_env` with nothing to say which of
  eight providers carries it. That field in particular is the one R5 turned from a silent drop into
  a refusal, so its error is the one most likely to be read by somebody confused.
- **Reads degrade, writes do not.** The vocabulary — the closed label sets the zod schemas are built
  from — comes from the gateway too, so with the gateway unreachable the surface still *shows* a
  configuration and refuses to change or publish one, with a 503 naming the two variables. A
  built-in fallback copy would mean editing against a list that may no longer match the validator's,
  which is the drift the endpoint exists to close. The 422/503 split is load-bearing throughout:
  "the validator said no" is fixed by editing and "the validator is unreachable" is not, and
  collapsing them would have somebody edit a configuration that was never wrong.
- **Two bugs the route tests found, both worth naming.** The rules' composite foreign key needed
  `on update cascade`: a tier rename was refused outright by the constraint, and the comment above
  the code had predicted exactly that and then written the broken version anyway. And
  `deps.validator!` on a control plane with no gateway configured threw a `TypeError` the error
  handler masked as a 500 — turning "nobody set `TUNELOOP_GATEWAY_URL`" into "something broke here".
- **One invariant the fixture structurally cannot cover.** `EffortUnsupported` fires on `effort:` on
  a tier option, and there is no column for it — the control plane *cannot publish that field*. It
  is covered by the validator's own tests against a hand-written document, which is the honest place
  for a case this compiler cannot produce.

The compiler is a **pure function of rows**, taking no database handle: the store reads the shapes
and this turns them into a document. That seam is what lets its tests — where the hazards live —
run without a Postgres, and it is why `compile.ts` has one job and must not grow a second. Every
invariant is the validator's.

*Coverage:* 105 TypeScript tests across nine files and 843 Rust tests. The load-bearing one is
`crates/core/data/compiled-snapshots.json`: 24 documents this compiler produced, with the verdict
the Rust validator must return and the facts the parsed document must still say — 19 distinct
refusals among them, against the "~15" asked for below. A test on each side fails if the checked-in
copy drifts from what the compiler would write today, so neither language can move alone. All nine
`scripts/*-check.py` pass against release binaries. And the whole flow was driven through a **real
gateway and a real control plane** in two processes: signup, a provider with three models, routing
seeded from the template, publish, the gateway reconciling it, and a minted key reaching that
organization's `/v1/models` — plus a deliberately bad ladder refused with `ModelInTwoTiers` and its
full prose.

---

*The sketch this milestone was taken from:*

Normalized provider/model/routing tables. zod schemas and `compile(orgId) -> Config JSON` in
`packages/config`. Publish flow writing `org_config_versions` and moving the pointer. Seed
`system_routing_template` from today's `router.config.yaml` routing block; `routing_source` flips to
`'forked'` on first edit, with the UI stating that the org stops tracking platform updates. UI for
providers, models (capability polarity made explicit), tiers, rules.
**Verify:** compile the shipped `router.config.yaml` through the new pipeline and assert the snapshot
matches what the Rust validator accepts; then assert each of the ~15 invariants is rejected with the
right structured error.

### C2 — Credential sealing — **done**

Nine things landed differently from the sketch below.

- **The vector moved into the control plane, and `sealed-vectors.mjs` is deleted.** R1 pulled the
  test vector forward and shipped it as a standalone Node script beside the checked-in JSON, which
  was right when there was no TypeScript sealer to generate it from. Once there is one, that script
  pins a spelling nothing in production uses -- the same hazard as `snapshot_opener`'s three copies
  before R6. `pnpm emit-vectors` now writes the file from `packages/config/src/sealed.ts`, the
  module a provider form reaches, and `sealed.test.ts` fails when the checked-in copy drifts, on
  `compiled-snapshots.json`'s precedent. The move was made safe by checking it: regenerating
  reproduced **every existing blob and token byte for byte**, so the deletion lost nothing.
- **The vector gained whole credential envelopes, and that is the half that was missing.** The blob
  cases hand `nonce`, `ciphertext` and `key_version` to a `Sealed` the Rust test constructs, so they
  pin three field names and say nothing about the envelope around them -- the `kind` tag,
  `access_key`, `session_token`. A sealer emitting `accessKey` would have passed every case in the
  file and produced a snapshot the gateway refuses on the first request. That is the C1 rename, one
  layer down. `the_typescript_credentials_deserialize_and_open` parses each envelope as
  `SealedCredential` -- which denies unknown fields -- and opens every leg; confirmed red against
  exactly that rename.
- **The round-trip check is real and does not do what `TBD.md` hoped, so the gap closed a different
  way.** The ledger asked C2 to seal, immediately open, and refuse a credential that does not come
  back, to close *the validator cannot tell whether a credential will open*. It cannot close it:
  both deployments round-trip under their own key. What the check does catch is this module
  disagreeing with itself, which is worth the four lines and is not the stated gap. The gap is
  closed by a **pre-publish sweep** -- the control plane holds both the master key and the
  organization id, so `publish` opens every sealed leg before it writes a version, and refuses with
  `CredentialWillNotOpen` naming the provider. That is the check the validator is *structurally*
  unable to do, because whether a blob decrypts is a property of a key and `structural_opener`
  substitutes a placeholder by design.
- **And a third of that gap turned out to be closed already, by C1, unnoticed.** The validator's
  bearer is derived from `TUNELOOP_CONFIG_KEY`, so two processes holding *different* keys fail at
  the vocabulary call with a sentence saying exactly that -- before anything is sealed against the
  wrong one. Confirmed against a running gateway: a token derived from another key is a 401 from
  `/internal/config/vocabulary`, which the control plane already renders as a 503 naming the
  variable. So the sweep covers only the residual case, which is the one that actually happens: a
  key replaced in both processes while the rows still hold material sealed under the old one.
- **Redaction is two functions and not one recursive scrub.** The rows and the compiled preview are
  redacted separately, and the preview keeps its shape -- `{kind: "aws", access_key: "<sealed>", …}`
  -- because dropping the whole `credential` key would make the preview disagree with the snapshot
  about how many legs a provider has. A scrubber that walked the document for anything hex-shaped
  would eat a model id eventually. `publicProvider` is the rows' half: `credentialSet`,
  `credentialKind` and `credentialKeyVersion`, and no `credential` field at any depth.
- **The document the validator judges is the real one, never the preview.** The dry run answers with
  a redacted `compiled` and sends the unredacted one. Collapsing those would make "what was
  validated" and "what gets published" two documents, which is the failure this whole design is
  arranged around -- and it would be invisible, because both would be accepted.
- **`credential_key_version` is a column because of the query a rotation needs.** Reading it out of
  the blob is `credential->'key'->>'key_version'` for an API key and
  `credential->'access_key'->>'key_version'` for an AWS triple -- a query that has to know the union,
  and from which a new kind silently drops out. A check constraint keeps the column and the blob
  paired, so a half-cleared row cannot read as sealed to a sweep and unset to everything else.
- **A transport change is refused while the wrong kind is held.** Turning an HTTP provider into a
  Bedrock one makes its stored `api_key` a `WrongCredentialKind` at publish, a week later, in
  somebody else's session. Refused with a 409 carrying the phrase `resolve_credential` itself uses,
  on the precedent of the tier-delete refusal. **The credential is never cleared automatically** --
  discarding material somebody pasted is not a repair, and there is a button for it.
- **Material is trimmed, and clearing warns.** A key arrives by paste, and a newline inside an
  `Authorization` header is either refused by the HTTP client as an invalid header value or sent and
  rejected upstream; neither failure names whitespace. And clearing a credential on a provider *not*
  marked `optional` warns, because since R5 that is the standing hazard `TBD.md` carries: an absent
  credential means "this upstream needs none" or "this account is switched off", `optional:` is the
  only tell, and the first is served unauthenticated. The validator cannot catch it -- both
  documents are valid -- so the moment somebody creates it is the only place to say so.

`deriveValidatorToken` now runs through `MasterKey` rather than its own `createHmac`, which is one
spelling of the key rather than two and makes a malformed `TUNELOOP_CONFIG_KEY` fail at boot instead
of deriving a token from whatever `Buffer.from(.., 'hex')` made of it.

*Coverage:* 145 TypeScript tests across eleven files and 845 Rust tests, plus all nine
`scripts/*-check.py` against release binaries and a real Postgres. Four sabotages were confirmed red
before being relied on: the draft serving raw rows, the preview left unredacted, the publish sweep
removed, and `sealCredential` sealing under a constant instead of the organization id — the last
failing thirteen tests across both suites, which is what a tenancy boundary should do when it moves.
The three properties this milestone was asked to verify each have a test named for them.

And the whole chain was driven through **two real processes** against one Postgres, which neither
suite can reach: a credential typed into the HTTP API, sealed under the organization id, published
as a snapshot the real gateway validated, reconciled, opened by the Rust opener, and arriving at a
mock upstream as the exact `x-api-key` string that was typed. The TypeScript tests prove the sealer
round-trips and the Rust tests prove the opener reads a checked-in vector; only running both says
the two meet.

The provider screen was driven in a browser against the built bundle for the same reason C0 found
its packaging bug that way: an API key and an AWS triple sealed through the form, the badge and the
panel reading back `credential set · aws` and `sealed under key v1`, the clear warning rendering on
an unmarked provider, and the stored row carrying three keys rather than four — the session token
*absent* rather than sealed empty, which is the shape `skip_serializing_if` requires on the other
side.

---

*The sketch this milestone was taken from:*

AES-256-GCM per the crypto contract. **Emit the test vector the Rust tree will check in.**
`credential_key_version` for rotation.
**Verify:** assert no API response contains plaintext or ciphertext; assert a wrong-kind credential
is refused at publish; assert a credential sealed for org A fails to open under org B's AAD.

### C3 — Usage views — **done**

Eight things landed differently from the sketch below, or were decided by it and are worth keeping.

- **The screen refuses to show a total spend, and that is its organising idea.** `cost_basis` says
  whether a figure is metered credit or a subscription turn, and `005_cost_basis.sql` says plainly
  that a number adding them "is neither spend nor usage". So `billedUsd` and `notionalUsd` are
  separate in every cut, there is deliberately no `totalUsd` field for anybody to reach for, and a
  test asserts its absence. A single big number would have been the most useful-looking thing on the
  page and the only one that was wrong.
- **An unpriced row is counted, not summed as zero.** `sum()` skips nulls, so a bare sum of
  `cost_usd` *is* the trap `003_cost.sql` quotes LiteLLM's own table comment about: a missing price
  entry makes spend "silently read as free". Every aggregate therefore carries the count of rows it
  could not price, and `unpricedReasons` names the reason and up to twenty models — which turns "23
  requests could not be priced" into a change somebody can make to `models.json`.
- **The classifier's spend is reported and folded into neither figure.** `007_classifier.sql` notes
  that a routing decision's model call "does not appear as a request row anywhere", so
  `classifier_cost_usd` is the only record of it and a usage view without it under-reports. It gets
  its own tile rather than joining a total, because there is no `classifier_cost_basis` column and
  so nothing says which kind of money it is.
- **`022_requests_org_usage.sql` is a gateway migration, not a control-plane one.** 020 added
  `requests.org_id` and stopped, correctly — an index on a column nobody queries is write cost for
  no read. C3 is the reader, so the index lands now, under the ownership-by-reader rule R2 settled:
  `requests` is the gateway's table and the gateway's ledger migrates it. Partial on
  `org_id is not null`, which makes 020's "null is not a tenant" structural rather than something
  every query has to remember.
- **"A member reads own usage" could not be implemented as written, and the reason is in the data.**
  A captured request carries no person — it carries a `key_prefix`, and a gateway key belongs to the
  organization rather than to whoever minted it: it is pasted into a shared config, used by CI, and
  rotated by whoever is on call. Scoping a member to keys they created would show an empty screen in
  the ordinary case where an admin minted every key, which reads as broken rather than as
  restricted. Every role reads the organization's usage; a member still cannot see a credential,
  mint a key or change a configuration.

  > **Superseded for keys** (E0, caf842d): every key now belongs to a user (`api_keys.user_id`,
  > gateway migration 026), and every role mints its own ([Keys](#keys)). Every role still reads
  > the organization's usage.
- **The rows are on the same screen as the figures, and that is the argument for having no rollup.**
  "Fact tables only" buys exactly one thing over a pre-aggregate — that a figure which looks wrong
  can be checked against what it was computed from — and that only holds if the facts are reachable.
  Keyset paginated on `(received_at, id)` rather than `OFFSET`, because an append-only table is
  being appended to while somebody reads page four.

  > **Superseded** (#256, 2026-12-01): Usage, now a Gateway sub-tab, shows no request list.
  > `GET /api/usage/requests` and its store query went with it.
- **A weak test passed its own sabotage, which is the finding worth keeping.** `usageByKey` joins
  `api_keys` on the prefix, and a prefix is not unique across organizations. The first version of
  the test asserted `byKey.find(prefix).name` — and removing `org_id` from the join left it green,
  because the `where` clause still limits the rows to one organization and the *first* of the two
  matched key rows happened to be the right one. The real damage is a **duplicated** line that
  double-counts one request, so the test now asserts one row for that prefix and that the by-key
  totals reconcile with the summary. Confirmed red afterwards.
- **The window is refused rather than clamped.** `from` after `to`, or a span over 366 days, is a
  400. The borrowed policy module clamps instead of refusing, which is right for an authorization
  limit nobody asked about; here the caller named a window explicitly, and quietly answering a
  different one would put figures on screen that answer a question nobody asked. Half-open
  `[from, to)` so consecutive windows tile, and days bucket in UTC explicitly rather than in
  whatever time zone a pooled connection happens to hold.

*Coverage:* 166 TypeScript tests across twelve files, 845 Rust tests, and all nine
`scripts/*-check.py` against release binaries. Three sabotages were confirmed red: the by-key join
without `org_id` (after the test was strengthened), `billed` summing every basis, and the org filter
replaced with `($1 = $1)` — which failed four tests including the pagination one, since a cursor
walking another organization's rows is the same bug wearing a different hat. `store.rs`'s
`every_migration_file_is_registered` caught 022 being unregistered in `MIGRATIONS`, which is exactly
the silent failure that guard exists for: the file would have shipped and never run.

Driven in a browser against the built bundle, with 220 seeded rows across four models, both cost
bases and two unpriced reasons — including the shared-prefix case from the sabotage above, live:
two organizations holding a key with the same prefix, and the screen showing one row under its own
organization's name.

---

*The sketch this milestone was taken from:*

Per-org usage from `requests` filtered on `org_id`. Fact tables only, nothing pre-aggregated.

### Deployment — **done**

The control plane had no manifest until now: `deploy/k8s/` held the gateway, Postgres and Redis, and
the control plane ran only on a developer's machine. It is `deploy/k8s/control-plane.yaml` and
`control-plane/Dockerfile` now, and `deploy/deploy.sh` builds and rolls both halves — or either,
with `--only gateway` / `--only control-plane`.

> **Superseded for how a deploy is named.** Every deploy names its cluster:
> `deploy/deploy.sh --cluster <name>`. `deploy/k8s` is the base, and each cluster is a kustomize
> overlay in `deploy/clusters/<name>` holding its registry, hosts, certificates and IAM roles. What
> runs and what a cluster must provide is [deploy/k8s/README.md](../../deploy/k8s/README.md); setting
> one up on AWS from nothing is [deploy/aws/README.md](../../deploy/aws/README.md). The host and
> certificate notes below are the first cluster's, `tuneloop-router`.

- **A second image, not a second entrypoint.** The repository's pattern is one image with several
  commands, and this image keeps it *internally* — the server and the migrator are two commands over
  one build. It stops at the language boundary: putting a Node runtime and a `node_modules` into the
  gateway's debian-slim image would grow the data plane for something it never runs and couple two
  release cadences that are genuinely independent.
- **`pnpm install --prod` over the builder's tree does not do what it looks like**, and only
  measuring found it. It unlinks the dev packages from each project's `node_modules` — so nothing
  can import them — and leaves all of them extracted in the virtual store at `node_modules/.pnpm`.
  The image was 422MB with vitest and typescript inside it, and it ran perfectly. A clean install in
  a stage of its own is the only thing that moves the bytes: 268MB, and a 33MB virtual store instead
  of 202MB. It also asks an interactive question first, which a non-interactive build auto-answers
  and then does nothing at all.
- **Ordering between the two migrators is not expressed in Kubernetes, and does not need to be.**
  The control plane's init container refuses a database where `organizations` is missing — the
  gateway owns that table — with a sentence naming `router migrate`. On a fresh cluster, rolling it
  first is a crashloop that resolves itself and says why. `deploy.sh` rolls the gateway first anyway,
  because a deploy that has to recover is a deploy somebody has to interpret.
- **Two things in the manifest cannot be checked from this repository**, and both are in
  `deploy/README.md`: the ACM certificate has to cover the control plane's hostname (the ARN in the
  Ingress is the gateway's, and a certificate that does not name this host presents as a browser
  warning rather than as a misconfiguration), and the Ingress creates its own ALB that needs a DNS
  record. Sharing the gateway's would mean adding `group.name` to *both* Ingresses, and adding that
  annotation to an existing one recreates its load balancer — a change to make deliberately, not as
  a side effect of adding a second service.
- **The deploy's verification checks that the SPA is in the image**, because `app.ts` serves
  API-only with a log line when `dist/client/index.html` is missing — which would deploy as "the
  control plane is up and every page is a 404".

Both entrypoints were run from the built image against a real Postgres: the migrator reported
`control plane: up to date (6 applied)`, and the server answered `/api/health`, `/` and
`/api/auth/bootstrap`.

### C4 — Gateway keys — **done**

Not in the plan above; `TBD.md` named it as the obvious next one. This section's own Context says
onboarding "its providers, credentials, models, routing tiers and rules, **gateway keys**, and
users — must be self-service through a web UI, not a redeploy", and keys were the last item on that
list still needing `router keys create --org <id>` from a shell holding `DATABASE_URL`. `POST
/api/keys`, `POST /api/keys/:id/revoke`, and a Keys tab.

- **The key format became a two-language contract the moment there was a second minter**, and it
  gets the treatment `sealed-vectors.json` established: `crates/core/data/key-vectors.json` is
  generated from the TypeScript minter and read by one test on each side. The hazard is milder than
  the GCM one — a drift answers 401 rather than failing silently — but its *cause* is not, because a
  401 on a freshly minted key reads as the reconcile delay, as a revocation, or as a mistyped header
  long before it reads as two minters disagreeing about trimming. The vector pins the constants as
  well as four hashes, since a hash case alone cannot see `PREFIX_LEN` change: each side would
  simply write a different vector.
- **`prefix_of` counts code points on both sides now.** Rust's is `chars().take(12)` and the obvious
  TypeScript is `slice(0, 12)`, which counts UTF-16 units. The two agree on every key either minter
  produces and disagree on anything else, so the TypeScript spells it `Array.from(raw).slice(...)` —
  making the implementations identical is cheaper than establishing that nothing will ever pass a
  non-ASCII string in.
- **Reading the key list is every role's, and minting is an admin's.** The usage screen already
  reports spend per key, labelled from `api_keys.name`, to a member — so an admin-gated list would
  hide nothing that is not already on another screen while implying a boundary that does not hold.
  What a member still cannot do is create a credential that spends the organization's money.

  > **Superseded** (E0, caf842d): every role mints keys, each for itself, and the key is its
  > holder's (`api_keys.user_id`). A holder revokes their own; owners and admins revoke any
  > ([Keys](#keys)).
- **Revoke, with no delete anywhere on the surface.** `requests` carries `key_prefix` with no
  foreign key here, deliberately, so that deleting a key never deletes the evidence of what it
  spent — and a delete route would therefore turn a key's history into `(unknown key)` rows. The
  three-way outcome (`revoked` / `already-revoked` / `missing`) is kept rather than collapsed to a
  row count: a second click from a stale tab asked for a state the row is already in, and reporting
  that as a missing key is how a working feature reads as broken.
- **`expires_at` finally has a writer.** `019_api_keys_org.sql` added the column with a comment
  saying "the control plane is what will set one"; the form offers never / 30 / 90 / 365 days, and
  Postgres computes the timestamp from its own `now()` so an expiry cannot land before `created_at`
  on a machine whose clock disagrees with the database's. The gateway still checks expiry in process
  at request time, so it is exact rather than accurate to the refresh interval.

Driven against a real gateway rather than only through `app.inject()`: a key minted in the UI was
sent to a running `tuneloop-gateway` over the same database, which answered 503 *"this organization
has no published configuration"* — the refusal of an organization it had resolved — where a key that
was never minted answered 401. That is the whole contract in one pair of calls: the Rust verifier
found what the TypeScript minter wrote.

### C5 — Pasting a configuration — **done**

Not in the plan either. R5 deleted `router.config.yaml` along with the idea that a repository owns a
deployment's configuration; it did not delete the *format*, which is still what the gateway reads
and what `router publish --config` accepts. C5 is that document arriving through a browser, for the
case the forms are slowest at — naming eleven models, or moving a tier. `POST /api/config/import`,
and a paste box on both configuration screens.

> **Superseded for the paste box** (AL-255, #184): the UI has no paste box. `POST /api/config/import`
> remains, as an API alone.

- **The YAML parser stayed in Rust**, behind `/internal/config/parse`, and the control plane has no
  YAML library at all. The same file has to mean the same thing whether it is published from a shell
  or pasted into a browser, and two parsers in two languages agreeing about duplicate keys and about
  which scalars are booleans is a property to test rather than assume. The endpoint hands back the
  document *as written* rather than a parsed `Config` — parsing into `Config` would refuse a pre-R5
  file on the first `api_key_env` and would absorb a misspelled capability, and both are the
  caller's to answer.
- **`serde_yaml` does not refuse a duplicate key, and the typed path does.** Deserializing into
  `serde_json::Value` overwrites on insert, so `base_url:` written twice silently keeps the second;
  serde's derived `Deserialize` errors with "duplicate field" on the same input. Two entry points,
  one file, different answers — which is exactly what one parser was supposed to prevent. Closed
  with a `StrictValue` visitor that errors on a repeated mapping key. **The test was written first
  and the implementation was wrong**, which is the only reason it was found at all.
- **Strict on the way in, and that is the load-bearing decision.** `ModelSpec` is
  `#[serde(untagged)]` with `#[serde(flatten)] capabilities`, so serde absorbs a typo'd capability
  and the entry silently stops declaring anything — which makes it claim it can serve every request.
  This document's own Architecture section chose typed nullable columns to kill that hazard; a paste
  path that shrugged at unknown keys would hand it straight back, and the validator cannot help
  because the document is still valid. Every object in the import schema is `.strict()`, refusing a
  key by name on the grounds that it has no column — a storage fact rather than a validation rule,
  which is what keeps it from being a second definition of "valid".
- **The validator's verdict is reported and not enforced**, and this was got wrong first. Refusing
  an import on the verdict looks obviously right and makes the two ordinary cases impossible:
  pasting a pre-R5 file, whose bedrock provider has no credential until somebody sets one on a
  provider that does not exist yet, and pasting `routing:` before `providers:`, where every tier
  names a model nothing serves until the second half arrives. A draft is *allowed* to be invalid —
  every form on this surface already writes one. Publish is the gate, and an import writes rows and
  never a version, so nothing in front of a gateway moves either way.
- **Credentials survive because a provider is updated in place.** Matching on `provider_key` rather
  than deleting and re-inserting is the whole of it: same row id, same sealed material, same
  `credential_key_version`. Material is the one thing a document cannot carry and cannot restore, so
  the alternative would have made a second paste destroy an organization's accounts. A transport
  that no longer fits the held credential is refused rather than repaired, matching
  `POST /api/providers/:id`.
- **`org_routing_rules` has a composite foreign key to `org_tiers` with `on delete restrict`**, so
  rules are deleted before the tiers they name and written after the tiers they will name. The first
  implementation had it backwards; the database refused it outright rather than orphaning anything,
  which is what the constraint is for.

Verified against the real thing rather than only through `app.inject()`: the 533-line
`router.config.yaml` from before R5 — kept as `crates/core/data/legacy-config.yaml` — pasted into a
running control plane over a real gateway. Seven providers, 53 models, three tiers, six options and
four rules, in document order, with the six `*_env` lines stripped and reported by provider name.
The verdict came back `WrongCredentialKind` for `bedrock`, a credential was set on the provider
card, the same file was pasted again — seven providers updated in place, the credential kept, the
verdict green — and the publish that followed reached the gateway on its next reconcile pass and
signed a Bedrock request with the sealed material, which AWS refused on the token's *format*. The
credential had made the whole trip.

## Gateway track

### R0 — Tenant plumbing with one hardcoded tenant *(reversible; no schema change, no behaviour change)* — **done**
Delete `CacheScope::SELF_HOSTED` (`cache.rs:319`) and thread an explicit tenant through all ten
production sites — `app.rs` 215, 960, 1342, 1460, 1491, 1523, 1626; `shadow.rs` 118, 164;
**`capture.rs:658`** — from a single `AppState`-level constant. Add the tenant parameter to
`read_pin` (`app.rs:1625`), `incumbent_of` (`:1449`), `RegistryModels::new` (`:1282`),
`RoutingShadow::decide` (`shadow.rs:101`), `InFlight::begin` (`capture.rs:246`), `mark_health`
(`capture.rs:627`). Add `org_id` to `CaptureRecord` (`record.rs:566`).

**Fix the `/healthz` leak now, before more than one org exists.** `healthz` (`app.rs:105-137`) is
unauthenticated and emits every entry from `LocalHealth::down` (`health.rs:281-304`), which returns
all tenants' rows; `DownModel` (`health.rs:257-265`) carries no tenant. Give `DownModel` a tenant and
stop enumerating — report `orgs_degraded` and a count instead. `app.rs:126-129` already withholds the
caller prefix for exactly this reason, so this is a regression against a stated invariant.

Also ship `020_requests_org.sql` here (it is independent of the org tables) plus the 67th bind param.
**Append `org_id` at the end of the `INSERT`** — the 34-element array plus 32 pushes in
`Store::insert` (`store.rs:176-302`) means anything else renumbers 66 placeholders by hand, which is
the exact failure `store.rs:449-454` documents.

The spool needs **no format change**: `spool.rs:72-99` serialises the whole `CaptureRecord` as JSON
meta and `MAGIC` is unchanged, so an `Option<String>` with `#[serde(default, skip_serializing_if)]`
rides along and old frames still deserialize.

*Coverage: good.* `health_key` (`app.rs:2562`), the shadow tests (`shadow.rs:750-815`), capture tests
(`capture.rs:1116`) and cache tests (`cache.rs:1157, 1589`) all exercise key shapes; they change
value, not structure.

### R1 — Sealed credentials in `Config`, still loaded from YAML *(reversible)* — **done**

Four things landed differently from the sketch below, each for a reason worth keeping:

- **`ConfigError::MissingEnv` became `CredentialUnavailable { provider, reason }`**, not
  `SealedCredential { .. }`. The variant has to serve both eras while the `*_env` shim survives, and
  a variant named `SealedCredential` firing because `$ZAI_API_KEY` is unset would misdirect whoever
  reads it. The variable moved from a field into `reason`.
- **The `resolve` closure domain is `CredentialRef<'_>`** — `Env(&str) | Sealed(&Sealed)` — rather
  than a bare sealed blob. A pure-sealed domain would have left the env path untestable for the
  R1–R4 window, and that path still carries ~20 tests' worth of invariants. `resolve` still knows
  nothing about master keys or org ids; the closure that answers it is where those meet. The opener
  returns `Result<String, OpenError>` where `OpenError::Absent` ("never set", which `optional`
  tolerates) and `OpenError::Failed` ("set, and will not open", which nothing tolerates) are
  distinguished — **`optional` must never excuse a credential that fails to decrypt**, or a wrong
  master key degrades into traffic billed somewhere nobody chose.
- **`Provider::wants_credential` splits from `names_credential`.** They differ exactly on bedrock:
  the transport cannot be called unauthenticated, so a bedrock provider that names nothing is
  *unavailable*, while an HTTP provider that names nothing is a local model server needing no auth.
  Collapsing the two either breaks local model servers or makes the R1 generalization unreachable.
- **`SealedCredential` carries `deny_unknown_fields`.** A misspelled `session_token` would otherwise
  be dropped in silence and sign without one — the `ModelSpec` untagged-`flatten` hazard, in a place
  where the failure is a credential rather than a capability.

The cross-implementation vector is checked in at `crates/core/data/sealed-vectors.json`, with the
Node script that produced it beside it at `sealed-vectors.mjs` and a throwaway key in both.
`sealed::tests::the_typescript_vectors_open` is the test that fails if either side moves the tag;
it was confirmed to fail against a tag-prepended blob before being relied on.

Add `aes-gcm` to `crates/core`. Add `SealedCredential`; swap `Config::resolve`'s closure domain from
env-var name to sealed blob (`config.rs:497-500` — the `&dyn Fn` injection point already exists and is
what ~20 tests use, so keep it); replace `missing_credential_env` (`config.rs:461-465`,
`registry.rs:61`) with `credential_absent: bool`; fix its two readers (`app.rs:1410` becomes the bool
directly; the 403 at `app.rs:1692-1699` must name a control-plane action instead of a variable, which
needs the config `version` — hence `credential_plan` gains a parameter). Replace
`ConfigError::MissingEnv` (`config.rs:46`; both producers at `:595` and `:675` disappear) with
`SealedCredential { provider, reason }` and rewrite its three tests (`config.rs:1198, 1431, 1540`).

**Keep the five `*_env` fields as `#[serde(default)]` through R4.** This is a config-format shim, not
a tenancy mode — it costs a dual path inside `resolve_credential` only, never in the request path or
`AppState` — and it is what makes R1–R4 individually revertible. Delete in R5.

Note `credential_absent` **generalizes**: today only http + `api_key_env` + `optional` can produce it
(`config.rs:517-520`), so a bedrock provider can never be "optional but unavailable". With one sealed
field all three kinds can, so `ModelFacts.unavailable` can be true for bedrock for the first time and
routing's decline path will see cases it never has. Worth one test.

*Coverage: excellent* — `config.rs:1108-1622` is the best-covered code in the repo. Be aggressive.

### R2 — Schema and store API *(reversible)* — **done**

> **Superseded for the CLI** (E0, caf842d): `router keys` and `router orgs` are removed, with the
> Rust mint path. The control plane is the only place keys are minted, and `scripts/gateway.py`
> seeds its organization and key with SQL. The `router keys` mentions below are history.

Four things landed differently from the sketch below:

- **`organizations` is migrated by the gateway, not the control plane.** C0's list and R2's both
  named it, which cannot both hold. The rule taken is ownership by reader: `router migrate` owns
  what the data plane queries — `organizations`, `org_config_versions`, `api_keys`, `requests` —
  and the control plane's runner owns everything only it touches. That also decides
  `org_config_versions.published_by`, which is a bare `text` with no FK: `users` lives in the other
  ledger, and a reference across that boundary would fail the gateway's migrations on a database
  the control plane has not touched yet.
- **`KeyIdentity` lives in `crates/core/src/keys.rs`, not in the gateway.** The store produces it
  and `auth.rs` consumes it, so one type crosses the boundary rather than a row shape and a mapping
  that can drift.
- **Expiry is enforced now, not in R4.** `019` adds the column, so the gateway must not accept a key
  whose expiry it can read — and the loading query deliberately keeps rows for a day past expiry, so
  an in-process check is the only thing standing between that window and a key that works for
  another day. `has_expired` on the identity, a distinct 401 from the extractor, and `expired` as a
  third state in `router keys list`.
- **`ApiKey` does *not* gain `org_id`.** The extractor resolves the identity and drops it, because
  until R3 the tenant every request is served under is `AppState.tenant`, and a second answer to
  "which org is this" that nothing reconciles with the first is how two answers quietly disagree.
  R3 flips both at once.

`from_raw_keys` is gone, so the `ROUTER_API_KEYS` shim now names `BOOTSTRAP_TENANT` explicitly in
`main.rs` — the one place where "a deployment configured by a file and an environment variable has
exactly one organization" is written down, and it is deleted with the rest of the shim in R5.
Database rows win a hash collision with the environment, because the org a row names is known and
the shim's is a stand-in.

Store coverage is no longer zero: `store::postgres_backed` is nine `#[ignore]`d tests on the
`cache_redis` precedent, each in its own schema, covering the 019 delete against a reconstructed
pre-017 database, the composite FK, the cascade, the expiry window and the `(org_id, version)` pair
match. The delete, the composite key and the pair match were each confirmed to fail before they
passed.

`017_organizations.sql`, `018_org_config_versions.sql` (with the composite FK, which must land here
because the reference is circular), `019_api_keys_org.sql`.

**019 is the breaking one.** No org is seeded, so existing rows cannot be backfilled:
`delete from api_keys where org_id is null` then `alter column org_id set not null`. Only hashes were
ever stored, so nothing recoverable is lost, but `router keys list` loses the name↔prefix mapping for
historical keys (traffic history survives in `requests.key_prefix`). **This requires a coordinated
cutover** — every Claude Code / OpenCode config pointed at the cluster must be updated at once.

Add `Store::active_keys()`, `Store::org_pointers()`, `Store::snapshots(pairs)`. Extend `KeyRecord`
(`keys.rs:20-28`), `create_key` (`store.rs:319-328`) and `router keys create` (`cli/src/main.rs:80`)
with `--org`. Convert `KeySet` from `HashSet<String>` to hash→`KeyIdentity { org_id, key_id, prefix,
expires_at }`; `accepts(&str) -> bool` becomes `identify(&str) -> Option<KeyIdentity>`;
`from_raw_keys` is deleted.

One security decision to make explicit rather than by accident: `accepts` folds `ConstantTimeEq` over
every hash (`auth.rs:71-83`); `HashMap::get` does not. A map lookup on a SHA-256 hex string leaks
timing about the *hash*, which is already derived from the secret and is not itself a credential — so
`HashMap::get(&hash_hex(presented))` is defensible, but it needs a comment saying so.

*Coverage:* `auth.rs:189-314` converts directly. **Store-level coverage is zero** — `store.rs` has one
test and it reads the filesystem, not the database. 019's delete is untested by construction; verify
by hand against a copy of the real database.

### R3 — `OrgRuntime` and per-org `AppState`, still populated from YAML *(reversible; de-risks R4)* — **done**

Landed as sketched, with five decisions worth keeping:

- **`OrgRuntime.version` is `Option<i64>`, not `i64`.** `None` means "built from a configuration
  file", which is the honest answer for the YAML shim — and it is exactly what `credential_plan`
  already wanted, since a 403 naming "config version 4" when an operator edited a file on disk
  sends them to the wrong place. The version is now threaded from the key's org through `relay` and
  `Inbound` to that refusal, so R4 supplies real numbers and changes nothing else.
- **`route_auto` keeps `routing` beside `org`.** Collapsing all three into `&OrgRuntime` alone would
  mean re-deriving `org.routing` inside and needing an `else` for a case the caller has ruled out —
  in a function that must return a `Route`, that branch has to invent one. `OrgRuntime::routing_for`
  returns the borrow that *proves* the org routes this id, and `count_tokens` uses the same method,
  so the "is this ours to decide" test lives in one place. 13 parameters became 12; the win is that
  per-org configuration travels as one value, not that the list got short.
- **`Stale` and `Broken` ship with no producer**, carrying `#[allow(dead_code)]`. They are consumed
  by the extractor and by `/healthz` now; R4 produces them. A file-configured gateway still refuses
  to boot on a configuration it cannot load, which is right for an operator's own file and wrong for
  a tenant's publish — which is why the two states exist at all.
- **`service_unavailable` and the 503 landed here, not in R4**, because a key minted with `--org` in
  R2 can already name an organization this gateway does not hold. `Unavailable` has two variants for
  two support answers, and neither says "no such organization": the caller's key authenticated, so
  telling them it did not would have them re-minting a key that is fine.
- **`/healthz` gained `orgs_serving`, `orgs_stale` and `orgs_refusing`.** Without the middle one a
  rollback is invisible — an org running happily on version 3 because version 4 was malformed looks
  exactly like one running happily on version 4 — and R4's rollback drill has nothing to read.
  Counts, never names, on the R0 precedent.

The two-org test is four tests: registry, pin and health isolation through `router()` and the real
extractor, plus the 503. Each was confirmed to fail against its own sabotage — the extractor handing
back a fixed org, `PinKey` dropping the tenant, `HealthKey` dropping the tenant.

Add `crates/gateway/src/orgs.rs`. Add `impl FromRef<AppState> for Orgs` beside `app.rs:77-81`. Extend
the `ApiKey` extractor (`auth.rs:151-179`) with an `Orgs: FromRef<S>` bound so it resolves key →
`KeyIdentity` → `Arc<OrgRuntime>`; `ApiKey` gains `org_id` and `org`.

**The extractor is the choke point and every route handler's signature is unchanged**, because five
of seven already take an `ApiKey` (`messages`, `count_tokens`, `responses`, `chat_completions`,
`proxy`); `models` (`app.rs:145`) and `route` (`:196`) only need the underscore dropped from `_key`.
Drop `registry`/`routing`/`classifier` from `AppState` (`app.rs:41-75`), add `orgs`, and rewrite the
22 read sites as `key.org.*`. Collapse `route_auto`'s 13-parameter signature (`app.rs:1058-1074`) —
`routing`, `registry`, `classifier` become one `org: &OrgRuntime`, which also supplies the tenant its
downstream pin and cache scopes need. That is the largest single churn.

Two leaks the extractor cannot reach: the **writer** (`shadow.rs`, `capture.rs:627-663`) runs detached
after the response with no `ApiKey`, so it reads `org_id` off the record; and **`healthz`** is
unauthenticated by design.

Hand-write `Debug` for `ApiKey` to print `{prefix, org_id, version}` — it derives `Debug` today
(`auth.rs:99`), and adding `Arc<OrgRuntime>` would make a future `?key` in a `tracing` call dump the
entire registry.

Boot still loads YAML, into a **one-entry map**. The multi-org data path is fully live with one org in
it.

*Coverage: strong* for the request path — the `app.rs` test module (2554-4131, ~1600 lines) funnels
through three `AppState` literals (`:2671`, `:3292`, `:3796`). **Add a two-org test asserting pin,
health and cache isolation.** Nothing today can catch a cross-org key mix-up, and that is the failure
mode with the worst consequences.

### R4 — Load snapshots from Postgres, with reconcile and degradation — **done**

Taken with R5's harness rewrite pulled forward, because the two could not be separated: R4 makes
`DATABASE_URL` required and stops the gateway reading a file, which is exactly what the nine
`scripts/*-check.py` depended on. Splitting them would have left this repository's only end-to-end
coverage dead for a milestone, with no CI to notice.

Six decisions worth keeping:

- **A published snapshot may not name an environment variable.** The `*_env` fields survive on
  `Provider` as a shim for the configuration *file*, and `config::snapshot_opener` refuses them.
  This is a security boundary, not a format preference: honouring them would let any tenant publish
  `api_key_env: ANTHROPIC_API_KEY` and be handed whatever the pod's own environment holds.
- **Publishing is `router publish`, and the checks shell out to it.** The refusal above means a
  snapshot must carry sealed material, and the harnesses had to be able to produce some. A Python
  implementation of AES-256-GCM would have been a *third* spelling of the contract this document
  calls the highest-risk detail in the project, and the one nobody would notice going wrong. Instead
  the CLI reads the same `*_env` variables, seals them, validates the result with the same functions
  the gateway runs, and writes it. `router orgs create` and `router rollback` come with it — the
  minimum needed to operate a gateway that refuses every key naming an organization it cannot find.
  *(`router orgs` was removed in caf842d; `router publish` and `router rollback` remain.)*
- **`Config::from_json` is asserted against the shipped configuration**, not a fixture
  (`the_shipped_config_is_the_same_document_read_as_json`). The load-bearing claim of this whole
  design is that a snapshot *is* the `Config` document as JSON, and the hazards live in the shapes
  real configuration uses — `ModelSpec`'s untagged enum over a flattened capability map most of all.
- **The two halves of a reconcile are independent.** A failure reading configuration must not also
  stop a revocation taking effect, and vice versa. The failure matrix is thirteen tests against a
  faked `ConfigSource`, because a Postgres that fails the second of three queries on demand is not a
  thing a test can arrange.
- **Every field on `OrgState` is read.** `Stale` dropped its `error`: it is logged at the transition,
  and a stored copy nothing reads drifts out of agreement with the line beside it. What `Stale` keeps
  — `wanted` and `since_ms` — earns its place by suppressing a repeat warning, since an organization
  stuck on a bad publish over a weekend would otherwise log the identical line five thousand times.
- **`ROUTER_API_KEYS` survives, and is what makes the cutover not a flag day.** Its keys authenticate
  as `self-hosted`; a deployment creates an organization with exactly that id, publishes, and its
  existing keys keep working against pins and warm prefixes that were already keyed with that string.

The health cooldown moved from a boot-time global onto `InFlight`, snapshotted at request time, so a
refusal is lengthened by the number in force when the request ran rather than by whatever a republish
has since changed it to. No spool format change: `InFlight` is not what the spool serialises.

**One regression, stated plainly:** a Postgres outage at boot is now fatal where it used to degrade
to spool-only. An outage *while running* still degrades — the spool is untouched and is still the
durable buffer in front of the writer.

Replace `refresh_keys` (`main.rs:365-372`) with `reconcile(&Store, &Orgs, &KeySet, &ConfigKey)` on the
existing 30s loop (`main.rs:197-202`). Three queries, in order:

1. `select id, active_config_version from organizations`
2. snapshots **only** for orgs whose `(org_id, version)` differs from the in-memory
   `OrgRuntime.version` — in steady state this fetches zero rows
3. `select hash, org_id, id, prefix, expires_at from api_keys where revoked_at is null
   and (expires_at is null or expires_at > now() - interval '1 day')` — `expires_at` is checked
   **in-process at request time** so expiry is exact, and the interval bound stops the payload growing
   monotonically with long-dead keys

Failure handling: queries 1 or 3 fail → keep everything (today's behaviour, for today's reason — a DB
blip must not lock every developer out mid-session). Query 2 fails wholesale → keep every `Arc`. One
snapshot fails → that org goes `Stale` if it has a previous `Arc`, `Broken` if not.

Responses: unknown key → **401** (existing text); expired key → **401**, distinct message; `Live` or
`Stale` → served, with `Stale` warned once per reconcile not per request; `Broken` or missing org →
**503** naming the org's config as unpublished. Add a `service_unavailable` helper beside
`unauthorized` (`auth.rs:180-186`); the `api_error` envelope already exists.

The fail-open-on-refresh / fail-closed-on-request asymmetry survives, with one new case: config can be
entirely absent, which keys never could be.

Make `DATABASE_URL` and `TUNELOOP_CONFIG_KEY` required; collapse the `match` at `main.rs:175-225`;
**delete the `bail!` at `main.rs:227-232`** — with an empty `KeySet`, `identify` returns `None` and the
extractor's existing 401 is exactly the required zero-org behaviour, so decision 8 needs a deletion
and no new code.

Cut the writer to a **per-record cooldown**, removing the boot-time global at `main.rs:158-162` and its
path through `capture.rs:532, 567, 627, 658`. Snapshot the configured value onto the record at request
time so a frame drained from the spool after a config edit still uses the value in force when the
request ran.

**Spool-only mode is now incoherent** and `DATABASE_URL` becomes required: config lives in the DB, keys
live in the DB, and `org_id` has no source without the key→org map. Keep the distinction explicit —
**the spool does not go away.** It remains the durable buffer in front of the writer, and a Postgres
outage *while running* still degrades to spooling. Only the database-less *start* goes away. That
creates one regression: a Postgres outage at boot is now fatal where today it degrades. Caching the
last good reconcile on disk beside the spool would restore it; out of scope.

*Coverage: none* — for reconcile, for degradation, or for decryption against a foreign implementation.
Spend the new test budget here: a faked store trait for the partial-failure matrix, and **the
TypeScript-produced `Sealed` test vector checked in**.

### R5 — Remove YAML and `ROUTER_API_KEYS`. **Irreversible.** — **done**

> **Superseded: the cutover has happened.** a165f03 (2026-09-17) deleted the code that read
> `ROUTER_API_KEYS` and its entry in `deploy/k8s/gateway.yaml`, so every gateway deployed since runs
> without it, and every key it accepts is an `api_keys` row. When the cluster's keys were re-minted
> is not recorded. The preconditions below are history.

The deletions below are all in. **The three operational preconditions are not, and cannot be by
anyone reading a repository**: R4 reconciling in staging (1), every production org having loaded a
version at least once (2), and the key cutover being communicated and scheduled (5). Deploying this
branch before (5) takes every `ROUTER_API_KEYS` key on the cluster out of service at once.

Seven things landed differently from the sketch below.

- **`router publish` needed no new way to be given a credential**, and the premise that it did was
  wrong. It never read the `*_env` fields *through* `Provider`: `seal_provider` reads and removes
  them from the untyped YAML before anything parses it. So deleting them from `Provider` did not
  reach the compiler at all, and what the milestone actually established is the distinction that was
  already implicit — **`router publish`'s input is a source format and a snapshot is the compiled
  output.** A source document may name environment variables because an operator wrote it and has
  the environment in their hands; a published one may not, because any tenant can write one. The
  nine harnesses needed nothing. The `TBD.md` entry that expected a `--credential provider=$VAR`
  flag is closed as unnecessary.
- **`Config::from_yaml` stays public rather than becoming `#[cfg(test)]`.** It cannot be `cfg(test)`:
  `cfg(test)` is per-crate, and the gateway's own tests are a different crate that uses it. It does
  not need to be, either — the security property comes from the `*_env` deletion, not from hiding
  the parser. With no field that can name a variable, a YAML document cannot express a credential
  that reads this process's environment, whoever parses it. `Config::load`, the *file* reader, is
  deleted, and with it `ConfigError::Read`.
- **`deny_unknown_fields` on the document types, which the sketch did not ask for and which the
  `*_env` deletion made necessary.** Without it, a tenant publishing `api_key_env: ANTHROPIC_API_KEY`
  gets the field silently ignored and a provider with *no credential* — an HTTP upstream called
  unauthenticated, for a 401 that says nothing about the real mistake. The loud refusal R4 built
  would have become silence. It is now on `Provider`, `Config`, `Classifier`, `Routing`, `Tier`,
  `TierOption`, `Rule` and `Match`, and it paid immediately: **six fixtures in this repository and
  four harness scripts still wrote `default: true`**, a field removed several milestones ago.
  Nothing had noticed, because a dropped key looks exactly like a key nobody set. The same class as
  `ModelSpec`'s untagged flatten and `SealedCredential`'s own `deny_unknown_fields`.
- **`optional:` is now what says an HTTP provider *wants* a credential, and that closed a live R4
  bug.** `wants_credential` asked `names_credential`, which after the deletion is just "carries a
  sealed field" — so `credential_absent` became unreachable for HTTP, and an `optional` provider
  published without a credential served unauthenticated instead of the 403 its own message
  promises. `router publish` emits exactly that document (`None if optional` warns and publishes),
  so the bug was reachable from the CLI this repository ships. `Transport::Http => self.optional ||
  self.credential.is_some()` restores it, preserves every combination the file era could express,
  and is the reading the 403's text already assumed: *"It is marked `optional`, so this gateway
  serves the rest of its config without it."* Confirmed red before green.
- **The `*_env` credential tests converted rather than died.** ~20 of them, and the sealed spellings
  were already there to convert to — `sealed()`, `sealing_key()` and a real throwaway key, so the
  fixtures carry material the production opener actually decrypts. Seven were deleted as genuinely
  duplicate: the two `WrongCredentialKind` guards, the half-set AWS triple, the session token, the
  "bearer wins over signing credentials" precedence (*unrepresentable* now — the payload-carrying
  enum has no arm for both), the leftover-`*_env` precedence, and `env_opener`'s refusal.
- **The fixture that replaced `shipped()` is curated, not the 533-line file.** It keeps one of each
  shape the hazards live in — a bare id, a glob, a mapped id, capability flags, a 1M entry, both
  transports, both wires, two providers on one wire — and drops the eighty models no test named. A
  fixture nobody can read is a fixture nobody notices going stale. The tests renamed with it:
  `the_shipped_config_*` asserted facts about a file, and what survives asserts facts about the
  code given a document of that shape.
- **One guard was lost outright, and it is worth naming rather than burying.**
  `the_two_haiku_entries_declare_the_same_restrictions` caught a real incident on 2026-09-17 — one
  twin omitting what the other declared, so `pick` preferred the silent entry and the upstream 400'd
  the request. Against a fixture that assertion is vacuous: the fixture's twins agree because they
  were written to agree. The test survives as
  `twin_entries_for_one_model_can_be_compared_flag_for_flag`, which tests the comparison rather than
  any deployment's document, and **nothing now checks a published configuration for this.** There is
  no principled automatic check either — two entries for one model behind two hosts are two
  different ids, and the only link is an upstream name, so deriving "same model" is a heuristic. It
  belongs in the control plane as a per-model view across providers. `TBD.md` carries it.

Delete `router.config.yaml`; `Config::load`; `ROUTER_CONFIG` and the `--config` *default* on `router
publish` (the argument is required now — a default naming a deleted file fails with `No such file or
directory` where the answer is "say which configuration"); `ROUTER_API_KEYS`, `env_key_identities`
and `BOOTSTRAP_TENANT`; the five `*_env` fields; `env_credential`, `env_opener` and
`CredentialRef` (whose two variants collapse to one, so `Opener` is now
`&dyn Fn(&Sealed) -> Result<String, OpenError>`); the `router-config` ConfigMap, the gateway's mount
of it, and every provider secret on both Deployments.

`compat.py` was the one harness that read the file's *contents* — it published "the configuration
that actually ships", which no longer exists — and it now carries the one provider its fifteen rows
ask for. It still needs a real `ANTHROPIC_API_KEY` in the environment, for the publish.

**Preconditions, all five:**
1. R4 deployed and reconciling in staging against a real published snapshot
2. every production org has an `active_config_version` the gateway has loaded at least once —
   verified via the degraded counter, not the table
3. `TUNELOOP_CONFIG_KEY` present in every environment, including CI and the classify Deployment
4. ~~R6 implemented~~ — *done, and taken before this milestone for exactly this reason*
5. the key cutover from R2 communicated and scheduled

Keep the ConfigMap in the cluster, unreferenced, for one release — rollback after R5 needs the previous
image *plus* the ConfigMap and secret. `kubectl apply` does not prune, so removing it from the
manifest leaves the object in place; `deploy/k8s/secrets.yaml` is untracked and still holds
`ROUTER_API_KEYS`, which is the cutover's own artefact and is deleted by hand once the keys are
re-minted.

*Coverage:* `cargo test` is green at 808 tests across the tree and all nine `scripts/*-check.py`
pass against release binaries and a real Postgres. Two of the deletions were confirmed by sabotage
rather than by the suite going green: the `optional` fix, and `deny_unknown_fields` (which failed
fourteen tests when added, every one of them a fixture carrying a dead key).

### R6 — Classify worker and example — **done**

Taken before R5, because R5 deletes the file this worker read (precondition 4).

Six decisions worth keeping:

- **The claim and the startup sweep moved into `Store`.** They were raw SQL in the CLI against
  `store.client()`, which is the one place in the repository where the org filter could not be
  tested: `store::postgres_backed` already runs against a real Postgres in a schema per test, and
  the CLI has no such harness. Both filters were confirmed to fail against their own sabotage —
  replacing `and org_id = $1` with `and ($1 = $1)` — and the claim's failure is the one worth
  naming: beta's row was *older*, so an unscoped claim ordered by `received_at` took it first.
  `ClaimedTurn` crosses the crate boundary on `KeyIdentity`'s precedent, one type rather than a
  row shape and a mapping that can drift.
- **`021_classifier_queue_org.sql`**, which the sketch did not anticipate. `007` indexed the queue
  on `received_at` alone because that was the whole predicate; every claim now carries `org_id`, and
  without it in the index each organization's poll walks every other organization's pending rows
  before finding its own. Replaced rather than added beside, because `requests` is written on every
  captured request and a second partial index on the same predicate costs that path something for a
  query nobody makes any more.
- **A build failure is remembered, not retried.** This is where the worker deliberately differs from
  `reconcile`: the gateway rebuilds a `Stale` org every pass, because it has to become `Live` the
  moment a pointer moves. A published snapshot is immutable, so a snapshot that will not build will
  not build in thirty seconds either — the version last *attempted* is recorded whether or not it
  produced a worker, which is also what stops an org publishing no `classifier:` section being
  rebuilt every pass and an unbuildable one being complained about every pass.
- **`snapshot_opener` moved into `core::config`.** It had three copies by the time the worker needed
  a fourth — the gateway's reconcile, the publishing CLI, and this — each asserting the same two
  properties. For a rule this document calls a security boundary, three copies is three chances to
  relax it in two places and not the third. Its test moved with it, and the config tests now
  exercise the production opener rather than a fourth copy of it.
- **The classify Deployment lost every provider secret.** `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and
  `OPENCODE_GO_API_KEY` were on it because resolving a configuration *file* resolved every provider
  before the classifier's own model was looked up, so a missing key for a provider this worker never
  calls failed its startup — and the list had to stay in step with the gateway's by hand. The
  manifest's own comment called that coupling worth loosening; a snapshot carrying its own sealed
  credentials is what loosens it. It now reads `DATABASE_URL` and `TUNELOOP_CONFIG_KEY` and nothing
  else.
- **`routing-replay.rs` needed nothing.** R0's tenant literal was already there, and it already
  compiled under `cargo test` as an example.

One `Worker` per org, holding the org id rather than taking it as a parameter: it is what selected
the model, the credential and the price list the worker was built with, so a claim under a different
one would label rows with a model their organization never published. An org with no `classifier:`
section gets no worker, and its turns stay unlabelled — which is the right answer to "nobody
configured a classifier", and the shape every deployment that has not opted in has.

*Coverage:* the two store queries are covered against a real Postgres. The worker's own loop is not,
for the same reason it was not before: no `scripts/*-check.py` exercises `router classify`, and the
model call is a real Bedrock call. Verified by hand instead — two orgs, one publishing a classifier
and one not, and the claim reached only its own rows; then a wrong master key, a classifier naming a
model nobody serves, an unpublish and a republish, each producing the line it should.

*Since 2026-10-19:* the Deployment is gone. `router classify` reads the organizations once, labels
the last day (`--hours`), and exits; it runs as a Job from `deploy/k8s/classify-job.yaml`. The claim
gained a `received_at` lower bound, since with nothing draining the queue continuously it is most of
the table. The per-org claim and requeue are unchanged.

---

## Verification

- `cargo test` and `cargo fmt` across the whole tree. **Build release binaries before running
  `scripts/*-check.py`** — `cargo test` does not refresh what those scripts exec, and stale binaries
  look like real regressions. CI runs every one on each pull request and push to main, against a
  Postgres and freshly built debug and release binaries (`.github/workflows/ci.yml`, job
  `check-scripts`).
- `pnpm typecheck && pnpm test` in `control-plane/`, with Postgres provisioned so no authz suite
  silently skips.
- **Cross-implementation crypto:** the checked-in TypeScript-produced test vector must decrypt in
  Rust, in CI, on every commit after R1.
- **Two-org isolation:** two orgs with the same model and different credentials must not share a cache
  scope, a pin, or a health cooldown. Assert distinct keys, and that rate-limiting one leaves the other
  serving.
- **`/healthz` discloses nothing per-org** — assert the response contains no model id after R0.
- End-to-end on the cluster: sign up, add a provider with a real credential, publish, watch the gateway
  pick up the version, send a Claude Code session through a minted key, confirm captured rows carry the
  right `org_id`. Query Postgres directly with `--profile AdministratorAccess-762233744949`; never
  `kubectl exec` the CLI into the gateway pod — it shares the gateway's 512Mi cgroup and OOM-kills it.
- **Rollback drill:** publish a valid-but-wrong config, confirm traffic changes, flip
  `active_config_version` back, confirm recovery within one refresh interval. Then publish a snapshot
  the gateway cannot load and confirm the org goes `Stale` while still serving.
- Migrations run themselves as an init container on the gateway Deployment; never sequence
  `router migrate` by hand.

## Track in `TBD.md` from day one

*`TBD.md` was deleted on 2026-12-14 as out of date. `git show 16351b3:TBD.md` reads its last
version.*

- CSRF rests on `SameSite=Lax` alone in the borrowed pattern — add a token or Origin check.
- Key **expiry** is exact (checked in-process) but **revocation** still has up to 30s of lag, inherited
  and documented. Decide whether that asymmetry is acceptable.
  *Since #273, revoking from the control plane triggers a reconcile at once; the 30 s lag remains
  only when that call fails.*
- A Postgres outage at boot is fatal after R4, where today it degrades to spool-only.
- `TaskType` (10), `Complexity` (4), `HarnessPrompt` (7) are closed Rust enums. Adding one is a Rust
  change; the UI can only offer what the validator accepts. Serving them from the validator endpoint
  prevents drift but does not remove the constraint.
  *`TaskType` and `Complexity` are no longer enums: they became an organization's own signals
  ([signals.md](signals.md)). `HarnessPrompt` still is.*
- The price table (`crates/core/data/models.json`, `PRICE_TABLE_VERSION`) stays compiled in, and a
  missing model silently prices as free. A plausible later control-plane surface.
- Pin TTL (`MIN_PIN_TTL_MS`), health cooldown bounds, timeouts and pool sizes stay compiled-in
  constants in `crates/core/src/constants.rs`.
- `019`'s `delete from api_keys` is verified by hand, not by test — store-level query coverage is zero
  across the repo.
- Whether any `scripts/*.py` harness depends on `router.config.yaml`'s *contents* (not just writing it)
  was not verified; if one asserts a specific tier ladder, R5's rewrite is larger than "publish a
  snapshot instead".
