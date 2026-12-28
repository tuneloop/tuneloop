//! The axum application: state, routes, and the Anthropic surface.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Instant;

use axum::extract::{DefaultBodyLimit, FromRef, OriginalUri, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use bytes::Bytes;
use http::{HeaderMap, Method, StatusCode};
use http_body_util::BodyExt;
use tuneloop_core::blob::{AnyBlobStore, BlobRef, BlobStore};
use tuneloop_core::cache::{self, Anchors, CacheScope, PrefixTable, Warmth};
use tuneloop_core::capability::{tokens_from_bytes, Capabilities, Demands, THINKING_BINDING_BETA};
use tuneloop_core::config::Wire;
use tuneloop_core::constants::DEFAULT_PEEK_LIMIT_BYTES;
use tuneloop_core::health::{
    cooldown_ms, worth_avoiding, CredentialScope, Health, HealthKey, LocalHealth,
};
use tuneloop_core::pin::{PinKey, PinTable};
use tuneloop_core::pricing::CacheTtl;
use tuneloop_core::routing::{
    Basis, Classification, Incumbent, ModelFacts, Models, PinLookup, Probe, Route, RouteReason,
    Routing,
};
use tuneloop_core::turn::Turn;
use tuneloop_core::{peek, Registry, Resolved};

use crate::auth::{ApiKey, ClientCredential, KeySet, GATEWAY_KEY_HEADER};
use crate::capture::{now_ms, Capture, CaptureBody, Captured, InFlight, Timings};
use crate::client::TransportClient;
use crate::error::{bad_request, forbidden, not_found, not_implemented, upstream_unreachable};
use crate::forward::{self, Outbound, Relay};
use crate::headers::{downstream_headers, upstream_headers, CredentialPlan};
use crate::orgs::{OrgRuntime, Orgs, Routed};
use tuneloop_core::catalog::ProviderType;
use tuneloop_core::config::{Billing, Credential, Transport};
use tuneloop_core::record::{plan_state, recovers_at_ms, redact_headers_with, PlanState};
use tuneloop_core::translate::{self, Encoder, Upstream};
use tuneloop_core::{bedrock as bedrock_req, sigv4};

#[derive(Clone)]
pub struct AppState {
    /// Every organization this gateway serves, and what each one is configured
    /// to do.
    ///
    /// The registry, the tier ladder and the classifier used to live here, one
    /// of each for the whole process. They are per-tenant facts and they moved
    /// behind this map: a handler reaches them through `key.org`, having been
    /// handed exactly the one the presented key belongs to. Nothing in a
    /// handler can name an organization it was not given, because there is no
    /// way to ask this map a question without an org id and the only source of
    /// one is the extractor.
    pub orgs: Orgs,
    /// What each lineage is already running on. Shared with the capture task,
    /// which writes and refreshes what this reads: R3 splits the two halves
    /// across the seam, so that the read happens where it is acted on and the
    /// write happens where §8 requires it — after a dispatch that succeeded.
    pub pins: Arc<dyn PinTable>,
    /// What prefixes each model is holding. Shared with the capture task, which
    /// writes what this reads — and R5 is the milestone that makes the request
    /// path a reader: §2 prices a downgrade against the incumbent's live cache,
    /// so `Warmth` moved from a thing the shadow recorded to a thing a decision
    /// is made of.
    pub prefixes: Arc<dyn PrefixTable>,
    pub client: TransportClient,
    pub keys: KeySet,
    /// The recorder. `None` disables capture entirely.
    pub capture: Option<Capture>,
    /// Which tier options are believed unable to serve right now.
    ///
    /// In-process rather than shared, unlike the two tables above, and
    /// `tier-fallback.md` §3.12 is why: a pin is per-lineage and must survive a
    /// pod moving, while this is a handful of model ids that every pod would
    /// converge on within one request. Keeping it local is what keeps the
    /// inheriting path free of a third round trip.
    pub health: Arc<LocalHealth>,
    /// The bearer the control plane presents to `/internal/config/*`, derived
    /// from `TUNELOOP_CONFIG_KEY` (see [`ConfigKey::derive_token`]).
    ///
    /// The **token** and not the key. Validation needs to authenticate the
    /// caller and has no business being able to decrypt a credential, and every
    /// handler in this module can reach `AppState`, so putting the master key
    /// here would put it one `?state` away from a `tracing` call.
    pub validator_token: Arc<str>,
    /// The blob store the capture writer fills, for the control plane to read
    /// through `/internal/blobs/:digest`: a session reference's patches and a
    /// study run's outputs, which mining stores there (docs/internal/studies.md). `None`
    /// where there is none to read, as in most tests.
    pub blobs: Option<Arc<AnyBlobStore>>,
}

/// The domain-separating label for the validator's bearer token. Changing it
/// invalidates every control plane's token at once, which is the intended way
/// to retire a compromised one without rotating the master key.
pub const VALIDATOR_TOKEN_LABEL: &str = "tuneloop-validator-v1";

impl FromRef<AppState> for KeySet {
    fn from_ref(state: &AppState) -> Self {
        state.keys.clone()
    }
}

impl FromRef<AppState> for Orgs {
    fn from_ref(state: &AppState) -> Self {
        state.orgs.clone()
    }
}

#[cfg(test)]
pub fn router(state: AppState) -> Router {
    router_inner(state, None)
}

pub fn router_with_reconcile(
    state: AppState,
    reconcile: crate::reconcile::ReconcileTrigger,
) -> Router {
    router_inner(state, Some(reconcile))
}

fn router_inner(state: AppState, reconcile: Option<crate::reconcile::ReconcileTrigger>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/messages", post(messages))
        .route("/v1/messages/count_tokens", post(count_tokens))
        // Codex speaks this one. Its `base_url` already ends in `/v1`, so it
        // arrives here exactly as written.
        .route("/v1/responses", post(responses))
        .route("/v1/models", get(models))
        .route("/v1beta/models", get(gemini_models))
        .route(
            "/v1beta/models/{*target}",
            get(gemini_get_model).post(gemini_post_model),
        )
        .route("/v1/route", get(route))
        // The control plane's calls. Not part of the data plane: they
        // carry no organization, touch no store, and answer from the document
        // in front of them.
        .route("/internal/config/validate", post(validate_config))
        .route("/internal/config/vocabulary", get(config_vocabulary))
        .route("/internal/config/parse", post(parse_config_source))
        .route("/internal/config/convert", post(convert_config))
        .route("/internal/config/reconcile", post(reconcile_now))
        // What calls cost by the price table: an imported session's.
        .route("/internal/price", post(price_calls))
        // One read from a custom provider's gateway, for its model list.
        .route("/internal/custom/fetch", post(fetch_custom))
        // The control plane's reads of what mining stored: a frozen task's
        // patch, its recorded calls' inputs and outputs.
        .route("/internal/blobs/{digest}", get(read_blob))
        .fallback(catch_all)
        .layer(axum::Extension(reconcile))
        // axum defaults to a 2MB body limit. Claude Code request bodies pass
        // that routinely, so this would fail on roughly request one.
        .layer(DefaultBodyLimit::disable())
        .with_state(state)
}

/// Wake the reconcile loop immediately so a configuration publish, routing
/// draft or newly minted key takes effect without waiting out the 30-second
/// schedule. `Store` and `ConfigKey` remain inside the background task alone;
/// `AppState` never holds them.
async fn reconcile_now(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::Extension(reconcile): axum::Extension<Option<crate::reconcile::ReconcileTrigger>>,
) -> Response {
    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    let Some(trigger) = reconcile else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            crate::error::api_error("api_error", "this gateway has no reconcile loop"),
        )
            .into_response();
    };
    if !trigger.now().await {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            crate::error::api_error("api_error", "the reconcile loop is no longer running"),
        )
            .into_response();
    }
    axum::Json(serde_json::json!({ "ok": true })).into_response()
}

/// Check a candidate configuration, for the control plane.
///
/// **The authority, and deliberately in this binary.** The checks are ~15
/// invariants that depend on nothing but the document -- a model may appear in
/// at most one tier, overlapping rules must be comparable, `effort:` on a tier
/// option parses only to be refused -- and the control plane could reimplement
/// them in TypeScript. Two implementations would eventually disagree about what
/// one tenant's configuration means, and the disagreement would surface as a
/// snapshot the control plane accepted and the gateway then refused, thirty
/// seconds later, in a log nobody is reading. Calling the same function the
/// gateway loads with makes drift structurally impossible rather than merely
/// discouraged.
///
/// It is a *pure function of the body*: no organization, no store, no master
/// key. That is what `tuneloop_core::config::structural_opener` buys, and it is
/// why this route sits outside the data plane's auth entirely.
///
/// Authenticated all the same. Compiling globs to ranked regexes is real work,
/// and an unauthenticated endpoint that does it on request is a lever anyone
/// who can reach the port may pull. The bearer is derived from the master key
/// both processes already hold, so there is no second secret to distribute --
/// and no deployment that ends up running without one.
async fn validate_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    let document: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => return bad_request(&format!("the request body is not JSON: {error}")),
    };
    // `{ "compiled": <document> }`, so the request can grow a sibling field --
    // a version label, a dry-run flag -- without the body's shape changing
    // meaning.
    let candidate = match document.get("compiled") {
        Some(candidate) => candidate.clone(),
        None => return bad_request("the request body needs a `compiled` field"),
    };
    axum::Json(tuneloop_core::validate::validate(candidate)).into_response()
}

/// YAML source to the document the other two endpoints speak.
///
/// **The control plane does not parse YAML**, and this is why it does not have
/// to. A configuration file has to mean the same thing whether it is published
/// with `router publish --config` or pasted into a browser, and two parsers in
/// two languages agreeing about duplicate keys, about `no` as a boolean, and
/// about what counts as a number is a property to be tested rather than
/// assumed. `parse_source` is the one parser; this is the door to it.
///
/// It hands back the document *as written*, not a parsed `Config`. Parsing
/// into `Config` here would throw away what the caller most needs -- a
/// misspelled capability is absorbed by `ModelSpec`'s flattened map rather
/// than refused, and the five `*_env` fields a pre-R5 file still carries would
/// fail the whole document on the first of them rather than being reported as
/// the credentials they are. Both are the caller's to answer, and it can only
/// answer them if it gets the keys.
///
/// A refusal is a 400 carrying the line and column, because the thing on the
/// other end is a textarea with a caret to put somewhere.
async fn parse_config_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    let request: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => return bad_request(&format!("the request body is not JSON: {error}")),
    };
    // `{ "source": "<yaml>" }`, for the same reason `validate` takes
    // `{ "compiled": .. }`: the body can grow a sibling without its shape
    // changing meaning.
    let Some(source) = request.get("source").and_then(|v| v.as_str()) else {
        return bad_request("the request body needs a `source` field holding the document");
    };
    match tuneloop_core::validate::parse_source(source) {
        Ok(document) => axum::Json(serde_json::json!({ "document": document })).into_response(),
        // Not `bad_request`: that shape is the upstream-style `{error: {...}}`
        // a proxied client expects, and this caller is the control plane, which
        // renders the location beside a line of somebody's YAML.
        Err(error) => (
            http::StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({ "error": error.message, "location": error.location })),
        )
            .into_response(),
    }
}

/// A parsed document with its untyped providers converted to types.
///
/// The import tool's second step, after `parse`: a file written before
/// provider types existed spells every provider out by hand, and recognising
/// which type each one is needs the catalog, which only this binary has. See
/// `tuneloop_core::convert`. A provider no type matches is a 422 naming the
/// nearest types, and a document with nothing untyped comes back unchanged.
async fn convert_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    let request: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => return bad_request(&format!("the request body is not JSON: {error}")),
    };
    let Some(document) = request.get("document") else {
        return bad_request("the request body needs a `document` field");
    };
    match tuneloop_core::convert::convert(document.clone()) {
        Ok(converted) => axum::Json(serde_json::json!({
            "document": converted.document,
            "notes": converted.notes,
        }))
        .into_response(),
        Err(error) => (
            http::StatusCode::UNPROCESSABLE_ENTITY,
            axum::Json(serde_json::json!({ "error": error.to_string(), "path": error.path() })),
        )
            .into_response(),
    }
}

/// One GET from a custom provider's gateway, for the control plane's model
/// list (docs/internal/custom-providers.md, "Listing models").
///
/// Here rather than in the control plane so a custom address is held to one
/// rule, enforced once: the request goes out on the pool custom providers
/// use, under the same [`crate::client::CustomReach`]. The address, the auth
/// header and the fixed headers are checked by compiling them as a custom
/// provider, so this accepts exactly what publish would.
///
/// The key, when there is one, arrives in the clear on this internal call and
/// goes no further than the request it authenticates. Answers the upstream's
/// status and its body when that is JSON; a refusal of the address, or no
/// answer at all, is a `problem`.
async fn fetch_custom(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    #[derive(serde::Deserialize)]
    struct Fetch {
        base_url: String,
        path: String,
        #[serde(default)]
        auth_header: Option<String>,
        #[serde(default)]
        headers: Option<serde_json::Map<String, serde_json::Value>>,
        #[serde(default)]
        api_key: Option<String>,
    }
    /// The longest model list read, which OpenRouter's is far inside.
    const LIMIT: usize = 32 * 1024 * 1024;

    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    let asked: Fetch = match serde_json::from_slice(&body) {
        Ok(asked) => asked,
        Err(error) => return bad_request(&format!("the request body is not a fetch: {error}")),
    };
    let path_ok = asked.path.starts_with('/')
        && asked
            .path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-_.?=&".contains(&b));
    if !path_ok {
        return bad_request("`path` must be a path on the gateway, like /v1/models");
    }
    let problem = |problem: String| {
        axum::Json(serde_json::json!({ "status": null, "body": null, "problem": problem }))
            .into_response()
    };

    let mut provider = serde_json::json!({
        "id": "probe",
        "type": "custom",
        "base_url": asked.base_url,
        "wires": ["openai_responses"],
        "models": ["probe"],
    });
    if let Some(name) = &asked.auth_header {
        provider["auth_header"] = serde_json::json!(name);
    }
    if let Some(fixed) = &asked.headers {
        provider["headers"] = serde_json::Value::Object(fixed.clone());
    }
    let compiled =
        match tuneloop_core::compile::compile(serde_json::json!({ "providers": [provider] })) {
            Ok(compiled) => compiled,
            Err(error) => {
                return (
                    http::StatusCode::UNPROCESSABLE_ENTITY,
                    axum::Json(serde_json::json!({ "error": error.to_string() })),
                )
                    .into_response()
            }
        };
    let resolved = tuneloop_core::Config::from_json(compiled.document)
        .ok()
        .and_then(|config| {
            let providers = config
                .clone()
                .resolve(&tuneloop_core::config::structural_opener())
                .ok()?;
            config.registry(providers).ok()
        })
        .and_then(|registry| registry.resolve("probe/probe", Wire::OpenaiResponses).ok());
    let Some(mut resolved) = resolved else {
        return problem("the gateway's address could not be read as a provider".into());
    };
    resolved.credential = match asked.api_key.filter(|key| !key.is_empty()) {
        Some(key) => Credential::ApiKey(key),
        None => Credential::None,
    };

    let uri = match Outbound::uri_for(&resolved.base_url, &asked.path) {
        Ok(uri) => uri,
        Err(error) => return problem(error.to_string()),
    };
    if let Some(refused) = state.client.refuses_custom(&uri) {
        return problem(refused);
    }
    let plan = match &resolved.custom.auth_header {
        Some(name) => CredentialPlan::ProviderHeader(&resolved.credential, name),
        None => CredentialPlan::ProviderBearer(&resolved.credential),
    };
    let mut outbound = upstream_headers(
        &HeaderMap::new(),
        plan,
        resolved.wire,
        &resolved.capabilities,
    );
    crate::headers::apply_fixed(&mut outbound, &resolved.custom.headers);
    outbound.insert(
        http::header::ACCEPT,
        http::HeaderValue::from_static("application/json"),
    );
    let mut request = http::Request::builder().method(http::Method::GET).uri(uri);
    if let Some(slot) = request.headers_mut() {
        *slot = outbound;
    }
    let Ok(request) = request.body(http_body_util::Full::new(Bytes::new())) else {
        return problem("the request could not be built".into());
    };
    let response = match tokio::time::timeout(
        std::time::Duration::from_secs(20),
        state.client.request_custom(request),
    )
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => return problem(format!("the gateway did not answer: {error}")),
        Err(_) => return problem("the gateway did not answer within 20 s".into()),
    };
    let status = response.status().as_u16();
    let bytes = match http_body_util::Limited::new(response.into_body(), LIMIT)
        .collect()
        .await
    {
        Ok(collected) => collected.to_bytes(),
        Err(error) => return problem(format!("reading the gateway's answer: {error}")),
    };
    let parsed: Option<serde_json::Value> = serde_json::from_slice(&bytes).ok();
    axum::Json(serde_json::json!({
        "status": status,
        "problem": parsed.is_none().then(|| "the answer was not JSON".to_string()),
        "body": parsed,
    }))
    .into_response()
}

/// Every closed set the editing UI has to offer exactly.
///
/// `TaskType`, `Complexity` and `HarnessPrompt` are Rust enums that rule
/// validation is written against. A form offering a name this binary does not
/// know produces a configuration that reads as configured and routes nothing,
/// which is exactly what `UnknownTaskType` refuses -- so the form is served its
/// options by the thing that will judge them.
/// What calls cost, each named by its model alone, for the control plane: an
/// imported session's (docs/internal/local-session-import.md, piece 4), whose
/// transcript records each reply's model and tokens and no price.
///
/// **The control plane holds no price table**, for the reason it holds no YAML
/// parser: a captured session and an imported one are priced by one table and
/// one lookup (`pricing::price_of_model`), so a study's estimate weighs them
/// alike. A model the table can't price answers `usd: null`, never zero.
async fn price_calls(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    #[derive(serde::Deserialize, Default)]
    #[serde(rename_all = "camelCase", default)]
    struct Usage {
        input: u64,
        output: u64,
        cache_read: u64,
        cache_create_5m: u64,
        cache_create_1h: u64,
    }
    #[derive(serde::Deserialize)]
    struct Call {
        model: String,
        #[serde(default)]
        usage: Usage,
    }
    #[derive(serde::Deserialize)]
    struct Calls {
        calls: Vec<Call>,
    }

    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    let asked: Calls = match serde_json::from_slice(&body) {
        Ok(asked) => asked,
        Err(error) => {
            return bad_request(&format!(
                "the request body is not `{{calls: [{{model, usage}}]}}`: {error}"
            ))
        }
    };
    let calls: Vec<serde_json::Value> = asked
        .calls
        .iter()
        .map(|call| {
            let u = &call.usage;
            let tokens = tuneloop_core::pricing::Tokens {
                input: u.input,
                output: u.output,
                cache_read: u.cache_read,
                cache_creation_total: u.cache_create_5m + u.cache_create_1h,
                cache_creation_5m: u.cache_create_5m,
                cache_creation_1h: u.cache_create_1h,
            };
            let usd = tuneloop_core::pricing::price_of_model(&call.model)
                .map(|price| tuneloop_core::pricing::usd_at(&price, tokens));
            serde_json::json!({ "usd": usd })
        })
        .collect();
    axum::Json(serde_json::json!({
        "calls": calls,
        "tableVersion": tuneloop_core::pricing::PRICE_TABLE_VERSION,
    }))
    .into_response()
}

async fn config_vocabulary(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    axum::Json(tuneloop_core::validate::vocabulary()).into_response()
}

/// One blob, by its sha256, decompressed, for the control plane
/// (docs/internal/studies.md): a session reference's patch, or a study run's output,
/// which mining stores here and the Benchmarks pages show.
///
/// **Anyone holding the token reads any blob.** Blobs are addressed by content,
/// not by organization, so the gateway cannot scope a read; the control plane
/// does, asking only for digests its own organization's rows name. Only a
/// digest is a name: the local store builds a path from it.
async fn read_blob(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Path(digest): axum::extract::Path<String>,
) -> Response {
    if let Some(refusal) = internal_caller(&state, &headers) {
        return refusal;
    }
    let is_digest = digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !is_digest {
        return bad_request("a blob is named by its sha256, in lowercase hex");
    }
    let Some(blobs) = state.blobs.as_ref() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            crate::error::api_error("api_error", "this gateway has no blob store to read"),
        )
            .into_response();
    };
    match blobs.get(&BlobRef::from_digest(digest)).await {
        Ok(bytes) => (
            [(http::header::CONTENT_TYPE, "application/octet-stream")],
            bytes,
        )
            .into_response(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => not_found("no such blob"),
        Err(e) => {
            tracing::warn!(error = %e, "reading a blob for the control plane failed");
            upstream_unreachable("the blob store could not be read")
        }
    }
}

/// The refusal for a caller that does not hold the derived validator token, or
/// `None` when it does.
///
/// Constant-time, and over a SHA-256 of each side rather than the presented
/// bytes: hashing first makes the comparison independent of length, so a
/// timing signal cannot even reveal how long a guess was. The same reasoning
/// `routes/ingest.ts` writes down on the control-plane side.
/// `Option<Response>` rather than `Result<(), Response>`: an axum `Response`
/// is large enough that clippy objects to it as an `Err` variant, and "the
/// refusal, if there is one" is what the call sites actually read.
fn internal_caller(state: &AppState, headers: &HeaderMap) -> Option<Response> {
    use sha2::{Digest, Sha256};
    use subtle::ConstantTimeEq;

    let presented = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or("")
        .trim();
    let a = Sha256::digest(presented.as_bytes());
    let b = Sha256::digest(state.validator_token.as_bytes());
    if bool::from(a.ct_eq(&b)) {
        return None;
    }
    Some(
        (
            StatusCode::UNAUTHORIZED,
            crate::error::api_error(
                "authentication_error",
                "this endpoint is for the control plane; present the token derived from \
                 $TUNELOOP_CONFIG_KEY",
            ),
        )
            .into_response(),
    )
}

/// Health, plus the one number that must never be quietly nonzero.
///
/// A dropped trace is a lost eval sample, so it is surfaced where a monitor
/// will see it rather than left in a log line someone has to go looking for.
async fn healthz(State(state): State<AppState>) -> Response {
    let dropped = state.capture.as_ref().map(|c| c.dropped()).unwrap_or(0);
    // How much is currently being routed around -- counted, never enumerated.
    //
    // Not part of `status`: an option in cooldown is this gateway working, not
    // failing. But it is the first thing to look at when traffic has moved off
    // the model someone expected, and since a cooldown can now be hours long --
    // a subscription window states its own reset -- "wait a minute and try
    // again" stopped being a reliable way to find out.
    //
    // **This used to list the models, and that was a leak waiting for a second
    // organization.** The memo holds every tenant's cooldowns, so the list named
    // which orgs were in trouble and on which models, to anyone who could reach
    // the port -- no gateway key required. The endpoint already withholds the
    // caller prefix for exactly this reason, so enumerating here contradicted an
    // invariant this handler had already stated about itself.
    //
    // Counts keep what an operator actually comes here for -- is anything being
    // routed around, and is it one tenant or the whole gateway -- and a count
    // cannot name a model, a tenant or a caller. Which models are down is a
    // question only a caller authenticated as that tenant may ask, and there is
    // no endpoint that answers it today.
    let down = state.health.down(now_ms());
    let orgs_degraded: HashSet<&str> = down.iter().map(|d| d.tenant.as_str()).collect();
    // The other kind of trouble, and a different one: `orgs_degraded` counts
    // organizations routing around a model that refused, which is the system
    // working. These count organizations whose *configuration* is the problem —
    // `orgs_refusing` is how many are getting a 503, and `orgs_stale` is how
    // many are serving a previous snapshot because their latest one would not
    // load. Without the second number a rollback is invisible: an organization
    // running happily on version 3 because version 4 was malformed looks
    // exactly like one running happily on version 4.
    //
    // Counts, for the same reason as above. Which organization is stale is a
    // question this unauthenticated endpoint must not answer.
    let orgs = state.orgs.counts();
    axum::Json(serde_json::json!({
        "status": if dropped == 0 && orgs.broken == 0 { "ok" } else { "degraded" },
        "capture": if state.capture.is_some() { "on" } else { "off" },
        "traces_dropped": dropped,
        "models_down": down.len(),
        "orgs_degraded": orgs_degraded.len(),
        "orgs_serving": orgs.live + orgs.stale,
        "orgs_stale": orgs.stale,
        "orgs_refusing": orgs.broken,
    }))
    .into_response()
}

/// `GET /v1/models`, served from our own registry rather than proxied, so the
/// client's picker shows what this gateway actually offers.
///
/// Anthropic and OpenAI disagree about the shape of this response and share the
/// path, so we emit a superset: each entry carries both vocabularies and each
/// client reads the half it understands.
///
/// An entry whose model declares its window carries it as `max_input_tokens`.
/// Claude Code ignores it and reads the window from the id (`[1m]`); task
/// replay reads it to size the history it gives a candidate.
async fn models(key: ApiKey) -> Response {
    let registry = &key.org.registry;
    // A key's drafts follow the routed id, in both of its spellings, and are
    // listed to that key alone: Claude Code's `/model` picker reads this, and
    // a draft listed to everyone would be offered to every developer.
    let drafts = key
        .org
        .draft_ids_for(&key.key_id)
        .flat_map(|id| [id.to_string(), format!("{id}[1m]")]);
    let entries: Vec<_> = registry
        .advertised_models()
        .into_iter()
        .chain(drafts)
        .map(|id| {
            let mut entry = serde_json::json!({
                "id": id,
                "type": "model",
                "object": "model",
                "display_name": id,
                "created": 0,
                "created_at": "1970-01-01T00:00:00Z",
                "owned_by": "tuneloop-router",
            });
            if let Some(window) = registry.capabilities(&id).max_input_tokens {
                entry["max_input_tokens"] = window.into();
            }
            entry
        })
        .collect();

    axum::Json(serde_json::json!({
        "data": entries,
        "object": "list",
        "has_more": false,
    }))
    .into_response()
}

fn gemini_model_entry(registry: &Registry, id: &str, context_1m: bool) -> serde_json::Value {
    let caps = registry.capabilities(id);
    let default_window = if context_1m { 1_000_000 } else { 200_000 };
    let input_limit = caps.max_input_tokens.unwrap_or(default_window);
    serde_json::json!({
        "name": format!("models/{id}"),
        "baseModelId": id,
        "version": "001",
        "displayName": id,
        "description": format!("{id} via Tuneloop Router"),
        "inputTokenLimit": input_limit,
        "outputTokenLimit": 65_535_u64,
        "thinking": true,
        "supportedGenerationMethods": [
            "generateContent",
            "streamGenerateContent",
            "countTokens",
        ],
    })
}

/// `GET /v1beta/models`, served from our registry in Google GenAI (`v1beta`)
/// `Model` shape so Antigravity and `google-genai` clients discover every
/// catalog and routed model the gateway serves.
///
/// Routed models come first: the organization's, then this key's drafts, then
/// the rest in [`Registry::advertised_models`]' order. Antigravity keeps the
/// first 32 models a gateway lists and drops the others without an error, and
/// `advertised_models` puts the routed id last, for Claude Code's `/model`.
async fn gemini_models(key: ApiKey) -> Response {
    let registry = &key.org.registry;
    let routed = registry.routed_model().map(str::to_string);
    let drafts = key.org.draft_ids_for(&key.key_id).map(str::to_string);
    let mut ordered: Vec<String> = Vec::new();
    let mut is_1m: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    let listed = routed
        .into_iter()
        .chain(drafts)
        .chain(registry.advertised_models());
    for advertised in listed {
        let (base, has_1m) = match advertised.strip_suffix("[1m]") {
            Some(stripped) => (stripped.to_string(), true),
            None => (advertised, false),
        };
        match is_1m.get_mut(&base) {
            Some(flag) => *flag |= has_1m,
            None => {
                is_1m.insert(base.clone(), has_1m);
                ordered.push(base);
            }
        }
    }
    let models: Vec<_> = ordered
        .into_iter()
        .map(|id| {
            let c1m = is_1m.get(&id).copied().unwrap_or(false);
            gemini_model_entry(registry, &id, c1m)
        })
        .collect();

    axum::Json(serde_json::json!({
        "models": models,
    }))
    .into_response()
}

async fn gemini_get_model(key: ApiKey, OriginalUri(uri): OriginalUri) -> Response {
    let Some(raw_id) = uri
        .path()
        .strip_prefix("/v1beta/models/")
        .filter(|s| !s.is_empty())
    else {
        return not_found("missing model name");
    };
    let decoded = tuneloop_core::gemini::decode_model_id(raw_id);
    let id = decoded.as_ref();
    let c1m = key
        .org
        .registry
        .advertised_models()
        .iter()
        .any(|m| m.strip_suffix("[1m]") == Some(id));
    if key.org.routing_for(&key.key_id, id).is_some()
        || key
            .org
            .registry
            .resolve(id, Wire::GeminiGenerateContent)
            .is_ok()
    {
        return axum::Json(gemini_model_entry(&key.org.registry, id, c1m)).into_response();
    }
    match key.org.registry.resolve(id, Wire::GeminiGenerateContent) {
        Ok(_) => axum::Json(gemini_model_entry(&key.org.registry, id, c1m)).into_response(),
        Err(error) => not_found(&error.to_string()),
    }
}

async fn gemini_post_model(
    State(state): State<AppState>,
    key: ApiKey,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let timings = Timings::start();
    let Some((model, action)) = tuneloop_core::gemini::parse_model_action(uri.path()) else {
        return catch_all(State(state), key, Method::POST, OriginalUri(uri)).await;
    };
    let model = model.into_owned();
    match action {
        tuneloop_core::gemini::GeminiAction::CountTokens => {
            gemini_count_tokens(state, key, uri, headers, body, model, timings).await
        }
        tuneloop_core::gemini::GeminiAction::GenerateContent
        | tuneloop_core::gemini::GeminiAction::StreamGenerateContent => {
            proxy(
                state,
                key,
                Method::POST,
                &uri,
                headers,
                body,
                Wire::GeminiGenerateContent,
                Some(model),
                timings,
            )
            .await
        }
    }
}

async fn gemini_count_tokens(
    state: AppState,
    key: ApiKey,
    uri: http::Uri,
    headers: HeaderMap,
    body: Bytes,
    model: String,
    timings: Timings,
) -> Response {
    if model.contains('*') {
        return bad_request(&format!(
            "`{model}` is a routing pattern, not a model. Pick a concrete model \
             (see GET /v1beta/models)."
        ));
    }

    let mut in_flight = InFlight::begin_with_sensitive(
        &key.org_id,
        &key.key_id,
        &key.prefix,
        Method::POST.as_str(),
        uri.path(),
        &headers,
        Arc::clone(key.org.registry.sensitive_headers()),
    );
    in_flight.wire = Wire::GeminiGenerateContent;
    in_flight.model_requested = Some(model.clone());
    in_flight.health_cooldown_ms = key.org.health_cooldown_ms();
    in_flight.config_version = key.org.version;

    let route = match key.org.routing_for(&key.key_id, &model) {
        Some(Routed { routing, draft }) => {
            in_flight.routing_draft = draft.map(str::to_string);
            if in_flight.lineage.is_anonymous() {
                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&body) {
                    in_flight.enrich_from_gemini_value(&value);
                }
            }
            let (pin, sized) = read_pin(&*state.pins, &mut in_flight).await;
            let models = RegistryModels::new(
                &key.org.registry,
                &key.org_id,
                Wire::GeminiGenerateContent,
                state.health.as_ref(),
                caller_of(&key),
            );
            let mut demands = Demands::default();
            demands.sized_at_least(tokens_from_bytes(body.len()));
            if let Some(tokens) = sized {
                demands.sized_at_least(tokens);
            }
            Some(routing.resolve(Basis::Inherited(pin), &models, &demands))
        }
        _ => None,
    };
    let serving = route.as_ref().map_or(model.as_str(), |r| r.model.as_str());

    let resolved = match key
        .org
        .registry
        .resolve(serving, Wire::GeminiGenerateContent)
    {
        Ok(resolved) => resolved,
        Err(error) => return not_found(&error.to_string()),
    };
    in_flight.record_route(route);

    let attempt = relay(
        &state,
        &resolved,
        in_flight,
        key.client_credential,
        key.org.version,
        &Method::POST,
        &uri,
        &headers,
        body,
        timings,
    )
    .await;
    match attempt {
        Attempt::Done(response) => response,
        Attempt::Refused(refused) => refused_upstream(state.capture.as_ref(), *refused),
    }
}

/// What the statusline asks about: one lineage, named by the caller.
#[derive(serde::Deserialize)]
struct RouteQuery {
    session_id: String,
    /// The subagent half of the lineage. Absent (or blank — see `route`)
    /// means the main thread, which is what every caller asked about before
    /// this field existed.
    agent_id: Option<String>,
}

/// `GET /v1/route?session_id=…&agent_id=…` — what this lineage is running on.
///
/// `agent_id` names a subagent's own pin, the same second half of the key
/// `Lineage` reads off `x-claude-code-agent-id` on the proxy path. Omitted or
/// blank, it names the main thread — additive over the v1 that only asked
/// about that thread, per §3.10: the caller still has to *state* which
/// subagent it means, never enumerate them, so this stays "check a lineage
/// you're in" rather than "list what's running."
///
/// A read path over state that already exists, not a new fact: the pin is
/// written by the capture task after a dispatch that succeeded, and this is the
/// only way the machine running the harness can reach it. Redis and Postgres
/// are headless inside the cluster, so HTTP to the gateway is the whole of the
/// path.
///
/// **It answers "what the next call inherits", not "what just served."** The
/// capture task writes the pin after the response, so there is a window in
/// which this returns the previous decision. That is a lag of one turn, and it
/// is why the rendered line is captioned as a standing state rather than as a
/// receipt.
///
/// One key, no scan. [`PinTable`] offers only `read` and `write`, and this adds
/// nothing: the gateway is single-tenant with a shared key set, so any valid key
/// could otherwise enumerate what everyone on the team is running. "You can
/// check a session you are in" and "you can list the team's sessions" are
/// different capabilities, and only the first is wanted here.
async fn route(
    State(state): State<AppState>,
    Query(params): Query<RouteQuery>,
    key: ApiKey,
) -> Response {
    if params.session_id.is_empty() {
        // `Lineage::read` would fold this into the anonymous lineage — the one
        // bucket every client that states no identity shares — and answering
        // from it would show a developer a decision some smoke test took.
        return bad_request("`session_id` must name a session");
    }

    // Blank folds to absent, the same rule `Lineage::read` applies to the
    // header this mirrors: a caller that sends `agent_id=` is asking about
    // the main thread, not about some lineage keyed on the empty string.
    let agent_id = params.agent_id.filter(|value| !value.is_empty());
    let lineage = tuneloop_core::lineage::Lineage {
        session_id: Some(params.session_id),
        agent_id,
    };
    let pin_key = PinKey::new(&key.org_id, &lineage);

    let pin = match state.pins.read(&pin_key, now_ms()).await {
        Ok(Some(pin)) => pin,
        // A miss is an answer. The pin expiring *means* the next request
        // decides afresh, so naming the last model we happened to remember
        // would be the one dishonest thing this endpoint could do.
        Ok(None) => return route_state("no_decision"),
        Err(error) => {
            // Distinct from a miss for the reason `PinTable::read` gives: "we
            // don't know" and "there is nothing" are different lines.
            tracing::warn!(%error, "pin table unavailable on read; reporting no answer");
            return route_state("unavailable");
        }
    };

    // Derived here, never stored. A rank is a config fact, and a pin outliving
    // a config edit would name a position that no longer means what it did.
    //
    // `position` and `of` travel together: the model's place among the
    // distinct rank prices the configuration names, cheapest first, so the
    // caller colours by position against the prices it is actually on rather
    // than by a number whose scale it would have to know. Two models at one
    // price share a position.
    let rank = key.org.routing.as_ref().and_then(|routing| {
        let (position, of) = routing.rank_position(&pin.model)?;
        Some(serde_json::json!({ "position": position, "of": of }))
    });

    axum::Json(serde_json::json!({
        "model": pin.model,
        // Top-level aliases, kept although the columns they were named for are
        // gone: the statusline scripts read these names, and those scripts
        // live on developer machines outside the deploy cycle (signals.md §9).
        // `signals` below is the whole answer.
        "task_type": pin.label("task_type"),
        "predicted_complexity": pin.label("complexity"),
        "signals": pin.signals,
        // `null` rather than absent: a model no list names is the honest
        // answer (`rank_position` says so), and the renderer must show a line
        // with no rank rather than invent one for it.
        "rank": rank,
        // Always null since there are no tiers (docs/internal/tierless-routing.md). Kept
        // for the statuslines on developer machines, outside the deploy cycle:
        // null is a shape they already render, as a line with no tier.
        "tier": serde_json::Value::Null,
        "state": "pinned",
    }))
    .into_response()
}

/// The shapes with nothing to report. Every field the pinned case carries is
/// present and null, so a reader never has to tell "absent" from "unset".
fn route_state(state: &str) -> Response {
    axum::Json(serde_json::json!({
        "model": serde_json::Value::Null,
        "task_type": serde_json::Value::Null,
        "predicted_complexity": serde_json::Value::Null,
        "signals": serde_json::Value::Null,
        "rank": serde_json::Value::Null,
        "tier": serde_json::Value::Null,
        "state": state,
    }))
    .into_response()
}

async fn messages(
    State(state): State<AppState>,
    key: ApiKey,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    proxy(
        state,
        key,
        Method::POST,
        &uri,
        headers,
        body,
        Wire::AnthropicMessages,
        None,
        Timings::start(),
    )
    .await
}

/// Claude Code calls this internally and degrades without it.
///
/// When the resolved model uses Bedrock InvokeModel, this hits the separate
/// CountTokens API (`/model/{id}/count-tokens`) — the two are different endpoints
/// with different body and response shapes. Other models go through [`relay`],
/// which refuses it for a model served over another protocol before sending
/// upstream: translation only converts a generation, and has no count to
/// convert this into.
///
/// It calls [`relay`] rather than going back through [`proxy`], and that is a
/// correctness point rather than a tidiness one. `proxy` is a prologue and a
/// `relay`, and the prologue's job is to take a routing decision — so routing
/// through it would read the pin a second time on the endpoint Claude Code
/// calls most, and would then hand the body to `route_auto`, which would read
/// the whole conversation as a fresh developer ask. Both are avoided by
/// deciding once, here, where the rule is stated.
async fn count_tokens(
    State(state): State<AppState>,
    key: ApiKey,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let timings = Timings::start();
    let Some(model) = requested_model(&body) else {
        return bad_request("request body is not a JSON object with a top-level `model` string");
    };

    if model.contains('*') {
        return bad_request(&format!(
            "`{model}` is a routing pattern, not a model. Pick a concrete model \
             (see GET /v1/models); if this was saved as your default, run /model and choose again."
        ));
    }

    // Claude Code calls this constantly, with the routed id in the body like
    // any other request. Without the same interception it would resolve
    // `tuneloop-auto` against the registry, find nothing, and 404 -- and the
    // client degrades quietly when this endpoint stops answering.
    //
    // **It inherits, always, and never reads the turn** (§5). The body carries
    // the whole conversation and would read as a fresh developer ask, so a
    // router that treated it as one would decide from a request nobody is going
    // to be answered from -- and Claude Code sends several per turn. Counting
    // tokens against the model that is actually going to serve is also the only
    // answer that is *correct*: the client sizes its context from this number
    // and decides when to compact on it.
    //
    // Which is why this is not a parse the endpoint can skip its way around: it
    // needs no turn read, but it does need the pin.
    let mut in_flight = InFlight::begin_with_sensitive(
        &key.org_id,
        &key.key_id,
        &key.prefix,
        Method::POST.as_str(),
        uri.path(),
        &headers,
        Arc::clone(key.org.registry.sensitive_headers()),
    );
    in_flight.wire = Wire::AnthropicMessages;
    in_flight.model_requested = Some(model.clone());
    in_flight.health_cooldown_ms = key.org.health_cooldown_ms();
    in_flight.config_version = key.org.version;

    let route = match key.org.routing_for(&key.key_id, &model) {
        Some(Routed { routing, draft }) => {
            in_flight.routing_draft = draft.map(str::to_string);
            if in_flight.lineage.is_anonymous() {
                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&body) {
                    in_flight.enrich_from_gemini_value(&value);
                }
            }
            let (pin, sized) = read_pin(&*state.pins, &mut in_flight).await;
            let models = RegistryModels::new(
                &key.org.registry,
                &key.org_id,
                Wire::AnthropicMessages,
                state.health.as_ref(),
                caller_of(&key),
            );
            // Sized, though nothing else here reads the body. It has to be: the
            // answer this endpoint gives is what the client compacts on, so
            // counting against a model that could not have held the
            // conversation is the one wrong answer that matters -- and it is
            // free, because both numbers are already in hand. The body is the
            // whole conversation, and the pin carries the last exact count.
            //
            // Only the size, and deliberately no `Demands::of`: that would be
            // the full parse this endpoint exists without, on a request Claude
            // Code sends several of per turn.
            let mut demands = Demands::default();
            demands.sized_at_least(tokens_from_bytes(body.len()));
            if let Some(tokens) = sized {
                demands.sized_at_least(tokens);
            }
            Some(routing.resolve(Basis::Inherited(pin), &models, &demands))
        }
        _ => None,
    };
    let serving = route.as_ref().map_or(model.as_str(), |r| r.model.as_str());

    let resolved = match key.org.registry.resolve(serving, Wire::AnthropicMessages) {
        Ok(resolved) => resolved,
        Err(error) => return not_found(&error.to_string()),
    };
    in_flight.record_route(route);

    // InvokeModel uses Bedrock's CountTokens path. OpenAI-format models go
    // through `relay`, which refuses a count it would have to translate with 501.
    if !resolved.invokes_bedrock() {
        let attempt = relay(
            &state,
            &resolved,
            in_flight,
            key.client_credential,
            key.org.version,
            &Method::POST,
            &uri,
            &headers,
            body,
            timings,
        )
        .await;
        // **This one never fails over** (§4.2), and answering the refusal here
        // is how that is enforced rather than remembered. Claude Code calls
        // this constantly and sizes its context window from the answer, so a
        // failover would pay a prompt-cache rebuild on a request nobody is
        // served from -- and would count tokens against a model that is not
        // going to answer the turn. `carries_a_decision` already excludes it
        // from pinning for the same reason.
        return match attempt {
            Attempt::Done(response) => response,
            Attempt::Refused(refused) => refused_upstream(state.capture.as_ref(), *refused),
        };
    }

    bedrock_count_tokens(state, key, resolved, in_flight, headers, body, timings).await
}

/// Proxy a count_tokens call through to Bedrock's CountTokens API.
///
/// The Bedrock CountTokens endpoint is completely different from InvokeModel:
///
///   POST /model/{modelId}/count-tokens
///   {"input": {"invokeModel": {"body": "<stringified anthropic messages json>"}}}
///   → {"inputTokens": N}
///
/// We take care of the body transform, the separate URL path, SigV4 signing,
/// and then normalise the response back to Anthropic's `{"input_tokens": N}`
/// shape so the client does not know anything changed.
#[allow(clippy::too_many_arguments)]
async fn bedrock_count_tokens(
    state: AppState,
    key: ApiKey,
    resolved: Resolved,
    // Built by `count_tokens`, which has already identified the request and
    // taken the routing decision. Rebuilding it here would re-derive the
    // lineage and, worse, lose the pin read that decision was made from -- the
    // record would then say the router was never consulted.
    mut in_flight: InFlight,
    inbound_headers: HeaderMap,
    body: Bytes,
    mut timings: Timings,
) -> Response {
    in_flight.transport = resolved.transport.to_string();
    in_flight.provider_id = resolved.provider_id.clone();
    // The format this model is served in, per model: Bedrock serves Claude on
    // Anthropic's and GPT on Responses, under one provider and one price list.
    in_flight.upstream_wire = resolved.wire.to_string();
    in_flight.price = Some(price_of(&resolved));
    in_flight.served_model = Some(resolved.gateway_model.clone());
    in_flight.subscription = resolved.billing == Billing::Subscription;
    in_flight.model_upstream = resolved.upstream_model.clone();

    // Transform the body: strip model/stream, inject anthropic_version, wrap
    // in the CountTokens envelope.
    let betas = bedrock_betas(&inbound_headers, &resolved.upstream_model, &body);
    let transformed = match bedrock_req::transform_count_tokens_request(&body, &betas) {
        Ok(t) => {
            if !t.dropped.is_empty() {
                tracing::debug!(
                    dropped = ?t.dropped,
                    "removed fields bedrock count_tokens does not accept"
                );
            }
            t
        }
        Err(error) => return bad_request(&error.to_string()),
    };

    // Bound before the transform shadows `body`. Capture stores whatever we
    // did not generate, so the request side is the client's bytes -- the
    // CountTokens envelope below is our own output, and recording it would put
    // a body we wrote on the trace as if it were evidence. See the same rule,
    // and the same mistake, in `relay`.
    let client_body = body.clone();

    let path = bedrock_req::count_tokens_path(&resolved.upstream_model);
    let body = Bytes::from(transformed.body);

    let uri = match Outbound::uri_for(&resolved.base_url, &path) {
        Ok(uri) => uri,
        Err(error) => return upstream_unreachable(&error.to_string()),
    };

    in_flight.upstream_url = uri.to_string();
    in_flight.request_body = client_body;

    let plan = match credential_plan(&resolved, key.client_credential, key.org.version) {
        Ok(plan) => plan,
        Err(response) => return response,
    };
    if matches!(plan, CredentialPlan::ForwardClient) {
        in_flight.credential_mode = "client";
    }

    let mut headers = upstream_headers(
        &inbound_headers,
        plan,
        resolved.wire,
        &resolved.capabilities,
    );
    drop_refused_betas(&mut headers, &resolved);
    if let Some(response) = sign_bedrock(&mut headers, &resolved, &uri, &path, &body) {
        return response;
    }

    let outbound = Outbound {
        method: http::Method::POST,
        uri,
        headers,
        body,
        custom: false,
    };

    // Read before `in_flight` is moved into the capture record below.
    let served = ServedBy::of(&in_flight);

    match forward::forward(&state.client, outbound, &mut timings).await {
        Ok(relayed) => match relayed {
            Relay::Failed {
                status,
                headers,
                body,
            } => {
                if let Some(capture) = &state.capture {
                    let response_headers = stored_headers(&headers, &in_flight.sensitive_headers);
                    capture.submit(Captured {
                        stream_failure_status: None,
                        in_flight,
                        status: status.as_u16(),
                        error_kind: Some("upstream_error".to_string()),
                        upstream_request_id: request_id(&headers),
                        response_body: body.clone(),
                        response_headers,
                        response_truncated: false,
                        ttft_ms: None,
                        duration_ms: timings.duration_ms(Instant::now()),
                        dispatch_ms: timings.dispatch_ms(),
                        upstream_ttft_ms: None,
                        classifier_ms: timings.classifier_ms(),
                        failover_ms: timings.failover_ms(),
                        // No first byte was ever measured here, same as
                        // `ttft_ms` above: this path either failed or drained a
                        // small JSON body whole.
                        first_byte_at_ms: None,
                        client_aborted: false,
                    });
                }
                build_response(status, &headers, axum::body::Body::from(body), &served)
            }
            Relay::Stream {
                status,
                headers,
                body,
            } => {
                // Drain the full body — CountTokens responses are small JSON
                // (~20 bytes), not a stream.
                let collected = match body.collect().await {
                    Ok(c) => c.to_bytes(),
                    Err(_) => {
                        return upstream_unreachable("reading the count_tokens response");
                    }
                };

                // Normalise: Bedrock returns {"inputTokens": N} but the client
                // expects Anthropic's {"input_tokens": N}. A response we cannot
                // read is an error, not a zero.
                let Some(normalized) = normalize_count_tokens(&collected) else {
                    tracing::warn!(
                        provider = %resolved.provider_id,
                        key = %in_flight.key_prefix,
                        "bedrock count_tokens returned no usable inputTokens"
                    );
                    if let Some(capture) = &state.capture {
                        let response_headers =
                            stored_headers(&headers, &in_flight.sensitive_headers);
                        capture.submit(Captured {
                            stream_failure_status: None,
                            in_flight,
                            status: 502,
                            error_kind: Some("upstream_error".to_string()),
                            upstream_request_id: request_id(&headers),
                            // The upstream's own bytes, which is what makes
                            // this diagnosable after the fact.
                            response_body: collected,
                            response_headers,
                            response_truncated: false,
                            ttft_ms: None,
                            duration_ms: timings.duration_ms(Instant::now()),
                            dispatch_ms: timings.dispatch_ms(),
                            upstream_ttft_ms: None,
                            classifier_ms: timings.classifier_ms(),
                            failover_ms: timings.failover_ms(),
                            // No first byte was ever measured here, same as
                            // `ttft_ms` above: this path either failed or
                            // drained a small JSON body whole.
                            first_byte_at_ms: None,
                            client_aborted: false,
                        });
                    }
                    return upstream_unreachable(
                        "bedrock count_tokens returned no `inputTokens` we could read",
                    );
                };
                // Drop the reference so capture gets the owned Bytes.
                let response_body = normalized.clone();

                if let Some(capture) = &state.capture {
                    let response_headers = stored_headers(&headers, &in_flight.sensitive_headers);
                    capture.submit(Captured {
                        stream_failure_status: None,
                        in_flight,
                        status: status.as_u16(),
                        error_kind: None,
                        upstream_request_id: request_id(&headers),
                        response_body,
                        response_headers,
                        response_truncated: false,
                        ttft_ms: None,
                        duration_ms: timings.duration_ms(Instant::now()),
                        dispatch_ms: timings.dispatch_ms(),
                        upstream_ttft_ms: None,
                        classifier_ms: timings.classifier_ms(),
                        failover_ms: timings.failover_ms(),
                        // No first byte was ever measured here, same as
                        // `ttft_ms` above: this path either failed or drained a
                        // small JSON body whole.
                        first_byte_at_ms: None,
                        client_aborted: false,
                    });
                }

                build_response(
                    status,
                    &headers,
                    axum::body::Body::from(normalized),
                    &served,
                )
            }
        },
        Err(error) => {
            tracing::warn!(
                provider = %resolved.provider_id,
                key = %in_flight.key_prefix,
                %error,
                "bedrock count_tokens call failed"
            );
            if let Some(capture) = &state.capture {
                capture.submit(Captured {
                    stream_failure_status: None,
                    in_flight,
                    status: 502,
                    error_kind: Some("upstream_unreachable".to_string()),
                    upstream_request_id: None,
                    response_body: Bytes::new(),
                    response_headers: Default::default(),
                    response_truncated: false,
                    ttft_ms: None,
                    duration_ms: timings.duration_ms(Instant::now()),
                    dispatch_ms: timings.dispatch_ms(),
                    upstream_ttft_ms: None,
                    classifier_ms: timings.classifier_ms(),
                    failover_ms: timings.failover_ms(),
                    // No first byte was ever measured here, same as `ttft_ms`
                    // above: this path either failed or drained a small JSON
                    // body whole.
                    first_byte_at_ms: None,
                    client_aborted: false,
                });
            }
            upstream_unreachable(&error.to_string())
        }
    }
}

/// Bedrock's CountTokens API returns `{"inputTokens": N}`. The client expects
/// `{"input_tokens": N}` (Anthropic's shape). Map the key.
///
/// `None` means the response was not a token count we recognise. That is
/// deliberately not a zero: Claude Code sizes its context from this number and
/// decides when to compact on it, so a fabricated zero reads as "nothing used"
/// and is acted on. A wrong answer under a 200 is worse than a failure, so the
/// caller turns this into an error instead.
fn normalize_count_tokens(bedrock_response: &[u8]) -> Option<Bytes> {
    let value: serde_json::Value = serde_json::from_slice(bedrock_response).ok()?;
    let tokens = value.get("inputTokens")?.as_u64()?;
    serde_json::to_vec(&serde_json::json!({ "input_tokens": tokens }))
        .ok()
        .map(Bytes::from)
}

/// The Responses API, which is what Codex sends by default (`wire_api =
/// "responses"`).
async fn responses(
    State(state): State<AppState>,
    key: ApiKey,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    proxy(
        state,
        key,
        Method::POST,
        &uri,
        headers,
        body,
        Wire::OpenaiResponses,
        None,
        Timings::start(),
    )
    .await
}

/// Anything we did not name explicitly.
///
/// Refused, and recorded. Forwarding used to be the answer -- a gateway that
/// 404s an unknown route degrades a client in ways that are hard to attribute,
/// and Claude Code really does post telemetry to `/api/event_logging/batch`.
/// But forwarding meant choosing a provider for a request that named none, and
/// there is no such thing as the provider for a wire: any provider can speak
/// Anthropic and any can speak OpenAI. The old code hardcoded the Anthropic
/// one, so a Codex request to an unknown path went to Anthropic on a guess.
///
/// The log line is the half that was actually load-bearing: it is how we find
/// out which endpoints a harness calls, and therefore what to support next.
async fn catch_all(
    _state: State<AppState>,
    key: ApiKey,
    method: Method,
    OriginalUri(uri): OriginalUri,
) -> Response {
    tracing::info!(
        %method,
        path = uri.path(),
        key = %key.prefix,
        "unmatched route refused"
    );
    not_found(&format!(
        "`{} {}` is not a route this gateway serves. Requests are routed by the model \
         they name; a path that names none cannot be attributed to a provider.",
        method,
        uri.path(),
    ))
}

#[allow(clippy::too_many_arguments)]
async fn proxy(
    state: AppState,
    key: ApiKey,
    method: Method,
    uri: &http::Uri,
    headers: HeaderMap,
    body: Bytes,
    wire: Wire,
    path_model: Option<String>,
    // Started by the handler, before any of this gateway's own work. It used to
    // start inside `relay`, after the model was resolved -- which was fine
    // while resolution was the only thing that happened first, and stops being
    // fine the moment a routing decision precedes it. `dispatch_ms` is the
    // number that says what the gateway costs; it has to bracket the work that
    // makes it cost more.
    timings: Timings,
) -> Response {
    let mut in_flight = InFlight::begin_with_sensitive(
        &key.org_id,
        &key.key_id,
        &key.prefix,
        method.as_str(),
        uri.path(),
        &headers,
        Arc::clone(key.org.registry.sensitive_headers()),
    );
    in_flight.wire = wire;
    // Snapshotted here, where the organization's configuration is in hand. The
    // writer that reads it runs after the response, by which time a republish
    // may have changed the number. The version is taken here for the same
    // reason: it is the one `key.org` was built from.
    in_flight.health_cooldown_ms = key.org.health_cooldown_ms();
    in_flight.config_version = key.org.version;

    // Who the health memo's answers are about, for every decision below. Read
    // once here rather than per option: it is a property of the request, and
    // only the per-model half of the scope varies.
    let caller = caller_of(&key);

    let Some(model) = path_model.or_else(|| requested_model(&body)) else {
        return bad_request("request body is not a JSON object with a top-level `model` string");
    };

    // A pattern is a routing rule, never a model. This is only reachable if a
    // client saved one from an older build that advertised globs, and saying so
    // plainly beats forwarding it upstream for a confusing rejection.
    if model.contains('*') {
        return bad_request(&format!(
            "`{model}` is a routing pattern, not a model. Pick a concrete model \
             (see GET /v1/models); if this was saved as your default, run /model and choose again."
        ));
    }

    in_flight.model_requested = Some(model.clone());

    // The interception, and it is deliberately **before** `registry.resolve`.
    //
    // `tuneloop-auto` is not a provider model and must not become one: a
    // synthetic registry entry would make pricing, `Resolved` and the capture
    // columns all treat a non-model as real. So the id is replaced with a real
    // one here, and everything downstream -- resolution, the credential plan,
    // the body rewrite, pricing -- sees only the model that will serve.
    //
    // Named traffic takes no branch at all: `routes` is false for every id that
    // is not the configured one, which is the verbatim guarantee stated as a
    // return type. Nothing below runs -- no parse, no pin read, no decision.
    // (The one parse a named request can meet is `reshape`'s, after
    // resolution, and only when its model declares a restriction the body
    // trips.)
    let mut timings = timings;
    // `demands` comes back beside the route because a failover needs it and
    // cannot recompute it: by the time an option refuses, `body` has been
    // reshaped for the model that refused, so asking *that* what the request
    // needs would report the remedy rather than the requirement -- and could
    // pick a sibling that 400s on the thing the first model was reshaped for.
    // The published routing, or a draft bound to this key (`routing_for`).
    // Every later step that needs a routing -- the fall-back for a pin that no
    // longer resolves, the failover -- takes this one, so a draft's request is
    // decided, rescued and failed over by the draft's lists alone.
    let routed = key.org.routing_for(&key.key_id, &model);
    let (mut route, demands) = match routed {
        Some(Routed { routing, draft }) => {
            in_flight.routing_draft = draft.map(str::to_string);
            let (route, demands) = route_auto(
                &key.org,
                routing,
                &*state.pins,
                &*state.prefixes,
                state.health.as_ref(),
                caller,
                &mut in_flight,
                &mut timings,
                wire,
                &headers,
                &body,
            )
            .await;
            // A re-run this continuation is due starts now, beside it rather
            // than in front of it: the request goes upstream on the pin as it
            // stands, and the capture waits for the answer.
            if let Some(due) = in_flight.recheck_due.take() {
                in_flight.pending_recheck = Some(crate::classifier::PendingRecheck::start(
                    key.org.clone(),
                    draft.map(str::to_string),
                    due,
                ));
            }
            (Some(route), demands)
        }
        _ => (None, Demands::default()),
    };
    // A bare alias with somewhere to fall back to: its options walked the way
    // a tier's are, skipping what the memo has down (docs/provider-types-and-
    // catalog.md §4). Not routing -- nothing is classified, pinned or priced
    // against a ladder -- but the same walk, and the same one-hop retry below.
    // A one-option alias is left to `resolve`, which is the verbatim path.
    let alias = match route {
        Some(_) => None,
        None => key
            .org
            .registry
            .alias_options(&model)
            .filter(|options| options.len() > 1)
            .map(|options| AliasWalk::new(&key.org.registry, options, &body)),
    };
    let alias_pick = alias.as_ref().map(|walk| {
        let models = RegistryModels::new(
            &key.org.registry,
            &key.org_id,
            wire,
            state.health.as_ref(),
            caller,
        );
        walk.pick(&models)
    });
    let serving = match (&route, &alias_pick) {
        (Some(route), _) => route.model.as_str(),
        (None, Some(pick)) => pick.as_str(),
        (None, None) => model.as_str(),
    };
    let mut resolution = key.org.registry.resolve(serving, wire);

    // A **tier** model that does not resolve is impossible: `check_models`
    // proves every one of them against this registry before the process
    // listens. An **inherited** one is not, and it is the only model id in the
    // system that startup cannot vouch for -- a pin holds whatever a client
    // once asked for, and a config edit can retire that model underneath a
    // conversation already running on it. So this one case falls back to the
    // default tier rather than 404ing a developer mid-turn, and records which
    // happened (§8, `target_unresolvable`).
    if let (Err(error), Some(held)) = (&resolution, route.as_mut()) {
        if held.reason == RouteReason::Inherited {
            if let Some(Routed { routing, .. }) = routed {
                tracing::warn!(
                    pinned = %held.model,
                    %error,
                    "the model this lineage was running on no longer resolves; \
                     falling back to the default tier"
                );
                // The default tier, reached without classifying: this is a
                // conversation already in flight whose pinned model was retired
                // underneath it, so there is nothing here a label would change.
                // `Incumbent::None` is the literal truth -- the thing it was
                // running on is exactly what stopped resolving.
                let models = RegistryModels::new(
                    &key.org.registry,
                    &key.org_id,
                    wire,
                    state.health.as_ref(),
                    caller,
                );
                *held = Route {
                    reason: RouteReason::TargetUnresolvable,
                    ..routing.resolve(
                        Basis::Decides {
                            classification: Classification::NotAttempted,
                            headers: Default::default(),
                            incumbent: Incumbent::None,
                        },
                        &models,
                        &Demands::default(),
                    )
                };
                resolution = key.org.registry.resolve(&held.model, wire);
            }
        }
    }

    let resolved = match resolution {
        Ok(resolved) => resolved,
        Err(error) => return not_found(&error.to_string()),
    };

    // Reshape the body so the model about to serve will accept it -- routed,
    // aliased or named alike; see `reshape` for why named traffic is no longer
    // the exception. On routed traffic, routing already declined every option
    // it could not reconcile, so anything left is a difference it knows how to
    // close: restating reasoning in the legacy vocabulary, moving an effort
    // rung, converting a mid-conversation `system` turn where it stands.
    //
    // The client's own bytes are kept, because a second attempt reshapes *these*
    // rather than the ones the first model was handed. Remedies are per-model --
    // reasoning restated in the legacy vocabulary, an effort rung lowered -- and
    // stacking one model's on top of another's would send the sibling a body
    // remedied for a stranger. `Bytes` is refcounted, so keeping it is a clone
    // of a pointer.
    let client_body = body.clone();
    let (body, remedies) = reshape(&resolved.capabilities, wire, body);
    in_flight.remedies_applied = remedies;

    in_flight.record_route(route.clone());

    let attempt = relay(
        &state,
        &resolved,
        in_flight,
        key.client_credential,
        key.org.version,
        &method,
        uri,
        &headers,
        body,
        timings,
    )
    .await;

    let refused = match attempt {
        Attempt::Done(response) => return response,
        Attempt::Refused(refused) => *refused,
    };

    if let Some(walk) = alias {
        return alias_failover(
            &state,
            &key,
            caller,
            wire,
            &method,
            uri,
            &headers,
            client_body,
            walk,
            refused,
        )
        .await;
    }

    // Everything below is R9, and every exit from it is `refused_upstream` --
    // the client gets exactly the answer it got before this milestone unless a
    // sibling actually served.
    let (Some(Routed { routing, .. }), Some(route)) = (routed, route) else {
        // Named traffic, or no routing at all. The verbatim guarantee: the
        // client asked for a model by name and there is no sibling it consented
        // to, so the refusal is the answer.
        return refused_upstream(state.capture.as_ref(), refused);
    };

    // Mark **before** asking where to go, and mark here rather than leaving it
    // to the capture writer.
    //
    // The writer's `mark_health` reads the finished row, and on a successful
    // failover that row says status 200 on the *sibling* -- the refusal is a
    // pair of columns on it, not its status. So the observation would be lost
    // precisely when it was earned, and the request after this one would walk
    // into the same 429 to learn what this one already knows. §3.12 wants the
    // memo synchronous for exactly this reason.
    //
    // Marking first is also what makes the next line correct without a second
    // notion of "down": `divert` asks `is_servable`, which asks the memo, so the
    // model that just refused is already excluded by the time it is consulted.
    let refused_model = refused.captured.in_flight.gateway_model();
    // The refusal's own word on when it lifts, when it had one: a subscription
    // 429 names the epoch its binding window rolls (Anthropic in its headers,
    // the ChatGPT backend in its body), and avoiding the model for sixty
    // seconds would re-probe an exhausted five-hour window three hundred times. An R7
    // refusal generated here carries no upstream headers, reads as `None`, and
    // lands on the configured value — as does every Bedrock 503.
    //
    // The organization's value, not `routing`'s, on a draft's request too: the
    // memo is shared with every developer on the organization, and the writer
    // parks a model for the organization's value on every other path.
    let now = now_ms();
    let cooldown = cooldown_ms(
        recovers_at_ms(
            &refused.captured.response_headers,
            &refused.captured.response_body,
        ),
        now,
        key.org.health_cooldown_ms(),
    );
    // Whose quota this refusal is about. A subscription 429 belongs to the
    // caller whose credential was forwarded and to nobody else -- and since the
    // cooldown above is read off *that caller's* headers, an unscoped mark would
    // park the model for every other developer for as long as a stranger's
    // five-hour window.
    let scope = refused.captured.in_flight.health_scope();
    state.health.mark_down(
        &HealthKey::new(&key.org_id, scope, &refused_model),
        now,
        cooldown,
    );
    tracing::info!(
        model = %refused_model,
        status = refused.status,
        cooldown_ms = cooldown,
        shared = matches!(scope, CredentialScope::Shared),
        "a listed model refused; looking for another in its list"
    );

    let models = RegistryModels::new(
        &key.org.registry,
        &key.org_id,
        wire,
        state.health.as_ref(),
        caller,
    );
    let next = routing.divert(route, &models, &demands);
    if next.model == refused_model {
        // A one-option tier, or one whose every other option the memo also has
        // down. Nothing was tried twice and nothing was hidden: the row is the
        // refusal, as it was before R9.
        return refused_upstream(state.capture.as_ref(), refused);
    }

    let resolved = match key.org.registry.resolve(&next.model, wire) {
        Ok(resolved) => resolved,
        Err(error) => {
            // `check_models` proves every tier option against this registry
            // before the process listens, so this is unreachable short of a
            // registry edit between startup and now. Give the client the
            // upstream's own refusal rather than a 404 about a model it never
            // named.
            tracing::warn!(model = %next.model, %error, "the fallback option does not resolve");
            return refused_upstream(state.capture.as_ref(), refused);
        }
    };

    // Past every give-up path, so the first attempt's row can finally be taken
    // apart: `in_flight` carries the request's identity onto the second attempt
    // and the rest of that `Captured` -- the refusal's status, its empty body --
    // is deliberately dropped. One client request, one row (§4.4).
    //
    // Charge the round trip that refused to `dispatch_ms`, where the classifier's
    // wait already goes. It happened before the serving request reached the wire,
    // so `dispatch_ms + upstream_ttft_ms = ttft_ms` survives a failover.
    let mut in_flight = refused.captured.in_flight;
    let mut timings = refused.timings;
    timings.redispatched();
    in_flight.failover_status = Some(refused.status);
    in_flight.record_route(Some(next.clone()));
    // Reshaped afresh for the sibling, from the client's bytes, and recorded
    // over whatever the refused attempt needed: the row describes the attempt
    // that served.
    let (body, remedies) = reshape(&resolved.capabilities, wire, client_body);
    in_flight.remedies_applied = remedies;

    // One hop, not a walk (§4.4). A second refusal is recorded and returned: if
    // two options in a tier are both refusing, the memo now has both of them and
    // the next request routes around the pair at decision time, which is the
    // cheap place to spend that knowledge rather than a third round trip on this
    // client's clock.
    match relay(
        &state,
        &resolved,
        in_flight,
        key.client_credential,
        key.org.version,
        &method,
        uri,
        &headers,
        body,
        timings,
    )
    .await
    {
        Attempt::Done(response) => response,
        Attempt::Refused(again) => refused_upstream(state.capture.as_ref(), *again),
    }
}

/// A bare alias being walked: its options, and what the request needs of them.
///
/// `demands` is read once, from the client's own bytes, and kept for the
/// retry for the reason `proxy` keeps a routed request's: by the time an
/// option refuses, the body may have been reshaped for it.
struct AliasWalk {
    options: Vec<String>,
    demands: Demands,
}

impl AliasWalk {
    /// The body is parsed only when some option declares a restriction. An
    /// alias whose options all declare nothing cannot decline anything, so
    /// the common case pays no parse and keeps the verbatim relay.
    fn new(registry: &Registry, options: &[String], body: &Bytes) -> Self {
        let restricted = options
            .iter()
            .any(|option| !registry.capabilities(option).declares_nothing());
        let demands = if restricted {
            serde_json::from_slice::<serde_json::Value>(body)
                .map(|parsed| Demands::of(&parsed))
                .unwrap_or_default()
        } else {
            Demands::default()
        };
        Self {
            options: options.to_vec(),
            demands,
        }
    }

    /// The option to try: the first that is up and serves the request, by
    /// the walk a tier uses. Only ever `None` for an empty list, which the
    /// registry refuses to build.
    fn pick(&self, models: &dyn Models) -> String {
        let options: Vec<&str> = self.options.iter().map(String::as_str).collect();
        // An alias's order is the fallback order its owner consented to, so
        // a subscription does not jump it the way it does a tier's.
        tuneloop_core::routing::pick_among(&options, models, &self.demands, false)
            .map_or_else(|| self.options[0].clone(), |pick| pick.model)
    }
}

/// A bare alias's option refused in a way a sibling could answer: mark it
/// down, and try the next one up, once.
///
/// The same shape as R9's tier failover in `proxy`, and deliberately the same
/// predicate -- `relay` only hands back a refusal `worth_avoiding` accepts
/// (429, 529, 503, unreachable), so a 400 or 401 never reaches here: those
/// fail the same way on the sibling, and falling over would hide a real
/// misconfiguration.
#[allow(clippy::too_many_arguments)]
async fn alias_failover(
    state: &AppState,
    key: &ApiKey,
    caller: Option<Caller<'_>>,
    protocol: Wire,
    method: &Method,
    uri: &http::Uri,
    headers: &HeaderMap,
    client_body: Bytes,
    walk: AliasWalk,
    refused: Refused,
) -> Response {
    // Marked before asking where to go, so the walk below already excludes
    // it -- see the matching note in `proxy`.
    let refused_model = refused.captured.in_flight.gateway_model();
    let now = now_ms();
    let cooldown = cooldown_ms(
        recovers_at_ms(
            &refused.captured.response_headers,
            &refused.captured.response_body,
        ),
        now,
        key.org.health_cooldown_ms(),
    );
    let scope = refused.captured.in_flight.health_scope();
    state.health.mark_down(
        &HealthKey::new(&key.org_id, scope, &refused_model),
        now,
        cooldown,
    );
    tracing::info!(
        model = %refused_model,
        status = refused.status,
        cooldown_ms = cooldown,
        "an alias option refused; trying the next one"
    );

    let models = RegistryModels::new(
        &key.org.registry,
        &key.org_id,
        protocol,
        state.health.as_ref(),
        caller,
    );
    let next = walk.pick(&models);
    if next == refused_model {
        // Every other option is down too. Nothing was tried twice.
        return refused_upstream(state.capture.as_ref(), refused);
    }
    let resolved = match key.org.registry.resolve(&next, protocol) {
        Ok(resolved) => resolved,
        Err(error) => {
            tracing::warn!(model = %next, %error, "the alias option does not resolve");
            return refused_upstream(state.capture.as_ref(), refused);
        }
    };

    // One client request, one row: the refused attempt's identity carries
    // onto this one, and its cost lands in `failover_ms`.
    let mut in_flight = refused.captured.in_flight;
    let mut timings = refused.timings;
    timings.redispatched();
    in_flight.failover_status = Some(refused.status);
    let (body, remedies) = reshape(&resolved.capabilities, protocol, client_body);
    in_flight.remedies_applied = remedies;

    match relay(
        state,
        &resolved,
        in_flight,
        key.client_credential,
        key.org.version,
        method,
        uri,
        headers,
        body,
        timings,
    )
    .await
    {
        Attempt::Done(response) => response,
        Attempt::Refused(again) => refused_upstream(state.capture.as_ref(), *again),
    }
}

/// What a `tuneloop-auto` request is served on — §5's branch table and §2's
/// decision, executed.
///
/// **This is where §4's split has its cost.** Telling a turn seam from a
/// continuation needs `turn::read_of`, which needs the parsed body, so the
/// parse that named traffic never pays for lands on 100% of `auto` traffic
/// rather than the ~3.5% that carries a decision. That is accepted and measured
/// rather than argued about: `scripts/latency-check.py` sends the same
/// 150KB-class body twice, once naming a model and once naming the routed id,
/// and reports both `dispatch_ms` figures. A tail scanner -- walking back from
/// the end of `messages` the way `peek.rs` walks forward -- is the optimization
/// if that measurement ever demands one, and not before.
///
/// **R5 puts the pin read back on the deciding path, and hides it.** R3 kept it
/// off because a seam had nothing to hold its decision against, and R4 made it
/// lazy for the classifier's fall-through alone: a Redis round trip on the one
/// request in a turn a developer is watching for its first token is the last
/// place to spend one. §2 removes that option -- the downgrade branch prices
/// staying against switching, and *staying* is the pin. So the pin read and the
/// prefix probe now run **concurrently with the classifier**, which was already
/// going to block for ~900ms. Two round trips behind a call that dominates them
/// both costs nothing in wall clock, which is a better answer than laziness was.
///
/// The probe is the other thing §4 keeps off the inheriting path: `anchors_of`
/// SHA-256s the whole body, and it runs here only when there is an incumbent to
/// probe *for*.
#[allow(clippy::too_many_arguments)]
async fn route_auto(
    // The registry, the tier ladder and the classifier used to arrive here as
    // three parameters from three fields of one process-wide state. They are
    // one organization's configuration and they now travel as one value, which
    // is what makes it impossible to hand this function one tenant's registry
    // and another's ladder.
    org: &OrgRuntime,
    // `org.routing`, already proven present and proven to route the id the
    // client named -- see `OrgRuntime::routing_for`. Passed alongside `org`
    // rather than re-derived from it, because re-deriving means an `else` for a
    // case the caller has ruled out, and an unreachable branch in a function
    // that must return a `Route` has to invent one.
    routing: &Routing,
    pins: &dyn PinTable,
    prefixes: &dyn PrefixTable,
    health: &dyn Health,
    // The caller's own credential, when they brought one -- see `caller_of`.
    // The memo's answers are scoped to it, so it has to reach every
    // `RegistryModels` the decision consults.
    caller: Option<Caller<'_>>,
    in_flight: &mut InFlight,
    timings: &mut Timings,
    wire: Wire,
    headers: &HeaderMap,
    body: &Bytes,
) -> (Route, Demands) {
    // Whose decision this is. Cloned out of `in_flight` once rather than
    // borrowed from it, because `read_pin` below takes it mutably and a live
    // borrow of one field would block that for the whole function. One small
    // allocation on a path that already parses the request body.
    //
    // Read off the in-flight record rather than taken as a parameter so there
    // is exactly one answer to "which tenant is this request": the same string
    // the capture record carries into the writer, so the pin the request path
    // reads and the pin the writer stamps cannot land in different scopes.
    let tenant = in_flight.org_id.clone();
    let tenant = tenant.as_str();
    // Off the record too, for the same reason: the shadow reads the partition
    // the request path probed in off this field (`InFlight::partition`).
    let draft = in_flight.routing_draft.is_some();

    let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    // Parsed once, and read three times: turn detection needs it, the
    // classifier's extractor needs it, and so do the anchors the probe walks.
    // §4's accepted cost is one parse per routed request, not one per reader.
    let parsed = serde_json::from_slice::<serde_json::Value>(body).ok();
    if let Some(value) = parsed.as_ref() {
        in_flight.enrich_from_gemini_value(value);
    }
    let turn = match &parsed {
        Some(value) => tuneloop_core::turn::read_of(wire, header, value).turn,
        // Not the same as a continuation, and the distinction is the whole
        // reason `Turn::Indeterminate` exists: a continuation is a positive
        // finding about a request we understood.
        None => Turn::Indeterminate,
    };

    // What this request needs of whatever serves it -- the fourth reader of the
    // parse above, and the reason routing can refuse a tier target without ever
    // touching the body again. An unparseable body demands nothing, which is the
    // permissive answer and matches what `Turn::Indeterminate` already does with
    // everything else it could not read.
    let mut demands = parsed.as_ref().map(Demands::of).unwrap_or_default();
    // How large the conversation is, from the two things that can answer it.
    //
    // This one is the floor and costs nothing: the body is the whole
    // conversation and is already in hand, so its length over four is a
    // measurement no parse and no round trip had to produce. It is a floor
    // rather than the answer because bytes are not tokens -- an image is a few
    // hundred tokens of a megabyte, and prose is closer to three.
    //
    // The exact number comes from the pin below, where the provider's own count
    // of the last turn is recorded. Neither replaces the other: the pin knows
    // what the bytes cannot, and the bytes know about everything that has
    // arrived since the last answer, which in a tool loop is most of the growth.
    // `sized_at_least` takes the larger, so whichever has seen more wins.
    demands.sized_at_least(tokens_from_bytes(body.len()));

    // Everything the decision needs to know about a candidate model that only
    // the registry and the price table can answer.
    let models = RegistryModels::new(&org.registry, tenant, wire, health, caller);

    // A request naming no session has no lineage to decide for or inherit
    // from, so every call of it but a harness's is routed by its header rules
    // alone and none is classified: see `Basis::Anonymous`. An unreadable body
    // keeps `indeterminate`, the one column that counts them.
    if in_flight.lineage.is_anonymous() && !matches!(turn, Turn::Harness(_) | Turn::Indeterminate) {
        let headers = tuneloop_core::signal::read_headers(&routing.signals, header);
        in_flight.header_labels = headers.clone();
        return (
            routing.resolve(Basis::Anonymous { headers }, &models, &demands),
            demands,
        );
    }

    // A continuation whose turn a re-run has just resolved decides again
    // rather than inheriting: §5's one exception (docs/internal/classifier-not-enough-data.md
    // §4), and the point of re-running at all.
    let mut redecision: Option<(u32, tuneloop_core::signal::Labels)> = None;
    if turn.inherits() {
        let (lookup, pin) = read_whole_pin(pins, in_flight).await;
        if let Some(tokens) = pin.as_ref().and_then(|pin| pin.context_tokens) {
            demands.sized_at_least(tokens);
        }
        if turn == Turn::Continuation {
            redecision = resolved_recheck(pin.as_ref());
            if redecision.is_none() {
                in_flight.recheck_due =
                    recheck_due(org, pin.as_ref(), wire, header, parsed.as_ref());
            }
        }
        if redecision.is_none() {
            let basis = match turn {
                Turn::Indeterminate => Basis::Indeterminate(lookup),
                _ => Basis::Inherited(lookup),
            };
            return (routing.resolve(basis, &models, &demands), demands);
        }
    }

    // An own-lineage harness call. §2 says *route by rules, do not pin*, and
    // that is the whole of its work: it matches on the kind the harness named,
    // which is a string match rather than a Haiku call. No classifier -- `turn.rs`
    // states the cost of the other answer, *"routing them as developer asks would
    // send a classifier call after each one and let a title-generation prompt
    // decide what the next hour of work runs on"*, and on captured traffic these
    // outnumber real asks four to one. No pin and no probe either: it reads a
    // prefix of its own, so the developer's cache is not evidence about it and
    // it has nothing of theirs to break.
    if let Turn::Harness(prompt) = turn {
        return (
            routing.resolve(Basis::Harness(prompt), &models, &demands),
            demands,
        );
    }

    // What is left is `User | Subagent` -- exactly `Turn::pins()`, and exactly
    // the turns §3's `{model, task_type}` has somewhere to put a label -- and a
    // continuation deciding again, which asks no classifier: its labels are the
    // pin's, settled by the re-run that resolved them.
    let lineage = in_flight.lineage.clone();
    let now_ms = in_flight.received_at_ms;
    // Header signals are known now, before any classifier is asked -- which is
    // what makes §8's skip possible: when no rule reads an `llm` signal, the
    // blocking call has nothing to contribute to this decision and is not
    // made. The row is left on the queue, for `router classify` to label off
    // the path when someone runs it.
    let headers = tuneloop_core::signal::read_headers(&routing.signals, header);
    in_flight.header_labels = headers.clone();
    let skipped = org.classifier.is_some() && !routing.reads_llm_signal();
    let classifier = org
        .classifier
        .as_ref()
        .filter(|_| !skipped && redecision.is_none());
    let (classified, standing) = tokio::join!(
        classify_turn(classifier, wire, header, parsed.as_ref()),
        incumbent_of(
            pins,
            prefixes,
            &org.registry,
            tenant,
            draft,
            wire,
            &lineage,
            now_ms,
            parsed.as_ref(),
            routing.candidates(),
        ),
    );
    let Incumbency {
        pin,
        incumbent,
        sized,
        warmth,
        declared_ttl,
    } = standing;
    // §2 prices a downgrade against what the target already holds, and this is
    // where that answer joins the decision. Applied after the join because the
    // probes are what the join was for.
    let models = models.with_warmth(warmth).with_declared_ttl(declared_ttl);

    // Recorded from the request path's own read, not the writer's later one:
    // `pin_hit` is the number the router is judged by, and a writer draining
    // behind the request can see a write the request path missed.
    in_flight.pin_read = Some(pin);
    // The other half of §2's comparison, recorded for the same reason and in
    // the same place. `Incumbent::None` never probed — there was nothing to
    // hold against — so it leaves this unset, and the shadow's counterfactual
    // is what the column reports.
    if let Incumbent::Running { warmth, .. } = &incumbent {
        in_flight.warmth_probe = Some(*warmth);
    }

    // A developer's next message lands on a lineage that has been running for
    // an hour, so this branch needs the recorded size as much as the inheriting
    // one does -- more, in fact, since this is the branch that is free to pick
    // a cheaper tier and would otherwise pick one that cannot hold the session.
    if let Some(tokens) = sized {
        demands.sized_at_least(tokens);
    }

    let classification = match classified {
        _ if redecision.is_some() => {
            let (attempt, labels) = redecision.take().expect("checked");
            in_flight.recheck = Some(crate::capture::PinRecheck::Redecided {
                attempt,
                labels: labels.clone(),
            });
            Classification::Labelled(labels)
        }
        Some(outcome) => {
            // Recorded before the branch, so a fall-through is measured rather
            // than inferred from the absence of a label. On a timeout this is
            // the deadline, which is the number that says whether the deadline
            // is anywhere near right.
            timings.classified(outcome.took);
            // Every field or none: `labels_of` reads one tool call and refuses
            // a partial answer.
            let classification = match outcome.labels.clone() {
                Some(labels) => Classification::Labelled(labels),
                None => {
                    tracing::warn!(
                        status = outcome.status,
                        error = outcome.error.as_deref().unwrap_or("-"),
                        took_ms = outcome.took.as_millis() as u64,
                        "classifier did not answer; holding this lineage's decision"
                    );
                    if outcome.timed_out() {
                        Classification::TimedOut
                    } else {
                        Classification::Failed
                    }
                }
            };
            in_flight.classified = Some(outcome);
            classification
        }
        None if skipped => Classification::Skipped,
        None => Classification::NotAttempted,
    };

    // Short of data on a signal a rule reads: the turn is classified again on
    // its continuations. The writer opens the recheck on the pin it writes for
    // this decision. A re-decision's labels have just resolved, so it opens
    // none.
    if let Classification::Labelled(labels) = &classification {
        if in_flight.recheck.is_none() && routing.lacks_data(labels) {
            in_flight.recheck = Some(crate::capture::PinRecheck::Open);
        }
    }

    let route = routing.resolve(
        Basis::Decides {
            classification,
            headers,
            incumbent,
        },
        &models,
        &demands,
    );
    (route, demands)
}

/// The labels a re-run resolved and no decision has acted on, with the attempt
/// that resolved them: what a continuation decides again on.
fn resolved_recheck(
    pin: Option<&tuneloop_core::pin::Pin>,
) -> Option<(u32, tuneloop_core::signal::Labels)> {
    let pin = pin?;
    let open = pin.recheck.as_ref().filter(|open| open.resolved)?;
    Some((open.attempts, pin.signals.clone()))
}

/// The re-run this continuation is due, if any (docs/internal/classifier-not-enough-data.md
/// §3): its pin holds a decision taken short of data that no re-run has
/// resolved, and this is the round the organization's schedule names.
///
/// The round is counted from the body ([`tuneloop_core::classify::Turn::rounds`]),
/// so the extraction is the price of asking, and it is paid only on a lineage
/// with an open recheck. Nothing is called here: the request is forwarded on
/// the pin as it stands, and `proxy` starts the classifier beside it.
fn recheck_due<'a>(
    org: &OrgRuntime,
    pin: Option<&tuneloop_core::pin::Pin>,
    wire: Wire,
    header: impl Fn(&str) -> Option<&'a str>,
    parsed: Option<&serde_json::Value>,
) -> Option<crate::classifier::RecheckDue> {
    let open = pin?.recheck.as_ref().filter(|open| !open.resolved)?;
    let schedule = org.classifier.as_ref()?.recheck();
    let context = tuneloop_core::classify::extract_so_far(wire, header, parsed?)?;
    let rounds = context.turns.last()?.rounds();
    let attempt = schedule.due(rounds, open.attempts)?;
    Some(crate::classifier::RecheckDue {
        turn: open.turn.clone(),
        attempt,
        last: schedule.is_last(attempt),
        context,
    })
}

/// Apply whatever the serving model needs before the body goes upstream, and
/// say what was applied.
///
/// **Every request, named ones included.** A remedy changes the body, never the
/// model, so it is not the failover question the verbatim guarantee answers --
/// and a body the configuration says this model will refuse is not worth
/// keeping byte for byte. This used to run for routed traffic and alias
/// siblings only, so a client naming `fireworks/qwen3.8-max` itself sent every
/// mid-conversation `system` straight to a template that refuses one, and
/// Claude Code's turns failed outright (2026-10-09).
///
/// The verbatim relay survives where it was ever worth anything: on a body that
/// needs nothing. [`Capabilities::may_need_remedy`] scans the bytes first, and
/// only a body carrying a word some remediable demand cannot be spelled without
/// is parsed. A model that declares nothing never even scans.
///
/// `wire` is the client's, which is the vocabulary `body` is in.
///
/// Returns the original bytes unless a remedy actually fired.
fn reshape(capabilities: &Capabilities, wire: Wire, body: Bytes) -> (Bytes, Vec<String>) {
    if !capabilities.may_need_remedy(&body) {
        return (body, Vec::new());
    }
    let Ok(mut parsed) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return (body, Vec::new());
    };
    let Some(plan) = capabilities.plan(&Demands::of(&parsed)) else {
        // A gap with no remedy. Routing declines such a model, so on routed
        // traffic this is a disagreement between the two; on named traffic it
        // is a request for something this model does not do. Either way the
        // upstream is the authority, and gets what the client sent -- the same
        // answer every other unreadable-body path gives.
        return (body, Vec::new());
    };
    let mut applied = plan.apply(&mut parsed);
    // Codex states its effort as `reasoning.effort`, and `Demands` reads only
    // Anthropic's `output_config`. So a body on an OpenAI wire takes the
    // ladder here, as a translated one does in `reshape_translated`. On
    // Anthropic's wire this does nothing.
    applied.extend(capabilities.clamp_openai_effort(&mut parsed, wire));
    if wire == Wire::GeminiGenerateContent {
        applied.extend(capabilities.remedy_gemini(&mut parsed));
    }
    match serde_json::to_vec(&parsed) {
        Ok(rewritten) if !applied.is_empty() => (Bytes::from(rewritten), applied),
        _ => (body, Vec::new()),
    }
}

/// [`reshape`], on a body translated into `wire` rather than the client's own.
///
/// The remedies run on the client's bytes, which on a translated request are
/// in the wrong vocabulary to say what the upstream will refuse: Codex's
/// `reasoning.effort` only becomes the `output_config.effort` Haiku refuses
/// once translated, and pi's thinking budget only becomes the `xhigh` Gemini
/// refuses. So the translated body is checked too -- by the same remedies onto
/// Anthropic's wire, and by the effort ladder onto OpenAI's.
fn reshape_translated(
    capabilities: &Capabilities,
    wire: Wire,
    body: Vec<u8>,
) -> (Bytes, Vec<String>) {
    if wire == Wire::AnthropicMessages {
        return reshape(capabilities, wire, Bytes::from(body));
    }
    if capabilities.reasoning_effort_levels.is_none()
        || !body
            .windows(b"effort".len())
            .any(|window| window == b"effort")
    {
        return (Bytes::from(body), Vec::new());
    }
    let Ok(mut parsed) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return (Bytes::from(body), Vec::new());
    };
    match capabilities.clamp_openai_effort(&mut parsed, wire) {
        Some(applied) => match serde_json::to_vec(&parsed) {
            Ok(rewritten) => (Bytes::from(rewritten), vec![applied]),
            Err(_) => (Bytes::from(body), Vec::new()),
        },
        None => (Bytes::from(body), Vec::new()),
    }
}

/// The registry, answering the two questions routing asks about a candidate.
///
/// A struct rather than the closure this used to be, because [`Models`] now has
/// a second method and a closure can only supply the first -- and the default
/// for the one it cannot supply is "declares nothing", which is permissive. A
/// closure here would therefore compile, route, and silently never filter
/// anything, which is the exact failure this whole change exists to remove.
struct RegistryModels<'a> {
    registry: &'a Registry,
    /// Whose memo to ask. The health memo holds every organization's cooldowns,
    /// so without this a candidate would read as down because a *different*
    /// org's credential is rate-limited — moving traffic on someone else's
    /// evidence, which is the one thing `HealthKey`'s tenant exists to stop.
    tenant: &'a str,
    protocol: Wire,
    /// The memo, and the instant to read it as of.
    ///
    /// One timestamp taken per request rather than a clock read per option, so
    /// that a tier cannot answer inconsistently about itself: with a cooldown
    /// expiring mid-walk, the head could read down and a later option read up
    /// against a later `now`, and the decision would depend on which order the
    /// options happened to be visited in.
    health: &'a dyn Health,
    now_ms: u64,
    /// The caller's own credential, when they brought one. See [`caller_of`].
    ///
    /// Held rather than resolved to a scope up front because the scope is
    /// *per option*: a tier mixing credential modes (§3.11's
    /// `[claude-opus-5, bedrock-claude-opus-5]`) asks the memo about the
    /// caller's subscription for the first and about the org's AWS bill for the
    /// second, and both answers are right.
    caller: Option<Caller<'a>>,
    /// What each candidate model already holds, by gateway model id.
    ///
    /// Filled from [`incumbent_of`]'s probes, and empty everywhere there was no
    /// incumbent to probe against — the inheriting and harness paths, which
    /// never reach the arithmetic. An absent id reads cold, which is
    /// [`Models::warmth`]'s default and what this priced before targets were
    /// probed at all.
    warmth: HashMap<String, Probe>,
    /// The TTL on the client's last breakpoint, when it declared one. `None`
    /// until [`incumbent_of`] has read the body, which is only where there is
    /// an incumbent to price against.
    declared_ttl: Option<CacheTtl>,
}

impl<'a> RegistryModels<'a> {
    fn new(
        registry: &'a Registry,
        tenant: &'a str,
        protocol: Wire,
        health: &'a dyn Health,
        caller: Option<Caller<'a>>,
    ) -> Self {
        Self {
            registry,
            tenant,
            protocol,
            health,
            now_ms: crate::capture::now_ms(),
            caller,
            warmth: HashMap::new(),
            declared_ttl: None,
        }
    }

    /// The candidate probes, once the join that issues them has come back.
    fn with_warmth(mut self, warmth: HashMap<String, Probe>) -> Self {
        self.warmth = warmth;
        self
    }

    /// What the client declared, once the body has been read for it.
    fn with_declared_ttl(mut self, declared_ttl: Option<CacheTtl>) -> Self {
        self.declared_ttl = declared_ttl;
        self
    }
}

impl Models for RegistryModels<'_> {
    fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
        let resolved = self.registry.resolve(gateway_model, self.protocol).ok()?;
        let mut facts = model_facts(&resolved);
        facts.write_ttl = write_ttl(
            resolved.wire,
            resolved.translate.is_some(),
            self.declared_ttl,
        );
        // Per request, like `down`: whether this caller's credential is one
        // the provider is sent. Skipped here rather than refused at dispatch,
        // so a tier or alias reaches a sibling instead of a 403 every turn.
        let credential = self.caller.map(|caller| caller.credential);
        facts.unavailable |= nothing_authenticates(&resolved, credential);
        let key = HealthKey::new(
            self.tenant,
            health_scope_for(&resolved, self.caller),
            gateway_model,
        );
        // Only subscription types are sent a caller's credential, so this is
        // also "the caller's own subscription pays" -- unless the plan is
        // spent and paid usage is serving, which costs like anything metered
        // (see `note_plan`). It still serves: only the preference goes.
        facts.callers_subscription =
            forwards(&resolved, credential) && !self.health.past_plan(&key, self.now_ms);
        facts.down = self.health.is_down(&key, self.now_ms);
        Some(facts)
    }

    fn capabilities(&self, gateway_model: &str) -> Capabilities {
        self.registry.capabilities(gateway_model)
    }

    fn warmth(&self, gateway_model: &str) -> Probe {
        self.warmth
            .get(gateway_model)
            .copied()
            .unwrap_or(Probe::Known(Warmth::Cold))
    }
}

/// The betas this request may carry into a Bedrock body.
///
/// Reads every `anthropic-beta` header the client sent -- plural, because a
/// client may split one list across several -- and asks `betas_for` which of
/// them Bedrock takes on *this* model. The header itself is still forwarded,
/// like every other header, and Bedrock still ignores it; the body is what
/// decides.
fn bedrock_betas(headers: &HeaderMap, upstream_model: &str, body: &[u8]) -> Vec<String> {
    let requested = headers
        .get_all("anthropic-beta")
        .iter()
        .filter_map(|value| value.to_str().ok());
    // A body carrying `thinking.block_binding` needs its beta, whether or not
    // the client also sent the beta header.
    let binding = carries_block_binding(body).then_some(THINKING_BINDING_BETA);
    tuneloop_core::bedrock::betas_for(requested.chain(binding), upstream_model)
}

/// Whether a body asks how a replayed thinking block is treated, which only
/// parses with [`THINKING_BINDING_BETA`].
fn carries_block_binding(body: &[u8]) -> bool {
    body.windows(b"\"block_binding\"".len())
        .any(|window| window == b"\"block_binding\"")
}

/// Whose quota a refusal of *this* model would be about.
///
/// The decision-path half of the pair whose other half is
/// `InFlight::health_scope`. It cannot read `credential_mode`, which is only set
/// once an attempt is built, so it asks [`forwards`] -- the predicate
/// `credential_plan` sets that mode from.
///
/// It has to stay that one predicate: a scope derived differently here than at
/// the mark would file observations where nothing looks for them, and the memo
/// would silently stop working rather than fail.
fn health_scope_for<'a>(resolved: &Resolved, caller: Option<Caller<'a>>) -> CredentialScope<'a> {
    match caller {
        Some(caller) if forwards(resolved, Some(caller.credential)) => {
            CredentialScope::Caller(caller.prefix)
        }
        // Either the provider bills the gateway's own account, or this caller's
        // credential is not one it is sent and `credential_plan` falls back to
        // ours. Both are a credential every caller shares.
        _ => CredentialScope::Shared,
    }
}

/// Whether `resolved` is sent the caller's own credential rather than ours.
///
/// Only by type: Claude Code's credential to an `anthropic-subscription`, any
/// other client's to an `openai-subscription`, and nobody's to a provider that
/// names no type. A caller brings one credential from one vendor, and sending
/// it anywhere else hands a developer's token to a company that never issued
/// it.
///
/// The one predicate behind `credential_plan`'s `ForwardClient`,
/// [`health_scope_for`]'s scope and [`RegistryModels`]' availability.
fn forwards(resolved: &Resolved, client_credential: Option<ClientCredential>) -> bool {
    resolved.allow_client_credential
        && matches!(
            (resolved.provider_type, client_credential),
            (
                Some(ProviderType::AnthropicSubscription),
                Some(ClientCredential::ClaudeCode)
            ) | (
                Some(ProviderType::OpenaiSubscription),
                Some(ClientCredential::Other)
            )
        )
}

/// Whether nothing would authenticate a request from this caller to
/// `resolved`: it is not sent their credential and holds none of its own.
fn nothing_authenticates(resolved: &Resolved, client_credential: Option<ClientCredential>) -> bool {
    resolved.allow_client_credential
        && resolved.credential == Credential::None
        && !forwards(resolved, client_credential)
}

/// What a subscription's successful response says about the plan behind it,
/// recorded where routing reads it.
///
/// Served past the plan -- Anthropic's extra usage, or a ChatGPT window at
/// 100% -- the subscription costs like any metered option, so routing stops
/// preferring it (`ModelFacts::callers_subscription`) until the plan's own
/// reset. Served within it again, the mark clears. Keyed like the health memo,
/// per caller and model; only a response to the caller's own credential says
/// anything about their plan.
fn note_plan(state: &AppState, in_flight: &InFlight, headers: &HeaderMap) {
    if in_flight.credential_mode != "client" {
        return;
    }
    let model = in_flight.gateway_model();
    let key = HealthKey::new(&in_flight.org_id, in_flight.health_scope(), &model);
    match plan_state(&stored_headers(headers, &[])) {
        PlanState::Past { until_ms } => {
            let now = now_ms();
            // A plan that did not say when gets the configured cooldown: the
            // next response that reaches it says again.
            let until = until_ms
                .unwrap_or_else(|| now.saturating_add(in_flight.health_cooldown_ms))
                .min(now.saturating_add(tuneloop_core::constants::MAX_HEALTH_COOLDOWN_MS));
            state.health.mark_past_plan(&key, until);
            tracing::debug!(%model, until_ms = until, "served past the plan; not preferring it");
        }
        PlanState::Within => state.health.clear_past_plan(&key),
        PlanState::Unknown => {}
    }
}

/// A caller who brought a credential of their own.
#[derive(Debug, Clone, Copy)]
struct Caller<'a> {
    /// The gateway key's prefix: whose quota a refusal on their credential is.
    prefix: &'a str,
    credential: ClientCredential,
}

/// The caller's own credential, when this request carries one we could forward.
///
/// The half of [`forwards`] that does not depend on which model is being
/// considered; `ApiKey::client_credential` says when there is one.
fn caller_of(key: &ApiKey) -> Option<Caller<'_>> {
    key.client_credential.map(|credential| Caller {
        prefix: &key.prefix,
        credential,
    })
}

/// What only the registry and the price table can say about a candidate model.
///
/// Takes an already-`Resolved` rather than resolving: the caller needs the
/// resolution anyway, to know whose credential a refusal of this model would be
/// about. A failure to resolve is §8's `target_unresolvable` and is the caller's
/// `None`; a `Some` carrying `unavailable` is `target_unavailable` -- it
/// resolves, and the provider is missing the credential it asked for. The
/// distinction survives because the two call for different fixes.
/// The price reference a resolution carries, owned, for the capture row.
fn price_of(resolved: &Resolved) -> (String, String) {
    let (list, key) = resolved.price_key();
    (list.to_string(), key.to_string())
}

/// The TTL this request's cache writes would carry if `model_wire` served it
/// -- `converted` when the gateway translates the body to get it there, and
/// `declared` the TTL on the client's last breakpoint, if it set any.
///
/// Only a Messages upstream prices the two TTLs apart, and its breakpoints come
/// from one of two places. Passed through, they are the client's own, and the
/// last one is what a call's new tokens land under. Converted, they are the
/// ones `translate::mark_anthropic_cache_points` writes, which name no TTL --
/// five minutes, whatever the client's wire said about its own retention.
/// Every other upstream caches without breakpoints and carries one write rate
/// in both columns, so five minutes prices it the same as an hour would.
fn write_ttl(model_wire: Wire, converted: bool, declared: Option<CacheTtl>) -> CacheTtl {
    match (model_wire, converted) {
        (Wire::AnthropicMessages, false) => declared.unwrap_or_default(),
        _ => CacheTtl::FiveMinutes,
    }
}

fn model_facts(resolved: &Resolved) -> ModelFacts {
    ModelFacts {
        price: resolved.rates(),
        unavailable: resolved.credential_absent,
        // Filled in by `RegistryModels`, which is the only thing that holds a
        // memo to ask. Left false here so that the registry's answer stays a
        // statement about configuration alone.
        down: false,
        // Filled in by `RegistryModels` for the same reason as `down`: it
        // depends on the request as well as the model, and only that knows
        // what the client declared.
        write_ttl: CacheTtl::FiveMinutes,
        // Filled in by `RegistryModels`: whose subscription depends on who is
        // asking.
        callers_subscription: false,
    }
}

/// The classifier call, as a future that can be joined against the pin read.
///
/// Returns `None` where nothing was asked -- a gateway with no `classifier:`
/// section, or a body that would not parse.
async fn classify_turn<'a>(
    classifier: Option<&crate::classifier::Classifier>,
    wire: Wire,
    header: impl Fn(&str) -> Option<&'a str>,
    parsed: Option<&serde_json::Value>,
) -> Option<crate::classifier::Outcome> {
    let (classifier, value) = (classifier?, parsed?);
    Some(classifier.classify(wire, header, value).await)
}

/// §2's `current` and `warmth`: what this lineage is running on, and what
/// leaving it would cost.
///
/// The probe happens only where there is an incumbent to probe for, which is
/// what keeps `anchors_of` -- a SHA-256 of the whole body -- off every request
/// that was going to apply the target anyway.
///
/// **Warmth is a question about a model, not about a conversation** (§3), so
/// the scope is built from the *incumbent's* provider and upstream model rather
/// than from whatever this request is about to be served by. Routing away
/// leaves the old model's entry live, and that is the entry being asked about.
///
/// That same sentence is why every tier candidate is probed here too, not just
/// the incumbent: the model a downgrade would move *to* may still be holding
/// the prefix from before the lineage escalated away from it, and §2's
/// arithmetic charges a rebuild it would not pay. See [`Incumbency::warmth`].
#[allow(clippy::too_many_arguments)]
async fn incumbent_of<'a>(
    pins: &dyn PinTable,
    prefixes: &dyn PrefixTable,
    registry: &Registry,
    // The organization asking. Every pin and cache scope built below is
    // partitioned by it -- see `CacheScope`, which is explicit that a shared
    // scope would make one tenant's warmth an oracle for another's traffic.
    tenant: &str,
    // A routing draft decides this request, so every scope below is this
    // session's alone (`capture::partition`).
    draft: bool,
    wire: Wire,
    lineage: &tuneloop_core::lineage::Lineage,
    now_ms: u64,
    parsed: Option<&serde_json::Value>,
    candidates: impl Iterator<Item = &'a str>,
) -> Incumbency {
    let key = PinKey::new(tenant, lineage);
    // The size travels beside the lookup rather than inside it: `PinLookup` is
    // the branch table's input and answers *what is this lineage running on*,
    // which a number about the conversation's size is no part of.
    let read = if lineage.is_anonymous() {
        // No session, so no pin: see `Lineage::is_anonymous`.
        Ok(None)
    } else {
        pins.read(&key, now_ms).await
    };
    let (pin, sized) = match read {
        Ok(Some(pin)) => (
            PinLookup::Found {
                model: pin.model,
                signals: pin.signals,
            },
            pin.context_tokens,
        ),
        Ok(None) => (PinLookup::Missing, None),
        Err(error) => {
            // Degraded, not failed. §8 is explicit that this must not be read
            // as a miss on the inheriting path; on this one the two happen to
            // agree, because neither leaves anything to hold against.
            tracing::warn!(%error, "pin table unavailable on read; deciding with no incumbent");
            (PinLookup::Unavailable, None)
        }
    };

    // Both bails produce `Incumbent::None`, which short-circuits `arbitrate`
    // before any arithmetic -- so neither needs candidate warmth either, and the
    // probes below are naturally scoped to the requests that can use them.
    let (PinLookup::Found { model, .. }, Some(value)) = (&pin, parsed) else {
        return Incumbency::inherited(pin, sized);
    };
    // Found a pin, so there is a session, so a draft's request has a
    // partition; `None` is unreachable here and probes nothing if it ever is.
    let Some(partition) = crate::capture::partition(tenant, lineage, draft) else {
        return Incumbency::inherited(pin.clone(), sized);
    };

    // The incumbent has to resolve before it can be probed, because the scope
    // is the provider's own identity for it. A pinned model the registry no
    // longer serves has nothing to probe and nothing to hold: `arbitrate`
    // reaches the same place through §3's orphan rule.
    let Ok(resolved) = registry.resolve(model, wire) else {
        return Incumbency::inherited(pin.clone(), sized);
    };
    let scope = CacheScope::within(partition, &resolved.provider_id, &resolved.upstream_model);
    let anchors: Anchors = cache::anchors_of(value, wire);
    let warmth = match prefixes.probe(scope, &anchors, now_ms).await {
        Ok(warmth) => Probe::Known(warmth),
        Err(error) => {
            tracing::warn!(%error, "prefix table unavailable on probe; treating as warm");
            Probe::Unavailable
        }
    };

    // Every model the ladder could move to, asked the same question at its own
    // scope. Folded into this future rather than given a `join!` arm of its own,
    // for one structural reason: `anchors` above is the SHA-256 of the whole
    // body that this path is careful to compute exactly once, and a separate arm
    // would have to compute it again. `probe` borrows it, so N concurrent probes
    // share the one `Anchors` with no cloning.
    let mut scopes: HashMap<String, CacheScope> = HashMap::new();
    for candidate in candidates {
        if scopes.contains_key(candidate) {
            continue;
        }
        // A candidate the registry does not serve is `target_unresolvable` and
        // never becomes a target. No entry, and `Models::warmth` reads it cold.
        let Ok(resolved) = registry.resolve(candidate, wire) else {
            continue;
        };
        scopes.insert(
            candidate.to_string(),
            CacheScope::within(partition, &resolved.provider_id, &resolved.upstream_model),
        );
    }
    // Keyed by scope, not by name: two ids naming one upstream model share an
    // entry, and the incumbent's own scope already has its answer above.
    let pending: Vec<CacheScope> = scopes
        .values()
        .copied()
        .filter(|candidate| *candidate != scope)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let answers = futures_util::future::join_all(
        pending
            .iter()
            .map(|candidate| prefixes.probe(*candidate, &anchors, now_ms)),
    )
    .await;

    let mut by_scope: HashMap<CacheScope, Probe> = pending
        .into_iter()
        .zip(answers)
        .map(|(candidate, answer)| {
            let probe = match answer {
                Ok(warmth) => Probe::Known(warmth),
                Err(error) => {
                    // The opposite of the incumbent's rule, and deliberately so
                    // -- see `Models::warmth`. Warm is the branch that makes
                    // moving look cheap, so an unanswered target gets nothing.
                    tracing::warn!(%error, "prefix table unavailable on candidate probe; crediting nothing");
                    Probe::Unavailable
                }
            };
            (candidate, probe)
        })
        .collect();
    by_scope.insert(scope, warmth);

    Incumbency {
        declared_ttl: anchors.declared_tip_ttl_ms().map(CacheTtl::from_ms),
        pin: pin.clone(),
        incumbent: Incumbent::Running {
            model: model.clone(),
            warmth,
        },
        sized,
        warmth: scopes
            .into_iter()
            .map(|(candidate, candidate_scope)| {
                let probe = by_scope
                    .get(&candidate_scope)
                    .copied()
                    .unwrap_or(Probe::Known(Warmth::Cold));
                (candidate, probe)
            })
            .collect(),
    }
}

/// What [`incumbent_of`] found: §2's `current` and `warmth`, the pin read the
/// router is judged by, and the size the conversation was last recorded at.
///
/// A struct rather than the tuple this used to be, because the fourth member is
/// a map and a 4-tuple of unlabelled members is a call site nobody can read.
struct Incumbency {
    pin: PinLookup,
    incumbent: Incumbent,
    sized: Option<u64>,
    /// What each tier candidate already holds, by gateway model id — §2's
    /// credit against the rebuild a downgrade would otherwise be charged for.
    ///
    /// Empty wherever there is no incumbent, which is the same condition that
    /// short-circuits `arbitrate` before the arithmetic.
    warmth: HashMap<String, Probe>,
    /// The TTL on the client's last breakpoint, read off the same `Anchors`
    /// the probes used. See [`write_ttl`] for what it decides.
    declared_ttl: Option<CacheTtl>,
}

impl Incumbency {
    /// Nothing to hold against, and therefore nothing to price.
    fn inherited(pin: PinLookup, sized: Option<u64>) -> Self {
        Self {
            pin,
            incumbent: Incumbent::None,
            sized,
            warmth: HashMap::new(),
            declared_ttl: None,
        }
    }
}

/// Ask the pin table what this lineage is running on and how large it was, and
/// record the first.
///
/// The recording is not incidental. `pin_hit` and `pin_model` are how the
/// router is judged, and they have to be what the request path *found* -- not
/// what the capture task finds later, asking about the same instant from the
/// other side of a queue. See [`InFlight::pin_read`].
///
/// The size comes back beside the lookup rather than in it, for the reason
/// [`incumbent_of`] gives: [`PinLookup`] is what the branch table decides on,
/// and how big the conversation is decides nothing there -- it is a demand,
/// and it reaches the decision the way every other demand does.
async fn read_pin(pins: &dyn PinTable, in_flight: &mut InFlight) -> (PinLookup, Option<u64>) {
    let (lookup, pin) = read_whole_pin(pins, in_flight).await;
    (lookup, pin.and_then(|pin| pin.context_tokens))
}

/// [`read_pin`], with the whole pin beside the lookup: its labels and its
/// recheck, for a continuation that may be due a re-run.
async fn read_whole_pin(
    pins: &dyn PinTable,
    in_flight: &mut InFlight,
) -> (PinLookup, Option<tuneloop_core::pin::Pin>) {
    // No session, so no pin: see `Lineage::is_anonymous`. Nothing was looked
    // up, so nothing is recorded either -- `pin_hit` counts lookups, and a
    // request that could not have had a pin is not a miss.
    if in_flight.lineage.is_anonymous() {
        return (PinLookup::Missing, None);
    }
    let key = PinKey::new(&in_flight.org_id, &in_flight.lineage);
    let read = pins.read(&key, in_flight.received_at_ms).await;
    let (lookup, sized) = match read {
        Ok(Some(pin)) => (
            PinLookup::Found {
                model: pin.model.clone(),
                signals: pin.signals.clone(),
            },
            Some(pin),
        ),
        Ok(None) => (PinLookup::Missing, None),
        Err(error) => {
            // Degraded, not failed. A Redis blip must not take a developer's
            // session with it, and §8 is explicit that this must not be read as
            // a miss: a miss is an instruction to take the default, and
            // obeying it here would move every in-flight conversation at once.
            tracing::warn!(%error, "pin table unavailable on read; serving the default");
            (PinLookup::Unavailable, None)
        }
    };
    in_flight.pin_read = Some(lookup.clone());
    (lookup, sized)
}

/// Decide how the upstream request gets its credential, or refuse to send it.
///
/// The caller's own credential is forwarded when they brought one (see
/// `ApiKey::client_credential`) and it is the kind this provider is sent (see
/// [`forwards`]). Otherwise the provider's own is used, which is what lets one
/// provider serve a mixed fleet with no per-developer configuration.
///
/// A provider that opts into client credentials and holds none of its own is
/// subscription-only, and a caller whose credential it is not sent stops here.
/// The alternative is an unauthenticated request upstream for a 401 the caller
/// cannot act on -- or, worse, their token sent to a vendor that never issued
/// it. Note the condition is the *pair*: a provider holding no credential and
/// not opting in is an upstream that wants no credential — a local model
/// server — and attaching nothing is the right answer there.
///
/// `config_version` names the snapshot this refusal was decided under. It is
/// `None` only while the gateway still boots from a YAML file, which has no
/// version to name.
// A `Response` is a chunky `Err`, but this is the request path: both callers
// return it immediately, so there is nothing to gain by boxing it first.
#[allow(clippy::result_large_err)]
fn credential_plan<'a>(
    resolved: &'a Resolved,
    client_credential: Option<ClientCredential>,
    config_version: Option<i64>,
) -> Result<CredentialPlan<'a>, Response> {
    if forwards(resolved, client_credential) {
        return Ok(CredentialPlan::ForwardClient);
    }

    if nothing_authenticates(resolved, client_credential) {
        return Err(forbidden(&subscription_refusal(
            resolved,
            client_credential,
            config_version,
        )));
    }

    // Configured, routable, and unusable. Refusing here is the point of
    // `optional`: the provider stays in the registry so a request for its
    // models cannot fall through to the wire's default and reach an account
    // nobody meant to bill, and the 403 names the variable rather than leaving
    // the caller to interpret an upstream 401.
    if resolved.credential_absent {
        return Err(forbidden(&format!(
            "provider `{}` has no credential. It is marked `optional`, so this gateway \
             serves the rest of its config without it; add the credential to the \
             provider and publish to use these models.{}",
            resolved.provider_id,
            // Naming the version the refusal was decided under is what makes a
            // support answer checkable: a caller who has just published sees
            // immediately whether the gateway is still serving the old one, and
            // the 30s reconcile explains itself instead of looking like a bug.
            match config_version {
                Some(v) => format!(" (serving config version {v})"),
                None => String::new(),
            },
        )));
    }

    if let Some(name) = &resolved.custom.auth_header {
        return Ok(CredentialPlan::ProviderHeader(&resolved.credential, name));
    }
    if resolved.bearer_auth {
        return Ok(CredentialPlan::ProviderBearer(&resolved.credential));
    }
    Ok(CredentialPlan::Provider(&resolved.credential))
}

/// Why a subscription-only provider will not serve this caller, and what
/// would let it.
fn subscription_refusal(
    resolved: &Resolved,
    client_credential: Option<ClientCredential>,
    config_version: Option<i64>,
) -> String {
    let provider = &resolved.provider_id;
    let no_key = "This gateway holds no credential of its own for it.";
    match (resolved.provider_type, client_credential) {
        (Some(ProviderType::AnthropicSubscription), Some(ClientCredential::Other)) => format!(
            "provider `{provider}` is an Anthropic subscription, which is sent only Claude \
             Code's own credential, and this request is not Claude Code's. {no_key}"
        ),
        (Some(ProviderType::OpenaiSubscription), Some(ClientCredential::ClaudeCode)) => format!(
            "provider `{provider}` is an OpenAI subscription, and Claude Code's credential is \
             Anthropic's, so it is never sent there. {no_key}"
        ),
        (Some(ProviderType::AnthropicSubscription | ProviderType::OpenaiSubscription), _) => {
            format!(
                "provider `{provider}` serves subscription callers only. {no_key} Send yours \
                 in `Authorization`, with the gateway key in `{GATEWAY_KEY_HEADER}`."
            )
        }
        // A snapshot published before the compiler wrote the type, or a
        // hand-written provider that does not name one.
        _ => format!(
            "provider `{provider}` is sent no caller's credential, because its configuration \
             does not name its `provider_type`. {no_key} Republish the configuration to add \
             it{}.",
            match config_version {
                Some(v) => format!(" (serving config version {v})"),
                None => String::new(),
            },
        ),
    }
}

/// Everything about the inbound request that building an outbound needs.
///
/// A struct rather than four more parameters because [`outbound_for`] is called
/// once per *attempt*: these four are identical on every one of them, and the
/// thing that differs between attempts is `resolved`. Keeping them together is
/// what makes that read at the call site.
struct Inbound<'a> {
    method: &'a Method,
    uri: &'a http::Uri,
    headers: &'a HeaderMap,
    client_credential: Option<ClientCredential>,
    /// Which snapshot this request is being served under, for the one refusal
    /// that has to name it: a 403 over a credential the organization has not
    /// supplied. `None` on a gateway configured from a file, where there is no
    /// version and naming one would send an operator looking in the wrong
    /// place.
    config_version: Option<i64>,
}

/// A request the gateway refused before any upstream saw it.
///
/// §3.7: every one of these used to be a bare `return` out of `relay`, upstream
/// of every `capture.submit` — so a routed request the gateway itself declined
/// recorded **nothing**. That is auto-routing.md §13's "a refused routed request
/// records nothing", and it makes the failure class this feature exists to act
/// on the one class the data cannot count. `check_servable` proves every tier
/// option *resolves*; it proves nothing about whether its credential is there at
/// request time, which is exactly the case a fallback is for.
struct Refusal {
    /// What the client is told — byte for byte what each early return sent
    /// before this type existed.
    response: Response,
    /// What the row calls it. Named per refusal rather than shared, because
    /// "this provider has no credential" and "this pair has no adapter" are
    /// different facts calling for different fixes, and a single
    /// `refused_before_dispatch` would put them in one bucket.
    kind: &'static str,
    status: u16,
}

impl Refusal {
    /// The status is read back off the response rather than passed beside it,
    /// so the row and the client can never disagree about what happened.
    fn new(response: Response, kind: &'static str) -> Self {
        Self {
            status: response.status().as_u16(),
            response,
            kind,
        }
    }
}

/// The client's inbound path, with the provider's configured prefix removed
/// if it is there.
///
/// Applied to the client's path on a same-wire relay and to the path
/// translation builds, both of which are `/v1/...`. Not to InvokeModel, whose
/// path is Bedrock's own. See `Provider::strip_path_prefix` for why a provider
/// can need this at all.
fn strip_configured_prefix(resolved: &Resolved, path_and_query: &str) -> String {
    match &resolved.strip_path_prefix {
        Some(prefix) if path_and_query.starts_with(prefix.as_str()) => {
            path_and_query[prefix.len()..].to_string()
        }
        _ => path_and_query.to_string(),
    }
}

/// Who a translated request goes to, and so who its reasoning may go back to:
/// the provider the attempt resolved to and the name the model is sent as.
fn upstream_of(resolved: &Resolved) -> Upstream {
    Upstream::new(&resolved.provider_id, &resolved.upstream_model)
}

/// Everything between a resolved model and a request on the wire: the body
/// rewrite, the URI, the credential plan, the headers, and Bedrock's signature.
///
/// Lifted out of `relay` to do two jobs at once (§4.3). It is the **single
/// funnel** that makes the refusals above recordable instead of silent; and it
/// is re-callable per attempt, which is what a failover needs, because almost
/// nothing here survives a change of model. §3.9: `sign_bedrock` signs a
/// SHA-256 of the exact body against a path that embeds the model, so a reused
/// signature 403s; `upstream_headers` attaches the credential in the shape the
/// *wire* wants; and `response_wire`/`client_tools` are set from the
/// translation and must be reset — including back to `None` when the fallback
/// is same-wire and the first attempt was not.
///
/// Everything that names the provider is therefore assigned **before** the
/// first fallible step, so that a refusal row still says what it was refused
/// for. A row that recorded the refusal without the provider would be §3.11's
/// case — a tier failing over from a subscription to an AWS bill — with the
/// half that moves the money missing.
// A `Response` is a chunky `Err` for the same reason `credential_plan`'s is:
// this is the request path, the caller either returns it or records it and
// returns it, and boxing first would allocate on the way to an error that is
// already the slow case.
#[allow(clippy::result_large_err)]
fn outbound_for(
    resolved: &Resolved,
    client_body: &Bytes,
    inbound: &Inbound,
    in_flight: &mut InFlight,
) -> Result<Outbound, Refusal> {
    // The whole path *and query* the client sent, not a route constant: a
    // dropped query string is invisible until an upstream behaves oddly.
    let path_and_query = inbound
        .uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or(inbound.uri.path());

    // InvokeModel needs Bedrock's body and binary event-stream framing;
    // cross-wire translation needs a body in the upstream format. A same-wire
    // OpenAI-format request on Bedrock can relay its bytes, even when signed.
    let bedrock = resolved.transport == Transport::Bedrock;
    // Only Claude models take InvokeModel. An OpenAI-format model on Bedrock is
    // served at its `/openai` path in plain SSE, with `model` left in the body.
    let invoke = resolved.invokes_bedrock();

    in_flight.provider_id = resolved.provider_id.clone();
    // The format this model is served in, per model: Bedrock serves Claude on
    // Anthropic's and GPT on Responses, under one provider and one price list.
    in_flight.upstream_wire = resolved.wire.to_string();
    in_flight.price = Some(price_of(resolved));
    in_flight.custom = resolved.is_custom();
    in_flight.rates = resolved.custom.rates;
    in_flight.served_model = Some(resolved.gateway_model.clone());
    in_flight.subscription = resolved.billing == Billing::Subscription;
    in_flight.transport = resolved.transport.to_string();
    in_flight.model_upstream = resolved.upstream_model.clone();
    // A refcount bump, not a copy: the recorder and the upstream share bytes.
    //
    // The client's own bytes, before any conversion. What we store, and what
    // `Shape` is measured from. The rule is: capture whatever we did not
    // generate. On the way back that means the provider's bytes, because the
    // client's view is derived from them; on the way out it means the client's,
    // because the provider's view is derived from *these*. Storing a body we
    // wrote would record our own output as if it were evidence -- and measuring
    // it with the inbound reader, as this did, silently reported zero messages
    // and no images for every translated turn.
    in_flight.request_body = client_body.clone();
    // Reset rather than assigned-if-set (§3.9). These three are the fields a
    // previous attempt can leave behind: a same-wire fallback after a
    // translated first attempt must go back to `None`, or the response path
    // encodes a conversion that is not happening.
    in_flight.response_wire = None;
    in_flight.client_tools = Default::default();
    in_flight.credential_mode = "provider";
    in_flight.fold_stream = false;

    // Whatever this request becomes, it must name the *upstream's* model rather
    // than ours whenever `upstream_id` renamed it. Each branch below discharges
    // that differently and all three have to: translation rebuilds the body and
    // writes the name into it, InvokeModel removes `model` from the body entirely
    // and carries it in the URL, and a same-wire relay forwards the client's
    // bytes and so has to rewrite the one field. Missing it in the third is why
    // a renamed model reached the provider under the gateway's own id.
    // A conversation that passed through a non-Anthropic model carries thinking
    // blocks Anthropic never signed, and an Anthropic-format upstream verifies
    // every signature it is sent. Removed before the body goes anywhere that
    // checks; the captured request stays the client's own bytes. Not for a host
    // the catalog says does not check (OpenCode Go), whose models would lose
    // their own reasoning for nothing.
    let stripped;
    //
    // A search this gateway reported from a Responses upstream goes the same
    // way, and before every Messages host: its blocks mean something only to
    // the upstream that ran it.
    let client_body = if resolved.translate.is_none() && resolved.wire == Wire::AnthropicMessages {
        let thinking = (resolved.capabilities.verifies_thinking_signatures != Some(false))
            .then(|| peek::strip_unverifiable_thinking(client_body))
            .flatten();
        let search = peek::strip_gateway_search(thinking.as_deref().unwrap_or(client_body));
        match search.or(thinking) {
            Some(rewritten) => {
                stripped = Bytes::from(rewritten);
                &stripped
            }
            None => client_body,
        }
    } else if resolved.translate.is_none() && resolved.wire == Wire::GeminiGenerateContent {
        // The same for Gemini, which reads every signature it is sent: another
        // model's reasoning, carried back in `thoughtSignature`, is a 400 to it.
        match tuneloop_core::gemini::replace_gateway_signatures(client_body) {
            Some(rewritten) => {
                stripped = Bytes::from(rewritten);
                &stripped
            }
            None => client_body,
        }
    } else {
        client_body
    };
    let (path_and_query, body, wants_stream) = if let Some(conversion) = resolved.translate {
        match translate::request(client_body, conversion, &upstream_of(resolved)) {
            Ok(translated) => {
                if !translated.dropped.is_empty() {
                    // A capability the upstream is not being told about. Visible
                    // here rather than inferred from a behaviour difference.
                    tracing::debug!(
                        dropped = ?translated.dropped,
                        "fields with no equivalent in the target protocol"
                    );
                }
                // Translation sends the converted body to its own path, never
                // the client's, so it only ever turns one generation into
                // another. Anything else reaching here -- `count_tokens`, which
                // calls `relay` directly -- would go out as a full, billed
                // generation, and the client would be handed a message where it
                // reads a count. There is no equivalent to convert it into.
                if conversion.from == Wire::GeminiGenerateContent {
                    let Some((_, action)) =
                        tuneloop_core::gemini::parse_model_action(inbound.uri.path())
                            .filter(|(_, action)| action.is_generation())
                    else {
                        return Err(Refusal::new(
                            not_implemented(&format!(
                                "`{}` has no equivalent for this model, which is served over {}",
                                inbound.uri.path(),
                                conversion.to,
                            )),
                            "translation_needs_generation",
                        ));
                    };
                    if !action.is_stream() {
                        in_flight.fold_stream = true;
                    }
                } else {
                    if inbound.uri.path() != translate::upstream_path(conversion.from) {
                        return Err(Refusal::new(
                            not_implemented(&format!(
                                "`{}` has no equivalent for this model, which is served over {}",
                                inbound.uri.path(),
                                conversion.to,
                            )),
                            "translation_needs_generation",
                        ));
                    }
                    // Only a stream is read back. An Anthropic client that asked
                    // for one JSON body -- Claude Code's fallback after a stream
                    // fails -- gets the stream folded into a message, which is why
                    // the converter asks the upstream to stream regardless. Codex
                    // always streams and there is no fold into a Responses body, so
                    // refusing it plainly beats handing it an Anthropic one.
                    if !translated.stream {
                        if conversion.from != Wire::AnthropicMessages {
                            return Err(Refusal::new(
                                not_implemented(
                                    "this gateway can only translate streaming requests between \
                                     protocols; send `stream: true`",
                                ),
                                "translation_needs_stream",
                            ));
                        }
                        in_flight.fold_stream = true;
                    }
                }
                in_flight.response_wire = Some(conversion.to);
                in_flight.client_tools = translated.client_tools;
                let (converted, remedied) =
                    reshape_translated(&resolved.capabilities, conversion.to, translated.body);
                in_flight.remedies_applied.extend(remedied);
                // Translation and Bedrock are not alternatives. A Bedrock
                // provider reached by translation needs both: the body rebuilt
                // in the format it speaks, and then Bedrock's envelope around
                // it. Taking only the first sends `/v1/messages` to
                // bedrock-runtime, which answers 200 with an
                // `UnknownOperationException` and no frames at all -- a stream
                // that closes before it starts, from the client's side.
                if invoke {
                    match bedrock_req::transform_request(
                        &converted,
                        &bedrock_betas(inbound.headers, &resolved.upstream_model, &converted),
                    ) {
                        Ok(transformed) => (
                            bedrock_req::upstream_path(
                                &resolved.upstream_model,
                                transformed.stream,
                            ),
                            Bytes::from(transformed.body),
                            transformed.stream,
                        ),
                        Err(error) => {
                            return Err(Refusal::new(
                                bad_request(&error.to_string()),
                                "bedrock_transform",
                            ))
                        }
                    }
                } else {
                    // The provider's prefix applies to a path we built as much
                    // as to one the client sent: Gemini's OpenAI endpoint is
                    // `/v1beta/openai/chat/completions`, so a Claude Code turn
                    // translated to `/v1/chat/completions` reaches it only with
                    // the `/v1` taken off.
                    (
                        strip_configured_prefix(resolved, translate::upstream_path(conversion.to)),
                        converted,
                        translated.stream,
                    )
                }
            }
            Err(error) => {
                return Err(Refusal::new(
                    bad_request(&error.to_string()),
                    "translation_failed",
                ))
            }
        }
    } else if invoke {
        match bedrock_req::transform_request(
            client_body,
            &bedrock_betas(inbound.headers, &resolved.upstream_model, client_body),
        ) {
            Ok(transformed) => {
                if !transformed.dropped.is_empty() {
                    // The client asked for something it is not getting. Visible
                    // here rather than inferred from a behaviour difference.
                    tracing::debug!(
                        dropped = ?transformed.dropped,
                        "removed fields bedrock does not accept"
                    );
                }
                let path = bedrock_req::upstream_path(&resolved.upstream_model, transformed.stream);
                (path, Bytes::from(transformed.body), transformed.stream)
            }
            Err(error) => {
                return Err(Refusal::new(
                    bad_request(&error.to_string()),
                    "bedrock_transform",
                ))
            }
        }
    } else if resolved.wire == Wire::GeminiGenerateContent {
        let Some((_, action)) = tuneloop_core::gemini::parse_model_action(inbound.uri.path())
        else {
            return Err(Refusal::new(
                not_found("unrecognized Gemini v1beta action"),
                "bad_gemini_path",
            ));
        };
        let mut upstream_path = format!(
            "/v1beta/models/{}:{}",
            resolved.upstream_model,
            action.as_str(),
        );
        if let Some(query) = inbound.uri.query() {
            let filtered: Vec<&str> = query
                .split('&')
                .filter(|pair| !pair.is_empty() && !pair.starts_with("key="))
                .collect();
            if !filtered.is_empty() {
                upstream_path.push('?');
                upstream_path.push_str(&filtered.join("&"));
            }
        }
        (upstream_path, client_body.clone(), action.is_stream())
    } else {
        // A same-wire HTTP relay forwards the client's bytes, so a provider
        // that renames a model needs its own name written into the body --
        // `upstream_id` otherwise resolves, records, and never reaches the
        // wire. Unchanged is the overwhelmingly common answer and keeps the
        // byte relay intact.
        let upstream_path = strip_configured_prefix(resolved, path_and_query);
        match peek::rewrite_model(
            client_body,
            &resolved.upstream_model,
            DEFAULT_PEEK_LIMIT_BYTES,
        ) {
            peek::Rewrite::Unchanged => (upstream_path, client_body.clone(), false),
            peek::Rewrite::Rewritten(rewritten) => (upstream_path, Bytes::from(rewritten), false),
        }
    };
    // A custom model's fixed fields go on the body as sent, translated or
    // not, and on a generation alone: a count of tokens is not a request its
    // gateway pins a host for.
    let caller_wire = resolved.translate.map_or(resolved.wire, |c| c.from);
    let is_generation_path = if caller_wire == Wire::GeminiGenerateContent {
        tuneloop_core::gemini::parse_model_action(inbound.uri.path())
            .is_some_and(|(_, action)| action.is_generation())
    } else {
        inbound.uri.path() == translate::upstream_path(caller_wire)
    };
    let body = match &resolved.custom.body {
        Some(fields) if is_generation_path => with_fields(&body, fields).unwrap_or(body),
        _ => body,
    };
    let uri = match Outbound::uri_for(&resolved.base_url, &path_and_query) {
        Ok(uri) => uri,
        Err(error) => {
            return Err(Refusal::new(
                upstream_unreachable(&error.to_string()),
                "bad_upstream_url",
            ))
        }
    };

    let plan = match credential_plan(resolved, inbound.client_credential, inbound.config_version) {
        Ok(plan) => plan,
        Err(response) => return Err(Refusal::new(response, "credential_refused")),
    };
    if matches!(plan, CredentialPlan::ForwardClient) {
        in_flight.credential_mode = "client";
    }

    in_flight.event_stream = invoke && wants_stream;
    in_flight.upstream_url = uri.to_string();

    let mut headers =
        upstream_headers(inbound.headers, plan, resolved.wire, &resolved.capabilities);
    crate::headers::apply_fixed(&mut headers, &resolved.custom.headers);
    drop_refused_betas(&mut headers, resolved);
    if resolved.translate.is_some() && resolved.wire == Wire::AnthropicMessages {
        crate::headers::ensure_anthropic_version(&mut headers);
    }
    // Bedrock takes its betas in the body, from the allowlist; this is the
    // header for an HTTP Anthropic upstream (Anthropic's API, Azure).
    if !bedrock && resolved.wire == Wire::AnthropicMessages && carries_block_binding(&body) {
        crate::headers::ensure_beta(&mut headers, THINKING_BINDING_BETA);
    }
    if bedrock {
        if let Some(response) = sign_bedrock(&mut headers, resolved, &uri, uri.path(), &body) {
            return Err(Refusal::new(response, "bedrock_signing"));
        }
    }

    Ok(Outbound {
        method: inbound.method.clone(),
        uri,
        headers,
        body,
        custom: resolved.is_custom(),
    })
}

/// `body` with each of `fields` set at its top level, over the client's; `None`
/// when it is not a JSON object, which no generation body fails to be.
///
/// A parse and a reserialise, so object keys come back sorted: the bytes
/// change and the content does not, which is all a prompt cache or a thinking
/// signature is computed over. Only a model whose author set `body` pays it.
fn with_fields(body: &Bytes, fields: &serde_json::Map<String, serde_json::Value>) -> Option<Bytes> {
    let mut parsed: serde_json::Map<String, serde_json::Value> =
        serde_json::from_slice(body).ok()?;
    for (name, value) in fields {
        parsed.insert(name.clone(), value.clone());
    }
    serde_json::to_vec(&parsed).ok().map(Bytes::from)
}

/// Record a request the gateway refused, and hand back what the client is told.
///
/// `dispatch_ms` is `None` on every row this writes, and that is the row's
/// signature rather than a gap in it: nothing was ever put on the wire.
fn refused(
    capture: Option<&Capture>,
    in_flight: InFlight,
    refusal: Refusal,
    timings: &Timings,
) -> Response {
    tracing::warn!(
        id = %in_flight.id,
        provider = %in_flight.provider_id,
        model = %in_flight.model_upstream,
        key = %in_flight.key_prefix,
        status = refusal.status,
        kind = refusal.kind,
        "refused before dispatch"
    );
    if let Some(capture) = capture {
        capture.submit(Captured {
            stream_failure_status: None,
            in_flight,
            status: refusal.status,
            error_kind: Some(refusal.kind.to_string()),
            upstream_request_id: None,
            response_body: Bytes::new(),
            response_headers: Default::default(),
            response_truncated: false,
            ttft_ms: None,
            duration_ms: timings.duration_ms(Instant::now()),
            dispatch_ms: timings.dispatch_ms(),
            upstream_ttft_ms: None,
            classifier_ms: timings.classifier_ms(),
            failover_ms: timings.failover_ms(),
            first_byte_at_ms: None,
            client_aborted: false,
        });
    }
    refusal.response
}

/// What one attempt at an upstream came to, as its caller sees it.
///
/// `relay` answers the client and records the row itself in every case but one:
/// an upstream that refused in a way a sibling could plausibly answer. That one
/// is handed back **unrecorded and unsent**, because a failover has to leave
/// *one* row — naming the model that served, with what the refused attempt cost
/// attributed on it (§4.4, `012_failover.sql`). Two half-rows would make "what
/// did this request cost" a join, and would double-count routed traffic in
/// every query that already exists the moment a provider had a bad hour.
///
/// Returned by `relay` rather than handled inside it because the retry belongs
/// in `proxy` (§4.2). `count_tokens` calls `relay` directly and must never fail
/// over — Claude Code calls it constantly, it carries the whole conversation,
/// and `carries_a_decision` already excludes it from pinning for the same
/// reason. A loop inside `relay` would hand it failover for free; a flag
/// parameter would hand it failover the first time someone forgot. A return
/// type the caller has to answer for cannot be forgotten.
enum Attempt {
    /// Answered and recorded. Nothing left to decide.
    Done(Response),
    /// An option refused. Nothing recorded, nothing sent.
    Refused(Box<Refused>),
}

/// An attempt that refused, with everything needed either to try a sibling or
/// to give up and record it as the plain upstream error it is.
struct Refused {
    /// What the client is told when there is nothing to fall back onto —
    /// byte for byte what this path sent before R9, so a one-option tier
    /// behaves exactly as it did.
    response: Response,
    /// The row, built but not submitted. Its `in_flight` is what a second
    /// attempt reuses: `outbound_for` resets every field that names a provider
    /// (§3.9), so it carries the request's identity forward without carrying
    /// the refused attempt's provider with it.
    captured: Captured,
    /// Carried separately because [`Timings`] is `Copy`: `relay` marked its own
    /// copy as dispatched, and only by handing it back can `proxy` charge the
    /// refused round trip to `dispatch_ms` rather than losing it.
    timings: Timings,
    /// What the option answered. `502` where nothing was reached at all.
    status: u16,
}

/// Record a refusal there was no answer to, and return it to the client.
///
/// The giving-up half of [`Attempt::Refused`], and the only place the failed
/// attempt becomes a row of its own — which is right, because in this case it
/// *is* the request: nothing else served.
fn refused_upstream(capture: Option<&Capture>, refused: Refused) -> Response {
    if let Some(capture) = capture {
        capture.submit(refused.captured);
    }
    refused.response
}

#[allow(clippy::too_many_arguments)]
async fn relay(
    state: &AppState,
    resolved: &Resolved,
    mut in_flight: InFlight,
    client_credential: Option<ClientCredential>,
    // The caller's organization's snapshot version -- see `Inbound`.
    config_version: Option<i64>,
    method: &Method,
    inbound_uri: &http::Uri,
    // Borrowed, not owned, so that `proxy` can call this twice without cloning
    // a header map on every request to pay for the rare one that fails over.
    // Nothing here ever needed them by value: `Inbound` takes references and
    // `outbound_headers` builds its own map from them.
    inbound_headers: &HeaderMap,
    body: Bytes,
    mut timings: Timings,
) -> Attempt {
    let inbound = Inbound {
        method,
        uri: inbound_uri,
        headers: inbound_headers,
        client_credential,
        config_version,
    };
    let outbound = match outbound_for(resolved, &body, &inbound, &mut in_flight) {
        Ok(outbound) => match outbound
            .custom
            .then(|| state.client.refuses_custom(&outbound.uri))
            .flatten()
        {
            None => Ok(outbound),
            Some(problem) => Err(Refusal::new(
                forbidden(&format!(
                    "provider `{}` is a custom provider at {problem}",
                    resolved.provider_id
                )),
                "custom_address_refused",
            )),
        },
        Err(refusal) => Err(refusal),
    };
    let outbound = match outbound {
        Ok(outbound) => outbound,
        Err(refusal) => {
            // Not handed back for a retry, though §4.3 leaves room for it. The
            // one pre-dispatch refusal a sibling could answer is a missing
            // credential, and routing already declines that option before the
            // request gets here: `RegistryModels` reads `credential_absent`,
            // and whether this caller's credential is one the provider is
            // sent, at request time. What is
            // left — no adapter for the pair, no response encoder, a URI that
            // will not build — is a permanent fact about *this* model and
            // wire, and the memo's cooldown would misreport it as transient.
            return Attempt::Done(refused(
                state.capture.as_ref(),
                in_flight,
                refusal,
                &timings,
            ));
        }
    };

    // Read while `in_flight` is still ours: it is moved into the capture record
    // on the streaming path below, and both of these are needed after that.
    // `event_stream` is whether InvokeModel is streaming back binary frames,
    // settled when the request was built.
    let event_stream = in_flight.event_stream;
    // The decision is settled by here — `record_route` and the classifier both
    // ran upstream of this.
    let served = ServedBy::of(&in_flight);

    let relayed = match forward::forward(&state.client, outbound, &mut timings).await {
        Ok(relayed) => relayed,
        Err(error) => {
            tracing::warn!(
                provider = %resolved.provider_id,
                key = %in_flight.key_prefix,
                %error,
                "upstream call failed"
            );
            // §13's shape, and `worth_avoiding` accepts it: we never reached an
            // upstream, which is not the model's fault in any strict sense, but
            // a sibling on another provider is exactly the thing that would
            // have answered.
            return Attempt::Refused(Box::new(Refused {
                response: upstream_unreachable(&error.to_string()),
                captured: Captured {
                    stream_failure_status: None,
                    in_flight,
                    status: 502,
                    error_kind: Some("upstream_unreachable".to_string()),
                    upstream_request_id: None,
                    response_body: Bytes::new(),
                    response_headers: Default::default(),
                    response_truncated: false,
                    ttft_ms: None,
                    duration_ms: timings.duration_ms(Instant::now()),
                    dispatch_ms: timings.dispatch_ms(),
                    upstream_ttft_ms: None,
                    classifier_ms: timings.classifier_ms(),
                    failover_ms: timings.failover_ms(),
                    // No first byte was ever measured here, same as `ttft_ms`
                    // above: this path either failed or drained a small JSON
                    // body whole.
                    first_byte_at_ms: None,
                    client_aborted: false,
                },
                timings,
                status: 502,
            }));
        }
    };

    tracing::info!(
        id = %in_flight.id,
        provider = %resolved.provider_id,
        upstream = %resolved.transport,
        model = %resolved.upstream_model,
        key = %in_flight.key_prefix,
        status = relayed.status().as_u16(),
        "relayed"
    );

    Attempt::Done(match relayed {
        // Errors pass through verbatim: Claude Code has its own backoff for
        // 429 and 529, and reshaping those would interfere with retry logic we
        // do not own.
        Relay::Failed {
            status,
            headers,
            body,
        } => {
            let response_headers = stored_headers(&headers, &in_flight.sensitive_headers);
            let captured = Captured {
                stream_failure_status: None,
                in_flight,
                status: status.as_u16(),
                error_kind: Some("upstream_error".to_string()),
                upstream_request_id: request_id(&headers),
                response_body: body.clone(),
                response_headers,
                response_truncated: false,
                ttft_ms: None,
                duration_ms: timings.duration_ms(Instant::now()),
                dispatch_ms: timings.dispatch_ms(),
                upstream_ttft_ms: None,
                classifier_ms: timings.classifier_ms(),
                failover_ms: timings.failover_ms(),
                // No first byte was ever measured here, same as `ttft_ms`
                // above: this path either failed or drained a small JSON
                // body whole.
                first_byte_at_ms: None,
                client_aborted: false,
            };
            let reshape_gemini_err = captured.in_flight.wire == Wire::GeminiGenerateContent
                && captured.in_flight.response_wire.is_some();
            let client_body = if reshape_gemini_err {
                crate::translate::normalize_gemini_upstream_error(status.as_u16(), &body)
            } else {
                body
            };
            let mut response = build_response(
                status,
                &headers,
                axum::body::Body::from(client_body),
                &served,
            );
            if reshape_gemini_err {
                response.headers_mut().remove(http::header::CONTENT_LENGTH);
                response
                    .headers_mut()
                    .remove(http::header::CONTENT_ENCODING);
            }
            // This arm is the only one that *can* be retried, and only for the
            // statuses §3.6 names. `Relay::Failed` has already drained the body
            // whole, so nothing is committed to the client and there is a real
            // choice left to make -- which is exactly what `Relay::Stream` is
            // not: that one is live `Incoming`, and by the time anything could
            // go wrong the first bytes are gone.
            //
            // The same predicate the memo is written from, so "what we retry
            // onto a sibling" and "what we avoid next time" cannot drift.
            if worth_avoiding(status.as_u16()) {
                return Attempt::Refused(Box::new(Refused {
                    response,
                    captured,
                    timings,
                    status: status.as_u16(),
                }));
            }
            if let Some(capture) = &state.capture {
                capture.submit(captured);
            }
            response
        }
        Relay::Stream {
            status,
            headers,
            body,
        } => {
            note_plan(state, &in_flight, &headers);
            // Whether this is a stream is the response's answer, not the
            // request's. `"stream": true` can sit past the peek window in a
            // 150KB body, and a bigger window only moves the cliff; the
            // content-type is authoritative when present. Without it (as on
            // Codex subscriptions), capture checks the recorded response prefix
            // off the request path once the bytes have arrived.
            in_flight.stream = is_event_stream(&headers).unwrap_or(false);

            // The name this response reports as its model. A translated
            // response has no provider bytes to echo, so the gateway writes one
            // -- and on a routed request that must be the model that answered,
            // not the id that asked. A passthrough relay already reports the
            // real thing, having never rewritten the response at all, so this
            // is what keeps the two paths saying the same kind of name.
            let mut encoder = resolved.translate.and_then(|c| {
                Encoder::for_conversion(
                    c,
                    &in_flight.gateway_model(),
                    in_flight.id.clone(),
                    in_flight.received_at_ms / 1000,
                    &in_flight.client_tools,
                    &upstream_of(resolved),
                )
            });
            // Routing and encoding decide what is convertible in two separate
            // places, and they can drift. Without this the client is handed the
            // provider's own bytes in a format it cannot read -- which looks
            // like a corrupt stream rather than an unsupported route.
            if resolved.translate.is_some() && encoder.is_none() {
                // Recorded like the pre-dispatch refusals above, though it is
                // not one: the upstream answered and the client is still handed
                // an error. It reached this far without a row for the same
                // reason they did -- `in_flight` is moved into the response body
                // on the line after next, so the only `submit` on this path is
                // one the stream makes later, and a `return` here made the whole
                // request vanish.
                return Attempt::Done(refused(
                    state.capture.as_ref(),
                    in_flight,
                    Refusal::new(
                        not_implemented(
                            "this gateway can route this conversion but cannot encode the \
                             response for it; the pair has no adapter",
                        ),
                        "no_response_encoder",
                    ),
                    &timings,
                ));
            }

            // A client that asked for one JSON body gets one: the stream is read
            // to its end and folded before anything is sent. Nothing being sent
            // yet is also what lets a failure be a real status here rather than
            // an `error` event after a 200. No keepalive either -- a ping is
            // not JSON -- so a silent upstream meets the ingress's idle limit,
            // the same ten minutes Anthropic gives a non-streaming request.
            //
            // `fold_stream` is only set on a translated request, and one with no
            // encoder was refused just above, so the `Some` always matches.
            if let Some(encoder) = encoder.take_if(|_| in_flight.fold_stream) {
                let response_headers = stored_headers(&headers, &in_flight.sensitive_headers);
                let folded = crate::translate::TranslatedBody::new(
                    body,
                    encoder,
                    if event_stream {
                        Some(tuneloop_core::eventstream::EventStreamDecoder::new())
                    } else {
                        None
                    },
                    state.capture.clone(),
                    in_flight,
                    status.as_u16(),
                    request_id(&headers),
                    response_headers,
                    timings,
                )
                .into_message()
                .await;
                let mut response = build_response(
                    folded.status,
                    &headers,
                    axum::body::Body::from(folded.body),
                    &served,
                );
                // What the upstream said about its stream does not describe
                // this body.
                response.headers_mut().insert(
                    http::header::CONTENT_TYPE,
                    http::HeaderValue::from_static("application/json"),
                );
                response.headers_mut().remove(http::header::CONTENT_LENGTH);
                return Attempt::Done(response);
            }

            // Keep the client and the ingress alive while any Anthropic SSE
            // stream is silent. Wrap the emitted body rather than the upstream:
            // translated streams may buffer partial events and capture must keep
            // only the provider's bytes, not our synthesized pings.
            let keepalive = in_flight.wire == Wire::AnthropicMessages && in_flight.stream;
            let response_headers = stored_headers(&headers, &in_flight.sensitive_headers);
            let out = if let Some(encoder) = encoder {
                // One format in, another out. The client cannot read what the
                // provider sent.
                axum::body::Body::new(crate::translate::TranslatedBody::new(
                    body,
                    encoder,
                    // Bedrock answers a translated request in frames, not SSE.
                    if event_stream {
                        Some(tuneloop_core::eventstream::EventStreamDecoder::new())
                    } else {
                        None
                    },
                    state.capture.clone(),
                    in_flight,
                    status.as_u16(),
                    request_id(&headers),
                    response_headers,
                    timings,
                ))
            } else if event_stream {
                // Frames in, SSE out. The client cannot read what Bedrock sent.
                axum::body::Body::new(crate::bedrock::BedrockBody::new(
                    body,
                    state.capture.clone(),
                    in_flight,
                    status.as_u16(),
                    request_id(&headers),
                    response_headers,
                    timings,
                ))
            } else {
                match state.capture.clone() {
                    // The body records itself as the client reads it, and emits
                    // on drop -- which is also what catches a disconnect.
                    Some(capture) => axum::body::Body::new(CaptureBody::new(
                        body,
                        capture,
                        in_flight,
                        status.as_u16(),
                        request_id(&headers),
                        response_headers,
                        timings,
                    )),
                    None => axum::body::Body::new(body),
                }
            };
            let out = if keepalive {
                axum::body::Body::new(crate::keepalive::KeepAliveBody::new(
                    out,
                    crate::keepalive::PING_INTERVAL,
                ))
            } else {
                out
            };
            let mut response = build_response(status, &headers, out, &served);
            if keepalive {
                // These bytes are no longer the upstream's exact length. A
                // forwarded Content-Length would truncate the downstream stream
                // at the original boundary (or leave it waiting for bytes).
                response.headers_mut().remove(http::header::CONTENT_LENGTH);
            }
            response
        }
    })
}

/// Whether the upstream declares server-sent events. A missing header leaves
/// detection to capture, which can inspect the response without delaying it.
fn is_event_stream(headers: &HeaderMap) -> Option<bool> {
    headers.get(http::header::CONTENT_TYPE).map(|value| {
        value
            .to_str()
            .is_ok_and(|value| value.starts_with("text/event-stream"))
    })
}

/// Response headers as we store them: everything the upstream sent, with any
/// credential-shaped value reduced to its shape.
fn stored_headers(
    headers: &HeaderMap,
    extra_sensitive: &[String],
) -> std::collections::BTreeMap<String, String> {
    redact_headers_with(
        headers.iter().filter_map(|(name, value)| {
            // Preserve content-type's presence even if its value is not
            // readable: capture must only sniff when the header is absent.
            let value = value
                .to_str()
                .ok()
                .or_else(|| (name == http::header::CONTENT_TYPE).then_some(""))?;
            Some((name.as_str(), value))
        }),
        extra_sensitive,
    )
}

/// Take the betas this provider refuses whole requests for out of the header.
/// The record keeps what the client sent; see `upstream_headers`.
fn drop_refused_betas(headers: &mut HeaderMap, resolved: &Resolved) {
    if !resolved.refused_betas.is_empty() {
        crate::headers::drop_betas(headers, |beta| {
            resolved.refused_betas.iter().any(|refused| refused == beta)
        });
    }
}

/// Attach the SigV4 headers.
///
/// `content-type` is forced rather than forwarded so the value we sign and the
/// value we send cannot diverge -- a mismatch there is a 403 that reads like a
/// credential problem.
fn sign_bedrock(
    headers: &mut HeaderMap,
    resolved: &Resolved,
    uri: &http::Uri,
    path: &str,
    body: &Bytes,
) -> Option<Response> {
    // A Bedrock API key is a bearer token: no canonical request, no signing,
    // nothing to get subtly wrong. Prefer it whenever one is configured.
    if let Credential::BedrockBearer(token) = &resolved.credential {
        return match http::HeaderValue::from_str(&format!("Bearer {token}")) {
            Ok(mut value) => {
                value.set_sensitive(true);
                headers.insert(http::header::AUTHORIZATION, value);
                headers.insert(
                    http::header::CONTENT_TYPE,
                    http::HeaderValue::from_static("application/json"),
                );
                None
            }
            Err(_) => Some(upstream_unreachable(
                "the configured Bedrock API key is not a valid header value",
            )),
        };
    }

    let Credential::Aws {
        access_key,
        secret_key,
        session_token,
        region,
    } = &resolved.credential
    else {
        return Some(upstream_unreachable(&format!(
            "provider `{}` is a bedrock upstream without a Bedrock API key or AWS credentials",
            resolved.provider_id
        )));
    };

    let Some(host) = uri.host() else {
        return Some(upstream_unreachable("bedrock endpoint has no host"));
    };

    const JSON: &str = "application/json";
    let signed = sigv4::sign_post(
        &sigv4::AwsCredentials {
            access_key,
            secret_key,
            session_token: session_token.as_deref(),
            region,
        },
        bedrock_req::SERVICE,
        host,
        path,
        uri.query().unwrap_or(""),
        JSON,
        body,
        now_secs(),
    );

    let set = |headers: &mut HeaderMap, name: &'static str, value: &str| {
        if let Ok(value) = http::HeaderValue::from_str(value) {
            headers.insert(http::HeaderName::from_static(name), value);
        }
    };
    set(headers, "content-type", JSON);
    set(headers, "x-amz-date", &signed.amz_date);
    set(headers, "x-amz-content-sha256", &signed.content_sha256);
    if let Some(token) = &signed.session_token {
        set(headers, "x-amz-security-token", token);
    }
    match http::HeaderValue::from_str(&signed.authorization) {
        Ok(mut value) => {
            value.set_sensitive(true);
            headers.insert(http::header::AUTHORIZATION, value);
            None
        }
        Err(_) => Some(upstream_unreachable(
            "could not build the AWS authorization header",
        )),
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn request_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get("request-id")
        .or_else(|| headers.get("x-request-id"))
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// The gateway model id that served a request, on the response itself.
pub const ROUTE_MODEL_HEADER: &str = "x-tuneloop-route-model";
/// What the request-path classifier called the ask, on the response itself.
pub const TASK_TYPE_HEADER: &str = "x-tuneloop-task-type";

/// What served this request, for the two headers above.
///
/// Every client that is not Claude Code sees response headers, and a header is
/// the freshest possible signal: it describes the request it is attached to,
/// with none of `GET /v1/route`'s one-turn lag and no round trip. Claude Code's
/// statusline never sees one, which is why the endpoint exists at all — this is
/// the thing Codex, opencode and a shell script should read instead.
///
/// Both fields come from the same two facts the pin stores, so the header and
/// the endpoint are two readings of one decision rather than two decisions.
/// They are produced by different halves of the request/capture split, which is
/// what makes an agreement test between them a real check.
struct ServedBy {
    /// The routed model where one was chosen, and the client's own name
    /// otherwise — never `tuneloop-auto`, which is what was *asked for*.
    model: String,
    /// `None` on named traffic, on a continuation, and on any turn whose
    /// classifier did not answer. Absent rather than guessed.
    task_type: Option<String>,
}

impl ServedBy {
    /// Read before `in_flight` is moved into the capture record, which is the
    /// only ordering constraint here.
    fn of(in_flight: &InFlight) -> Self {
        Self {
            model: in_flight.gateway_model(),
            task_type: in_flight
                .classified
                .as_ref()
                .and_then(|outcome| outcome.labels.as_ref()?.get("task_type").cloned()),
        }
    }

    /// A value that will not go into a header is dropped rather than escaped.
    /// Gateway model ids and the classifier's enum are both ASCII, so this is a
    /// guard against a future id rather than a case anything reaches today —
    /// and a response that loses a display header is better than one that
    /// fails to send.
    fn apply(&self, headers: &mut HeaderMap) {
        let mut set = |name: &'static str, value: &str| {
            if let Ok(value) = http::HeaderValue::from_str(value) {
                headers.insert(name, value);
            }
        };
        set(ROUTE_MODEL_HEADER, &self.model);
        if let Some(task_type) = &self.task_type {
            set(TASK_TYPE_HEADER, task_type);
        }
    }
}

fn build_response(
    status: StatusCode,
    upstream: &HeaderMap,
    body: axum::body::Body,
    served: &ServedBy,
) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    // `downstream_headers` is a filter over the *upstream's* headers and
    // replaces the map wholesale, so ours are added after it here rather than
    // at each of the four call sites — where the next one added would forget.
    *response.headers_mut() = downstream_headers(upstream);
    served.apply(response.headers_mut());
    response
}

/// The model name, from the cheap scan where possible and a full parse where not.
///
/// The scan reads about fifty bytes; the parse reads megabytes. Falling back is
/// correct rather than fast, which is the right trade for the rare shapes the
/// scanner declines to guess at.
fn requested_model(body: &Bytes) -> Option<String> {
    let scanned = peek::peek(body, DEFAULT_PEEK_LIMIT_BYTES);
    if let Some(model) = scanned.model {
        return Some(model);
    }
    if scanned.complete {
        // The scanner saw the whole object: there is genuinely no model.
        return None;
    }
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()?
        .get("model")?
        .as_str()
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Which TTL a request's writes carry, for each way it can reach a model.
    #[test]
    fn the_write_ttl_follows_the_breakpoints_the_upstream_actually_receives() {
        let hour = Some(CacheTtl::OneHour);
        // Passed through to Messages: the client's own last breakpoint.
        assert_eq!(
            write_ttl(Wire::AnthropicMessages, false, hour),
            CacheTtl::OneHour
        );
        assert_eq!(
            write_ttl(Wire::AnthropicMessages, false, Some(CacheTtl::FiveMinutes)),
            CacheTtl::FiveMinutes
        );
        // Declared nothing: Anthropic's default.
        assert_eq!(
            write_ttl(Wire::AnthropicMessages, false, None),
            CacheTtl::FiveMinutes
        );
        // Converted to Messages: the gateway's breakpoints, not the client's.
        assert_eq!(
            write_ttl(Wire::AnthropicMessages, true, hour),
            CacheTtl::FiveMinutes
        );
        // An OpenAI-style upstream has no breakpoints to carry one.
        assert_eq!(
            write_ttl(Wire::OpenaiResponses, true, hour),
            CacheTtl::FiveMinutes
        );
        assert_eq!(
            write_ttl(Wire::OpenaiChatCompletions, true, hour),
            CacheTtl::FiveMinutes
        );
    }

    /// `write_ttl` says a converted request writes at five minutes because that
    /// is what the converter writes. That is a fact about `translate`, not about
    /// this file, so it is checked against `translate`: convert a Codex-shaped
    /// body, read the breakpoints back the way a Messages body is read, and
    /// the tip must name the TTL `write_ttl` prices it at. If the converter
    /// starts asking for an hour, this fails here rather than the router quietly
    /// under-pricing every converted rebuild by 1.6x.
    #[test]
    fn a_converted_request_writes_at_the_ttl_the_converter_marks() {
        let codex = br#"{"model":"gpt-5.5","instructions":"You are Codex.",
            "input":[{"role":"user","content":[{"type":"input_text","text":"hello"}]}]}"#;
        let converted = tuneloop_core::translate::responses_to_anthropic(codex, "claude-opus-5")
            .expect("converts");
        let value: serde_json::Value = serde_json::from_slice(&converted.body).unwrap();
        let marked = cache::anchors_of(&value, Wire::AnthropicMessages)
            .declared_tip_ttl_ms()
            .map(CacheTtl::from_ms);
        assert_eq!(marked, Some(write_ttl(Wire::AnthropicMessages, true, None)));
    }

    /// The organization these tests run as.
    ///
    /// A literal rather than an import: the point of the tenant parameter is
    /// that a test wanting two organizations can just pass another string, and
    /// a shared constant is how that stops being possible.
    const TENANT: &str = "org_test";

    /// The memo key these tests assert on, built with the same tenant the
    /// gateway passes on both the decision path and the mark — so a test that
    /// built a key any other way would be asserting about a partition no
    /// request ever lands in.
    ///
    /// Which tenant is not the point here; that these two paths agree on one
    /// is. A test that wants to show they must *disagree* — one org's cooldown
    /// not becoming another's — passes its own strings to `HealthKey::new`
    /// rather than reaching for this.
    fn health_key(credential: CredentialScope<'_>, model: &str) -> HealthKey {
        HealthKey::new(TENANT, credential, model)
    }

    /// One organization's configuration, as these tests describe it.
    fn org_runtime(registry: Registry, routing: Option<Routing>) -> OrgRuntime {
        OrgRuntime {
            // No published version: these build a registry directly, the way
            // the YAML shim does, rather than loading a snapshot.
            version: None,
            registry,
            routing,
            classifier: None,
            drafts: Default::default(),
        }
    }

    /// A gateway serving exactly one organization -- what every test that is
    /// not *about* tenancy wants.
    fn one_org(registry: Registry, routing: Option<Routing>) -> Orgs {
        Orgs::of_one(TENANT, org_runtime(registry, routing))
    }
    use std::time::Duration;

    #[test]
    fn takes_the_model_from_the_cheap_scan() {
        let body = Bytes::from_static(br#"{"model":"claude-opus-5","stream":true}"#);
        assert_eq!(requested_model(&body).as_deref(), Some("claude-opus-5"));
    }

    #[test]
    fn falls_back_to_a_full_parse_when_the_scan_declines() {
        // An escaped value makes the scanner refuse rather than guess.
        let body = Bytes::from_static(br#"{"model":"weird-name"}"#);
        assert_eq!(requested_model(&body).as_deref(), Some("weird-name"));
    }

    #[test]
    fn a_complete_body_with_no_model_needs_no_second_pass() {
        let body = Bytes::from_static(br#"{"max_tokens":10}"#);
        assert_eq!(requested_model(&body), None);
    }

    #[test]
    fn junk_is_rejected_rather_than_forwarded() {
        assert_eq!(requested_model(&Bytes::from_static(b"not json")), None);
        assert_eq!(requested_model(&Bytes::from_static(b"")), None);
        assert_eq!(requested_model(&Bytes::from_static(b"[1,2,3]")), None);
    }

    #[test]
    fn a_nested_model_does_not_win_over_the_real_one() {
        let body = Bytes::from_static(
            br#"{"messages":[{"role":"user","content":"model: DECOY"}],"model":"claude-sonnet-5"}"#,
        );
        assert_eq!(requested_model(&body).as_deref(), Some("claude-sonnet-5"));
    }

    #[test]
    fn the_query_string_survives_the_hop() {
        // axum matches routes ignoring the query, so dropping it here would be
        // invisible until an upstream quietly behaved differently.
        let uri: http::Uri = "/v1/messages?beta=true&x=1".parse().unwrap();
        let pq = uri.path_and_query().map(|pq| pq.as_str()).unwrap();
        let out = Outbound::uri_for("https://api.anthropic.com", pq).unwrap();
        assert_eq!(
            out.to_string(),
            "https://api.anthropic.com/v1/messages?beta=true&x=1"
        );
    }

    #[test]
    fn a_path_with_no_query_is_unchanged() {
        let uri: http::Uri = "/v1/messages".parse().unwrap();
        let pq = uri.path_and_query().map(|pq| pq.as_str()).unwrap();
        let out = Outbound::uri_for("https://api.anthropic.com", pq).unwrap();
        assert_eq!(out.to_string(), "https://api.anthropic.com/v1/messages");
    }

    fn content_type(value: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(http::header::CONTENT_TYPE, value.parse().unwrap());
        h
    }

    #[test]
    fn a_streamed_response_is_recognised_from_its_content_type() {
        assert_eq!(
            is_event_stream(&content_type("text/event-stream")),
            Some(true)
        );
        assert_eq!(
            is_event_stream(&content_type("text/event-stream; charset=utf-8")),
            Some(true)
        );
    }

    #[test]
    fn a_json_response_is_not_a_stream() {
        assert_eq!(
            is_event_stream(&content_type("application/json")),
            Some(false)
        );
    }

    #[test]
    fn a_missing_content_type_leaves_stream_detection_to_capture() {
        assert_eq!(is_event_stream(&HeaderMap::new()), None);
    }

    #[test]
    fn an_unreadable_content_type_is_still_an_explicit_header() {
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::CONTENT_TYPE,
            http::HeaderValue::from_bytes(b"\xff").unwrap(),
        );
        assert_eq!(is_event_stream(&headers), Some(false));
        assert!(stored_headers(&headers, &[]).contains_key("content-type"));
    }

    #[tokio::test]
    async fn a_codex_subscription_without_content_type_records_tokens_and_nominal_cost() {
        use http_body_util::StreamBody;
        use std::time::Duration;
        use tower::ServiceExt;

        let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
        let source = Arc::new(std::sync::Mutex::new(Some(rx)));
        let stub = Router::new().route(
            "/v1/responses",
            post(move || {
                let rx = source.lock().unwrap().take().unwrap();
                async move {
                    let frames = futures_util::stream::unfold(rx, |mut rx| async {
                        rx.recv().await.map(|bytes| {
                            (
                                Ok::<_, std::convert::Infallible>(http_body::Frame::data(bytes)),
                                rx,
                            )
                        })
                    });
                    // Body::new adds no content-type, matching the Codex endpoint.
                    Response::new(axum::body::Body::new(StreamBody::new(frames)))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });
        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: openai-subscription\n    wire: openai_responses\n    base_url: http://127.0.0.1:{port}\n    billing: subscription\n    price_list: openai\n    models: [{{id: gpt-5.3-codex, upstream_id: gpt-5.3-codex}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".into()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/responses")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"openai-subscription/gpt-5.3-codex","input":"hi","stream":true}"#,
            ))
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(2), app.oneshot(request))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(!response.headers().contains_key(http::header::CONTENT_TYPE));
        let mut body = response.into_body();

        // The client gets even a partial SSE field before the rest arrives.
        tx.send(Bytes::from_static(b"ev")).await.unwrap();
        let first = tokio::time::timeout(Duration::from_secs(2), body.frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_data()
            .unwrap();
        assert_eq!(&first[..], b"ev");
        let rest = concat!(
            "ent: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_codex\"}}\n\n",
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_codex\",\"status\":\"completed\",\"usage\":{\"input_tokens\":53781,\"input_tokens_details\":{\"cached_tokens\":48209},\"output_tokens\":176}}}\n\n"
        );
        tx.send(Bytes::from_static(rest.as_bytes())).await.unwrap();
        drop(tx);
        let remaining = tokio::time::timeout(
            Duration::from_secs(2),
            axum::body::to_bytes(body, 64 * 1024),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(&remaining[..], rest.as_bytes());

        let captured = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            captured.response_body,
            [first.as_ref(), rest.as_bytes()].concat()
        );
        assert!(!captured.response_headers.contains_key("content-type"));
        let record = crate::capture::build_record_for_test(&captured);
        assert!(record.stream);
        assert_eq!(
            record.usage.source,
            tuneloop_core::record::UsageSource::Reported
        );
        assert_eq!(record.usage.input_tokens, 5572);
        assert_eq!(record.usage.cache_read_tokens, 48209);
        assert_eq!(record.usage.output_tokens, 176);
        assert_eq!(record.stop_reason.as_deref(), Some("completed"));
        assert_eq!(record.upstream_message_id.as_deref(), Some("resp_codex"));
        assert_eq!(record.sse_event_count, 2);
        assert!(!record.client_aborted);
        assert_eq!(
            record.cost.basis,
            Some(tuneloop_core::pricing::CostBasis::Notional)
        );
        assert!(
            record.cost.usd.is_some_and(|usd| usd > 0.0),
            "{:?}",
            record.cost
        );
        server.abort();
    }

    /// The `optional` provider case. It stays routable so a request for its
    /// models cannot fall through to the wire's default and be billed to the
    /// wrong account -- but it must refuse here rather than go upstream with no
    /// credential at all, where the answer would be the provider's own 401 and
    /// the cause would be invisible.
    #[test]
    fn an_optional_provider_missing_its_key_refuses() {
        let mut resolved = provider(false, Credential::None);
        resolved.credential_absent = true;

        let plan = credential_plan(&resolved, None, None);
        let response = plan
            .err()
            .expect("a provider with no credential must refuse");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    /// A gateway that records, with the recorder's receiving end handed back so
    /// a test can read what the request path submitted.
    fn recording_state() -> (AppState, tokio::sync::mpsc::Receiver<Captured>) {
        let (capture, rx) = crate::capture::for_test();
        (
            AppState {
                orgs: one_org(branch_registry(), Some(branch_lists())),
                pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
                prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
                client: crate::client::build(),
                keys: KeySet::for_tests(TEST_KEY, TENANT),
                capture: Some(capture),
                health: Arc::new(LocalHealth::new()),
                validator_token: TEST_VALIDATOR_TOKEN.into(),
                blobs: None,
            },
            rx,
        )
    }

    /// An `InFlight` carrying a routing decision, as `proxy` would hand one to
    /// `relay`. The decision is what makes this §3.7's case rather than a
    /// named request's: a refused *routed* request is the one the fallback
    /// feature needs to be able to count.
    fn routed_flight() -> InFlight {
        let mut flight = InFlight::begin(
            TENANT,
            "k_ab",
            "tl_ab",
            "POST",
            "/v1/messages",
            &HeaderMap::new(),
        );
        flight.model_requested = Some("tuneloop-auto".to_string());
        flight.record_route(Some(Route {
            list: tuneloop_core::routing::List::Default,
            model: "claude-opus-5".to_string(),
            reason: RouteReason::DefaultList,
            predicted: Some("claude-opus-5".to_string()),
            target_prefix_tokens: None,
        }));
        flight
    }

    /// Unwrap an attempt that must have been answered where it happened.
    ///
    /// Reaching for this rather than a bare `match` is itself the assertion. A
    /// pre-dispatch refusal is a permanent fact about a (model, wire) pair — no
    /// adapter, no response encoder, a URI that will not build — and handing one
    /// back for a retry would have the memo record it as a transient outage and
    /// R9 fail over on it once every cooldown, forever.
    fn answered(attempt: Attempt) -> Response {
        match attempt {
            Attempt::Done(response) => response,
            Attempt::Refused(refused) => panic!(
                "a refusal that happened before dispatch was handed back for a retry (status {})",
                refused.status
            ),
        }
    }

    /// §3.7, and R7's whole claim. `check_servable` proves every tier option
    /// *resolves*; it proves nothing about whether the credential is there when
    /// the request arrives. Before this, that refusal produced a 403 for the
    /// client and no row at all — so the one failure class tier fallback exists
    /// to act on was the one the capture data could not count.
    #[tokio::test]
    async fn a_routed_request_refused_for_its_credential_still_records_a_row() {
        let (state, mut rx) = recording_state();
        let mut resolved = provider(false, Credential::None);
        resolved.credential_absent = true;

        let response = answered(
            relay(
                &state,
                &resolved,
                routed_flight(),
                None,
                None,
                &Method::POST,
                &"/v1/messages".parse().unwrap(),
                &HeaderMap::new(),
                Bytes::from_static(br#"{"model":"claude-opus-5"}"#),
                Timings::start(),
            )
            .await,
        );

        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        let row = rx.try_recv().expect("a refused request must record a row");
        assert_eq!(row.status, 403);
        assert_eq!(row.error_kind.as_deref(), Some("credential_refused"));
        // The row has to name what it was refused *for*, or §3.11's case — a
        // tier failing over from a subscription onto an AWS bill — is recorded
        // without the half that moves the money.
        assert_eq!(row.in_flight.provider_id, "anthropic");
        assert_eq!(row.in_flight.model_upstream, "claude-opus-5");
        assert_eq!(row.in_flight.route_model.as_deref(), Some("claude-opus-5"));
        // Nothing reached the wire, which is this row's signature rather than a
        // gap in it.
        assert_eq!(row.dispatch_ms, None);
    }

    /// The same funnel, on the refusal that has nothing to do with credentials:
    /// a Codex-shaped request that did not ask to stream. It answered 501 and
    /// recorded nothing for exactly the same reason.
    #[tokio::test]
    async fn a_translated_request_that_will_not_stream_records_its_refusal() {
        let (state, mut rx) = recording_state();
        let mut resolved = provider(false, Credential::ApiKey("k".to_string()));
        resolved.translate = Some(tuneloop_core::translate::Translation::new(
            Wire::OpenaiResponses,
            Wire::AnthropicMessages,
        ));

        let response = answered(
            relay(
                &state,
                &resolved,
                routed_flight(),
                None,
                None,
                &Method::POST,
                &"/v1/responses".parse().unwrap(),
                &HeaderMap::new(),
                Bytes::from_static(br#"{"model":"claude-opus-5","input":"hi","stream":false}"#),
                Timings::start(),
            )
            .await,
        );

        assert_eq!(response.status(), StatusCode::NOT_IMPLEMENTED);
        let row = rx.try_recv().expect("a refused request must record a row");
        assert_eq!(row.error_kind.as_deref(), Some("translation_needs_stream"));
        assert_eq!(row.dispatch_ms, None);
    }

    fn provider(allow_client_credential: bool, credential: Credential) -> Resolved {
        Resolved {
            gateway_model: "test-model".to_string(),
            price: None,
            capabilities: Capabilities::default(),
            provider_id: "anthropic".to_string(),
            wire: Wire::AnthropicMessages,
            transport: Transport::Http,
            base_url: "https://api.anthropic.com".to_string(),
            credential,
            price_list: "anthropic".to_string(),
            billing: Billing::Metered,
            credential_absent: false,
            allow_client_credential,
            provider_type: None,
            strip_path_prefix: None,
            refused_betas: Vec::new(),
            bearer_auth: false,
            upstream_model: "claude-opus-5".to_string(),
            translate: None,
            custom: Default::default(),
        }
    }

    #[test]
    fn strip_configured_prefix_removes_a_leading_v1_when_configured() {
        let resolved = Resolved {
            strip_path_prefix: Some("/v1".to_string()),
            ..provider(false, Credential::None)
        };
        assert_eq!(
            strip_configured_prefix(&resolved, "/v1/responses"),
            "/responses"
        );
    }

    #[test]
    fn strip_configured_prefix_leaves_a_path_without_the_prefix_unchanged() {
        let resolved = Resolved {
            strip_path_prefix: Some("/v1".to_string()),
            ..provider(false, Credential::None)
        };
        // A path that never had the configured prefix -- stripping it should
        // never invent bytes that were not there.
        assert_eq!(
            strip_configured_prefix(&resolved, "/responses"),
            "/responses"
        );
    }

    #[test]
    fn strip_configured_prefix_is_a_no_op_when_the_provider_configures_none() {
        let resolved = provider(false, Credential::None);
        assert_eq!(
            strip_configured_prefix(&resolved, "/v1/responses"),
            "/v1/responses"
        );
    }

    /// A provider of a type that forwards the caller's own credential.
    fn subscription(provider_type: ProviderType, credential: Credential) -> Resolved {
        Resolved {
            provider_type: Some(provider_type),
            ..provider(true, credential)
        }
    }

    async fn text_of(response: Response) -> String {
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("a body")
            .to_bytes();
        String::from_utf8_lossy(&bytes).to_string()
    }

    #[test]
    fn claude_codes_credential_is_sent_to_an_anthropic_subscription_and_nowhere_else() {
        let anthropic = subscription(ProviderType::AnthropicSubscription, Credential::None);
        let plan = credential_plan(&anthropic, Some(ClientCredential::ClaudeCode), None)
            .expect("the caller brought a credential, which is the whole point");
        assert!(matches!(plan, CredentialPlan::ForwardClient));

        let openai = subscription(ProviderType::OpenaiSubscription, Credential::None);
        let response = credential_plan(&openai, Some(ClientCredential::ClaudeCode), None)
            .err()
            .expect("an Anthropic token is never sent to OpenAI");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn any_other_clients_credential_is_sent_to_an_openai_subscription_and_nowhere_else() {
        let openai = subscription(ProviderType::OpenaiSubscription, Credential::None);
        let plan = credential_plan(&openai, Some(ClientCredential::Other), None).unwrap();
        assert!(matches!(plan, CredentialPlan::ForwardClient));

        let anthropic = subscription(ProviderType::AnthropicSubscription, Credential::None);
        let response = credential_plan(&anthropic, Some(ClientCredential::Other), None)
            .err()
            .expect("only Claude Code carries an Anthropic subscription");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    /// A hand-written provider, or a snapshot published before the compiler
    /// wrote `provider_type`: whose credential it takes is unknown, so it is
    /// sent nobody's, and the refusal says how to fix it.
    #[tokio::test]
    async fn a_provider_naming_no_type_is_sent_nobodys_credential() {
        let untyped = provider(true, Credential::None);
        for client in [ClientCredential::ClaudeCode, ClientCredential::Other] {
            let response = credential_plan(&untyped, Some(client), Some(20))
                .err()
                .expect("no type, no forwarding");
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let body = text_of(response).await;
            assert!(body.contains("publish"), "names the fix: {body}");
            assert!(body.contains("config version 20"), "{body}");
        }
    }

    #[test]
    fn a_subscription_only_provider_refuses_a_caller_with_no_credential() {
        let resolved = subscription(ProviderType::AnthropicSubscription, Credential::None);
        let response = credential_plan(&resolved, None, None)
            .err()
            .expect("nothing to forward and nothing of ours to substitute");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn a_provider_holding_a_key_serves_a_caller_whose_credential_it_is_not_sent() {
        let resolved = subscription(
            ProviderType::OpenaiSubscription,
            Credential::ApiKey("sk-test".to_string()),
        );
        for client in [None, Some(ClientCredential::ClaudeCode)] {
            let plan = credential_plan(&resolved, client, None)
                .expect("our own key is the fallback a mixed fleet runs on");
            assert!(matches!(
                plan,
                CredentialPlan::Provider(Credential::ApiKey(_))
            ));
        }
    }

    #[test]
    fn a_bearer_hosts_key_is_planned_as_a_bearer() {
        let resolved = Resolved {
            bearer_auth: true,
            ..provider(false, Credential::ApiKey("meta-key".to_string()))
        };
        let plan = credential_plan(&resolved, None, None).unwrap();
        assert!(matches!(
            plan,
            CredentialPlan::ProviderBearer(Credential::ApiKey(_))
        ));
    }

    #[test]
    fn a_bedrock_token_count_is_rewritten_into_anthropics_shape() {
        let out = normalize_count_tokens(br#"{"inputTokens":137}"#).expect("a usable count");
        let parsed: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["input_tokens"], 137);
        assert!(
            parsed.get("inputTokens").is_none(),
            "the client reads Anthropic's spelling"
        );
    }

    #[test]
    fn a_response_carrying_no_count_is_refused_rather_than_called_zero() {
        // Claude Code sizes its context from this number and compacts on it.
        // Reporting zero for a response we did not understand is a wrong
        // answer delivered with a 200, which is worse than failing.
        for body in [
            &br#"{"message":"throttled"}"#[..],
            &br#"{"inputTokens":"137"}"#[..],
            &br#"{"inputTokens":-1}"#[..],
            &br#"{}"#[..],
        ] {
            assert!(
                normalize_count_tokens(body).is_none(),
                "{} became a token count",
                String::from_utf8_lossy(body)
            );
        }
    }

    #[test]
    fn a_response_that_is_not_json_is_refused() {
        assert!(normalize_count_tokens(b"not json").is_none());
        assert!(normalize_count_tokens(b"").is_none());
    }

    fn bedrock(
        wire: Wire,
        upstream_model: &str,
        translate: Option<translate::Translation>,
    ) -> Resolved {
        // What the registry hands back: an OpenAI-format model on
        // `bedrock-runtime` is at `/openai`.
        let runtime = "https://bedrock-runtime.us-east-1.amazonaws.com";
        Resolved {
            provider_id: "bedrock".to_string(),
            wire,
            transport: Transport::Bedrock,
            base_url: if wire == Wire::AnthropicMessages {
                runtime.to_string()
            } else {
                bedrock_req::openai_base_url(runtime)
            },
            upstream_model: upstream_model.to_string(),
            translate,
            ..provider(false, Credential::BedrockBearer("br-token".to_string()))
        }
    }

    fn outbound(resolved: &Resolved, path: &str, body: &str) -> (Outbound, InFlight) {
        let uri: http::Uri = path.parse().unwrap();
        let headers = HeaderMap::new();
        let inbound = Inbound {
            method: &Method::POST,
            uri: &uri,
            headers: &headers,
            client_credential: None,
            config_version: None,
        };
        let mut in_flight = InFlight::begin("org", "k", "tl", "POST", path, &headers);
        let out = outbound_for(
            resolved,
            &Bytes::from(body.to_string()),
            &inbound,
            &mut in_flight,
        )
        .unwrap_or_else(|_| panic!("refused"));
        (out, in_flight)
    }

    fn json(body: &Bytes) -> serde_json::Value {
        serde_json::from_slice(body).unwrap()
    }

    #[test]
    fn a_responses_request_reaches_an_openai_model_on_bedrock_at_its_openai_path() {
        let resolved = bedrock(Wire::OpenaiResponses, "us.openai.gpt-5.4", None);
        let (out, in_flight) = outbound(
            &resolved,
            "/v1/responses",
            r#"{"model":"gpt-5.4","input":"Say hi","stream":true}"#,
        );
        assert_eq!(out.uri.path(), "/openai/v1/responses");
        let body = json(&out.body);
        assert_eq!(body["model"], "us.openai.gpt-5.4");
        assert_eq!(body["stream"], true);
        assert!(body.get("store").is_none(), "the caller's store is its own");
        assert!(
            !in_flight.event_stream,
            "plain SSE, not event-stream frames"
        );
        assert_eq!(out.headers[http::header::AUTHORIZATION], "Bearer br-token");
    }

    #[test]
    fn a_bedrock_responses_query_is_signed_in_canonical_order() {
        let credentials = sigv4::AwsCredentials {
            access_key: "AKIDEXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            session_token: None,
            region: "us-east-1",
        };
        let mut resolved = bedrock(Wire::OpenaiResponses, "us.openai.gpt-5.4", None);
        resolved.credential = Credential::Aws {
            access_key: credentials.access_key.to_string(),
            secret_key: credentials.secret_key.to_string(),
            session_token: None,
            region: credentials.region.to_string(),
        };
        let before = now_secs();
        let (out, _) = outbound(
            &resolved,
            "/v1/responses?version=2&trace=1",
            r#"{"model":"gpt-5.4","input":"Say hi","stream":true}"#,
        );
        let after = now_secs();

        assert_eq!(out.uri.path(), "/openai/v1/responses");
        assert_eq!(out.uri.query(), Some("version=2&trace=1"));
        let actual = out.headers[http::header::AUTHORIZATION].to_str().unwrap();
        assert!(
            (before..=after).any(|timestamp| {
                sigv4::sign_post(
                    &credentials,
                    bedrock_req::SERVICE,
                    "bedrock-runtime.us-east-1.amazonaws.com",
                    "/openai/v1/responses",
                    "trace=1&version=2",
                    "application/json",
                    &out.body,
                    timestamp,
                )
                .authorization
                    == actual
            }),
            "the signature must cover the upstream path and query in canonical order"
        );
    }

    #[test]
    fn a_messages_request_is_translated_to_an_openai_model_on_bedrock_without_invoke() {
        let resolved = bedrock(
            Wire::OpenaiResponses,
            "us.openai.gpt-5.4",
            Some(translate::Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiResponses,
            )),
        );
        let (out, in_flight) = outbound(
            &resolved,
            "/v1/messages",
            r#"{"model":"gpt-5.4","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"Say hi"}]}"#,
        );
        assert_eq!(out.uri.path(), "/openai/v1/responses");
        let body = json(&out.body);
        assert_eq!(body["model"], "us.openai.gpt-5.4");
        assert!(body.get("anthropic_version").is_none());
        assert!(!in_flight.event_stream);
        assert_eq!(in_flight.response_wire, Some(Wire::OpenaiResponses));
    }

    /// A GLM turn left an unsigned thinking block in the history; Claude would
    /// 400 on it. The upstream gets the history without it, and the capture
    /// keeps what the client sent.
    #[test]
    fn an_unsigned_thinking_block_never_reaches_an_anthropic_upstream() {
        let resolved = provider(false, Credential::ApiKey("sk".to_string()));
        let body = r#"{"model":"claude-opus-5","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"thinking","thinking":"glm","signature":""},{"type":"text","text":"hello"}]},{"role":"user","content":"again"}]}"#;
        let (out, in_flight) = outbound(&resolved, "/v1/messages", body);
        let sent = json(&out.body);
        assert_eq!(sent["messages"][1]["content"].as_array().unwrap().len(), 1);
        assert_eq!(sent["messages"][1]["content"][0]["type"], "text");
        assert_eq!(in_flight.request_body, Bytes::from(body.to_string()));

        // And through InvokeModel, whose transform runs on the stripped body.
        let resolved = bedrock(Wire::AnthropicMessages, "us.anthropic.claude-opus-5", None);
        let (out, _) = outbound(&resolved, "/v1/messages", body);
        assert!(!String::from_utf8_lossy(&out.body).contains("\"thinking\":\"glm\""));
    }

    /// A host that does not verify signatures -- OpenCode Go, serving Kimi or
    /// Qwen over Anthropic's wire -- gets a model's own unsigned reasoning back
    /// rather than losing it on every turn. The strip is for upstreams that
    /// would 400 on it, and only those.
    #[test]
    fn a_host_that_does_not_verify_signatures_keeps_the_thinking() {
        let mut resolved = provider(false, Credential::ApiKey("sk".to_string()));
        resolved.capabilities.verifies_thinking_signatures = Some(false);
        let body = r#"{"model":"kimi-k3","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"thinking","thinking":"kimi","signature":""},{"type":"text","text":"hello"}]},{"role":"user","content":"again"}]}"#;
        let (out, _) = outbound(&resolved, "/v1/messages", body);
        let sent = json(&out.body);
        assert_eq!(sent["messages"][1]["content"][0]["type"], "thinking");
        assert_eq!(sent["messages"][1]["content"][0]["thinking"], "kimi");
    }

    /// Gemini's OpenAI endpoint is `/v1beta/openai/chat/completions`: the
    /// provider strips `/v1`, and that must hold for the path translation
    /// builds, not only for one a client sent.
    #[test]
    fn a_translated_path_takes_the_providers_prefix_off_too() {
        let resolved = Resolved {
            wire: Wire::OpenaiChatCompletions,
            base_url: "https://generativelanguage.googleapis.com/v1beta/openai".to_string(),
            strip_path_prefix: Some("/v1".to_string()),
            refused_betas: Vec::new(),
            upstream_model: "gemini-3.8-flash".to_string(),
            translate: Some(translate::Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiChatCompletions,
            )),
            ..provider(false, Credential::ApiKey("g".to_string()))
        };
        let (out, _) = outbound(
            &resolved,
            "/v1/messages",
            r#"{"model":"gemini","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}"#,
        );
        assert_eq!(out.uri.path(), "/v1beta/openai/chat/completions");
        assert_eq!(out.headers[http::header::AUTHORIZATION], "Bearer g");
    }

    /// MiniMax has no Responses on Bedrock, so a Claude Code turn to it is
    /// translated to chat completions, on the same `bedrock-runtime` host and
    /// `/openai` segment as GPT.
    #[test]
    fn a_chat_model_on_bedrock_is_reached_under_runtimes_openai_path() {
        let resolved = bedrock(
            Wire::OpenaiChatCompletions,
            "minimax.minimax-m2.5",
            Some(translate::Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiChatCompletions,
            )),
        );
        let (out, in_flight) = outbound(
            &resolved,
            "/v1/messages",
            r#"{"model":"minimax-m2.5","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}"#,
        );
        assert_eq!(
            out.uri.host(),
            Some("bedrock-runtime.us-east-1.amazonaws.com")
        );
        assert_eq!(out.uri.path(), "/openai/v1/chat/completions");
        assert_eq!(json(&out.body)["model"], "minimax.minimax-m2.5");
        assert!(!in_flight.event_stream);
        assert_eq!(out.headers[http::header::AUTHORIZATION], "Bearer br-token");
    }

    #[test]
    fn a_claude_model_on_bedrock_still_takes_invoke() {
        let resolved = bedrock(Wire::AnthropicMessages, "us.anthropic.claude-opus-5", None);
        let (out, in_flight) = outbound(
            &resolved,
            "/v1/messages",
            r#"{"model":"claude-opus-5","stream":true,"max_tokens":16,"messages":[]}"#,
        );
        assert_eq!(
            out.uri.path(),
            "/model/us.anthropic.claude-opus-5/invoke-with-response-stream"
        );
        assert!(json(&out.body).get("model").is_none());
        assert!(in_flight.event_stream);
    }

    #[test]
    fn a_responses_request_is_translated_to_a_claude_model_on_bedrock_through_invoke() {
        let resolved = bedrock(
            Wire::AnthropicMessages,
            "us.anthropic.claude-opus-5",
            Some(translate::Translation::new(
                Wire::OpenaiResponses,
                Wire::AnthropicMessages,
            )),
        );
        let (out, in_flight) = outbound(
            &resolved,
            "/v1/responses",
            r#"{"model":"claude-opus-5","input":"Say hi","stream":true}"#,
        );
        assert_eq!(
            out.uri.path(),
            "/model/us.anthropic.claude-opus-5/invoke-with-response-stream"
        );
        let body = json(&out.body);
        assert!(body.get("model").is_none());
        assert_eq!(body["anthropic_version"], "bedrock-2023-05-31");
        assert!(in_flight.event_stream);
        assert_eq!(in_flight.response_wire, Some(Wire::AnthropicMessages));
    }

    /// Codex onto a Claude model on Azure's `/anthropic`: the Responses client
    /// sends no `anthropic-version`, and Azure refuses the request without one.
    /// A client already speaking Anthropic is relayed with its headers as sent.
    #[test]
    fn a_request_translated_onto_anthropic_over_http_carries_a_version() {
        let azure = |translate| Resolved {
            provider_id: "azure".to_string(),
            wire: Wire::AnthropicMessages,
            base_url: "https://example.services.ai.azure.com/anthropic".to_string(),
            upstream_model: "claude-opus-5-5".to_string(),
            translate,
            ..provider(false, Credential::ApiKey("az-key".to_string()))
        };
        let translated = azure(Some(translate::Translation::new(
            Wire::OpenaiResponses,
            Wire::AnthropicMessages,
        )));
        let (out, _) = outbound(
            &translated,
            "/v1/responses",
            r#"{"model":"claude-opus-5-5","input":"Say hi","stream":true}"#,
        );
        assert_eq!(out.headers["anthropic-version"], "2023-06-01");

        let (out, _) = outbound(
            &azure(None),
            "/v1/messages",
            r#"{"model":"claude-opus-5-5","stream":true,"max_tokens":16,"messages":[]}"#,
        );
        assert!(!out.headers.contains_key("anthropic-version"));
    }

    /// pi's default budget, translated onto Gemini's chat completions, states
    /// `reasoning_effort: xhigh` only once translated -- and Gemini's ladder
    /// stops at `high`.
    #[test]
    fn an_effort_translated_onto_chat_is_clamped_to_the_models_ladder() {
        use tuneloop_core::translate::Effort;
        let resolved = Resolved {
            provider_id: "gemini".to_string(),
            wire: Wire::OpenaiChatCompletions,
            base_url: "https://generativelanguage.googleapis.com/v1beta/openai".to_string(),
            upstream_model: "gemini-3.8-flash".to_string(),
            translate: Some(translate::Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiChatCompletions,
            )),
            capabilities: Capabilities {
                reasoning_effort_levels: Some(vec![
                    Effort::None,
                    Effort::Low,
                    Effort::Medium,
                    Effort::High,
                ]),
                ..Capabilities::default()
            },
            ..provider(false, Credential::ApiKey("g-key".to_string()))
        };
        let (out, in_flight) = outbound(
            &resolved,
            "/v1/messages",
            r#"{"model":"gemini-3.8-flash","stream":true,"max_tokens":16000,
                "thinking":{"type":"enabled","budget_tokens":8192,"display":"summarized"},
                "messages":[{"role":"user","content":"hi"}]}"#,
        );
        assert_eq!(json(&out.body)["reasoning_effort"], "high");
        assert_eq!(in_flight.remedies_applied, vec!["clamp_effort:high"]);
    }

    /// Codex's `reasoning.effort` on a native Responses relay, which used to go
    /// upstream as sent: `Demands` reads only Anthropic's `output_config`, and
    /// the OpenAI ladder ran on translated bodies alone. z.ai's GLM takes
    /// `low`, `high` and `max`, and 400s on Codex's default `medium` (PR #88
    /// review). `max` is written as `max`, since the ladder is the host's
    /// vocabulary and OpenAI's own stops at `xhigh`.
    #[test]
    fn a_native_responses_effort_is_rounded_onto_the_models_ladder() {
        use tuneloop_core::translate::Effort;
        let glm = Capabilities {
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::High, Effort::Max]),
            ..Capabilities::default()
        };
        let sent = |effort: &str| {
            let body = Bytes::from(format!(
                r#"{{"model":"glm-5.3","input":"hi","reasoning":{{"effort":"{effort}"}}}}"#
            ));
            let (out, applied) = reshape(&glm, Wire::OpenaiResponses, body.clone());
            let effort = json(&out)["reasoning"]["effort"]
                .as_str()
                .unwrap()
                .to_string();
            (effort, applied, out == body)
        };
        assert_eq!(
            sent("medium"),
            ("high".into(), vec!["clamp_effort:high".into()], false)
        );
        assert_eq!(
            sent("xhigh"),
            ("max".into(), vec!["clamp_effort:max".into()], false)
        );
        assert_eq!(sent("high"), ("high".into(), vec![], true), "as sent");
        assert_eq!(
            sent("none"),
            ("none".into(), vec![], true),
            "nothing to round `none` to, so the upstream answers it"
        );
    }

    /// Codex's `reasoning.effort` becomes `output_config.effort` on the way to
    /// Anthropic, which Haiku refuses: "This model does not support the effort
    /// parameter". The remedies run on the translated body and restate it.
    #[test]
    fn an_effort_translated_onto_anthropic_is_remedied_for_the_model() {
        let resolved = Resolved {
            provider_id: "azure".to_string(),
            wire: Wire::AnthropicMessages,
            base_url: "https://example.services.ai.azure.com/anthropic".to_string(),
            upstream_model: "claude-haiku-4-5".to_string(),
            translate: Some(translate::Translation::new(
                Wire::OpenaiResponses,
                Wire::AnthropicMessages,
            )),
            capabilities: Capabilities {
                supports_effort: Some(false),
                supports_adaptive_thinking: Some(false),
                ..Capabilities::default()
            },
            ..provider(false, Credential::ApiKey("az-key".to_string()))
        };
        let (out, in_flight) = outbound(
            &resolved,
            "/v1/responses",
            r#"{"model":"claude-haiku-4-5","input":"Say hi","stream":true,
                "max_output_tokens":16000,"reasoning":{"effort":"high","summary":"auto"}}"#,
        );
        let body = json(&out.body);
        assert!(body.get("output_config").is_none(), "{body}");
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(in_flight.remedies_applied, vec!["legacy_thinking:4096"]);
    }

    /// `thinking.block_binding` only parses with its beta. On an HTTP
    /// Anthropic upstream that is the header; on Bedrock it goes in the body.
    #[test]
    fn a_body_with_block_binding_carries_its_beta() {
        let bound = r#"{"model":"m","stream":true,"max_tokens":2048,
            "thinking":{"type":"adaptive","block_binding":{"prefix_mismatch_behavior":"drop_block"}},
            "messages":[{"role":"user","content":"hi"}]}"#;

        let azure = Resolved {
            provider_id: "azure".to_string(),
            wire: Wire::AnthropicMessages,
            base_url: "https://example.services.ai.azure.com/anthropic".to_string(),
            upstream_model: "claude-opus-5-5".to_string(),
            ..provider(false, Credential::ApiKey("az-key".to_string()))
        };
        let (out, _) = outbound(&azure, "/v1/messages", bound);
        assert_eq!(out.headers["anthropic-beta"], THINKING_BINDING_BETA);

        let unbound = r#"{"model":"m","stream":true,"max_tokens":16,"messages":[]}"#;
        let (out, _) = outbound(&azure, "/v1/messages", unbound);
        assert!(!out.headers.contains_key("anthropic-beta"));

        let fable = bedrock(
            Wire::AnthropicMessages,
            "us.anthropic.claude-fable-5-1",
            None,
        );
        let (out, _) = outbound(&fable, "/v1/messages", bound);
        assert_eq!(
            json(&out.body)["anthropic_beta"],
            serde_json::json!([THINKING_BINDING_BETA])
        );
    }

    // --- §5's branch table, on the request path -----------------------------
    //
    // Every test below turns on the pinned model being *different* from the
    // default tier. With one tier in play inheriting and deciding land on the
    // same model, and a router that had the table exactly backwards would pass
    // every assertion — which is also why R3 changes nothing observable on the
    // shipped config, where `default_tier` is t3 and every decision is Opus.

    fn branch_lists() -> Routing {
        Routing {
            model_id: "tuneloop-auto".to_string(),
            default: vec!["claude-opus-5".to_string()],
            horizon_calls: 3,
            output_tokens_per_call: 350,
            switch_threshold_usd: 0.0,
            health_cooldown_ms: 60_000,
            use_subscription_models_first: false,
            rank_prices: [("claude-haiku-4-5", 5.0), ("claude-opus-5", 25.0)]
                .map(|(model, price)| (model.to_string(), price))
                .into(),
            // One rule, on a harness kind no test here sends, so Haiku is
            // listed -- and ranked, which a pin on it needs to be inherited --
            // without any decision these tests take reaching it. That is what
            // keeps them about §5's table rather than §2's: every decision
            // lands on the default, so the only thing they can catch is a
            // request allowed to decide that should have inherited, or the
            // reverse. A harness rule reads no `llm` signal, so it asks no
            // classifier either.
            rules: vec![tuneloop_core::routing::Rule {
                matches: tuneloop_core::routing::Match {
                    harness_prompt: vec!["conversation_title".to_string()],
                    ..Default::default()
                },
                models: vec!["claude-haiku-4-5".to_string()],
            }],
            signals: Default::default(),
        }
    }

    /// Both listed models, served by one provider, so a decision has somewhere to
    /// resolve to. R5 gives `route_auto` a registry because §2 prices a
    /// downgrade, and pricing needs the provider's own name for a model.
    fn branch_registry() -> Registry {
        let providers = tuneloop_core::config::Config::from_yaml(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-haiku-4-5, claude-opus-5]
"#,
            "test",
        )
        .expect("parses")
        .resolve(&|_| Ok("test-credential".to_string()))
        .expect("resolves");
        Registry::build(providers).expect("builds")
    }

    /// Claude Code, having brought its own credential.
    fn claude_code(prefix: &str) -> Option<Caller<'_>> {
        Some(Caller {
            prefix,
            credential: ClientCredential::ClaudeCode,
        })
    }

    /// Both subscription types, neither holding a key of its own, beside a
    /// provider on the organization's own account.
    fn both_subscriptions_registry() -> Registry {
        let providers = tuneloop_core::config::Config::from_yaml(
            r#"
providers:
  - id: asub
    wire: anthropic_messages
    allow_client_credential: true
    provider_type: anthropic-subscription
    base_url: https://api.anthropic.com
    models: [claude-opus-5]
  - id: osub
    wire: openai_responses
    allow_client_credential: true
    provider_type: openai-subscription
    base_url: https://chatgpt.com/backend-api/codex
    models: [gpt-6-sol]
  - id: vendor
    wire: anthropic_messages
    base_url: https://vendor.example.com
    models: [vendor-claude-opus-5]
"#,
            "test",
        )
        .expect("parses")
        .resolve(&|_| Ok("test-credential".to_string()))
        .expect("resolves");
        Registry::build(providers).expect("builds")
    }

    /// Routing skips an option this caller's credential is not sent to, rather
    /// than reaching it for a 403 on every turn the tier is chosen.
    #[test]
    fn an_option_the_callers_credential_is_not_sent_to_is_unavailable_to_them() {
        let registry = both_subscriptions_registry();
        let health = LocalHealth::new();
        let unavailable = |caller, model| {
            RegistryModels::new(&registry, TENANT, Wire::AnthropicMessages, &health, caller)
                .look_up(model)
                .expect("resolves")
                .unavailable
        };
        let codex = Some(Caller {
            prefix: "tl_sk_codex",
            credential: ClientCredential::Other,
        });

        assert!(!unavailable(claude_code("tl_sk_alpha"), "claude-opus-5"));
        assert!(
            unavailable(claude_code("tl_sk_alpha"), "gpt-6-sol"),
            "Claude Code's credential is Anthropic's"
        );
        assert!(!unavailable(codex, "gpt-6-sol"));
        assert!(
            unavailable(codex, "claude-opus-5"),
            "only Claude Code carries an Anthropic subscription"
        );
        for model in ["claude-opus-5", "gpt-6-sol"] {
            assert!(
                unavailable(None, model),
                "a caller who brought nothing has no subscription to serve them"
            );
        }
        for caller in [claude_code("tl_sk_alpha"), codex, None] {
            assert!(
                !unavailable(caller, "vendor-claude-opus-5"),
                "the organization's own account serves everyone"
            );
        }
    }

    /// Which options are on the caller's own subscription is a question about
    /// the caller: the same model is for Claude Code and is not for anyone
    /// whose credential it is not sent.
    #[test]
    fn a_model_is_on_the_callers_subscription_only_where_their_credential_is_sent() {
        let registry = both_subscriptions_registry();
        let health = LocalHealth::new();
        let theirs = |caller, model| {
            RegistryModels::new(&registry, TENANT, Wire::AnthropicMessages, &health, caller)
                .look_up(model)
                .expect("resolves")
                .callers_subscription
        };
        let codex = Some(Caller {
            prefix: "tl_sk_codex",
            credential: ClientCredential::Other,
        });

        assert!(theirs(claude_code("tl_sk_alpha"), "claude-opus-5"));
        assert!(!theirs(claude_code("tl_sk_alpha"), "gpt-6-sol"));
        assert!(theirs(codex, "gpt-6-sol"));
        assert!(!theirs(codex, "claude-opus-5"));
        for caller in [claude_code("tl_sk_alpha"), codex, None] {
            assert!(!theirs(caller, "vendor-claude-opus-5"), "the org's account");
        }
        assert!(!theirs(None, "claude-opus-5"), "brought nothing");
    }

    /// Past the plan is not out of service: the option stays available and up,
    /// it is only no longer the caller's subscription for routing to prefer.
    #[test]
    fn a_subscription_past_its_plan_still_serves_but_is_not_preferred() {
        let registry = both_subscriptions_registry();
        let health = LocalHealth::new();
        health.mark_past_plan(
            &health_key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            now_ms() + 60 * 60 * 1_000,
        );
        let facts = RegistryModels::new(
            &registry,
            TENANT,
            Wire::AnthropicMessages,
            &health,
            claude_code("tl_sk_alpha"),
        )
        .look_up("claude-opus-5")
        .expect("resolves");
        assert!(!facts.callers_subscription);
        assert!(!facts.unavailable && !facts.down);
    }

    /// A refusal on a provider this caller's credential was not sent to is
    /// about the organization's key, so it is filed where every caller looks.
    #[test]
    fn a_callers_scope_is_their_own_only_where_their_credential_is_sent() {
        let registry = both_subscriptions_registry();
        let anthropic = registry
            .resolve("claude-opus-5", Wire::AnthropicMessages)
            .unwrap();
        let openai = registry
            .resolve("gpt-6-sol", Wire::AnthropicMessages)
            .unwrap();
        assert!(matches!(
            health_scope_for(&anthropic, claude_code("tl_sk_alpha")),
            CredentialScope::Caller("tl_sk_alpha")
        ));
        assert!(matches!(
            health_scope_for(&openai, claude_code("tl_sk_alpha")),
            CredentialScope::Shared
        ));
    }

    /// One provider that forwards the caller's own credential and one that
    /// bills the gateway's own account — the two halves `health_scope_for` has
    /// to tell apart, and §3.11's tier shape.
    fn mixed_credential_registry() -> Registry {
        let providers = tuneloop_core::config::Config::from_yaml(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    allow_client_credential: true
    provider_type: anthropic-subscription
    base_url: https://api.anthropic.com
    models: [claude-opus-5]
  - id: vendor
    wire: anthropic_messages
    base_url: https://vendor.example.com
    models: [vendor-claude-opus-5]
"#,
            "test",
        )
        .expect("parses")
        .resolve(&|_| Ok("test-credential".to_string()))
        .expect("resolves");
        Registry::build(providers).expect("builds")
    }

    /// A case routing has never seen, introduced by R1.
    ///
    /// While a Bedrock credential was three environment variables, an absent
    /// triple could not be told from a typo in one of them, so `optional`
    /// never applied to bedrock and `ModelFacts.unavailable` was reachable
    /// only through an HTTP provider's `api_key_env`. With the credential as
    /// one field it is reachable for bedrock too — which means routing's
    /// decline path now sees a *signed* transport it must refuse, and the
    /// whole point of `optional` is that it refuses rather than falling
    /// through to whichever provider the wire defaults to.
    #[test]
    fn an_optional_bedrock_provider_with_no_credential_reads_as_unavailable() {
        let providers = tuneloop_core::config::Config::from_yaml(
            r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    optional: true
    models: [claude-opus-5]
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-sonnet-5]
"#,
            "test",
        )
        .expect("parses")
        .resolve(&|_| Ok("sk-test".to_string()))
        .expect("optional says this deployment expects to run without it");

        let registry = Registry::build(providers).expect("builds");
        let health = LocalHealth::new();
        let models = RegistryModels::new(&registry, TENANT, Wire::AnthropicMessages, &health, None);

        let bedrock = models.look_up("claude-opus-5").expect("still resolves");
        assert!(
            bedrock.unavailable,
            "configured, routable, and unusable -- which is what `optional` means"
        );
        assert!(
            !bedrock.down,
            "unavailable is a statement about config; down is a cooldown"
        );

        let anthropic = models.look_up("claude-sonnet-5").expect("resolves");
        assert!(
            !anthropic.unavailable,
            "one provider's missing credential says nothing about another's"
        );
    }

    /// The refusal a caller actually receives for that provider. It must point
    /// at the control plane, not at a variable to export: under the control
    /// plane there is no variable, and telling someone to restart the gateway
    /// would be advice that cannot work.
    #[tokio::test]
    async fn a_credential_absent_refusal_points_at_the_control_plane() {
        let mut resolved = provider(false, Credential::None);
        resolved.credential_absent = true;

        let response = credential_plan(&resolved, None, Some(7))
            .err()
            .expect("routable, and unusable");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("a body")
            .to_bytes();
        let body = String::from_utf8_lossy(&bytes).to_string();

        assert!(body.contains("anthropic"), "names the provider: {body}");
        assert!(body.contains("publish"), "names the fix: {body}");
        assert!(
            body.contains("config version 7"),
            "names the snapshot the refusal was decided under: {body}"
        );
        assert!(
            !body.contains("unset") && !body.contains("restart"),
            "the pre-control-plane advice cannot work any more: {body}"
        );
    }

    /// The decision-path half of the scope, which is the half that actually
    /// moves traffic: a memo entry nobody reads is harmless, but a memo entry
    /// read by the wrong caller reroutes them.
    #[test]
    fn a_callers_cooldown_is_invisible_to_every_other_caller_at_decision_time() {
        let registry = mixed_credential_registry();
        let health = LocalHealth::new();
        health.mark_down(
            &health_key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            now_ms(),
            5 * 60 * 60 * 1_000,
        );

        let facts = |caller| {
            RegistryModels::new(&registry, TENANT, Wire::AnthropicMessages, &health, caller)
                .look_up("claude-opus-5")
                .expect("resolves")
                .down
        };

        assert!(
            facts(claude_code("tl_sk_alpha")),
            "the caller who hit their ceiling"
        );
        assert!(
            !facts(claude_code("tl_sk_beta")),
            "a different subscription"
        );
        assert!(!facts(None), "a caller served on the gateway's own key");
    }

    /// The saving §3.2 is about, which scoping must not cost: when the
    /// gateway's own credential is what refused, one request's discovery still
    /// routes everybody around the model.
    #[test]
    fn a_shared_cooldown_is_seen_by_every_caller_at_decision_time() {
        let registry = mixed_credential_registry();
        let health = LocalHealth::new();
        // The shape of auto-routing.md §13's incident -- a 503 from a provider
        // billed to the gateway's own account, which is the failure this whole
        // feature was built for.
        health.mark_down(
            &health_key(CredentialScope::Shared, "vendor-claude-opus-5"),
            now_ms(),
            60_000,
        );

        let facts = |caller| {
            RegistryModels::new(&registry, TENANT, Wire::AnthropicMessages, &health, caller)
                .look_up("vendor-claude-opus-5")
                .expect("resolves")
                .down
        };

        // The provider does not forward client credentials, so every caller
        // reads the shared scope however they authenticated.
        assert!(facts(None));
        assert!(facts(claude_code("tl_sk_alpha")));
        assert!(facts(claude_code("tl_sk_beta")));
    }

    /// A lineage already running on the cheap model, so anything that decides
    /// afresh visibly moves to `claude-opus-5`.
    async fn held_on_haiku() -> (tuneloop_core::pin::LocalPins, HeaderMap) {
        held_on_haiku_at(None).await
    }

    /// What the request path reads back from `held_on_haiku`'s pin, which
    /// stored no labels.
    fn haiku_pin() -> PinLookup {
        PinLookup::Found {
            model: "claude-haiku-4-5".to_string(),
            signals: Default::default(),
        }
    }

    /// The same, with a size the last answer reported -- the number a
    /// continuation is measured against before its own body is parsed.
    async fn held_on_haiku_at(
        context_tokens: Option<u64>,
    ) -> (tuneloop_core::pin::LocalPins, HeaderMap) {
        let session = {
            let mut headers = HeaderMap::new();
            headers.insert("x-claude-code-session-id", "sess-a".parse().unwrap());
            headers
        };
        let pins = tuneloop_core::pin::LocalPins::new();
        let flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", &session);
        pins.write(
            &PinKey::new(TENANT, &flight.lineage),
            &tuneloop_core::pin::Pin {
                model: "claude-haiku-4-5".to_string(),
                signals: Default::default(),
                context_tokens,
                recheck: None,
            },
            5 * 60 * 1000,
            flight.received_at_ms,
        )
        .await
        .unwrap();
        (pins, session)
    }

    /// Route a request with **no classifier configured** — R3's behaviour, and
    /// still the behaviour of any gateway with no `classifier:` section.
    async fn routed(body: &str, headers: &HeaderMap) -> (Route, Option<PinLookup>) {
        let (route, pin, _) = routed_with(None, body, headers).await;
        (route, pin)
    }

    /// The classifier arrives by value because it belongs to the organization
    /// now: `OrgRuntime` owns one, the way a published configuration does.
    async fn routed_with(
        classifier: Option<crate::classifier::Classifier>,
        body: &str,
        headers: &HeaderMap,
    ) -> (Route, Option<PinLookup>, InFlight) {
        // A classifier is only asked when a rule reads what it answers
        // (signals.md §8), so a test that brings one brings a rule too. It
        // names the default's model, so where it matches changes the reason and
        // nothing else.
        let mut tiers = branch_lists();
        if classifier.is_some() {
            tiers.rules.push(tuneloop_core::routing::Rule {
                matches: tuneloop_core::routing::Match {
                    signals: [("task_type".to_string(), vec!["writing:email".to_string()])].into(),
                    ..Default::default()
                },
                models: vec!["claude-opus-5".to_string()],
            });
        }
        routed_on(classifier, tiers, body, headers).await
    }

    /// [`routed_with`], on a ladder of the test's choosing.
    async fn routed_on(
        classifier: Option<crate::classifier::Classifier>,
        tiers: Routing,
        body: &str,
        headers: &HeaderMap,
    ) -> (Route, Option<PinLookup>, InFlight) {
        let (pins, _) = held_on_haiku().await;
        routed_over(&pins, classifier, tiers, body, headers).await
    }

    /// [`routed_on`], over a pin table of the test's choosing.
    async fn routed_over(
        pins: &tuneloop_core::pin::LocalPins,
        classifier: Option<crate::classifier::Classifier>,
        tiers: Routing,
        body: &str,
        headers: &HeaderMap,
    ) -> (Route, Option<PinLookup>, InFlight) {
        let org = OrgRuntime {
            classifier,
            ..org_runtime(branch_registry(), Some(tiers))
        };
        let routing = org.routing.as_ref().expect("a ladder");
        let prefixes = tuneloop_core::cache::LocalTable::default();
        let mut flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", headers);
        let mut timings = Timings::start();
        let route = route_auto(
            &org,
            routing,
            pins,
            &prefixes,
            &tuneloop_core::health::AlwaysUp,
            None,
            &mut flight,
            &mut timings,
            Wire::AnthropicMessages,
            headers,
            &Bytes::from(body.to_string()),
        )
        .await;
        // The demands come back beside the route for the failover path's sake;
        // nothing here asks what the request needed, only where it went.
        (route.0, flight.pin_read.clone(), flight)
    }

    // --- context windows ---------------------------------------------------

    /// `claude-haiku-4-5` holds 20K and `claude-opus-5` says nothing, which is
    /// §5's polarity: undeclared is unbounded. The number is small so that a
    /// test can overflow it with a body it can afford to build -- the reserve
    /// is 8K, so anything past 12K tokens of conversation stops fitting.
    fn windowed_registry() -> Registry {
        let providers = tuneloop_core::config::Config::from_yaml(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models:
      - id: claude-haiku-4-5
        max_input_tokens: 20000
      - claude-opus-5
"#,
            "test",
        )
        .expect("parses")
        .resolve(&|_| Ok("test-credential".to_string()))
        .expect("resolves");
        Registry::build(providers).expect("builds")
    }

    async fn routed_against(
        pins: &tuneloop_core::pin::LocalPins,
        headers: &HeaderMap,
        body: &str,
    ) -> (Route, Demands) {
        let prefixes = tuneloop_core::cache::LocalTable::default();
        let mut flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", headers);
        let mut timings = Timings::start();
        let org = org_runtime(windowed_registry(), Some(branch_lists()));
        route_auto(
            &org,
            org.routing.as_ref().expect("a ladder"),
            pins,
            &prefixes,
            &tuneloop_core::health::AlwaysUp,
            None,
            &mut flight,
            &mut timings,
            Wire::AnthropicMessages,
            headers,
            &Bytes::from(body.to_string()),
        )
        .await
    }

    /// A continuation whose body says almost nothing: two lines of JSON, and a
    /// conversation of 50K tokens behind it that only the last answer's usage
    /// ever measured. Without the pin carrying that number the router sees a
    /// tiny request, holds the pin, and hands the turn to a model that cannot
    /// read it.
    #[tokio::test]
    async fn a_continuation_is_measured_against_the_size_the_pin_recorded() {
        let (pins, headers) = held_on_haiku_at(Some(50_000)).await;
        let (route, demands) = routed_against(&pins, &headers, &continuation("ok")).await;
        assert!(
            demands.context_tokens >= 50_000,
            "the recorded size has to reach the demands: {demands:?}"
        );
        assert_eq!(route.model, "claude-opus-5");
        assert_eq!(route.list, tuneloop_core::routing::List::Default);
        assert_eq!(route.reason, RouteReason::ListIncapable);
        assert_eq!(
            route.predicted.as_deref(),
            Some("claude-haiku-4-5"),
            "the move rebuilds a prompt cache and must not be silent"
        );
    }

    /// And the same lineage while it still fits, which is the traffic this must
    /// not disturb.
    #[tokio::test]
    async fn a_continuation_that_still_fits_holds_its_pin() {
        let (pins, headers) = held_on_haiku_at(Some(9_000)).await;
        let (route, _) = routed_against(&pins, &headers, &continuation("ok")).await;
        assert_eq!(route.model, "claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::Inherited);
    }

    /// The floor, for everything the pin cannot answer: a first turn, a lineage
    /// whose provider reported nothing, and -- the case that actually matters --
    /// the growth since the last answer, which is a tool result the size on the
    /// pin predates. Bytes over four, and the body is already in hand.
    #[tokio::test]
    async fn a_body_too_large_to_fit_is_measured_without_any_pin() {
        let (pins, headers) = held_on_haiku_at(None).await;
        let (route, demands) =
            routed_against(&pins, &headers, &continuation(&"x".repeat(60_000))).await;
        assert!(
            demands.context_tokens > 12_000,
            "60KB of body is past haiku's 20K window once the answer is \
             reserved for: {demands:?}"
        );
        assert_eq!(route.model, "claude-opus-5");
        assert_eq!(route.reason, RouteReason::ListIncapable);
    }

    /// A short body is not evidence that the conversation is short, so the two
    /// sources are a maximum rather than a preference: whichever says *larger*
    /// is the one that has seen more of the conversation.
    #[tokio::test]
    async fn the_byte_floor_never_lowers_a_recorded_size() {
        let (pins, headers) = held_on_haiku_at(Some(50_000)).await;
        let (_, demands) = routed_against(&pins, &headers, &continuation("ok")).await;
        assert_eq!(demands.context_tokens, 50_000);
    }

    /// §5 leans on `count_tokens` being routed like everything else, and it is
    /// the one endpoint where a wrong answer is not merely a wrong model: the
    /// client sizes its own context from this number and decides when to
    /// compact on it. So it has to be measured too — against a body it never
    /// parses, from the two numbers already in hand.
    ///
    /// End to end rather than against `route_auto`, because this endpoint has
    /// its own copy of the decision and the risk is precisely that the two
    /// drift.
    #[tokio::test]
    async fn count_tokens_is_measured_against_the_conversation_it_carries() {
        // An upstream that answers every count with the same number and
        // remembers which model was asked.
        let asked: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let seen = asked.clone();
        let stub = Router::new().route(
            "/v1/messages/count_tokens",
            post(|body: Bytes| async move {
                let model = requested_model(&body).unwrap_or_default();
                seen.lock().unwrap().push(model);
                axum::Json(serde_json::json!({"input_tokens": 1}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let counted = |pins: Arc<dyn PinTable>, body: String| {
            let providers = tuneloop_core::config::Config::from_yaml(
                &format!(
                    r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{port}
    models:
      - id: claude-haiku-4-5
        max_input_tokens: 20000
      - claude-opus-5
"#
                ),
                "test",
            )
            .expect("parses")
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
            let app = router(AppState {
                orgs: one_org(
                    Registry::build(providers).expect("builds"),
                    Some(branch_lists()),
                ),
                pins,
                prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
                client: crate::client::build(),
                keys: KeySet::for_tests(TEST_KEY, TENANT),
                capture: None,
                health: Arc::new(LocalHealth::new()),
                validator_token: TEST_VALIDATOR_TOKEN.into(),
                blobs: None,
            });
            async move {
                use tower::ServiceExt;
                let request = http::Request::builder()
                    .method("POST")
                    .uri("/v1/messages/count_tokens")
                    .header(GATEWAY_KEY_HEADER, TEST_KEY)
                    .header("x-claude-code-session-id", "sess-a")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body))
                    .unwrap();
                app.oneshot(request).await.unwrap().status()
            }
        };

        let (small, _) = held_on_haiku_at(Some(9_000)).await;
        let status = counted(Arc::new(small), continuation("ok")).await;
        assert_eq!(status, StatusCode::OK);

        let (large, _) = held_on_haiku_at(Some(400_000)).await;
        let status = counted(Arc::new(large), continuation("ok")).await;
        assert_eq!(status, StatusCode::OK);

        // And the floor, for the lineage whose last answer reported nothing.
        let (silent, _) = held_on_haiku_at(None).await;
        let status = counted(Arc::new(silent), continuation(&"x".repeat(60_000))).await;
        assert_eq!(status, StatusCode::OK);

        server.abort();
        assert_eq!(
            asked.lock().unwrap().as_slice(),
            [
                "claude-haiku-4-5".to_string(),
                // Counted against the model that is actually going to serve,
                // which is the only answer the client can act on.
                "claude-opus-5".to_string(),
                "claude-opus-5".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn a_silent_translated_stream_sends_a_ping_before_the_client_watchdog() {
        use tower::ServiceExt;

        let (sent, release) = tokio::sync::oneshot::channel::<()>();
        let release = Arc::new(std::sync::Mutex::new(Some(release)));
        let stub = Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let receiver = release.lock().unwrap().take().unwrap();
                async move {
                    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
                    tx.send(Bytes::from_static(
                        b"data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"first\"}}]}\n\n",
                    ))
                    .await
                    .unwrap();
                    tokio::spawn(async move {
                        let _ = receiver.await;
                        // A finished answer carries its finish reason; without
                        // one the stream would end as an error, not a stop.
                        let _ = tx
                            .send(Bytes::from_static(
                                b"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                            ))
                            .await;
                    });
                    ([(http::header::CONTENT_TYPE, "text/event-stream")], axum::body::Body::from_stream(
                        futures_util::stream::unfold(rx, |mut rx| async move {
                            rx.recv().await.map(|bytes| (Ok::<_, std::io::Error>(bytes), rx))
                        }),
                    ))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: openai\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"openai/m","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#,
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let mut body = response.into_body();
        let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert!(first
            .windows(b"event: message_start".len())
            .any(|w| w == b"event: message_start"));

        let ping = tokio::time::timeout(Duration::from_secs(17), body.frame())
            .await
            .expect("client must receive a frame while chat upstream is silent")
            .unwrap()
            .unwrap()
            .into_data()
            .unwrap();
        assert!(ping
            .windows(b"event: ping".len())
            .any(|w| w == b"event: ping"));
        sent.send(()).unwrap();
        let rest = axum::body::to_bytes(body, 4096).await.unwrap();
        assert!(rest
            .windows(b"event: message_stop".len())
            .any(|w| w == b"event: message_stop"));
        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(!recorded.client_aborted);
        assert!(!recorded
            .response_body
            .windows(b"event: ping".len())
            .any(|w| w == b"event: ping"));
        server.abort();
    }

    /// A request is recorded with the key that authenticated it, by id. The
    /// prefix only labels a key; the id is how a request reaches a person,
    /// through `api_keys.user_id` (docs/internal/session-analytics.md, E0).
    #[tokio::test]
    async fn a_request_is_recorded_with_the_key_that_authenticated_it() {
        use tower::ServiceExt;
        use tuneloop_core::keys::{hash_hex, prefix_of, KeyIdentity};

        let stub = Router::new().route(
            "/v1/messages",
            post(|| async {
                (
                    [(http::header::CONTENT_TYPE, "application/json")],
                    r#"{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":1}}"#,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: anthropic\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let keys = KeySet::default();
        keys.replace([(
            hash_hex(TEST_KEY),
            KeyIdentity {
                org_id: TENANT.into(),
                key_id: "k_laptop".into(),
                prefix: prefix_of(TEST_KEY),
                expires_at_ms: None,
            },
        )]);
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys,
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"anthropic/m","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}"#,
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        // Recorded when the body finishes, not when the response starts.
        axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        server.abort();
        assert_eq!(recorded.in_flight.key_id, "k_laptop");
    }

    /// The 2026-09-25 incident end to end: a chat upstream answers 200, streams
    /// a little, and closes with no finish reason. The client must be told an
    /// error — not `end_turn`, which an agent reads as "task done" — and the
    /// record must say the stream failed rather than a clean 200.
    #[tokio::test]
    async fn a_chat_stream_cut_off_mid_answer_reaches_the_client_as_an_error() {
        use tower::ServiceExt;

        let stub = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                (
                    [(http::header::CONTENT_TYPE, "text/event-stream")],
                    "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"Reading the \"}}]}\n\n",
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: openai\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"openai/m","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#,
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("event: error"), "{body}");
        assert!(body.contains("connection lost"), "{body}");
        assert!(!body.contains("end_turn"), "{body}");
        assert!(!body.contains("event: message_stop"), "{body}");

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            recorded.error_kind.as_deref(),
            Some("upstream_stream_truncated")
        );
        server.abort();
    }

    /// Chat completions is an upstream format only. No client this gateway
    /// onboards sends it, and none could be served beyond a chat-completions
    /// model, since nothing reads a chat body into another format. So a chat
    /// client is refused by the catch-all even when the model it names speaks
    /// chat itself, and the upstream is never asked.
    #[tokio::test]
    async fn a_chat_completions_client_is_refused_even_for_a_chat_model() {
        use tower::ServiceExt;

        // Unroutable on purpose: a request that got this far would come back
        // as a 502 rather than the refusal.
        let config = tuneloop_core::config::Config::from_yaml(
            "providers:\n  - id: together\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:1\n    models: [{id: m, upstream_id: m}]\naliases: []\n",
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/chat/completions")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"together/m","stream":true,"messages":[{"role":"user","content":"hi"}]}"#,
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(
            body.contains("`POST /v1/chat/completions` is not a route this gateway serves"),
            "{body}"
        );
    }

    #[tokio::test]
    async fn gemini_v1beta_models_discovery_lists_catalog_models_and_authenticates_with_x_goog_api_key(
    ) {
        use tower::ServiceExt;

        let config = tuneloop_core::config::Config::from_yaml(
            "providers:\n  - id: gemini\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:1/v1beta/openai\n    models: [{id: gemini-4-carbon, upstream_id: gemini-4-carbon, max_input_tokens: 1000000}]\naliases: []\n",
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let list_req = http::Request::builder()
            .method("GET")
            .uri("/v1beta/models")
            .header("x-goog-api-key", TEST_KEY)
            .body(axum::body::Body::empty())
            .unwrap();
        let response = app.clone().oneshot(list_req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let models = body["models"].as_array().expect("models array");
        let entry = models
            .iter()
            .find(|m| m["name"] == "models/gemini/gemini-4-carbon")
            .expect("namespaced model listed");
        assert_eq!(entry["inputTokenLimit"], 1_000_000);
        assert!(entry["supportedGenerationMethods"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("streamGenerateContent")));

        let get_req = http::Request::builder()
            .method("GET")
            .uri("/v1beta/models/gemini/gemini-4-carbon")
            .header("x-goog-api-key", TEST_KEY)
            .body(axum::body::Body::empty())
            .unwrap();
        let get_resp = app.clone().oneshot(get_req).await.unwrap();
        assert_eq!(get_resp.status(), StatusCode::OK);

        let missing_req = http::Request::builder()
            .method("GET")
            .uri("/v1beta/models/gemini/nonesuch")
            .header("x-goog-api-key", TEST_KEY)
            .body(axum::body::Body::empty())
            .unwrap();
        let missing_resp = app.oneshot(missing_req).await.unwrap();
        assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn gemini_v1beta_models_lists_routed_models_first_because_agy_keeps_only_32() {
        // Antigravity keeps the first 32 models a gateway lists and drops the
        // rest without an error ("exceeded the maximum placeholder limit
        // (32)"), and `agy --model` refuses a dropped one. An organization with
        // more models than that must not lose the routed one, which
        // `advertised_models` puts last for Claude Code's `/model`.
        use tower::ServiceExt;

        let config = tuneloop_core::config::Config::from_yaml(
            "providers:\n  - id: zeta\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:1/z\n    models: [{id: z, upstream_id: z}]\n  - id: alpha\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:1/a\n    models: [{id: a, upstream_id: a}]\naliases: []\nrouting:\n  model_id: tuneloop-auto\n  default: [alpha/a]\n  rank_prices: {alpha/a: 1.0}\n",
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let draft = crate::orgs::Draft {
            id: "x7k2m9qd".into(),
            key_id: format!("k_test_{}", tuneloop_core::keys::prefix_of(TEST_KEY)),
            routing: serde_json::from_value(serde_json::json!({
                "model_id": "tuneloop-auto-x7k2m9qd",
                "default": ["zeta/z"],
                "rank_prices": {"zeta/z": 1.0}
            }))
            .unwrap(),
        };
        let org = OrgRuntime {
            drafts: crate::orgs::Drafts::new(Vec::new(), vec![draft]),
            ..org_runtime(config.registry(providers).unwrap(), config.routing)
        };
        let app = router(AppState {
            orgs: Orgs::of_one(TENANT, org),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let req = http::Request::builder()
            .method("GET")
            .uri("/v1beta/models")
            .header("x-goog-api-key", TEST_KEY)
            .body(axum::body::Body::empty())
            .unwrap();
        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let names: Vec<&str> = body["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["baseModelId"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "tuneloop-auto",
                "tuneloop-auto-x7k2m9qd",
                "alpha/a",
                "zeta/z"
            ]
        );
    }

    #[tokio::test]
    async fn gemini_v1beta_native_relay_rewrites_path_sends_x_goog_api_key_and_records_disjoint_usage(
    ) {
        use tower::ServiceExt;

        type SeenCall = (String, Option<String>);
        let seen: Arc<std::sync::Mutex<Vec<SeenCall>>> = Arc::default();
        let seen_up = seen.clone();
        let stub = Router::new().fallback(move |uri: http::Uri, headers: HeaderMap| {
            let seen_up = seen_up.clone();
            async move {
                seen_up.lock().unwrap().push((
                    uri.path_and_query()
                        .map(|pq| pq.as_str().to_string())
                        .unwrap_or_default(),
                    headers
                        .get("x-goog-api-key")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string),
                ));
                if uri.path().ends_with(":countTokens") {
                    return (
                        [(http::header::CONTENT_TYPE, "application/json")],
                        "{\"totalTokens\":42}",
                    );
                }
                (
                    [(http::header::CONTENT_TYPE, "text/event-stream")],
                    "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"native hi\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":1000,\"cachedContentTokenCount\":750,\"candidatesTokenCount\":40,\"thoughtsTokenCount\":60,\"totalTokenCount\":1100}}\r\n\r\n",
                )
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: gemini\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:{port}/v1beta/openai\n    strip_path_prefix: /v1\n    credential: {{kind: api_key, key: {{v: 1, nonce: \"000000000000000000000000\", ciphertext: \"00000000000000000000000000000000\"}}}}\n    models:\n      - id: gemini-4-carbon\n        upstream_id: gemini-4-carbon\n        other_wires:\n          - {{wire: gemini_generate_content, base_url: \"http://127.0.0.1:{port}\"}}\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("provider-gemini-key".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/gemini/gemini-4-carbon:streamGenerateContent?alt=sse")
            .header("x-goog-api-key", TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}"#,
            ))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()["x-tuneloop-route-model"],
            "gemini/gemini-4-carbon"
        );
        let body = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("native hi"));

        let count_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/gemini/gemini-4-carbon:countTokens")
            .header("x-goog-api-key", TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}"#,
            ))
            .unwrap();
        let count_resp = app.oneshot(count_req).await.unwrap();
        assert_eq!(count_resp.status(), StatusCode::OK);

        {
            let calls = seen.lock().unwrap();
            assert_eq!(
                calls[0],
                (
                    "/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse".to_string(),
                    Some("provider-gemini-key".to_string())
                )
            );
            assert_eq!(
                calls[1].0,
                "/v1beta/models/gemini-4-carbon:countTokens".to_string()
            );
        }

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        let record = crate::capture::build_record_for_test(&recorded);
        assert_eq!(record.usage.input_tokens, 250);
        assert_eq!(record.usage.cache_read_tokens, 750);
        assert_eq!(record.usage.output_tokens, 100);
        assert!(record
            .request_headers
            .get("x-goog-api-key")
            .is_some_and(|v| v.contains("redacted")));
        server.abort();
    }

    #[tokio::test]
    async fn gemini_v1beta_native_relay_replaces_a_carried_signature_and_records_the_clients_bytes()
    {
        // An agy session that moved to Gemini from Claude still holds Claude's
        // reasoning, carried in `thoughtSignature` as base64 of
        // `tuneloop:anthropic:{...}`. Google answers it with 400 "Corrupted
        // thought signature" (AL-336), so the upstream gets the stand-in.
        use tower::ServiceExt;

        let seen: Arc<std::sync::Mutex<Vec<Bytes>>> = Arc::default();
        let seen_up = seen.clone();
        let stub = Router::new().fallback(move |body: Bytes| {
            let seen_up = seen_up.clone();
            async move {
                seen_up.lock().unwrap().push(body);
                (
                    [(http::header::CONTENT_TYPE, "text/event-stream")],
                    "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":1,\"totalTokenCount\":11}}\r\n\r\n",
                )
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: gemini\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:{port}/v1beta/openai\n    strip_path_prefix: /v1\n    credential: {{kind: api_key, key: {{v: 1, nonce: \"000000000000000000000000\", ciphertext: \"00000000000000000000000000000000\"}}}}\n    models:\n      - id: gemini-4-neon\n        upstream_id: gemini-4-neon\n        other_wires:\n          - {{wire: gemini_generate_content, base_url: \"http://127.0.0.1:{port}\"}}\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("provider-gemini-key".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        // base64 of `tuneloop:anthropic:{"provider":"bedrock","model":
        // "us.anthropic.claude-opus-5-5","signature":"EqQB","thinking":"plan"}`.
        let carrier = "dHVuZWxvb3A6YW50aHJvcGljOnsicHJvdmlkZXIiOiJiZWRyb2NrIiwibW9kZWwiOiJ1cy5hbnRocm9waWMuY2xhdWRlLW9wdXMtNS01Iiwic2lnbmF0dXJlIjoiRXFRQiIsInRoaW5raW5nIjoicGxhbiJ9";
        let sent = serde_json::to_vec(&serde_json::json!({
            "contents": [
                {"role": "user", "parts": [{"text": "read /a"}]},
                {"role": "model", "parts": [{
                    "functionCall": {"name": "read_file", "args": {"Path": "/a"}},
                    "thoughtSignature": carrier
                }]},
                {"role": "user", "parts": [{
                    "functionResponse": {"name": "read_file", "response": {"output": "hi"}}
                }]},
                {"role": "user", "parts": [{"text": "and now?"}]}
            ]
        }))
        .unwrap();
        let req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/gemini/gemini-4-neon:streamGenerateContent?alt=sse")
            .header("x-goog-api-key", TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(sent.clone()))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let _ = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();

        let upstream: serde_json::Value = {
            let calls = seen.lock().unwrap();
            serde_json::from_slice(&calls[0]).unwrap()
        };
        assert_eq!(
            upstream["contents"][1]["parts"][0]["thoughtSignature"],
            "skip_thought_signature_validator"
        );
        assert_eq!(
            upstream["contents"][1]["parts"][0]["functionCall"]["name"],
            "read_file"
        );

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(recorded.in_flight.request_body, Bytes::from(sent));
        server.abort();
    }

    #[tokio::test]
    async fn gemini_v1beta_translates_streaming_and_folded_requests_to_anthropic_and_refuses_translated_count_tokens(
    ) {
        use tower::ServiceExt;

        let stub = Router::new().route(
            "/v1/messages",
            post(|| async {
                (
                    [(http::header::CONTENT_TYPE, "text/event-stream")],
                    concat!(
                        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":40,\"cache_read_input_tokens\":60,\"output_tokens\":0}}}\n\n",
                        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello from Claude\"}}\n\n",
                        "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                        "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n",
                        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
                    ),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: anthropic\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}\n    credential: {{kind: api_key, key: {{v: 1, nonce: \"000000000000000000000000\", ciphertext: \"00000000000000000000000000000000\"}}}}\n    models: [{{id: claude-sonnet-5, upstream_id: claude-sonnet-5}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("anth-key".to_string()))
            .unwrap();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        // 1. Streaming `:streamGenerateContent`
        let stream_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/anthropic/claude-sonnet-5:streamGenerateContent?alt=sse")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}"#,
            ))
            .unwrap();
        let stream_resp = app.clone().oneshot(stream_req).await.unwrap();
        assert_eq!(stream_resp.status(), StatusCode::OK);
        let stream_bytes = axum::body::to_bytes(stream_resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let folded = tuneloop_core::fold::gemini_response(&stream_bytes).expect("valid gemini sse");
        assert_eq!(
            folded["candidates"][0]["content"]["parts"][0]["text"],
            "Hello from Claude"
        );

        // 2. Non-streaming `:generateContent` folded into single JSON response
        let json_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/anthropic/claude-sonnet-5:generateContent")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}"#,
            ))
            .unwrap();
        let json_resp = app.clone().oneshot(json_req).await.unwrap();
        assert_eq!(json_resp.status(), StatusCode::OK);
        assert_eq!(
            json_resp.headers()[http::header::CONTENT_TYPE],
            "application/json"
        );
        let json_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(json_resp.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            json_body["candidates"][0]["content"]["parts"][0]["text"],
            "Hello from Claude"
        );
        assert_eq!(json_body["usageMetadata"]["promptTokenCount"], 100);

        // 3. Translated `:countTokens` returns 501 Not Implemented
        let count_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/anthropic/claude-sonnet-5:countTokens")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}"#,
            ))
            .unwrap();
        let count_resp = app.oneshot(count_req).await.unwrap();
        assert_eq!(count_resp.status(), StatusCode::NOT_IMPLEMENTED);

        server.abort();
    }

    #[tokio::test]
    async fn gemini_v1beta_translates_to_openai_responses_and_chat_completions_with_tools_and_thinking(
    ) {
        use tower::ServiceExt;

        let seen: Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>> = Arc::default();
        let seen_resp = seen.clone();
        let seen_chat = seen.clone();
        let stub = Router::new()
            .route(
                "/v1/responses",
                post(move |body: Bytes| {
                    let seen_resp = seen_resp.clone();
                    async move {
                        seen_resp.lock().unwrap().push((
                            "/v1/responses".into(),
                            serde_json::from_slice(&body).unwrap_or_default(),
                        ));
                        (
                            [(http::header::CONTENT_TYPE, "text/event-stream")],
                            concat!(
                                "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\",\"status\":\"in_progress\"}}\n\n",
                                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\"}}\n\n",
                                "data: {\"type\":\"response.reasoning_summary_text.delta\",\"output_index\":0,\"delta\":\"Let me check\"}\n\n",
                                "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"encrypted_content\":\"enc_123\"}}\n\n",
                                "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"call_abc\",\"name\":\"read_file\"}}\n\n",
                                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\\\"Path\\\":\\\"/tmp/a\\\"}\"}\n\n",
                                "data: {\"type\":\"response.output_item.done\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"call_abc\",\"name\":\"read_file\",\"arguments\":\"{\\\"Path\\\":\\\"/tmp/a\\\"}\"}}\n\n",
                                "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":120,\"input_tokens_details\":{\"cached_tokens\":40},\"output_tokens\":25,\"output_tokens_details\":{\"reasoning_tokens\":10}}}}\n\n",
                                "data: [DONE]\n\n",
                            ),
                        )
                    }
                }),
            )
            .route(
                "/v1/chat/completions",
                post(move |body: Bytes| {
                    let seen_chat = seen_chat.clone();
                    async move {
                        seen_chat.lock().unwrap().push((
                            "/v1/chat/completions".into(),
                            serde_json::from_slice(&body).unwrap_or_default(),
                        ));
                        (
                            [(http::header::CONTENT_TYPE, "text/event-stream")],
                            concat!(
                                "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"reasoning_content\":\"Thinking...\"}}]}\n\n",
                                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_chat_1\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"Path\\\":\\\"/tmp/b\\\"}\"}}]}}]}\n\n",
                                "data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{}}]}\n\n",
                                "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":80,\"completion_tokens\":15,\"completion_tokens_details\":{\"reasoning_tokens\":5}}}\n\n",
                                "data: [DONE]\n\n",
                            ),
                        )
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: openai\n    wire: openai_responses\n    base_url: http://127.0.0.1:{port}\n    credential: {{kind: api_key, key: {{v: 1, nonce: \"000000000000000000000000\", ciphertext: \"00000000000000000000000000000000\"}}}}\n    models: [{{id: gpt-5, upstream_id: gpt-5, reasoning_effort_levels: [low, medium, high]}}]\n  - id: together\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:{port}\n    credential: {{kind: api_key, key: {{v: 1, nonce: \"000000000000000000000000\", ciphertext: \"00000000000000000000000000000000\"}}}}\n    models: [{{id: qwen3-coder, upstream_id: qwen3-coder}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("oa-key".to_string()))
            .unwrap();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let gemini_req_body = serde_json::json!({
            "systemInstruction": {"parts": [{"text": "You are helpful."}]},
            "contents": [{"role": "user", "parts": [{"text": "Read the file"}]}],
            "tools": [{
                "functionDeclarations": [{
                    "name": "read_file",
                    "description": "Read file",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {"Path": {"type": "STRING"}},
                        "required": ["Path"]
                    }
                }]
            }],
            "generationConfig": {
                "thinkingConfig": {"thinkingLevel": "MAX", "includeThoughts": true}
            }
        });

        // 1. OpenAI Responses translation + effort remedy ("MAX" clamped to "high")
        let resp_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/openai/gpt-5:streamGenerateContent?alt=sse")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(gemini_req_body.to_string()))
            .unwrap();
        let resp_out = app.clone().oneshot(resp_req).await.unwrap();
        assert_eq!(resp_out.status(), StatusCode::OK);
        let resp_bytes = axum::body::to_bytes(resp_out.into_body(), 64 * 1024)
            .await
            .unwrap();
        let folded_resp =
            tuneloop_core::fold::gemini_response(&resp_bytes).expect("valid gemini sse");
        let parts = folded_resp["candidates"][0]["content"]["parts"]
            .as_array()
            .unwrap();
        assert_eq!(parts[0]["thought"], true);
        assert_eq!(parts[0]["text"], "Let me check");
        assert!(parts
            .iter()
            .any(|p| p["functionCall"]["name"] == "read_file"
                && p["functionCall"]["args"]["Path"] == "/tmp/a"));
        assert_eq!(folded_resp["usageMetadata"]["promptTokenCount"], 120);
        assert_eq!(folded_resp["usageMetadata"]["cachedContentTokenCount"], 40);

        // 2. OpenAI Chat Completions translation (folded `:generateContent`)
        let chat_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/together/qwen3-coder:generateContent")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(gemini_req_body.to_string()))
            .unwrap();
        let chat_out = app.oneshot(chat_req).await.unwrap();
        assert_eq!(chat_out.status(), StatusCode::OK);
        let chat_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(chat_out.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let chat_parts = chat_json["candidates"][0]["content"]["parts"]
            .as_array()
            .unwrap();
        assert_eq!(chat_parts[0]["thought"], true);
        assert_eq!(chat_parts[0]["text"], "Thinking...");
        assert_eq!(chat_parts[1]["functionCall"]["name"], "read_file");
        assert_eq!(chat_parts[1]["functionCall"]["args"]["Path"], "/tmp/b");

        let recorded_up = seen.lock().unwrap();
        assert_eq!(recorded_up[0].0, "/v1/responses");
        assert_eq!(
            recorded_up[0].1["tools"][0]["parameters"]["type"], "object",
            "Gemini uppercase schema normalized to lowercase JSON Schema"
        );
        assert_eq!(
            recorded_up[0].1["reasoning"]["effort"], "high",
            "MAX clamped to high by gpt-5 reasoning_effort_levels"
        );
        assert_eq!(recorded_up[1].0, "/v1/chat/completions");

        server.abort();
    }

    #[tokio::test]
    async fn antigravity_gemini_requests_extract_harness_session_and_subagent_lineage() {
        use tower::ServiceExt;

        let stub = Router::new().fallback(|| async {
            (
                [(http::header::CONTENT_TYPE, "text/event-stream")],
                "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\r\n\r\n",
            )
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: gemini\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:{port}/v1beta/openai\n    credential: {{kind: api_key, key: {{v: 1, nonce: \"000000000000000000000000\", ciphertext: \"00000000000000000000000000000000\"}}}}\n    models:\n      - id: gemini-4-carbon\n        upstream_id: gemini-4-carbon\n        other_wires:\n          - wire: gemini_generate_content\n            base_url: http://127.0.0.1:{port}\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("gem-key".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let root_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/gemini/gemini-4-carbon:streamGenerateContent?alt=sse")
            .header("x-goog-api-key", TEST_KEY)
            .header("user-agent", "google-genai-sdk/1.10.0 gl-go/go1.24")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                serde_json::json!({
                    "systemInstruction": {
                        "parts": [{"text": "<user_information>\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: agy-root-1\n</user_information>"}]
                    },
                    "contents": [{"role": "user", "parts": [{"text": "<USER_REQUEST>\nhi\n</USER_REQUEST>"}]}]
                })
                .to_string(),
            ))
            .unwrap();
        let resp = app.clone().oneshot(root_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let _ = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();

        let root_captured = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        let root_rec = crate::capture::build_record_for_test(&root_captured);
        assert_eq!(root_rec.harness.as_deref(), Some("antigravity"));
        assert_eq!(root_rec.session_id.as_deref(), Some("agy-root-1"));
        assert_eq!(root_rec.agent_id, None);

        let sub_req = http::Request::builder()
            .method("POST")
            .uri("/v1beta/models/gemini/gemini-4-carbon:streamGenerateContent?alt=sse")
            .header("x-goog-api-key", TEST_KEY)
            .header("user-agent", "google-genai-sdk/1.10.0 gl-go/go1.24")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                serde_json::json!({
                    "systemInstruction": {
                        "parts": [{"text": "<user_information>\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: agy-sub-1\n</user_information>"}]
                    },
                    "contents": [{"role": "user", "parts": [{"text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:57:56Z sender=agy-root-1 priority=MESSAGE_PRIORITY_HIGH content=Research\n</SYSTEM_MESSAGE>"}]}]
                })
                .to_string(),
            ))
            .unwrap();
        let sub_resp = app.oneshot(sub_req).await.unwrap();
        assert_eq!(sub_resp.status(), StatusCode::OK);
        let _ = axum::body::to_bytes(sub_resp.into_body(), 64 * 1024)
            .await
            .unwrap();

        let sub_captured = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        let sub_rec = crate::capture::build_record_for_test(&sub_captured);
        assert_eq!(sub_rec.harness.as_deref(), Some("antigravity"));
        assert_eq!(sub_rec.session_id.as_deref(), Some("agy-root-1"));
        assert_eq!(sub_rec.agent_id.as_deref(), Some("agy-sub-1"));

        server.abort();
    }

    /// The incident as Fireworks actually sent it, over the Responses wire:
    /// `response.failed` inside the 200, and — the other shape on prod — a
    /// stream that simply stops. Both must reach an Anthropic client as an
    /// error, and be recorded as one.
    #[tokio::test]
    async fn a_failed_responses_stream_reaches_an_anthropic_client_as_an_error() {
        let failed = "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\",\"status\":\"in_progress\"}}\n\n\
            data: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"type\":\"server_error\",\"code\":\"server_error\",\"message\":\"Connection reset by peer\"}}}\n\n\
            data: [DONE]\n\n";
        let cut_off =
            "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\",\"status\":\"in_progress\"}}\n\n";
        // The status health judges by: Fireworks' `server_error` is the 500 it
        // was, which marks nothing; a lost connection is a 502, which does.
        for (upstream, says, error_kind, health_status) in [
            (
                failed,
                "Connection reset by peer",
                "upstream_stream_error",
                500,
            ),
            (cut_off, "connection lost", "upstream_stream_truncated", 502),
        ] {
            let (body, recorded) = through_a_responses_upstream(upstream).await;
            assert!(body.contains("event: error"), "{body}");
            assert!(body.contains(says), "{body}");
            assert!(!body.contains("end_turn"), "{body}");
            assert!(!body.contains("event: message_stop"), "{body}");
            assert_eq!(recorded.error_kind.as_deref(), Some(error_kind), "{body}");
            assert_eq!(recorded.status, 200, "the record keeps what the client got");
            assert_eq!(
                recorded.stream_failure_status,
                Some(health_status),
                "{body}"
            );
        }
    }

    /// The other direction (AL-248): Codex through a Messages upstream that
    /// overloads after its 200. Codex is told `response.failed`, which it
    /// retries, and the record says why the stream failed.
    #[tokio::test]
    async fn an_overloaded_messages_stream_reaches_a_responses_client_as_failed() {
        use tower::ServiceExt;

        let upstream = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"m\",\"content\":[],\"usage\":{\"input_tokens\":3,\"output_tokens\":3}}}\n\n\
            event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\",\"signature\":\"\"}}\n\n\
            event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n";
        let stub = Router::new().route(
            "/v1/messages",
            post(move || async move {
                (
                    [(http::header::CONTENT_TYPE, "text/event-stream")],
                    upstream,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: anthropic\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/responses")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"anthropic/m","stream":true,"input":"hi"}"#,
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("event: response.failed"), "{body}");
        assert!(body.contains(r#""code":"overloaded_error""#), "{body}");
        assert!(!body.contains("response.completed"), "{body}");

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        server.abort();
        assert_eq!(recorded.status, 200, "the record keeps what the client got");
        assert_eq!(
            recorded.error_kind.as_deref(),
            Some("upstream_stream_error")
        );
        assert_eq!(recorded.stream_failure_status, Some(503));
    }

    /// One AWS event-stream frame, as Bedrock lays it out.
    fn event_stream_frame(headers: &[(&str, &str)], payload: &str) -> Vec<u8> {
        let mut block = Vec::new();
        for (name, value) in headers {
            block.push(name.len() as u8);
            block.extend_from_slice(name.as_bytes());
            block.push(7); // a string
            block.extend_from_slice(&(value.len() as u16).to_be_bytes());
            block.extend_from_slice(value.as_bytes());
        }
        let mut out = ((16 + block.len() + payload.len()) as u32)
            .to_be_bytes()
            .to_vec();
        out.extend_from_slice(&(block.len() as u32).to_be_bytes());
        out.extend_from_slice(&crc32fast::hash(&out).to_be_bytes());
        out.extend_from_slice(&block);
        out.extend_from_slice(payload.as_bytes());
        out.extend_from_slice(&crc32fast::hash(&out).to_be_bytes());
        out
    }

    /// Bedrock failing after its 200: an exception frame partway through the
    /// thinking, and then the end of the body. Codex is told `response.failed`,
    /// which it retries; a Messages client is told `error`; and the record says
    /// the stream failed either way.
    #[tokio::test]
    async fn a_bedrock_exception_mid_stream_reaches_the_client_as_an_error() {
        use tower::ServiceExt;

        let chunk = [(":event-type", "chunk"), (":message-type", "event")];
        let mut upstream = Vec::new();
        for event in [
            r#"{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"usage":{"input_tokens":3,"output_tokens":3}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}"#,
        ] {
            upstream.extend(event_stream_frame(&chunk, event));
        }
        upstream.extend(event_stream_frame(
            &[
                (":exception-type", "internalServerException"),
                (":message-type", "exception"),
            ],
            r#"{"message":"The system encountered an unexpected error."}"#,
        ));

        for (path, request, told) in [
            (
                "/v1/responses",
                r#"{"model":"bedrock/m","stream":true,"input":"hi"}"#,
                "event: response.failed",
            ),
            (
                "/v1/messages",
                r#"{"model":"bedrock/m","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#,
                "event: error",
            ),
        ] {
            let answer = upstream.clone();
            let stub = Router::new().fallback(move || {
                let answer = answer.clone();
                async move {
                    (
                        [(
                            http::header::CONTENT_TYPE,
                            "application/vnd.amazon.eventstream",
                        )],
                        answer,
                    )
                }
            });
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move { axum::serve(listener, stub).await });

            let config = tuneloop_core::config::Config::from_yaml(
                &format!(
                    "providers:\n  - id: bedrock\n    wire: anthropic_messages\n    transport: bedrock\n    region: us-east-1\n    credential: {{kind: bedrock_bearer, token: {{nonce: \"000000000000000000000000\", ciphertext: \"00000000000000000000000000000000\"}}}}\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
                ),
                "test",
            )
            .unwrap();
            let providers = config
                .clone()
                .resolve(&|_| Ok("test-credential".to_string()))
                .unwrap();
            let (capture, mut records) = crate::capture::for_test();
            let app = router(AppState {
                orgs: one_org(config.registry(providers).unwrap(), None),
                pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
                prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
                client: crate::client::build(),
                keys: KeySet::for_tests(TEST_KEY, TENANT),
                capture: Some(capture),
                health: Arc::new(LocalHealth::new()),
                validator_token: TEST_VALIDATOR_TOKEN.into(),
                blobs: None,
            });
            let request = http::Request::builder()
                .method("POST")
                .uri(path)
                .header(GATEWAY_KEY_HEADER, TEST_KEY)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(request))
                .unwrap();
            let response = app.oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap();
            let body = String::from_utf8_lossy(&body);
            assert!(body.contains(told), "{path}: {body}");
            assert!(
                body.contains("The system encountered an unexpected error."),
                "{path}: {body}"
            );
            assert!(!body.contains("response.completed"), "{path}: {body}");

            let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
                .await
                .unwrap()
                .unwrap();
            server.abort();
            assert_eq!(recorded.status, 200, "the record keeps what the client got");
            assert_eq!(
                recorded.error_kind.as_deref(),
                Some("upstream_stream_error"),
                "{path}"
            );
            // The 500 it was, which marks no model down.
            assert_eq!(recorded.stream_failure_status, Some(500), "{path}");
            assert!(!recorded.client_aborted, "{path}");
        }
    }

    /// One streamed `/v1/messages` call through a Responses-wire upstream that
    /// answers `upstream`: what the client received, and what the capture was
    /// handed.
    async fn through_a_responses_upstream(
        upstream: &'static str,
    ) -> (String, crate::capture::Captured) {
        use tower::ServiceExt;

        let stub = Router::new().route(
            "/v1/responses",
            post(move || async move {
                (
                    [(http::header::CONTENT_TYPE, "text/event-stream")],
                    upstream,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: fireworks\n    wire: openai_responses\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"fireworks/m","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#,
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        server.abort();
        (String::from_utf8_lossy(&body).into_owned(), recorded)
    }

    /// A host that serves the model over Messages too gets Claude Code's
    /// request there as sent, in the header the host takes: no translation,
    /// so nothing of Responses reaches it, and the row says Messages served it.
    #[tokio::test]
    async fn a_model_also_served_over_messages_is_relayed_there_untranslated() {
        use tower::ServiceExt;

        type Seen = Arc<std::sync::Mutex<Vec<(String, HeaderMap, serde_json::Value)>>>;
        let seen: Seen = Arc::default();
        let hit = |path: &'static str, seen: Seen, reply: &'static str| {
            post(move |headers: HeaderMap, body: Bytes| async move {
                seen.lock().unwrap().push((
                    path.to_string(),
                    headers,
                    serde_json::from_slice(&body).unwrap(),
                ));
                ([(http::header::CONTENT_TYPE, "application/json")], reply)
            })
        };
        let stub = Router::new()
            .route(
                "/v1/messages",
                hit(
                    "/v1/messages",
                    seen.clone(),
                    r#"{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":1}}"#,
                ),
            )
            .route("/v1/responses", hit("/v1/responses", seen.clone(), "{}"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: meta\n    wire: openai_responses\n    bearer_auth: true\n    base_url: http://127.0.0.1:{port}\n    credential: {{kind: api_key, key: {{nonce: '00', ciphertext: '00'}}}}\n    models: [{{id: m, upstream_id: m, other_wires: [anthropic_messages]}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("meta-key".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let sent = serde_json::json!({
            "model": "meta/m",
            "max_tokens": 16,
            "thinking": {"type": "adaptive"},
            "messages": [
                {"role": "user", "content": "latest rust?"},
                {"role": "assistant", "content": [
                    {"type": "server_tool_use", "id": "ws_1", "name": "web_search", "input": {"query": "q"}},
                    {"type": "web_search_tool_result", "tool_use_id": "ws_1", "content": []},
                    {"type": "text", "text": "Rust 1.99."}]},
                {"role": "user", "content": "hi"},
            ],
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .header("anthropic-beta", "context-management-2025-06-27")
            .header("user-agent", "claude-cli/2.1.303 (external, cli)")
            .header("x-app", "cli")
            .body(axum::body::Body::from(sent.to_string()))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        server.abort();

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "one call upstream");
        let (path, headers, body) = &seen[0];
        assert_eq!(path, "/v1/messages");
        assert_eq!(headers.get("authorization").unwrap(), "Bearer meta-key");
        assert!(headers.get("x-api-key").is_none());
        assert_eq!(
            headers.get("anthropic-beta").unwrap(),
            "context-management-2025-06-27"
        );
        // Fireworks runs Anthropic's web search server tool only for a caller
        // that looks like Claude Code, and 400s it for anyone else.
        assert_eq!(
            headers.get("user-agent").unwrap(),
            "claude-cli/2.1.303 (external, cli)"
        );
        assert_eq!(headers.get("x-app").unwrap(), "cli");
        // As sent, less the search a Responses upstream ran on an earlier
        // turn: this host never issued it, and could not read it.
        let mut expected = sent.clone();
        expected["model"] = "m".into();
        expected["messages"][1]["content"] =
            serde_json::json!([{"type": "text", "text": "Rust 1.99."}]);
        assert_eq!(body, &expected);
        assert_eq!(recorded.in_flight.upstream_wire, "anthropic_messages");
    }

    /// Moonshot answers Responses under `/v1` and Messages under
    /// `/anthropic/v1`, on one host. Each caller is relayed to the address its
    /// own wire has, with the path it sent and nothing stripped, and the
    /// credential in the wire's own header.
    #[tokio::test]
    async fn each_wire_is_relayed_to_the_address_its_provider_serves_it_at() {
        use tower::ServiceExt;

        type Seen = Arc<std::sync::Mutex<Vec<(String, HeaderMap)>>>;
        let seen: Seen = Arc::default();
        let hit = |path: &'static str, seen: Seen, reply: &'static str| {
            post(move |headers: HeaderMap| async move {
                seen.lock().unwrap().push((path.to_string(), headers));
                ([(http::header::CONTENT_TYPE, "application/json")], reply)
            })
        };
        let stub = Router::new()
            .route(
                "/anthropic/v1/messages",
                hit(
                    "/anthropic/v1/messages",
                    seen.clone(),
                    r#"{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":1}}"#,
                ),
            )
            .route(
                "/v1/responses",
                hit(
                    "/v1/responses",
                    seen.clone(),
                    r#"{"id":"resp_1","object":"response","status":"completed","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":3,"output_tokens":1}}"#,
                ),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: moonshot\n    wire: openai_responses\n    base_url: http://127.0.0.1:{port}\n    credential: {{kind: api_key, key: {{nonce: '00', ciphertext: '00'}}}}\n    models: [{{id: m, upstream_id: m, other_wires: [{{wire: anthropic_messages, base_url: 'http://127.0.0.1:{port}/anthropic'}}]}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("moonshot-key".to_string()))
            .unwrap();
        let (capture, _records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        for (path, body) in [
            (
                "/v1/messages",
                r#"{"model":"moonshot/m","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}"#,
            ),
            ("/v1/responses", r#"{"model":"moonshot/m","input":"hi"}"#),
        ] {
            let request = http::Request::builder()
                .method("POST")
                .uri(path)
                .header(GATEWAY_KEY_HEADER, TEST_KEY)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(body))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap();
        }
        server.abort();

        let seen = seen.lock().unwrap();
        let paths: Vec<&str> = seen.iter().map(|(path, _)| path.as_str()).collect();
        assert_eq!(paths, ["/anthropic/v1/messages", "/v1/responses"]);
        let (_, messages) = &seen[0];
        assert_eq!(messages.get("x-api-key").unwrap(), "moonshot-key");
        assert!(messages.get("authorization").is_none());
        let (_, responses) = &seen[1];
        assert_eq!(
            responses.get("authorization").unwrap(),
            "Bearer moonshot-key"
        );
    }

    // ---- Non-streaming requests to a translated model ----------------------

    /// What one `stream: false` call through a translated upstream came to.
    struct Unstreamed {
        status: StatusCode,
        headers: HeaderMap,
        body: serde_json::Value,
        /// The body the upstream was sent.
        sent: serde_json::Value,
        recorded: crate::capture::Captured,
    }

    /// One `/v1/messages` call that did not ask to stream, through an upstream
    /// on `wire` that answers `upstream` at `path` -- Claude Code's fallback
    /// after a stream fails, which is the same request with `stream: false`.
    async fn unstreamed_through(
        wire: &str,
        path: &'static str,
        upstream: &'static str,
    ) -> Unstreamed {
        use tower::ServiceExt;

        let sent: Arc<std::sync::Mutex<Option<serde_json::Value>>> = Arc::default();
        let seen = sent.clone();
        let stub = Router::new().route(
            path,
            post(move |body: Bytes| async move {
                *seen.lock().unwrap() = serde_json::from_slice(&body).ok();
                (
                    [(http::header::CONTENT_TYPE, "text/event-stream")],
                    upstream,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: up\n    wire: {wire}\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"model":"up/m","max_tokens":16,"stream":false,"messages":[{"role":"user","content":"hi"}]}"#,
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body = serde_json::from_slice(&body).unwrap_or_else(|_| {
            panic!(
                "a non-streaming client is owed one JSON body, got {}",
                String::from_utf8_lossy(&body)
            )
        });

        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        server.abort();
        let sent = sent.lock().unwrap().take();
        Unstreamed {
            status,
            headers,
            body,
            sent: sent.unwrap_or_default(),
            recorded,
        }
    }

    /// The fallback Claude Code sends after a failed stream used to be a 501
    /// on every model served over another protocol. It is one JSON message,
    /// folded from a stream the upstream was asked for regardless.
    #[tokio::test]
    async fn a_non_streaming_request_to_a_responses_model_gets_one_message() {
        let got = unstreamed_through(
            "openai_responses",
            "/v1/responses",
            "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\",\"status\":\"in_progress\"}}\n\n\
             data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"message\"}}\n\n\
             data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hel\"}\n\n\
             data: {\"type\":\"response.output_text.delta\",\"delta\":\"lo.\"}\n\n\
             data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"message\"}}\n\n\
             data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":20,\"output_tokens\":3}}}\n\n\
             data: [DONE]\n\n",
        )
        .await;

        assert_eq!(got.status, StatusCode::OK, "{}", got.body);
        assert_eq!(
            got.headers.get(http::header::CONTENT_TYPE).unwrap(),
            "application/json"
        );
        assert_eq!(got.headers.get(ROUTE_MODEL_HEADER).unwrap(), "up/m");
        assert_eq!(got.body["type"], "message");
        assert_eq!(got.body["role"], "assistant");
        assert_eq!(got.body["model"], "up/m");
        assert_eq!(
            got.body["content"],
            serde_json::json!([{"type": "text", "text": "Hello."}])
        );
        assert_eq!(got.body["stop_reason"], "end_turn");
        assert_eq!(got.body["usage"]["input_tokens"], 20);
        assert_eq!(got.body["usage"]["output_tokens"], 3);

        assert_eq!(
            got.sent["stream"], true,
            "the upstream is always asked to stream"
        );
        // The provider's own bytes, as on every translated path.
        assert!(String::from_utf8_lossy(&got.recorded.response_body).contains("response.completed"));
        assert_eq!(got.recorded.status, 200);
        assert_eq!(got.recorded.error_kind, None);
        assert!(!got.recorded.client_aborted);
    }

    /// The same over chat completions, where a tool call's arguments arrive
    /// in fragments and a non-streaming client reads them as one object.
    #[tokio::test]
    async fn a_non_streaming_request_to_a_chat_model_gets_its_tool_call_whole() {
        let got = unstreamed_through(
            "openai_chat_completions",
            "/v1/chat/completions",
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"Bash\",\"arguments\":\"{\\\"command\\\":\"}}]}}]}\n\n\
             data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"ls\\\"}\"}}]}}]}\n\n\
             data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{}}]}\n\n\
             data: {\"choices\":[],\"usage\":{\"prompt_tokens\":20,\"completion_tokens\":5}}\n\n\
             data: [DONE]\n\n",
        )
        .await;

        assert_eq!(got.status, StatusCode::OK, "{}", got.body);
        assert_eq!(
            got.body["content"],
            serde_json::json!([{"type": "tool_use", "id": "call_1", "name": "Bash",
                                "input": {"command": "ls"}}])
        );
        assert_eq!(got.body["stop_reason"], "tool_use");
        assert_eq!(got.body["usage"]["output_tokens"], 5);
        assert_eq!(got.sent["stream"], true);
        assert_eq!(got.sent["stream_options"]["include_usage"], true);
    }

    /// Nothing has reached the client when the stream fails, so the failure
    /// can be what a non-streaming client is owed: a real status and an
    /// Anthropic error body -- the status the encoder judged it by, which is
    /// what decides whether the client retries.
    #[tokio::test]
    async fn a_failed_upstream_stream_is_a_non_streaming_error_status() {
        let failed = "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\",\"status\":\"in_progress\"}}\n\n\
            data: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"type\":\"server_error\",\"code\":\"server_error\",\"message\":\"Connection reset by peer\"}}}\n\n\
            data: [DONE]\n\n";
        let cut_off =
            "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\",\"status\":\"in_progress\"}}\n\n";
        for (upstream, status, says, error_kind) in [
            (
                failed,
                500,
                "Connection reset by peer",
                "upstream_stream_error",
            ),
            (cut_off, 502, "connection lost", "upstream_stream_truncated"),
        ] {
            let got = unstreamed_through("openai_responses", "/v1/responses", upstream).await;
            assert_eq!(got.status.as_u16(), status, "{}", got.body);
            assert_eq!(
                got.headers.get(http::header::CONTENT_TYPE).unwrap(),
                "application/json"
            );
            assert_eq!(got.body["type"], "error");
            assert_eq!(got.body["error"]["type"], "overloaded_error");
            assert!(
                got.body["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains(says),
                "{}",
                got.body
            );
            assert_eq!(
                got.recorded.status, status,
                "the record keeps what the client got"
            );
            assert_eq!(got.recorded.error_kind.as_deref(), Some(error_kind));
            assert_eq!(got.recorded.stream_failure_status, Some(status));
        }
    }

    /// `count_tokens` reaches `relay` like any request, and translation builds
    /// its own upstream path -- so a count against a model served over another
    /// protocol would go out as a full, billed generation, and the client would
    /// get a message where it reads `{input_tokens}`. Refused instead, before
    /// anything is sent.
    #[tokio::test]
    async fn count_tokens_never_becomes_a_generation_on_a_translated_model() {
        use tower::ServiceExt;

        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = hits.clone();
        let stub = Router::new().fallback(move || async move {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            ([(http::header::CONTENT_TYPE, "text/event-stream")], "")
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        for wire in ["openai_responses", "openai_chat_completions"] {
            let config = tuneloop_core::config::Config::from_yaml(
                &format!(
                    "providers:\n  - id: up\n    wire: {wire}\n    base_url: http://127.0.0.1:{port}\n    models: [{{id: m, upstream_id: m}}]\naliases: []\n"
                ),
                "test",
            )
            .unwrap();
            let providers = config
                .clone()
                .resolve(&|_| Ok("test-credential".to_string()))
                .unwrap();
            let app = router(AppState {
                orgs: one_org(config.registry(providers).unwrap(), None),
                pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
                prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
                client: crate::client::build(),
                keys: KeySet::for_tests(TEST_KEY, TENANT),
                capture: None,
                health: Arc::new(LocalHealth::new()),
                validator_token: TEST_VALIDATOR_TOKEN.into(),
                blobs: None,
            });
            let request = http::Request::builder()
                .method("POST")
                .uri("/v1/messages/count_tokens")
                .header(GATEWAY_KEY_HEADER, TEST_KEY)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(
                    r#"{"model":"up/m","messages":[{"role":"user","content":"hi"}]}"#,
                ))
                .unwrap();
            let response = app.oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::NOT_IMPLEMENTED, "{wire}");
        }

        server.abort();
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "a count must never reach a translated upstream"
        );
    }

    // ---- Bare-alias fallback (docs/internal/provider-types-and-catalog.md §4) -------

    /// Two providers behind one stub: `a` answers every message with
    /// `a_status`, `b` with a 200. Returns the app, the paths asked in order,
    /// the health memo, and the server to abort.
    async fn alias_app(
        a_status: u16,
        aliases: &str,
    ) -> (
        Router,
        Arc<std::sync::Mutex<Vec<String>>>,
        Arc<LocalHealth>,
        tokio::task::JoinHandle<std::io::Result<()>>,
    ) {
        let asked: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let (seen_a, seen_b) = (asked.clone(), asked.clone());
        let stub = Router::new()
            .route(
                "/a/v1/messages",
                post(move || async move {
                    seen_a.lock().unwrap().push("a".into());
                    (
                        StatusCode::from_u16(a_status).unwrap(),
                        axum::Json(serde_json::json!({"type": "error"})),
                    )
                }),
            )
            .route(
                "/b/v1/messages",
                post(move || async move {
                    seen_b.lock().unwrap().push("b".into());
                    axum::Json(serde_json::json!({
                        "id": "msg_b", "type": "message", "role": "assistant",
                        "content": [], "stop_reason": "end_turn",
                        "usage": {"input_tokens": 1, "output_tokens": 1},
                    }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                r#"
providers:
  - id: a
    wire: anthropic_messages
    base_url: http://127.0.0.1:{port}/a
    models: [{{id: m, upstream_id: m}}]
  - id: b
    wire: anthropic_messages
    base_url: http://127.0.0.1:{port}/b
    models: [{{id: m, upstream_id: m}}]
{aliases}
"#
            ),
            "test",
        )
        .expect("parses");
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        let health = Arc::new(LocalHealth::new());
        let app = router(AppState {
            orgs: one_org(config.registry(providers).expect("builds"), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: health.clone(),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        (app, asked, health, server)
    }

    const FALLING_BACK: &str = "aliases:\n  - id: m\n    options: [{model: a/m}, {model: b/m}]";

    // --- routing drafts (docs/internal/draft-routing-configs.md) ---------------------

    /// The Mining key, which the draft below is bound to, and a developer's
    /// key in the same organization, which it is not.
    const MINING_KEY: &str = "tl_sk_mining_key";
    const DEVELOPER_KEY: &str = "tl_sk_developer";
    const DRAFT_ID: &str = "tuneloop-auto-x7k2m9qd";

    /// One organization routing `tuneloop-auto` to `a/m`, with a draft on the
    /// Mining key routing everything to `b/m`. Returns which provider each
    /// request reached.
    async fn draft_app() -> (
        Router,
        Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<std::io::Result<()>>,
    ) {
        let (app, asked, server, _) = draft_app_capturing().await;
        (app, asked, server)
    }

    /// The same, with what each request leaves the writer.
    async fn draft_app_capturing() -> (
        Router,
        Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<std::io::Result<()>>,
        tokio::sync::mpsc::Receiver<crate::capture::Captured>,
    ) {
        let draft = serde_json::json!({
            "model_id": DRAFT_ID,
            "default": ["b/m"],
            "rank_prices": {"b/m": 1.0},
        });
        let (app, asked, server, records, _) = draft_app_over(StatusCode::OK, draft).await;
        (app, asked, server, records)
    }

    /// The draft app, with `a` answering `a_status`, the draft's routing
    /// block given, and the health memo handed back.
    async fn draft_app_over(
        a_status: StatusCode,
        draft: serde_json::Value,
    ) -> (
        Router,
        Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<std::io::Result<()>>,
        tokio::sync::mpsc::Receiver<crate::capture::Captured>,
        Arc<LocalHealth>,
    ) {
        let asked: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let answer =
            |who: &'static str, status: StatusCode, asked: Arc<std::sync::Mutex<Vec<String>>>| {
                post(move || async move {
                    asked.lock().unwrap().push(who.into());
                    (
                        status,
                        axum::Json(serde_json::json!({
                            "id": "msg", "type": "message", "role": "assistant",
                            "content": [], "stop_reason": "end_turn",
                            "usage": {"input_tokens": 1, "output_tokens": 1},
                        })),
                    )
                })
            };
        let stub = Router::new()
            .route("/a/v1/messages", answer("a", a_status, asked.clone()))
            .route("/b/v1/messages", answer("b", StatusCode::OK, asked.clone()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: a\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}/a\n    models: [{{id: m, upstream_id: m}}]\n  - id: b\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}/b\n    models: [{{id: m, upstream_id: m}}]\naliases: []\nrouting:\n  model_id: tuneloop-auto\n  default: [a/m]\n  rank_prices: {{a/m: 1.0}}\n"
            ),
            "test",
        )
        .expect("parses");
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        let routing: Routing = serde_json::from_value(draft).expect("a routing block");
        let draft = crate::orgs::Draft {
            id: "x7k2m9qd".into(),
            key_id: "k_mining".into(),
            routing,
        };
        let org = OrgRuntime {
            version: Some(4),
            drafts: crate::orgs::Drafts::new(Vec::new(), vec![draft]),
            ..org_runtime(config.registry(providers).expect("builds"), config.routing)
        };

        let keys = KeySet::default();
        let identity = |raw: &str, key_id: &str| {
            (
                tuneloop_core::keys::hash_hex(raw),
                tuneloop_core::keys::KeyIdentity {
                    org_id: TENANT.to_string(),
                    key_id: key_id.to_string(),
                    prefix: tuneloop_core::keys::prefix_of(raw),
                    expires_at_ms: None,
                },
            )
        };
        keys.replace([
            identity(MINING_KEY, "k_mining"),
            identity(DEVELOPER_KEY, "k_developer"),
        ]);
        let (capture, records) = crate::capture::for_test();
        let health = Arc::new(LocalHealth::new());
        let app = router(AppState {
            orgs: Orgs::of_one(TENANT, org),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys,
            capture: Some(capture),
            health: health.clone(),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        (app, asked, server, records, health)
    }

    /// The health memo is the organization's, shared with every developer on
    /// it, so how long a refusal parks a model is the organization's number on
    /// every path. A draft's own `health_cooldown_ms` does not reach it: the
    /// failover would otherwise park a shared model for the draft's time,
    /// while the writer parks it for the organization's.
    #[tokio::test]
    async fn a_drafts_failover_parks_a_model_for_the_organizations_cooldown() {
        let draft = serde_json::json!({
            "model_id": DRAFT_ID,
            "default": ["a/m", "b/m"],
            "rank_prices": {"a/m": 1.0, "b/m": 1.0},
            "health_cooldown_ms": 1_234,
        });
        let (app, asked, server, _records, health) =
            draft_app_over(StatusCode::TOO_MANY_REQUESTS, draft).await;

        assert_eq!(ask_on(&app, MINING_KEY, DRAFT_ID).await, StatusCode::OK);
        assert_eq!(
            asked.lock().unwrap().as_slice(),
            ["a", "b"],
            "it failed over"
        );
        assert!(
            health.is_down(
                &health_key(CredentialScope::Shared, "a/m"),
                now_ms() + 30_000
            ),
            "parked for the organization's minute, not the draft's 1.2 seconds"
        );
        server.abort();
    }

    /// The record names the draft, which is what puts the shadow's observe in
    /// the partition the request path probed (`InFlight::partition`).
    #[tokio::test]
    async fn a_draft_request_carries_its_draft_to_the_writer() {
        let (app, _, server, mut records) = draft_app_capturing().await;

        assert_eq!(ask_on(&app, MINING_KEY, DRAFT_ID).await, StatusCode::OK);
        let drafted = records.recv().await.expect("a capture");
        assert_eq!(drafted.in_flight.routing_draft.as_deref(), Some("x7k2m9qd"));
        assert_eq!(drafted.in_flight.model_requested.as_deref(), Some(DRAFT_ID));
        assert_eq!(drafted.in_flight.route_model.as_deref(), Some("b/m"));

        assert_eq!(
            ask_on(&app, MINING_KEY, "tuneloop-auto").await,
            StatusCode::OK
        );
        let published = records.recv().await.expect("a capture");
        assert_eq!(published.in_flight.routing_draft, None);
        server.abort();
    }

    /// A draft runs on the published classifier and providers, so a publish
    /// mid-study changes them under its runs. Every request names the
    /// snapshot it was served under, named, routed and drafted alike, so a
    /// study can flag the runs that mixed versions.
    #[tokio::test]
    async fn every_request_names_the_snapshot_it_was_served_under() {
        let (app, _, server, mut records) = draft_app_capturing().await;
        for (key, model) in [
            (MINING_KEY, DRAFT_ID),
            (DEVELOPER_KEY, "tuneloop-auto"),
            (DEVELOPER_KEY, "a/m"),
        ] {
            assert_eq!(ask_on(&app, key, model).await, StatusCode::OK);
            let captured = records.recv().await.expect("a capture");
            assert_eq!(captured.in_flight.config_version, Some(4), "{model}");
        }
        server.abort();
    }

    async fn ask_on(app: &Router, key: &str, model: &str) -> StatusCode {
        ask_as(app, model, &[(GATEWAY_KEY_HEADER, key)]).await
    }

    #[tokio::test]
    async fn a_draft_routes_what_its_key_sends_under_its_id() {
        let (app, asked, server) = draft_app().await;

        assert_eq!(ask_on(&app, MINING_KEY, DRAFT_ID).await, StatusCode::OK);
        assert_eq!(
            ask_on(&app, MINING_KEY, &format!("{DRAFT_ID}[1m]")).await,
            StatusCode::OK
        );
        // The published routing is still the published routing, on this key
        // as on any other.
        assert_eq!(
            ask_on(&app, MINING_KEY, "tuneloop-auto").await,
            StatusCode::OK
        );
        assert_eq!(
            ask_on(&app, DEVELOPER_KEY, "tuneloop-auto").await,
            StatusCode::OK
        );
        assert_eq!(asked.lock().unwrap().as_slice(), ["b", "b", "a", "a"]);
        server.abort();
    }

    /// Another key takes the named-model path, so it cannot tell a draft from
    /// a model nobody configured.
    #[tokio::test]
    async fn a_draft_is_an_unknown_model_to_every_other_key() {
        let (app, asked, server) = draft_app().await;
        assert_eq!(
            ask_on(&app, DEVELOPER_KEY, DRAFT_ID).await,
            ask_on(&app, DEVELOPER_KEY, "tuneloop-auto-nosuchid").await,
        );
        assert_eq!(
            ask_on(&app, DEVELOPER_KEY, DRAFT_ID).await,
            StatusCode::NOT_FOUND
        );
        assert!(asked.lock().unwrap().is_empty(), "nothing went upstream");
        server.abort();
    }

    /// Claude Code's `/model` picker reads this list, so a draft listed to
    /// everyone would be offered to every developer.
    #[tokio::test]
    async fn a_draft_is_listed_to_its_key_alone_in_both_spellings() {
        let ids = |listing: &serde_json::Value| -> Vec<String> {
            listing["data"]
                .as_array()
                .expect("a list")
                .iter()
                .map(|entry| entry["id"].as_str().unwrap().to_string())
                .collect()
        };
        let (app, _, server) = draft_app().await;

        let mining = ids(&models_via(app.clone(), MINING_KEY).await);
        let developer = ids(&models_via(app, DEVELOPER_KEY).await);
        assert_eq!(
            mining[mining.len() - 4..],
            [
                "tuneloop-auto".to_string(),
                "tuneloop-auto[1m]".to_string(),
                DRAFT_ID.to_string(),
                format!("{DRAFT_ID}[1m]"),
            ],
            "after the routed id, as the routed id is after the models"
        );
        assert!(
            !developer.iter().any(|id| id.starts_with(DRAFT_ID)),
            "{developer:?}"
        );
        assert_eq!(developer.len() + 2, mining.len());
        server.abort();
    }

    async fn ask_for(app: &Router, model: &str) -> StatusCode {
        use tower::ServiceExt;
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(format!(
                r#"{{"model":"{model}","max_tokens":16,"messages":[{{"role":"user","content":"hi"}}]}}"#
            )))
            .unwrap();
        app.clone().oneshot(request).await.unwrap().status()
    }

    /// A 429 from the owner falls through to the next option, once; the next
    /// request skips the owner at decision time, because the memo already
    /// knows what the first one learned.
    #[tokio::test]
    async fn a_bare_alias_falls_over_on_a_rate_limit_and_then_routes_around_it() {
        let (app, asked, health, server) = alias_app(429, FALLING_BACK).await;

        assert_eq!(ask_for(&app, "m").await, StatusCode::OK);
        assert_eq!(asked.lock().unwrap().as_slice(), ["a", "b"]);
        assert!(
            health.is_down(&health_key(CredentialScope::Shared, "a/m"), now_ms()),
            "the refusal is marked against the namespaced option, which is what the \
             decision-time lookup asks about"
        );

        assert_eq!(ask_for(&app, "m").await, StatusCode::OK);
        assert_eq!(asked.lock().unwrap().as_slice(), ["a", "b", "b"]);
        server.abort();
    }

    /// Not 400, not 401: those fail the same way on the sibling, and falling
    /// over would hide a real misconfiguration.
    #[tokio::test]
    async fn a_bare_alias_does_not_fall_over_on_a_client_error() {
        let (app, asked, _, server) = alias_app(400, FALLING_BACK).await;
        assert_eq!(ask_for(&app, "m").await, StatusCode::BAD_REQUEST);
        assert_eq!(asked.lock().unwrap().as_slice(), ["a"]);
        server.abort();
    }

    /// A namespaced id is the verbatim guarantee: the client named a provider,
    /// so its refusal is the answer.
    #[tokio::test]
    async fn a_namespaced_id_never_falls_over() {
        let (app, asked, _, server) = alias_app(429, FALLING_BACK).await;
        assert_eq!(ask_for(&app, "a/m").await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(asked.lock().unwrap().as_slice(), ["a"]);
        server.abort();
    }

    /// A spent ChatGPT plan says when it serves again, in Codex's shape, and
    /// the memo avoids it until then instead of re-probing it every minute.
    #[tokio::test]
    async fn a_spent_chatgpt_plan_is_avoided_until_the_reset_it_states() {
        let resets_at = now_ms() / 1_000 + 3_600;
        let stub = Router::new()
            .route(
                "/a/v1/messages",
                post(move || async move {
                    (
                        StatusCode::TOO_MANY_REQUESTS,
                        [
                            ("x-codex-primary-used-percent", "100.0"),
                            ("x-codex-rate-limit-reached-type", "rate_limit_reached"),
                        ],
                        axum::Json(serde_json::json!({"error": {
                            "type": "usage_limit_reached",
                            "resets_at": resets_at,
                            "plan_type": "plus",
                        }})),
                    )
                }),
            )
            .route(
                "/b/v1/messages",
                post(|| async {
                    axum::Json(serde_json::json!({
                        "id": "msg_b", "type": "message", "role": "assistant",
                        "content": [], "stop_reason": "end_turn",
                        "usage": {"input_tokens": 1, "output_tokens": 1},
                    }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });
        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: a\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}/a\n    models: [{{id: m, upstream_id: m}}]\n  - id: b\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}/b\n    models: [{{id: m, upstream_id: m}}]\n{FALLING_BACK}\n"
            ),
            "test",
        )
        .unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let health = Arc::new(LocalHealth::new());
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: health.clone(),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        assert_eq!(ask_for(&app, "m").await, StatusCode::OK);
        let key = health_key(CredentialScope::Shared, "a/m");
        assert!(
            health.is_down(&key, now_ms() + 30 * 60 * 1_000),
            "parked for the hour it stated, not the minute configured"
        );
        assert!(
            !health.is_down(&key, (resets_at + 60) * 1_000),
            "and no longer"
        );
        server.abort();
    }

    /// Two spent ChatGPT plans in one tier. The first refusal is marked by the
    /// failover; the retry's is recorded by the capture writer, and it states
    /// its reset the same way -- so the second is avoided for its hour too,
    /// rather than re-probed every minute.
    #[tokio::test]
    async fn a_retry_onto_another_spent_chatgpt_plan_is_avoided_until_its_reset() {
        let resets_at = now_ms() / 1_000 + 3_600;
        let spent = move || async move {
            (
                StatusCode::TOO_MANY_REQUESTS,
                [("x-codex-primary-used-percent", "100.0")],
                axum::Json(serde_json::json!({"error": {
                    "type": "usage_limit_reached",
                    "resets_at": resets_at,
                }})),
            )
        };
        let stub = Router::new()
            .route("/a/v1/messages", post(spent))
            .route("/b/v1/messages", post(spent));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });
        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: a\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}/a\n    models: [{{id: m, upstream_id: m}}]\n  - id: b\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}/b\n    models: [{{id: m, upstream_id: m}}]\naliases: []\nrouting:\n  model_id: tuneloop-auto\n  default: [a/m, b/m]\n  rank_prices: {{a/m: 1.0, b/m: 1.0}}\n"
            ),
            "test",
        )
        .unwrap();
        let routing = config.routing.clone();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .unwrap();
        let health = Arc::new(LocalHealth::new());
        let spool = std::env::temp_dir().join(format!(
            "tuneloop-retry-reset-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let (capture, _writer) = crate::capture::start(
            &spool,
            Arc::new(tuneloop_core::cache::LocalTable::default()),
            Arc::new(tuneloop_core::pin::LocalPins::default()),
            health.clone(),
        )
        .unwrap();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), routing),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: health.clone(),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        assert_eq!(
            ask_for(&app, "tuneloop-auto").await,
            StatusCode::TOO_MANY_REQUESTS
        );
        // The writer runs detached, after the response.
        let second = health_key(CredentialScope::Shared, "b/m");
        for _ in 0..200 {
            if health.is_down(&second, now_ms()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            health.is_down(&second, now_ms() + 30 * 60 * 1_000),
            "the retry's own stated hour, not the configured minute"
        );
        server.abort();
        let _ = std::fs::remove_dir_all(&spool);
    }

    /// `bare_alias_fallback: none` compiles to a one-option alias, and a
    /// one-option alias has nowhere to go.
    #[tokio::test]
    async fn a_one_option_alias_returns_the_refusal() {
        let (app, asked, _, server) =
            alias_app(429, "aliases:\n  - id: m\n    options: [{model: a/m}]").await;
        assert_eq!(ask_for(&app, "m").await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(asked.lock().unwrap().as_slice(), ["a"]);
        server.abort();
    }

    // ---- Whose credential each subscription is sent ------------------------

    /// What each upstream was sent: its name, and the credential headers.
    type Sent = Arc<std::sync::Mutex<Vec<(&'static str, Option<String>, Option<String>)>>>;

    /// One model three ways behind the bare alias `m`: an OpenAI subscription,
    /// an Anthropic subscription, then the organization's own account. All
    /// three speak Messages, so nothing here but the type can tell the two
    /// subscriptions apart.
    async fn subscription_app() -> (Router, Sent, tokio::task::JoinHandle<std::io::Result<()>>) {
        let sent: Sent = Arc::default();
        let message = |provider: &'static str| {
            let sent = sent.clone();
            post(move |headers: HeaderMap| async move {
                let header =
                    |name: &str| headers.get(name).map(|v| v.to_str().unwrap().to_string());
                sent.lock().unwrap().push((
                    provider,
                    header("authorization"),
                    header("chatgpt-account-id"),
                ));
                axum::Json(serde_json::json!({
                    "id": "msg", "type": "message", "role": "assistant",
                    "content": [], "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                }))
            })
        };
        let stub = Router::new()
            .route("/osub/v1/messages", message("osub"))
            .route("/asub/v1/messages", message("asub"))
            .route("/org/v1/messages", message("org"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                r#"
providers:
  - id: osub
    wire: anthropic_messages
    allow_client_credential: true
    provider_type: openai-subscription
    base_url: http://127.0.0.1:{port}/osub
    models: [{{id: m, upstream_id: m}}]
  - id: asub
    wire: anthropic_messages
    allow_client_credential: true
    provider_type: anthropic-subscription
    base_url: http://127.0.0.1:{port}/asub
    models: [{{id: m, upstream_id: m}}]
  - id: org
    wire: anthropic_messages
    base_url: http://127.0.0.1:{port}/org
    models: [{{id: m, upstream_id: m}}]
aliases:
  - id: m
    options: [{{model: osub/m}}, {{model: asub/m}}, {{model: org/m}}]
"#
            ),
            "test",
        )
        .expect("parses");
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        let app = router(AppState {
            orgs: one_org(config.registry(providers).expect("builds"), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        (app, sent, server)
    }

    async fn ask_as(app: &Router, model: &str, headers: &[(&str, &str)]) -> StatusCode {
        use tower::ServiceExt;
        let mut request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header("content-type", "application/json");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let request = request
            .body(axum::body::Body::from(format!(
                r#"{{"model":"{model}","max_tokens":16,"messages":[{{"role":"user","content":"hi"}}]}}"#
            )))
            .unwrap();
        app.clone().oneshot(request).await.unwrap().status()
    }

    const CLAUDE_CODE: &str = "claude-cli/2.1.303 (external, cli)";

    /// The incident this exists for: a Claude Code subscription token routed to
    /// an OpenAI subscription went to chatgpt.com. Routed, the option is
    /// skipped; named, it is refused before anything is sent.
    #[tokio::test]
    async fn claude_codes_token_never_reaches_an_openai_subscription() {
        let (app, sent, server) = subscription_app().await;
        let claude_code = [
            (GATEWAY_KEY_HEADER, TEST_KEY),
            ("authorization", "Bearer sk-ant-oat01-users-own"),
            ("user-agent", CLAUDE_CODE),
        ];

        assert_eq!(ask_as(&app, "m", &claude_code).await, StatusCode::OK);
        assert_eq!(
            ask_as(&app, "osub/m", &claude_code).await,
            StatusCode::FORBIDDEN
        );

        assert_eq!(
            sent.lock().unwrap().as_slice(),
            [(
                "asub",
                Some("Bearer sk-ant-oat01-users-own".to_string()),
                None
            )],
            "served by the Anthropic subscription, on the caller's own token"
        );
        server.abort();
    }

    /// Codex signed in with ChatGPT: its token, and the account it names, go
    /// to the OpenAI subscription.
    #[tokio::test]
    async fn another_clients_token_reaches_the_openai_subscription_only() {
        let (app, sent, server) = subscription_app().await;
        let codex = [
            (GATEWAY_KEY_HEADER, TEST_KEY),
            ("authorization", "Bearer chatgpt-token"),
            ("chatgpt-account-id", "acct_1"),
            ("user-agent", "codex_cli_rs/0.162.0 (Mac OS 15.0.0)"),
        ];

        assert_eq!(ask_as(&app, "m", &codex).await, StatusCode::OK);
        assert_eq!(ask_as(&app, "asub/m", &codex).await, StatusCode::FORBIDDEN);

        assert_eq!(
            sent.lock().unwrap().as_slice(),
            [(
                "osub",
                Some("Bearer chatgpt-token".to_string()),
                Some("acct_1".to_string())
            )]
        );
        server.abort();
    }

    /// The gateway key in `Authorization` leaves the caller nothing to
    /// forward, so neither subscription can serve them and the organization's
    /// account does -- with no `Authorization` of the caller's, and no account
    /// id that belongs to a credential nobody sent.
    #[tokio::test]
    async fn a_caller_who_brought_no_credential_is_served_on_the_organizations_account() {
        let (app, sent, server) = subscription_app().await;
        let bearer = format!("Bearer {TEST_KEY}");
        let keyed = [
            ("authorization", bearer.as_str()),
            ("chatgpt-account-id", "acct_1"),
            ("user-agent", CLAUDE_CODE),
        ];

        assert_eq!(ask_as(&app, "m", &keyed).await, StatusCode::OK);

        assert_eq!(sent.lock().unwrap().as_slice(), [("org", None, None)]);
        server.abort();
    }

    // ---- use_subscription_models_first, through the request path -----------

    /// Each upstream call: the model it named, and its `Authorization`.
    type Called = Arc<std::sync::Mutex<Vec<(String, Option<String>)>>>;

    /// `t1` on the organization's account only, `t2` with a metered head and
    /// an Anthropic subscription beside it. No classifier and no rules, so a
    /// session's turn lands on the default, `org/cheap`, and the flag climbs it.
    /// The subscription answers `asub_status`; everything else a 200. Records
    /// the upstream model each call named, since `org` serves both lists.
    async fn climbing_app(
        asub_status: u16,
    ) -> (Router, Called, tokio::task::JoinHandle<std::io::Result<()>>) {
        let (app, sent, server, _) = climbing_app_answering(asub_status, &[]).await;
        (app, sent, server)
    }

    /// The same, with the headers the subscription answers with, and the
    /// memo handed back.
    async fn climbing_app_answering(
        asub_status: u16,
        asub_headers: &'static [(&'static str, &'static str)],
    ) -> (
        Router,
        Called,
        tokio::task::JoinHandle<std::io::Result<()>>,
        Arc<LocalHealth>,
    ) {
        let sent: Called = Arc::default();
        let message = |status: u16, answering: &'static [(&'static str, &'static str)]| {
            let sent = sent.clone();
            post(move |headers: HeaderMap, body: Bytes| async move {
                let model = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["model"]
                    .as_str()
                    .unwrap()
                    .to_string();
                let authorization = headers
                    .get("authorization")
                    .map(|v| v.to_str().unwrap().to_string());
                sent.lock().unwrap().push((model, authorization));
                let mut response = axum::Json(serde_json::json!({
                    "id": "msg", "type": "message", "role": "assistant",
                    "content": [], "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                }))
                .into_response();
                *response.status_mut() = StatusCode::from_u16(status).unwrap();
                for (name, value) in answering {
                    response.headers_mut().insert(*name, value.parse().unwrap());
                }
                response
            })
        };
        let stub = Router::new()
            .route("/org/v1/messages", message(200, &[]))
            .route("/asub/v1/messages", message(asub_status, asub_headers));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                r#"
providers:
  - id: org
    wire: anthropic_messages
    base_url: http://127.0.0.1:{port}/org
    models: [{{id: cheap, upstream_id: cheap}}, {{id: mid, upstream_id: mid}}]
  - id: asub
    wire: anthropic_messages
    allow_client_credential: true
    provider_type: anthropic-subscription
    base_url: http://127.0.0.1:{port}/asub
    models: [{{id: m, upstream_id: m}}]
aliases: []
routing:
  model_id: tuneloop-auto
  default: [org/cheap]
  use_subscription_models_first: true
  rank_prices: {{org/cheap: 1.0, org/mid: 10.0, asub/m: 10.0}}
  # Names the dearer pair so the subscription has somewhere to climb to; no
  # turn here is a title.
  rules:
    - match: {{harness_prompt: [conversation_title]}}
      models: [org/mid, asub/m]
"#
            ),
            "test",
        )
        .expect("parses");
        let routing = config.routing.clone();
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        let health = Arc::new(LocalHealth::new());
        let app = router(AppState {
            orgs: one_org(config.registry(providers).expect("builds"), routing),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: health.clone(),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        (app, sent, server, health)
    }

    const CLAUDE_CODE_SESSION: [(&str, &str); 4] = [
        (GATEWAY_KEY_HEADER, TEST_KEY),
        ("authorization", "Bearer sk-ant-oat01-users-own"),
        ("user-agent", CLAUDE_CODE),
        ("x-claude-code-session-id", "sess-climb"),
    ];

    #[tokio::test]
    async fn a_subscription_caller_climbs_to_their_subscription() {
        let (app, sent, server) = climbing_app(200).await;
        assert_eq!(
            ask_as(&app, "tuneloop-auto", &CLAUDE_CODE_SESSION).await,
            StatusCode::OK
        );
        assert_eq!(
            sent.lock().unwrap().as_slice(),
            [(
                "m".to_string(),
                Some("Bearer sk-ant-oat01-users-own".to_string())
            )]
        );
        server.abort();
    }

    /// The window is out. The climb was for the subscription alone, so the
    /// retry serves the rules' list, not the metered model priced beside the
    /// subscription.
    #[tokio::test]
    async fn a_refused_climb_is_served_from_the_rules_list() {
        let (app, sent, server) = climbing_app(429).await;
        assert_eq!(
            ask_as(&app, "tuneloop-auto", &CLAUDE_CODE_SESSION).await,
            StatusCode::OK
        );
        let sent = sent.lock().unwrap();
        let asked: Vec<_> = sent.iter().map(|(model, _)| model.as_str()).collect();
        assert_eq!(
            asked,
            ["m", "cheap"],
            "not `mid`, the metered model at the climb's price"
        );
        server.abort();
    }

    /// Anthropic's extra usage, in Claude Code's own terms: the plan's windows
    /// spent, overage serving.
    const ON_EXTRA_USAGE: &[(&str, &str)] = &[
        ("anthropic-ratelimit-unified-status", "rejected"),
        ("anthropic-ratelimit-unified-overage-status", "allowed"),
        ("anthropic-ratelimit-unified-reset", "4102444800"),
    ];

    /// A climb answered on extra usage costs money like any metered option, so
    /// the next turn is not climbed to it. It is still served -- this turn was.
    #[tokio::test]
    async fn a_subscription_past_its_plan_is_no_longer_climbed_to() {
        let (app, sent, server, _) = climbing_app_answering(200, ON_EXTRA_USAGE).await;
        for _ in 0..2 {
            assert_eq!(
                ask_as(&app, "tuneloop-auto", &CLAUDE_CODE_SESSION).await,
                StatusCode::OK
            );
        }
        let asked: Vec<_> = sent
            .lock()
            .unwrap()
            .iter()
            .map(|(m, _)| m.clone())
            .collect();
        assert_eq!(asked, ["m", "cheap"]);
        server.abort();
    }

    /// A response within the plan clears the mark, so the climb resumes. Here
    /// the subscription is reached by name while it is marked.
    #[tokio::test]
    async fn a_response_within_the_plan_clears_the_mark() {
        const WITHIN: &[(&str, &str)] = &[
            ("anthropic-ratelimit-unified-status", "allowed"),
            ("anthropic-ratelimit-unified-overage-status", "rejected"),
        ];
        let (app, sent, server, health) = climbing_app_answering(200, WITHIN).await;
        let key = HealthKey::new(
            TENANT,
            CredentialScope::Caller(&crate::auth::key_prefix(TEST_KEY)),
            "asub/m",
        );
        health.mark_past_plan(&key, now_ms() + 60 * 60 * 1_000);

        assert_eq!(
            ask_as(&app, "asub/m", &CLAUDE_CODE_SESSION).await,
            StatusCode::OK
        );
        assert_eq!(
            ask_as(&app, "tuneloop-auto", &CLAUDE_CODE_SESSION).await,
            StatusCode::OK
        );
        let asked: Vec<_> = sent
            .lock()
            .unwrap()
            .iter()
            .map(|(m, _)| m.clone())
            .collect();
        assert_eq!(asked, ["m", "m"], "climbed again");
        server.abort();
    }

    #[tokio::test]
    async fn a_caller_without_a_subscription_does_not_climb() {
        let (app, sent, server) = climbing_app(200).await;
        let bearer = format!("Bearer {TEST_KEY}");
        let keyed = [
            ("authorization", bearer.as_str()),
            ("user-agent", CLAUDE_CODE),
            ("x-claude-code-session-id", "sess-keyed"),
        ];
        assert_eq!(ask_as(&app, "tuneloop-auto", &keyed).await, StatusCode::OK);
        assert_eq!(
            sent.lock().unwrap().as_slice(),
            [("cheap".to_string(), None)]
        );
        server.abort();
    }

    // ---- Remedies reach every request, named ones included -----------------

    /// Three providers behind one stub that keeps every body it is sent, all
    /// three declining a mid-conversation `system`. `a/m` and `b/m` are one
    /// model on two hosts behind the bare alias `m` -- prod's `qwen3.8-max`,
    /// opencode-go then fireworks -- and `r/q` speaks Responses, which is
    /// fireworks' own wire and the 2026-10-09 incident.
    async fn remedy_app() -> (
        Router,
        Arc<std::sync::Mutex<Vec<(&'static str, Bytes)>>>,
        tokio::sync::mpsc::Receiver<crate::capture::Captured>,
        tokio::task::JoinHandle<std::io::Result<()>>,
    ) {
        let seen: Arc<std::sync::Mutex<Vec<(&'static str, Bytes)>>> = Arc::default();
        let message = |provider: &'static str| {
            let seen = seen.clone();
            post(move |body: Bytes| async move {
                seen.lock().unwrap().push((provider, body));
                axum::Json(serde_json::json!({
                    "id": "msg", "type": "message", "role": "assistant",
                    "content": [], "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                }))
            })
        };
        let on_responses = seen.clone();
        let stub = Router::new()
            .route("/a/v1/messages", message("a"))
            .route("/b/v1/messages", message("b"))
            .route(
                "/r/v1/responses",
                post(move |body: Bytes| async move {
                    on_responses.lock().unwrap().push(("r", body));
                    (
                        [(http::header::CONTENT_TYPE, "text/event-stream")],
                        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\",\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n",
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let config = tuneloop_core::config::Config::from_yaml(
            &format!(
                r#"
providers:
  - id: a
    wire: anthropic_messages
    base_url: http://127.0.0.1:{port}/a
    models: [{{id: m, upstream_id: m, supports_mid_conversation_system: false}}]
  - id: b
    wire: anthropic_messages
    base_url: http://127.0.0.1:{port}/b
    models: [{{id: m, upstream_id: m, supports_mid_conversation_system: false}}]
  - id: r
    wire: openai_responses
    base_url: http://127.0.0.1:{port}/r
    models: [{{id: q, upstream_id: q, supports_mid_conversation_system: false}}]
{FALLING_BACK}
"#
            ),
            "test",
        )
        .expect("parses");
        let providers = config
            .clone()
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        let (capture, records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).expect("builds"), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        (app, seen, records, server)
    }

    /// Claude Code's shape: a top-level `system`, and a reminder in the
    /// middle of the conversation.
    fn with_a_mid_conversation_system(model: &str, stream: bool) -> String {
        format!(
            r#"{{"model":"{model}","max_tokens":16,"stream":{stream},"system":"be terse",
            "messages":[{{"role":"user","content":"hi"}},
                        {{"role":"system","content":"The user opened PLAN.md."}},
                        {{"role":"assistant","content":"ok"}},
                        {{"role":"user","content":"go on"}}]}}"#
        )
    }

    /// Send `body`, and return what the upstream was handed and what the
    /// capture recorded.
    async fn sent(
        app: &Router,
        body: String,
        seen: &std::sync::Mutex<Vec<(&'static str, Bytes)>>,
        records: &mut tokio::sync::mpsc::Receiver<crate::capture::Captured>,
    ) -> (
        (&'static str, serde_json::Value, Bytes),
        crate::capture::Captured,
    ) {
        use tower::ServiceExt;
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let recorded = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .unwrap()
            .unwrap();
        let (provider, raw) = seen.lock().unwrap().pop().expect("the upstream was asked");
        let parsed = serde_json::from_slice(&raw).expect("JSON upstream");
        ((provider, parsed, raw), recorded)
    }

    /// The named path, same wire: opencode-go's qwen3.8-max from Claude Code.
    /// It used to forward the client's bytes to a model the configuration
    /// says will refuse them, because only routed traffic was reshaped.
    #[tokio::test]
    async fn a_named_request_is_remedied_for_the_model_it_names() {
        let (app, seen, mut records, server) = remedy_app().await;
        let ((provider, upstream, _), recorded) = sent(
            &app,
            with_a_mid_conversation_system("a/m", false),
            &seen,
            &mut records,
        )
        .await;
        assert_eq!(provider, "a");
        assert_eq!(
            upstream["messages"][1],
            serde_json::json!({"role": "user",
                "content": "<system-reminder>\nThe user opened PLAN.md.\n</system-reminder>"})
        );
        assert_eq!(upstream["system"], "be terse", "the top-level block stays");
        assert_eq!(
            upstream["model"], "m",
            "and the upstream id is still spliced in"
        );
        assert_eq!(recorded.in_flight.remedies_applied, ["system_as_user_turn"]);
        server.abort();
    }

    /// The incident itself. Fireworks speaks Responses, so the translator
    /// carried each mid-conversation `system` across as an `input` item with
    /// that role, and Qwen's template refused it in a `response.failed`. The
    /// remedy runs on the client's body before translation, so nothing with
    /// role `system` reaches `input`.
    #[tokio::test]
    async fn a_named_request_on_another_wire_is_remedied_before_translation() {
        let (app, seen, mut records, server) = remedy_app().await;
        let ((provider, upstream, _), recorded) = sent(
            &app,
            with_a_mid_conversation_system("r/q", true),
            &seen,
            &mut records,
        )
        .await;
        assert_eq!(provider, "r");
        let roles: Vec<&str> = upstream["input"]
            .as_array()
            .expect("input")
            .iter()
            .filter_map(|item| item["role"].as_str())
            .collect();
        assert!(!roles.contains(&"system"), "{upstream}");
        // The client's own system prompt leads; the mid-conversation one is a user turn.
        assert_eq!(
            roles.iter().filter(|r| **r == "developer").count(),
            1,
            "{upstream}"
        );
        assert_eq!(upstream["input"][0]["role"], "developer");
        assert_eq!(upstream["input"][0]["content"][0]["text"], "be terse");
        assert_eq!(recorded.in_flight.remedies_applied, ["system_as_user_turn"]);
        server.abort();
    }

    /// A bare alias's owner is the model the client asked for, and gets a body
    /// it will accept like any other. It used to keep its bytes on the theory
    /// that only a sibling had been consented to -- which is a rule about
    /// *failover*, applied to a remedy that changes no model at all.
    ///
    /// Only reachable when every option needs the remedy: the walk prefers an
    /// option that serves as sent, so an owner needing a reshape beside a
    /// sibling that does not is passed over before this question arises. Every
    /// option needing it is exactly prod's `qwen3.8-max`, both hosts declining.
    #[tokio::test]
    async fn a_bare_alias_remedies_its_owner_too() {
        let (app, seen, mut records, server) = remedy_app().await;
        let ((provider, upstream, _), recorded) = sent(
            &app,
            with_a_mid_conversation_system("m", false),
            &seen,
            &mut records,
        )
        .await;
        assert_eq!(provider, "a", "the owner served");
        assert_eq!(upstream["messages"][1]["role"], "user");
        assert_eq!(recorded.in_flight.remedies_applied, ["system_as_user_turn"]);
        server.abort();
    }

    /// The other half, and the verbatim relay's guarantee: a model that
    /// declares a restriction, asked for nothing it declines, gets the client's
    /// own bytes -- every one of them but the model id `upstream_id` renames.
    #[tokio::test]
    async fn a_named_request_needing_nothing_keeps_its_bytes() {
        let (app, seen, mut records, server) = remedy_app().await;
        let body = r#"{"model":"a/m","max_tokens":16,"system":"be terse","messages":[{"role":"user","content":"hi"}]}"#;
        let ((_, _, raw), recorded) = sent(&app, body.to_string(), &seen, &mut records).await;
        assert_eq!(
            raw,
            body.replace(r#""model":"a/m""#, r#""model":"m""#)
                .as_bytes()
        );
        assert!(recorded.in_flight.remedies_applied.is_empty());
        server.abort();
    }

    /// A tool result coming back, which is what makes this a continuation
    /// rather than a developer ask -- so it inherits the pin instead of
    /// deciding, and takes the branch these tests are about.
    fn continuation(result: &str) -> String {
        format!(
            r#"{{"model":"tuneloop-auto","max_tokens":1024,
            "messages":[{{"role":"user","content":[{{"type":"text","text":"go"}}]}},
                        {{"role":"assistant","content":[{{"type":"tool_use","id":"t1","name":"bash","input":{{}}}}]}},
                        {{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t1","content":"{result}"}}]}}]}}"#
        )
    }

    /// A classifier pointed at an upstream that accepts the connection and then
    /// says nothing, so the deadline is the only thing that can end the call.
    ///
    /// A refused connection would fail fast and exercise the `upstream` arm
    /// instead — which takes the same routing branch and is a different fact,
    /// so getting the double wrong would test the wrong row of §8.
    async fn silent_classifier(deadline: Duration) -> crate::classifier::Classifier {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        classifier_at(port, deadline)
    }

    /// A classifier whose upstream answers every call with `labels`, as the
    /// forced tool call Bedrock would return, and counts the calls.
    async fn answering_classifier(
        labels: serde_json::Value,
    ) -> (
        crate::classifier::Classifier,
        Arc<std::sync::atomic::AtomicUsize>,
    ) {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = calls.clone();
        let stub = Router::new().fallback(move || {
            let labels = labels.clone();
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move {
                axum::Json(serde_json::json!({
                    "content": [{"type": "tool_use", "id": "tu_1", "name": "classify_turn",
                                 "input": labels}],
                    "usage": {"input_tokens": 900, "output_tokens": 20},
                }))
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, stub).await });
        (classifier_at(port, Duration::from_secs(5)), calls)
    }

    fn classifier_at(port: u16, deadline: Duration) -> crate::classifier::Classifier {
        let resolved = Resolved {
            gateway_model: "test-model".to_string(),
            price: None,
            capabilities: Capabilities::default(),
            provider_id: "bedrock".to_string(),
            wire: Wire::AnthropicMessages,
            transport: Transport::Bedrock,
            base_url: format!("http://127.0.0.1:{port}"),
            credential: Credential::BedrockBearer("bedrock-key".to_string()),
            price_list: "anthropic".to_string(),
            billing: Billing::Metered,
            credential_absent: false,
            allow_client_credential: false,
            provider_type: None,
            strip_path_prefix: None,
            refused_betas: Vec::new(),
            bearer_auth: false,
            upstream_model: "us.anthropic.claude-haiku-4-5-20251001-v1:0".to_string(),
            translate: None,
            custom: Default::default(),
        };
        crate::classifier::Classifier::new(
            crate::client::build(),
            tuneloop_core::classify::ClassifierKind::Llm,
            "bedrock-claude-haiku-4-5",
            &resolved,
            deadline,
            tuneloop_core::classify::Question::seed(),
        )
        .expect("a bedrock provider with a bearer token")
    }

    fn ask(text: &str) -> String {
        format!(
            r#"{{"model":"tuneloop-auto",
                "messages":[{{"role":"user","content":[{{"type":"text","text":"{text}"}}]}}]}}"#
        )
    }

    /// A developer's ask is a decision point — and with nothing to decide
    /// *with*, deciding means holding.
    ///
    /// `branch_lists` configures no rule a developer's ask can match and these
    /// tests wire no classifier, so this turn reaches the rules with no label
    /// and matches none. It used to take the default here, which was wrong in a
    /// way that only showed up once the rules were live: the default is the
    /// dearest model, so an unplaceable turn read as an escalation and pulled the lineage up
    /// to Opus. Now the model matches what a continuation would serve and only
    /// `route_reason` separates the two — which is the honest answer, because
    /// with no rules there is no other difference to have.
    #[tokio::test]
    async fn a_developers_ask_decides_rather_than_inheriting() {
        let (_, session) = held_on_haiku().await;
        let (route, pin) = routed(&ask("add a retry"), &session).await;
        assert_eq!(
            route.model, "claude-haiku-4-5",
            "an unplaceable turn must not drag the lineage to the default"
        );
        assert_eq!(
            route.reason,
            RouteReason::DefaultList,
            "it decided -- a continuation on the same model records `inherited`, \
             and that difference is all there is to see without rules"
        );
        assert_eq!(
            pin,
            Some(haiku_pin()),
            "R5 reads the incumbent on every deciding turn -- §2 prices staying \
             against switching, and staying is the pin. R3 and R4 kept the read \
             off this path; it is back, and joined onto the classifier call so \
             it costs no wall clock"
        );
    }

    /// Mid-turn. Switching here breaks the turn and throws away its cache, so
    /// the pin wins over the default.
    #[tokio::test]
    async fn a_continuation_serves_on_the_decision_the_turn_was_given() {
        let (_, session) = held_on_haiku().await;
        let tool_result = r#"{"model":"tuneloop-auto","messages":[
             {"role":"user","content":[{"type":"text","text":"go"}]},
             {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"bash","input":{}}]},
             {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}"#;
        let (route, pin) = routed(tool_result, &session).await;
        assert_eq!(route.model, "claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::Inherited);
        assert_eq!(pin, Some(haiku_pin()));
    }

    // --- re-runs (docs/internal/classifier-not-enough-data.md §3) --------------------

    /// A pointer ask labelled short of data on a signal a rule reads asks the
    /// writer to open a recheck. Nothing has to be turned on for it.
    #[tokio::test]
    async fn a_turn_short_of_data_opens_a_recheck() {
        let (_, session) = held_on_haiku().await;
        let short = serde_json::json!({"task_type": "not-enough-data", "complexity": "routine"});

        let (classifier, _) = answering_classifier(short).await;
        let (route, _, flight) =
            routed_with(Some(classifier), &ask("review PR 85"), &session).await;
        assert_eq!(route.reason, RouteReason::NotEnoughData);
        assert_eq!(
            route.model, "claude-opus-5",
            "the default, as for any unmatched label"
        );
        assert_eq!(flight.recheck, Some(crate::capture::PinRecheck::Open));

        let (classifier, _) = answering_classifier(
            serde_json::json!({"task_type": "coding:review", "complexity": "not-enough-data"}),
        )
        .await;
        let (_, _, flight) = routed_with(Some(classifier), &ask("review PR 85"), &session).await;
        assert_eq!(flight.recheck, None, "no rule reads complexity here");
    }

    /// The conversation so far, `rounds` tool results into the turn.
    fn rounds_into(ask: &str, rounds: usize) -> String {
        let mut messages = vec![format!(
            r#"{{"role":"user","content":[{{"type":"text","text":"{ask}"}}]}}"#
        )];
        for round in 0..rounds {
            messages.push(format!(
                r#"{{"role":"assistant","content":[{{"type":"tool_use","id":"t{round}","name":"Bash","input":{{"command":"gh pr diff 85"}}}}]}}"#
            ));
            messages.push(format!(
                r#"{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t{round}","content":"diff --git a/pin.rs"}}]}}"#
            ));
        }
        format!(
            r#"{{"model":"tuneloop-auto","messages":[{}]}}"#,
            messages.join(",")
        )
    }

    /// A lineage decided short of data, with `attempts` re-runs reported.
    async fn rechecking(attempts: u32) -> (tuneloop_core::pin::LocalPins, HeaderMap) {
        let mut session = HeaderMap::new();
        session.insert("x-claude-code-session-id", "sess-a".parse().unwrap());
        let pins = tuneloop_core::pin::LocalPins::new();
        let flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", &session);
        pins.write(
            &PinKey::new(TENANT, &flight.lineage),
            &tuneloop_core::pin::Pin {
                model: "claude-haiku-4-5".to_string(),
                signals: [
                    ("task_type".to_string(), "not-enough-data".to_string()),
                    ("complexity".to_string(), "routine".to_string()),
                ]
                .into(),
                context_tokens: None,
                recheck: Some(tuneloop_core::pin::RecheckState {
                    turn: "req_decided".to_string(),
                    attempts,
                    resolved: false,
                }),
            },
            5 * 60 * 1000,
            flight.received_at_ms,
        )
        .await
        .unwrap();
        (pins, session)
    }

    /// Every second continuation is due a re-run, on the pin as it stands: the
    /// request is served on its inherited model, and carries the turn -- tool
    /// results and all -- for the classifier to read once it is forwarded.
    #[tokio::test]
    async fn a_continuation_due_a_rerun_is_handed_its_turn_to_classify() {
        let mut tiers = branch_lists();
        tiers.rules.push(tuneloop_core::routing::Rule {
            matches: tuneloop_core::routing::Match {
                signals: [("task_type".to_string(), vec!["writing:email".to_string()])].into(),
                ..Default::default()
            },
            models: vec!["claude-opus-5".to_string()],
        });
        let rerunning = || silent_classifier(Duration::from_millis(50));

        let (pins, session) = rechecking(0).await;
        let (route, _, flight) = routed_over(
            &pins,
            Some(rerunning().await),
            tiers.clone(),
            &rounds_into("review PR 85", 2),
            &session,
        )
        .await;
        assert_eq!(route.reason, RouteReason::Inherited);
        assert_eq!(route.model, "claude-haiku-4-5");
        let due = flight.recheck_due.expect("the second continuation is due");
        assert_eq!(
            (due.turn.as_str(), due.attempt, due.last),
            ("req_decided", 1, false)
        );
        let open = due.context.turns.last().expect("the open turn");
        assert_eq!(open.rounds(), 2);
        assert!(tuneloop_core::classify::Question::seed()
            .user_prompt(&due.context)
            .contains("[Result]: diff --git a/pin.rs"));

        for (attempts, rounds, why) in [
            (0, 1, "the first continuation is not due"),
            (1, 2, "attempt 1 already reported"),
        ] {
            let (pins, session) = rechecking(attempts).await;
            let (_, _, flight) = routed_over(
                &pins,
                Some(rerunning().await),
                tiers.clone(),
                &rounds_into("review PR 85", rounds),
                &session,
            )
            .await;
            assert!(flight.recheck_due.is_none(), "{why}");
        }
    }

    /// A lineage whose re-run resolved its labels, as the writer leaves it.
    async fn resolved_on(
        model: &str,
        resolved: &[(&str, &str)],
    ) -> (tuneloop_core::pin::LocalPins, HeaderMap) {
        let mut session = HeaderMap::new();
        session.insert("x-claude-code-session-id", "sess-a".parse().unwrap());
        let pins = tuneloop_core::pin::LocalPins::new();
        let flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", &session);
        pins.write(
            &PinKey::new(TENANT, &flight.lineage),
            &tuneloop_core::pin::Pin {
                model: model.to_string(),
                signals: resolved
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
                context_tokens: None,
                recheck: Some(tuneloop_core::pin::RecheckState {
                    turn: "req_decided".to_string(),
                    attempts: 1,
                    resolved: true,
                }),
            },
            5 * 60 * 1000,
            flight.received_at_ms,
        )
        .await
        .unwrap();
        (pins, session)
    }

    fn review_goes_to(model: &str) -> Routing {
        let mut lists = branch_lists();
        lists.rules.push(tuneloop_core::routing::Rule {
            matches: tuneloop_core::routing::Match {
                signals: [("task_type".to_string(), vec!["coding:review".to_string()])].into(),
                ..Default::default()
            },
            models: vec![model.to_string()],
        });
        lists
    }

    /// **The point of the feature**: the continuation after a re-run resolved
    /// the turn decides again, as a developer's ask does -- on the resolved
    /// labels, against the model the turn is running on. A climb applies at
    /// once.
    #[tokio::test]
    async fn the_continuation_after_a_resolved_rerun_decides_again() {
        let (pins, session) = resolved_on(
            "claude-haiku-4-5",
            &[
                ("task_type", "coding:review"),
                ("complexity", "substantial"),
            ],
        )
        .await;
        let (route, pin, flight) = routed_over(
            &pins,
            None,
            review_goes_to("claude-opus-5"),
            &rounds_into("review PR 85", 3),
            &session,
        )
        .await;
        assert_eq!(
            route.model, "claude-opus-5",
            "a resolved substantial review climbs"
        );
        assert_eq!(route.reason, RouteReason::RuleMatched);
        assert_eq!(
            pin,
            Some(PinLookup::Found {
                model: "claude-haiku-4-5".to_string(),
                signals: [
                    ("task_type", "coding:review"),
                    ("complexity", "substantial")
                ]
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .into(),
            })
        );
        match &flight.recheck {
            Some(crate::capture::PinRecheck::Redecided { attempt, labels }) => {
                assert_eq!(*attempt, 1);
                assert_eq!(
                    labels.get("complexity").map(String::as_str),
                    Some("substantial")
                );
            }
            other => panic!("expected a re-decision, got {other:?}"),
        }
        assert!(flight.recheck_due.is_none());
        assert!(
            flight.classified.is_none(),
            "it decides on the pin's labels, asking nothing"
        );
    }

    /// Through `arbitrate`, so a drop is a move like any other: against a cold
    /// incumbent it applies, and the tier the turn was resolved to is where the
    /// rest of it runs. (Against a warm one it would apply only where the
    /// expected value says so -- `arbitrate`'s own tests.)
    #[tokio::test]
    async fn a_resolved_rerun_may_move_the_turn_down() {
        let (pins, session) = resolved_on(
            "claude-opus-5",
            &[("task_type", "coding:review"), ("complexity", "trivial")],
        )
        .await;
        let (route, _, flight) = routed_over(
            &pins,
            None,
            review_goes_to("claude-haiku-4-5"),
            &rounds_into("review PR 85", 3),
            &session,
        )
        .await;
        assert_eq!(route.model, "claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::RuleMatched);
        assert!(matches!(
            flight.recheck,
            Some(crate::capture::PinRecheck::Redecided { attempt: 1, .. })
        ));
    }

    /// The whole of it through the router: the due continuation is served at
    /// once on its inherited model, and its capture reaches the writer only
    /// once the re-run has answered -- carrying the answer.
    #[tokio::test]
    async fn a_due_continuation_is_served_first_and_recorded_with_its_rerun() {
        use tower::ServiceExt;
        let stub = Router::new().route(
            "/v1/messages",
            post(|| async {
                (
                    [(http::header::CONTENT_TYPE, "application/json")],
                    r#"{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"reading"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":1}}"#,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });
        let providers = tuneloop_core::config::Config::from_yaml(
            &format!(
                "providers:\n  - id: anthropic\n    wire: anthropic_messages\n    base_url: http://127.0.0.1:{port}\n    models: [claude-haiku-4-5, claude-opus-5]\n"
            ),
            "test",
        )
        .unwrap()
        .resolve(&|_| Ok("test-credential".to_string()))
        .unwrap();

        let (classifier, calls) = answering_classifier(
            serde_json::json!({"task_type": "coding:review", "complexity": "substantial"}),
        )
        .await;
        let mut tiers = branch_lists();
        tiers.rules.push(tuneloop_core::routing::Rule {
            matches: tuneloop_core::routing::Match {
                signals: [("task_type".to_string(), vec!["coding:review".to_string()])].into(),
                ..Default::default()
            },
            models: vec!["claude-opus-5".to_string()],
        });
        let org = OrgRuntime {
            classifier: Some(classifier),
            ..org_runtime(Registry::build(providers).unwrap(), Some(tiers))
        };
        let (pins, _) = rechecking(0).await;
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: Orgs::of_one(TENANT, org),
            pins: Arc::new(pins),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/messages")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("x-claude-code-session-id", "sess-a")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(rounds_into("review PR 85", 2)))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(ROUTE_MODEL_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("claude-haiku-4-5"),
            "served on the pin as it stands"
        );
        axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();

        let recorded = tokio::time::timeout(Duration::from_secs(5), records.recv())
            .await
            .expect("recorded once the re-run answered")
            .unwrap();
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(
            recorded.in_flight.recheck,
            Some(crate::capture::PinRecheck::Ran(crate::classifier::Rerun {
                turn: "req_decided".into(),
                attempt: 1,
                last: false,
                resolved: true,
            }))
        );
        assert_eq!(
            recorded
                .in_flight
                .classified
                .as_ref()
                .and_then(|o| o.labels.as_ref())
                .and_then(|l| l.get("complexity"))
                .map(String::as_str),
            Some("substantial")
        );
        server.abort();
    }

    /// **The R3 case, and the expensive one to get wrong.**
    ///
    /// A suggestion call reads a median 57k tokens off the main thread's
    /// prefix. Both reference gateways send housekeeping to the cheapest tier
    /// unconditionally; doing that here forks a second copy of the conversation
    /// and pays to build it, once per user turn, which surfaces as "auto is
    /// more expensive than Opus" and is very hard to attribute.
    #[tokio::test]
    async fn a_suggestion_call_rides_the_developers_model_rather_than_choosing_one() {
        let (_, session) = held_on_haiku().await;
        let (route, _) = routed(
            &ask("[SUGGESTION MODE: Suggest what the user might naturally type next.]"),
            &session,
        )
        .await;
        assert_eq!(
            route.model, "claude-haiku-4-5",
            "it shares the developer's prefix, so it must share the developer's model"
        );
        assert_eq!(route.reason, RouteReason::Inherited);
    }

    /// The other half of the same split. The security monitor reads a 125KB
    /// system prompt of its own, identical every time, so one cache build on a
    /// cheap tier pays for hundreds of calls — and it must *not* ride the
    /// developer's decision.
    #[tokio::test]
    async fn a_security_monitor_takes_a_decision_of_its_own() {
        let (_, session) = held_on_haiku().await;
        let monitor = r#"{"model":"tuneloop-auto","max_tokens":8192,
            "system":[{"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n"}],
            "messages":[{"role":"user","content":"<transcript></transcript>"}]}"#;
        let (route, _) = routed(monitor, &session).await;
        assert_eq!(route.model, "claude-opus-5");
        assert_eq!(
            route.reason,
            RouteReason::NoRule,
            "it reads a prefix of its own, so it routes by rules -- and this \
             routing has none for it, which from R5 is `no_rule` rather than \
             `default_tier`: the harness named a kind, so there was something \
             to match on"
        );
    }

    /// An unreadable body inherits rather than guessing, and says which it was.
    /// Sending it to the default mid-tool-loop would be a model switch inside a
    /// turn, which is worse than a guess.
    #[tokio::test]
    async fn a_body_we_cannot_read_holds_the_turn_together_and_records_why() {
        let (_, session) = held_on_haiku().await;
        let (route, _) = routed("{ not json", &session).await;
        assert_eq!(route.model, "claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::Indeterminate);
    }

    /// A lineage with nothing decided falls to the default, and the reason
    /// separates it from the Redis-unreachable case that serves the same model.
    #[tokio::test]
    async fn a_continuation_on_an_unknown_lineage_falls_to_the_default() {
        let (route, pin) = routed(
            r#"{"model":"tuneloop-auto","messages":[
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}"#,
            &session_header("sess-b"),
        )
        .await;
        assert_eq!(route.model, "claude-opus-5");
        assert_eq!(route.reason, RouteReason::PinMissed);
        assert_eq!(pin, Some(PinLookup::Missing));
    }

    // --- R4: the classifier on the request path ---------------------------

    /// §8's fall-through, end to end. A developer's ask is entitled to a
    /// decision; the classifier does not answer; it **holds** the model the
    /// lineage was already on rather than deciding blind.
    ///
    /// Without the classifier this same request takes `claude-opus-5` (the test
    /// above), so the two differ in exactly the way that makes this observable
    /// — and a fall-through wired to "the default anyway" would pass a laxer
    /// check while sending every conversation to Opus the moment the classifier
    /// went down.
    #[tokio::test]
    async fn a_developers_ask_whose_classifier_times_out_holds_rather_than_deciding() {
        let (_, session) = held_on_haiku().await;
        let classifier = silent_classifier(Duration::from_millis(250)).await;
        let (route, pin, flight) =
            routed_with(Some(classifier), &ask("add a retry"), &session).await;

        assert_eq!(
            route.model, "claude-haiku-4-5",
            "it must hold what the turn's lineage was running on"
        );
        assert_eq!(route.reason, RouteReason::ClassifierTimeout);
        assert_eq!(
            pin,
            Some(haiku_pin()),
            "the deciding path reads the pin only on the fall-through -- and here it had to"
        );

        let outcome = flight.classified.expect("a classification was attempted");
        assert_eq!(outcome.status, "timeout");
        assert_eq!(outcome.labels, None);
        assert!(
            outcome.cost_usd.is_none(),
            "nothing was billed for an answer that never came"
        );
    }

    /// signals.md §8: with no rule reading an `llm` signal the classifier has
    /// nothing to contribute, so it is not asked -- here a silent one, which
    /// would otherwise cost its whole deadline. The row is left unlabelled for
    /// the worker, and the reason says why nothing matched.
    #[tokio::test]
    async fn a_turn_no_rule_needs_classified_does_not_wait_for_the_classifier() {
        let classifier = silent_classifier(Duration::from_secs(30)).await;
        let started = std::time::Instant::now();
        let (route, _, flight) = routed_on(
            Some(classifier),
            branch_lists(),
            &ask("add a retry"),
            &session_header("sess-b"),
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(5), "it waited");
        assert_eq!(route.reason, RouteReason::ClassifierSkipped);
        assert!(
            flight.classified.is_none(),
            "a skipped turn leaves classifier_status null, which is what schedules the worker"
        );
    }

    /// A header signal reaches the rules, the row and the pin -- and the
    /// classifier is not asked, because the only rule reads a header.
    #[tokio::test]
    async fn a_header_signal_routes_and_is_recorded() {
        let mut tiers = branch_lists();
        tiers.signals.0.push(tuneloop_core::signal::Signal {
            name: "repo".into(),
            method: tuneloop_core::signal::Method::Header,
            description: String::new(),
            values: Vec::new(),
        });
        tiers.rules.push(tuneloop_core::routing::Rule {
            matches: tuneloop_core::routing::Match {
                signals: [("repo".to_string(), vec!["acme/docs-*".to_string()])].into(),
                ..Default::default()
            },
            models: vec!["claude-haiku-4-5".to_string()],
        });
        tiers.check().expect("valid");
        let mut headers = session_header("sess-b");
        headers.insert("x-tuneloop-repo", "acme/docs-site".parse().unwrap());
        let classifier = silent_classifier(Duration::from_secs(30)).await;
        let (route, _, flight) =
            routed_on(Some(classifier), tiers, &ask("fix the typo"), &headers).await;
        assert_eq!(route.model, "claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::RuleMatched);
        assert_eq!(
            flight.labels(),
            Some([("repo".to_string(), "acme/docs-site".to_string())].into()),
            "the claim is on the row, where it can be audited"
        );
    }

    /// A ladder with a `repo` header rule to t1, and inside it a narrower one
    /// that also reads an `llm` signal -- so that a request taking the decide
    /// path would ask the classifier.
    fn repo_and_task_lists() -> Routing {
        let mut tiers = branch_lists();
        tiers.signals.0.push(tuneloop_core::signal::Signal {
            name: "repo".into(),
            method: tuneloop_core::signal::Method::Header,
            description: String::new(),
            values: Vec::new(),
        });
        tiers.rules.push(tuneloop_core::routing::Rule {
            matches: tuneloop_core::routing::Match {
                signals: [("repo".to_string(), vec!["acme/docs-*".to_string()])].into(),
                ..Default::default()
            },
            models: vec!["claude-haiku-4-5".to_string()],
        });
        tiers.rules.push(tuneloop_core::routing::Rule {
            matches: tuneloop_core::routing::Match {
                signals: [
                    ("repo".to_string(), vec!["acme/docs-*".to_string()]),
                    ("task_type".to_string(), vec!["writing:email".to_string()]),
                ]
                .into(),
                ..Default::default()
            },
            models: vec!["claude-opus-5".to_string()],
        });
        tiers.check().expect("valid");
        assert!(tiers.reads_llm_signal());
        tiers
    }

    /// A request naming no session has no pin to hold a decision under, so a
    /// classified tier would govern its first call and every call after would
    /// land elsewhere. Its header rules give the whole session one answer:
    /// the developer's ask and the tool loop after it route alike, and neither
    /// waits on the classifier or reads the pin table.
    #[tokio::test]
    async fn a_request_naming_no_session_is_routed_by_its_header_rules_on_every_call() {
        let mut headers = HeaderMap::new();
        headers.insert("x-tuneloop-repo", "acme/docs-site".parse().unwrap());
        let tool_result = r#"{"model":"tuneloop-auto","messages":[
             {"role":"user","content":[{"type":"text","text":"fix the typo"}]},
             {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"bash","input":{}}]},
             {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}"#;

        for body in [ask("fix the typo").as_str(), tool_result] {
            let classifier = silent_classifier(Duration::from_secs(30)).await;
            let started = Instant::now();
            let (route, pin, flight) =
                routed_on(Some(classifier), repo_and_task_lists(), body, &headers).await;
            assert!(started.elapsed() < Duration::from_secs(5), "it waited");
            assert_eq!(route.model, "claude-haiku-4-5", "{body}");
            assert_eq!(route.reason, RouteReason::RuleMatched, "{body}");
            assert_eq!(flight.classified, None, "nothing was asked: {body}");
            assert_eq!(pin, None, "no lookup, so no pin_hit to count: {body}");
        }
    }

    /// With no header rule to match it, a request naming no session takes the
    /// default tier as `no_session` -- not `pin_missed`, which it could never
    /// have avoided, and without asking the classifier.
    #[tokio::test]
    async fn a_request_naming_no_session_that_no_header_rule_matches_takes_the_default_tier() {
        let classifier = silent_classifier(Duration::from_secs(30)).await;
        let (route, pin, flight) = routed_on(
            Some(classifier),
            repo_and_task_lists(),
            &ask("write the release email"),
            &HeaderMap::new(),
        )
        .await;
        assert_eq!(route.model, "claude-opus-5");
        assert_eq!(route.reason, RouteReason::NoSession);
        assert_eq!(flight.classified, None);
        assert_eq!(pin, None);
    }

    /// The same failure on a lineage with nothing to hold. It lands on the
    /// default tier — and keeps the classifier's reason rather than
    /// `pin_missed`, because that the classifier timed out has no other column
    /// and that there was no pin is exactly `pin_hit`.
    #[tokio::test]
    async fn a_classifier_fall_through_with_no_pin_takes_the_default_and_still_says_why() {
        let classifier = silent_classifier(Duration::from_millis(250)).await;
        let (route, pin, _) = routed_with(
            Some(classifier),
            &ask("add a retry"),
            &session_header("sess-b"),
        )
        .await;
        assert_eq!(route.model, "claude-opus-5");
        assert_eq!(route.reason, RouteReason::ClassifierTimeout);
        assert_eq!(pin, Some(PinLookup::Missing));
    }

    /// **A request classifies iff it pins.** A continuation is mid-turn and
    /// serves on a decision already taken, so asking what kind of work it is
    /// would buy nothing and cost a developer the deadline on every call of a
    /// tool loop — which is most of the traffic.
    #[tokio::test]
    async fn a_continuation_never_pays_for_a_classification() {
        let (_, session) = held_on_haiku().await;
        let classifier = silent_classifier(Duration::from_millis(250)).await;
        let tool_result = r#"{"model":"tuneloop-auto","messages":[
             {"role":"user","content":[{"type":"text","text":"go"}]},
             {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"bash","input":{}}]},
             {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}"#;

        let started = Instant::now();
        let (route, _, flight) = routed_with(Some(classifier), tool_result, &session).await;

        assert_eq!(route.reason, RouteReason::Inherited);
        assert_eq!(flight.classified, None, "nothing was asked");
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "it returned without waiting on the deadline: {:?}",
            started.elapsed()
        );
    }

    /// The other exclusion, and the expensive one. An own-lineage harness call
    /// **decides** but does not pin, so it gets no classifier call — `turn.rs`
    /// states the cost: *"routing them as developer asks would send a
    /// classifier call after each one and let a title-generation prompt decide
    /// what the next hour of work runs on."* They outnumber real asks four to
    /// one on captured traffic, and their tier is already deterministic from
    /// `harness_prompt_kind`.
    #[tokio::test]
    async fn an_own_lineage_harness_call_decides_without_paying_the_classifier() {
        let (_, session) = held_on_haiku().await;
        let classifier = silent_classifier(Duration::from_millis(250)).await;
        let monitor = r#"{"model":"tuneloop-auto","max_tokens":8192,
            "system":[{"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n"}],
            "messages":[{"role":"user","content":"<transcript></transcript>"}]}"#;

        let started = Instant::now();
        let (route, _, flight) = routed_with(Some(classifier), monitor, &session).await;

        assert_eq!(route.model, "claude-opus-5");
        assert_eq!(
            route.reason,
            RouteReason::NoRule,
            "it decides by rules, and this routing has none for its kind"
        );
        assert_eq!(flight.classified, None, "and it decides without a label");
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "it must not have waited on the deadline: {:?}",
            started.elapsed()
        );
    }

    /// A gateway with `routing:` and no `classifier:` is R3 exactly. Worth
    /// pinning because it is the configuration every existing deployment is in,
    /// and "the classifier became mandatory" would be a silent outage on the
    /// first routed turn rather than a startup failure.
    #[tokio::test]
    async fn a_gateway_with_no_classifier_still_decides() {
        let (_, session) = held_on_haiku().await;
        let (route, pin, flight) = routed_with(None, &ask("add a retry"), &session).await;
        assert_eq!(
            route.model, "claude-haiku-4-5",
            "no label and no rule is the deepest `we could not tell` there is, \
             and §8 says those hold"
        );
        assert_eq!(
            route.reason,
            RouteReason::DefaultList,
            "no classifier means no label to match on at all, which is the one \
             shape `default_tier` still names from R5"
        );
        assert_eq!(
            pin,
            Some(haiku_pin()),
            "the incumbent is read even with no classifier to hide it behind: \
             §2's comparison needs it whether or not there is a label"
        );
        assert_eq!(flight.classified, None);
    }

    /// The incumbent probe is recorded where it happened.
    ///
    /// `arbitrate` decides a downgrade on this value and nothing else, so a row
    /// that does not carry it cannot say whether the decision was right. The
    /// capture task cannot supply it after the fact: it probes the model the
    /// request was *served* on, which after a move is the model we moved to,
    /// and that answer is a different question wearing the same name.
    ///
    /// The body declares a breakpoint, so the probe has somewhere to look and
    /// the empty table genuinely answers `Cold` — a request declaring no
    /// caching would reach `Unmarked` without consulting the table at all, and
    /// would pass this test without proving the probe ran.
    #[tokio::test]
    async fn the_probe_the_decision_was_made_on_is_recorded() {
        let (_, session) = held_on_haiku().await;
        let declares_a_breakpoint = r#"{"model":"tuneloop-auto",
            "system":[{"type":"text","text":"You are Claude Code.",
                       "cache_control":{"type":"ephemeral"}}],
            "messages":[{"role":"user","content":[{"type":"text","text":"add a retry"}]}]}"#;

        let (_, pin, flight) = routed_with(None, declares_a_breakpoint, &session).await;

        assert_eq!(
            pin,
            Some(haiku_pin()),
            "the rest of this test is about the incumbent, so there has to be one"
        );
        assert_eq!(
            flight.warmth_probe,
            Some(Probe::Known(cache::Warmth::Cold)),
            "the deciding read has to reach the row from here; the writer's \
             later probe asks about the model that answered, not the one the \
             decision was weighed against"
        );
    }

    /// The other half of that sentence, and the half §3 said to exploit and
    /// nothing did: **every tier candidate is probed, not only the incumbent.**
    ///
    /// Opus is pre-warmed and haiku -- the incumbent -- is not, which is the
    /// shape of a lineage that escalated off a cheaper model and is now being priced for
    /// the trip back. Before this, the arithmetic charged that trip a full
    /// prefix rebuild that the provider would never bill.
    ///
    /// Asks `incumbent_of` directly rather than routing: `branch_lists` has no
    /// rule a decision can match, so every decision lands on the default and the
    /// downgrade branch is unreachable from here. What is under test is the
    /// plumbing -- candidates enumerated, scopes resolved, answers keyed back to
    /// gateway ids -- and the arithmetic it feeds has its own tests in `core`.
    #[tokio::test]
    async fn every_listed_candidate_is_probed_not_only_the_incumbent() {
        let (pins, session) = held_on_haiku().await;
        let registry = branch_registry();
        let prefixes = tuneloop_core::cache::LocalTable::default();

        // The breakpoint is on the **message**, not on the system prompt. A tip
        // that never moves is one `ShadowTable::observe` deliberately declines
        // to write -- see its doc comment -- so a system-only breakpoint here
        // would leave the table empty and this test would pass for the one
        // reason it must not: because nothing was there to find.
        let declares_a_breakpoint = r#"{"model":"tuneloop-auto",
            "system":[{"type":"text","text":"You are Claude Code."}],
            "messages":[{"role":"user","content":[{"type":"text","text":"add a retry",
                         "cache_control":{"type":"ephemeral"}}]}]}"#;
        let value: serde_json::Value = serde_json::from_str(declares_a_breakpoint).expect("parses");
        let anchors = cache::anchors_of(&value, Wire::AnthropicMessages);

        let flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", &session);
        let now_ms = flight.received_at_ms;

        // Opus holds this prefix from before the lineage came back down. The
        // scope carries no session, which is exactly what lets it.
        let opus = registry
            .resolve("claude-opus-5", Wire::AnthropicMessages)
            .expect("the listed model resolves");
        prefixes
            .observe(
                CacheScope::new(TENANT, &opus.provider_id, &opus.upstream_model),
                &anchors,
                41_000,
                now_ms,
            )
            .await
            .expect("the local table observes");

        let routing = branch_lists();
        let found = incumbent_of(
            &pins,
            &prefixes,
            &registry,
            TENANT,
            false,
            Wire::AnthropicMessages,
            &flight.lineage,
            now_ms,
            Some(&value),
            routing.candidates(),
        )
        .await;

        assert_eq!(
            found.warmth.get("claude-opus-5").copied(),
            Some(Probe::Known(cache::Warmth::Warm { tokens: 41_000 })),
            "a candidate that is not the incumbent still gets asked"
        );
        assert_eq!(
            found.warmth.get("claude-haiku-4-5").copied(),
            Some(Probe::Known(cache::Warmth::Cold)),
            "and the incumbent's own answer is keyed back under its own id \
             rather than dropped or reused for everyone"
        );
    }

    /// A draft's request reads its own session's entries, for the incumbent
    /// and for every candidate (docs/internal/draft-routing-configs.md): what the
    /// organization's traffic warmed is not credited to a draft's downgrade,
    /// and what the run warmed itself is.
    #[tokio::test]
    async fn a_draft_request_probes_only_its_own_sessions_entries() {
        let (pins, session) = held_on_haiku().await;
        let registry = branch_registry();
        let prefixes = tuneloop_core::cache::LocalTable::default();
        let declares_a_breakpoint = r#"{"model":"tuneloop-auto",
            "system":[{"type":"text","text":"You are Claude Code."}],
            "messages":[{"role":"user","content":[{"type":"text","text":"add a retry",
                         "cache_control":{"type":"ephemeral"}}]}]}"#;
        let value: serde_json::Value = serde_json::from_str(declares_a_breakpoint).expect("parses");
        let anchors = cache::anchors_of(&value, Wire::AnthropicMessages);
        let flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", &session);
        let now_ms = flight.received_at_ms;
        let session_id = flight.lineage.session_id.clone().expect("a session");
        let run = cache::Partition::Session {
            org: TENANT,
            session: &session_id,
        };

        let resolve = |model: &str| {
            registry
                .resolve(model, Wire::AnthropicMessages)
                .expect("the listed model resolves")
        };
        let (opus, haiku) = (resolve("claude-opus-5"), resolve("claude-haiku-4-5"));
        // Opus warm for the organization, haiku -- the incumbent -- warm for
        // this run.
        for (scope, tokens) in [
            (
                CacheScope::new(TENANT, &opus.provider_id, &opus.upstream_model),
                41_000,
            ),
            (
                CacheScope::within(run, &haiku.provider_id, &haiku.upstream_model),
                12_000,
            ),
        ] {
            prefixes
                .observe(scope, &anchors, tokens, now_ms)
                .await
                .expect("the local table observes");
        }

        let routing = branch_lists();
        let found = incumbent_of(
            &pins,
            &prefixes,
            &registry,
            TENANT,
            true,
            Wire::AnthropicMessages,
            &flight.lineage,
            now_ms,
            Some(&value),
            routing.candidates(),
        )
        .await;

        let own = Probe::Known(cache::Warmth::Warm { tokens: 12_000 });
        assert_eq!(
            found.incumbent,
            Incumbent::Running {
                model: "claude-haiku-4-5".into(),
                warmth: own,
            }
        );
        assert_eq!(found.warmth.get("claude-haiku-4-5").copied(), Some(own));
        assert_eq!(
            found.warmth.get("claude-opus-5").copied(),
            Some(Probe::Known(cache::Warmth::Cold)),
            "the organization's warmth is not this run's"
        );
    }

    #[test]
    fn an_upstream_that_wants_no_credential_is_not_mistaken_for_a_gated_one() {
        // A local model server: no credential because none is needed, which is
        // not the same as no credential because the caller must bring one.
        let resolved = provider(false, Credential::None);
        let plan = credential_plan(&resolved, None, None)
            .expect("attaching nothing is the right answer here");
        assert!(matches!(plan, CredentialPlan::Provider(Credential::None)));
    }

    // --- `GET /v1/route`, the statusline's read path -----------------------
    //
    // These go through `router()` rather than calling the handler, because the
    // property §7 says must not regress -- that the endpoint refuses a caller
    // with no credential -- lives in the handler's *signature*. A test that
    // hands a constructed `ApiKey` to the function cannot fail when someone
    // deletes the argument.

    /// The validator bearer these tests present. A literal rather than a
    /// derivation: what `internal_caller` has to get right is the comparison,
    /// and deriving it here would make the test pass for a handler that
    /// compared the *key* instead of the token.
    const TEST_VALIDATOR_TOKEN: &str = "test-validator-token";

    const TEST_KEY: &str = "tl_sk_statusline";

    fn statusline_app(pins: Arc<dyn PinTable>, routing: Option<Routing>) -> Router {
        router(AppState {
            orgs: one_org(branch_registry(), routing),
            pins,
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        })
    }

    // ---- the control plane's two endpoints -----------------------------

    /// A gateway with no organizations at all, which is the point: validation
    /// is a function of the body and must not need one.
    fn validator_app() -> Router {
        router(AppState {
            orgs: Orgs::default(),
            pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        })
    }

    async fn call_internal(
        uri: &str,
        bearer: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        let mut request = http::Request::builder().uri(uri);
        if let Some(bearer) = bearer {
            request = request.header(http::header::AUTHORIZATION, format!("Bearer {bearer}"));
        }
        let request = match body {
            Some(body) => request
                .method(Method::POST)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(serde_json::to_vec(&body).unwrap()))
                .unwrap(),
            None => request.body(axum::body::Body::empty()).unwrap(),
        };
        use tower::ServiceExt;
        let response = validator_app()
            .oneshot(request)
            .await
            .expect("the router answers");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("a body")
            .to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, json)
    }

    /// A gateway whose blob store is `blobs`, for the control plane's reads of it.
    fn blob_app(blobs: Option<AnyBlobStore>) -> Router {
        router(AppState {
            orgs: Orgs::default(),
            pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: blobs.map(Arc::new),
        })
    }

    /// A local store holding `bytes`, and the digest they are stored under.
    async fn holding(name: &str, bytes: &[u8]) -> (AnyBlobStore, String) {
        let dir =
            std::env::temp_dir().join(format!("tlr-internal-blobs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = tuneloop_core::blob::LocalFs::open(dir).expect("a temp store");
        let digest = store.put(bytes).await.expect("stored").as_str().to_string();
        (AnyBlobStore::Local(store), digest)
    }

    async fn read_blob(app: Router, digest: &str, bearer: Option<&str>) -> (StatusCode, Bytes) {
        use tower::ServiceExt;
        let mut request = http::Request::builder().uri(format!("/internal/blobs/{digest}"));
        if let Some(bearer) = bearer {
            request = request.header(http::header::AUTHORIZATION, format!("Bearer {bearer}"));
        }
        let response = app
            .oneshot(request.body(axum::body::Body::empty()).unwrap())
            .await
            .expect("the router answers");
        let status = response.status();
        (
            status,
            response
                .into_body()
                .collect()
                .await
                .expect("a body")
                .to_bytes(),
        )
    }

    /// The control plane reads a mined task's patch and recorded outputs by
    /// digest, as the writer stored them: decompressed, byte for byte.
    #[tokio::test]
    async fn a_blob_is_read_back_by_digest_for_the_control_plane() {
        let patch = b"diff --git a/src/users.ts b/src/users.ts\n+export const LIMIT = 25\n";
        let (store, digest) = holding("read", patch).await;
        let (status, body) =
            read_blob(blob_app(Some(store)), &digest, Some(TEST_VALIDATOR_TOKEN)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(&body[..], &patch[..]);
    }

    #[tokio::test]
    async fn without_the_derived_token_no_blob_is_read() {
        let (store, digest) = holding("token", b"secret output").await;
        let app = blob_app(Some(store));
        assert_eq!(
            read_blob(app.clone(), &digest, None).await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            read_blob(app, &digest, Some("not-the-token")).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    /// A blob is named by its sha256 and nothing else: the local store builds a
    /// path from the name, so anything else could reach outside it.
    #[tokio::test]
    async fn only_a_digest_names_a_blob() {
        let (store, digest) = holding("names", b"x").await;
        let app = blob_app(Some(store));
        for name in [
            "..%2F..%2Fetc%2Fpasswd",
            "abc",
            &digest.to_uppercase(),
            &format!("{digest}0"),
        ] {
            let (status, _) = read_blob(app.clone(), name, Some(TEST_VALIDATOR_TOKEN)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{name}");
        }
    }

    #[tokio::test]
    async fn a_digest_the_store_lacks_is_a_404() {
        let (store, _) = holding("missing", b"x").await;
        let absent = "0".repeat(64);
        let (status, _) =
            read_blob(blob_app(Some(store)), &absent, Some(TEST_VALIDATOR_TOKEN)).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_gateway_with_no_blob_store_says_so() {
        let (status, _) =
            read_blob(blob_app(None), &"0".repeat(64), Some(TEST_VALIDATOR_TOKEN)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }

    /// One provider, one model, no credential -- a local model server, which is
    /// a valid configuration carrying no sealed material for a test to invent.
    fn candidate() -> serde_json::Value {
        serde_json::json!({
            "providers": [{
                "id": "local",
                "wire": "anthropic_messages",
                "base_url": "http://127.0.0.1:8000",
                "models": ["claude-opus-5"],
            }],
            "routing": {
                "model_id": "tuneloop-auto",
                "default": ["claude-opus-5"],
            },
        })
    }

    #[tokio::test]
    async fn the_validator_refuses_a_caller_with_no_token() {
        for bearer in [None, Some("not-the-token"), Some("")] {
            let (status, _) = call_internal(
                "/internal/config/validate",
                bearer,
                Some(serde_json::json!({ "compiled": candidate() })),
            )
            .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "bearer {bearer:?}");
        }
        let (status, _) = call_internal("/internal/config/vocabulary", None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = call_internal(
            "/internal/config/reconcile",
            None,
            Some(serde_json::json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn internal_reconcile_wakes_the_loop_and_refuses_when_unwired() {
        use tower::ServiceExt;

        // Plain `router(state)` has no reconcile loop behind it: 503.
        let (status, _) = call_internal(
            "/internal/config/reconcile",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

        // Wired with `router_with_reconcile`, it wakes the receiver and waits
        // for the acknowledgement before answering 200.
        let (trigger, mut rx) = crate::reconcile::channel();
        let handled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let handled_bg = handled.clone();
        tokio::spawn(async move {
            if let Some(waiter) = rx.recv().await {
                handled_bg.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = waiter.send(());
            }
        });
        let app = router_with_reconcile(
            AppState {
                orgs: Orgs::default(),
                pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
                prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
                client: crate::client::build(),
                keys: KeySet::for_tests(TEST_KEY, TENANT),
                capture: None,
                health: Arc::new(LocalHealth::new()),
                validator_token: TEST_VALIDATOR_TOKEN.into(),
                blobs: None,
            },
            trigger,
        );
        let request = http::Request::builder()
            .method(http::Method::POST)
            .uri("/internal/config/reconcile")
            .header(
                http::header::AUTHORIZATION,
                format!("Bearer {TEST_VALIDATOR_TOKEN}"),
            )
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from("{}"))
            .unwrap();
        let response = app.oneshot(request).await.expect("router answers");
        assert_eq!(response.status(), StatusCode::OK);
        assert!(handled.load(std::sync::atomic::Ordering::SeqCst));
    }

    /// An imported session's calls (docs/internal/local-session-import.md, piece 4):
    /// each named by its model alone, priced at the gateway's table, since the
    /// control plane holds none.
    #[tokio::test]
    async fn calls_named_by_their_model_alone_are_priced_at_the_table() {
        let million = 1_000_000;
        let (status, body) = call_internal(
            "/internal/price",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "calls": [
                { "model": "claude-opus-5-5", "usage": {
                    "input": million, "output": million, "cacheRead": million,
                    "cacheCreate5m": million, "cacheCreate1h": million,
                } },
                { "model": "big-pickle", "usage": { "input": 10 } },
            ] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let p = tuneloop_core::pricing::price_of_model("claude-opus-5-5").expect("priced");
        let usd = body["calls"][0]["usd"].as_f64().expect("a figure");
        let want = p.input + p.output + p.cache_read + p.cache_write_5m + p.cache_write_1h;
        assert!((usd - want).abs() < 1e-9, "{usd} against {want}");
        assert_eq!(
            body["calls"][1],
            serde_json::json!({ "usd": null }),
            "no price, not free"
        );
        assert_eq!(
            body["tableVersion"],
            tuneloop_core::pricing::PRICE_TABLE_VERSION
        );
    }

    #[tokio::test]
    async fn the_price_refuses_a_caller_with_no_token_and_a_body_it_cannot_read() {
        for bearer in [None, Some("not-the-token")] {
            let (status, _) = call_internal(
                "/internal/price",
                bearer,
                Some(serde_json::json!({ "calls": [] })),
            )
            .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "bearer {bearer:?}");
        }
        let (status, _) = call_internal(
            "/internal/price",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "calls": [{ "usage": {} }] })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn the_parser_refuses_a_caller_with_no_token() {
        for bearer in [None, Some("not-the-token"), Some("")] {
            let (status, _) = call_internal(
                "/internal/config/parse",
                bearer,
                Some(serde_json::json!({ "source": "providers: []" })),
            )
            .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "bearer {bearer:?}");
        }
    }

    /// The document comes back as written, which is the contract: the keys the
    /// caller has to complain about are still there to complain about.
    #[tokio::test]
    async fn the_parser_hands_back_the_document_including_what_config_would_drop() {
        let source = concat!(
            "providers:\n",
            "  - id: anthropic\n",
            "    wire: anthropic_messages\n",
            "    base_url: https://api.anthropic.com\n",
            "    api_key_env: ANTHROPIC_API_KEY\n",
            "    models:\n",
            "      - claude-opus-5\n",
            "      - id: claude-haiku-4-5\n",
            "        supports_efort: false\n",
        );
        let (status, body) = call_internal(
            "/internal/config/parse",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "source": source })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let provider = &body["document"]["providers"][0];
        // `Provider` denies unknown fields, so parsing into `Config` would have
        // refused the whole document here. The caller wants to turn this into
        // "set a credential on `anthropic`" instead.
        assert_eq!(
            provider["api_key_env"],
            serde_json::json!("ANTHROPIC_API_KEY")
        );
        // And `ModelSpec`'s flattened capability map would have *absorbed*
        // this typo in silence. It survives, so a strict schema can refuse it.
        assert_eq!(
            provider["models"][1]["supports_efort"],
            serde_json::json!(false)
        );
    }

    #[tokio::test]
    async fn the_converter_types_an_untyped_document_and_refuses_an_unknown_host() {
        let (status, _) = call_internal(
            "/internal/config/convert",
            None,
            Some(serde_json::json!({ "document": { "providers": [] } })),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let untyped = serde_json::json!({ "providers": [{
            "id": "bedrock", "wire": "anthropic_messages", "transport": "bedrock",
            "region": "us-east-1",
            "models": [{ "id": "bedrock-claude-opus-5", "upstream_id": "us.anthropic.claude-opus-5" }],
        }]});
        let (status, body) = call_internal(
            "/internal/config/convert",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "document": untyped })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["document"]["providers"][0],
            serde_json::json!({
                "id": "bedrock", "type": "bedrock", "region": "us-east-1",
                "models": ["claude-opus-5"],
            })
        );
        assert!(body["notes"][0].is_string(), "{body}");

        let (status, body) = call_internal(
            "/internal/config/convert",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "document": candidate() })),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
        assert_eq!(body["path"], serde_json::json!("providers.0"));
    }

    #[tokio::test]
    async fn a_document_that_will_not_parse_says_where() {
        let (status, body) = call_internal(
            "/internal/config/parse",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "source": "providers:\n  - id: a\n   wire: b\n" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].is_string(), "{body}");
        assert!(body["location"]["line"].is_number(), "{body}");
    }

    #[tokio::test]
    async fn the_validator_accepts_a_sound_configuration_with_no_orgs_present() {
        // `validator_app` holds no organizations. Validation that needed one
        // would not be the stateless endpoint the control plane is promised.
        let (status, body) = call_internal(
            "/internal/config/validate",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "compiled": candidate() })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], serde_json::json!(true), "{body}");
    }

    #[tokio::test]
    async fn the_validator_reports_a_tagged_refusal() {
        let mut document = candidate();
        document["routing"]["default"] = serde_json::json!([]);
        let (status, body) = call_internal(
            "/internal/config/validate",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "compiled": document })),
        )
        .await;
        // 200 with `ok: false`, not a 4xx: the request was well-formed and the
        // answer is a verdict. The control plane turns this into its own 422.
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], serde_json::json!(false), "{body}");
        assert_eq!(body["errors"][0]["kind"], serde_json::json!("EmptyList"));
        assert_eq!(body["errors"][0]["rule"], serde_json::Value::Null);
    }

    #[tokio::test]
    async fn a_body_with_no_compiled_field_is_a_bad_request() {
        let (status, _) = call_internal(
            "/internal/config/validate",
            Some(TEST_VALIDATOR_TOKEN),
            Some(serde_json::json!({ "config": candidate() })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn the_vocabulary_serves_the_closed_enums() {
        let (status, body) = call_internal(
            "/internal/config/vocabulary",
            Some(TEST_VALIDATOR_TOKEN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["harness_prompt"].as_array().expect("a list").len(), 11);
        assert_eq!(body["method"], serde_json::json!(["llm", "header"]));
        // An organization's signals are its own rows now, not a closed set
        // this binary serves (signals.md §11).
        assert!(body.get("task_type").is_none() && body.get("complexity").is_none());
        // ...but the one answer every `llm` signal has besides its own values
        // is the platform's, so it is served here.
        assert_eq!(body["reserved_signal_value"], "not-enough-data");
        assert!(body["classifier_defaults"]["system_prompt"]
            .as_str()
            .is_some_and(|p| p.contains("{{signals}}")));
        assert!(body["wire"]
            .as_array()
            .expect("a list")
            .contains(&serde_json::json!("anthropic_messages")));
    }

    /// `/healthz` may count what is in cooldown. It may never name any of it.
    ///
    /// The endpoint takes no gateway key and the memo holds **every**
    /// organization's rows, so a list of models there says which orgs are in
    /// trouble and on what, to anyone who can reach the port. This is a
    /// regression test against an invariant the handler had already stated
    /// about itself: it withholds the caller prefix for precisely this reason,
    /// and then enumerated the models anyway — harmless while one account
    /// existed and a disclosure the moment a second did.
    ///
    /// Asserted on the serialized body rather than on named fields, because the
    /// failure being guarded is a field somebody *adds* back later.
    #[tokio::test]
    async fn healthz_counts_what_is_down_without_naming_any_of_it() {
        use tower::ServiceExt;

        let health = Arc::new(LocalHealth::new());
        let now = crate::capture::now_ms();
        // Two organizations in cooldown, one on its own shared credential and
        // one on a developer's personal subscription.
        health.mark_down(
            &HealthKey::new("org_alpha", CredentialScope::Shared, "claude-opus-5"),
            now,
            60_000,
        );
        health.mark_down(
            &HealthKey::new("org_beta", CredentialScope::Caller("tl_sk_beta"), "glm-5.3"),
            now,
            60_000,
        );

        let app = router(AppState {
            orgs: one_org(branch_registry(), Some(branch_lists())),
            pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health,
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let response = app
            .oneshot(
                http::Request::builder()
                    .uri("/healthz")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .expect("the router answers");
        assert_eq!(response.status(), StatusCode::OK);

        let body = response
            .into_body()
            .collect()
            .await
            .expect("a body")
            .to_bytes();
        let text = String::from_utf8_lossy(&body).to_string();
        let json: serde_json::Value =
            serde_json::from_slice(&body).unwrap_or_else(|error| panic!("{error}: {text}"));

        // What an operator comes here for survives: something is being routed
        // around, and it is two organizations rather than the whole gateway.
        assert_eq!(json["models_down"], 2, "{text}");
        assert_eq!(json["orgs_degraded"], 2, "{text}");

        // And nothing that identifies whose traffic it is does.
        for named in [
            "claude-opus-5",
            "glm-5.3",
            "org_alpha",
            "org_beta",
            "tl_sk_beta",
        ] {
            assert!(
                !text.contains(named),
                "/healthz is unauthenticated and disclosed `{named}`: {text}"
            );
        }
    }

    /// A GET with the gateway key in its own header — `CONNECT.md`'s form.
    async fn get_route(app: Router, query: &str) -> (StatusCode, serde_json::Value) {
        get_route_with(app, query, &[(GATEWAY_KEY_HEADER, TEST_KEY)]).await
    }

    async fn get_route_with(
        app: Router,
        query: &str,
        headers: &[(&str, &str)],
    ) -> (StatusCode, serde_json::Value) {
        use tower::ServiceExt;

        let mut request = http::Request::builder().uri(format!("/v1/route?{query}"));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let response = app
            .oneshot(request.body(axum::body::Body::empty()).unwrap())
            .await
            .expect("the router answers");

        let status = response.status();
        let body = response
            .into_body()
            .collect()
            .await
            .expect("a body")
            .to_bytes();
        // A body that is not JSON is a failure worth seeing in full, since the
        // script's `jq` would render it as a blank line rather than an error.
        let json = serde_json::from_slice(&body).unwrap_or_else(|error| {
            panic!("{error}: {}", String::from_utf8_lossy(&body));
        });
        (status, json)
    }

    /// The drift test, and the reason this one writes its pin the long way
    /// round: the pin is written through `InFlight`'s own lineage — exactly
    /// what the proxy path does — and read back through the endpoint's
    /// `?session_id=`. A change to either the tenant constant or the lineage
    /// key spelling breaks this and nothing else in the suite.
    #[tokio::test]
    async fn a_pinned_session_names_what_the_next_call_inherits() {
        let (pins, _) = held_on_haiku().await;
        let app = statusline_app(Arc::new(pins), Some(branch_lists()));

        let (status, body) = get_route(app, "session_id=sess-a").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["state"], "pinned");
        assert_eq!(body["model"], "claude-haiku-4-5");
        // `held_on_haiku` pins the cheapest model, so its position is the
        // bottom of the distinct prices and `of` is what the colour is
        // computed against.
        assert_eq!(body["rank"]["position"], 0);
        assert_eq!(body["rank"]["of"], 2);
        assert!(
            body["tier"].is_null(),
            "the field old statuslines read, kept null so they show no tier"
        );
    }

    /// §3.10: a subagent's pin lives at a different key than its parent's
    /// (`agent_id` is the second half of the lineage), so asking about one
    /// must not answer with the other's decision. Omitting `agent_id`
    /// entirely is unchanged from before this parameter existed — it still
    /// names the main thread, which is what every caller asked about until
    /// now.
    #[tokio::test]
    async fn a_subagent_is_asked_about_by_naming_its_own_lineage() {
        let pins = tuneloop_core::pin::LocalPins::new();

        let main_flight = InFlight::begin(
            TENANT,
            "k_ab",
            "tl_ab",
            "POST",
            "/v1/messages",
            &session_header("sess-d"),
        );
        pins.write(
            &PinKey::new(TENANT, &main_flight.lineage),
            &tuneloop_core::pin::Pin {
                model: "claude-opus-5".to_string(),
                signals: [("task_type", "coding:plan"), ("complexity", "substantial")]
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .into(),
                context_tokens: None,
                recheck: None,
            },
            5 * 60 * 1000,
            main_flight.received_at_ms,
        )
        .await
        .unwrap();

        let mut sub_headers = session_header("sess-d");
        sub_headers.insert(
            "x-claude-code-agent-id",
            "a9d3eebc5c38dfd9f".parse().unwrap(),
        );
        let sub_flight = InFlight::begin(
            TENANT,
            "k_ab",
            "tl_ab",
            "POST",
            "/v1/messages",
            &sub_headers,
        );
        pins.write(
            &PinKey::new(TENANT, &sub_flight.lineage),
            &tuneloop_core::pin::Pin {
                model: "claude-haiku-4-5".to_string(),
                signals: [("task_type", "coding:explore"), ("complexity", "trivial")]
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .into(),
                context_tokens: None,
                recheck: None,
            },
            5 * 60 * 1000,
            sub_flight.received_at_ms,
        )
        .await
        .unwrap();

        let app = statusline_app(Arc::new(pins), Some(branch_lists()));

        let (_, main) = get_route(app.clone(), "session_id=sess-d").await;
        assert_eq!(
            main["model"], "claude-opus-5",
            "no `agent_id` must still mean the main thread: {main}"
        );

        let (_, sub) = get_route(app.clone(), "session_id=sess-d&agent_id=a9d3eebc5c38dfd9f").await;
        assert_eq!(sub["model"], "claude-haiku-4-5", "{sub}");
        assert_eq!(sub["task_type"], "coding:explore", "{sub}");

        // The subagent's own id, asked about under a session it never ran in,
        // is a miss — the key is `(session, agent)`, not `agent` alone.
        let (_, wrong_session) =
            get_route(app, "session_id=sess-unrelated&agent_id=a9d3eebc5c38dfd9f").await;
        assert_eq!(wrong_session["state"], "no_decision", "{wrong_session}");
    }

    /// An empty `agent_id=` is folded to the main thread, the same way
    /// [`Lineage::read`](tuneloop_core::lineage::Lineage::read) treats an
    /// empty header as absent (lineage.rs) — a blank value and a missing one
    /// must name the same lineage, not two different ones.
    #[tokio::test]
    async fn a_blank_agent_id_reads_as_the_main_thread() {
        let (pins, _) = held_on_haiku().await;
        let app = statusline_app(Arc::new(pins), Some(branch_lists()));

        let (status, body) = get_route(app, "session_id=sess-a&agent_id=").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["state"], "pinned");
        assert_eq!(body["model"], "claude-haiku-4-5");
    }

    /// `task_type` is the half that never crosses the wire (§3.2), so the
    /// endpoint is the only thing that can carry it. Worth its own assertion
    /// rather than riding on the model's.
    #[tokio::test]
    async fn the_task_type_survives_the_colon_it_contains() {
        let pins = tuneloop_core::pin::LocalPins::new();
        let flight = InFlight::begin(
            TENANT,
            "k_ab",
            "tl_ab",
            "POST",
            "/v1/messages",
            &session_header("sess-b"),
        );
        pins.write(
            &PinKey::new(TENANT, &flight.lineage),
            &tuneloop_core::pin::Pin {
                model: "claude-opus-5".to_string(),
                signals: [("task_type", "coding:plan"), ("complexity", "substantial")]
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .into(),
                context_tokens: Some(41_928),
                recheck: None,
            },
            5 * 60 * 1000,
            flight.received_at_ms,
        )
        .await
        .unwrap();

        let app = statusline_app(Arc::new(pins), Some(branch_lists()));
        let (_, body) = get_route(app, "session_id=sess-b").await;
        assert_eq!(body["model"], "claude-opus-5");
        assert_eq!(body["task_type"], "coding:plan");
        assert_eq!(body["predicted_complexity"], "substantial");
    }

    /// A miss is not a failure: the pin expiring *means* the next request
    /// decides afresh (§3.4). What must not happen is a stale model presented
    /// as current, so `model` is absent rather than left over.
    #[tokio::test]
    async fn a_lineage_holding_no_decision_says_so_rather_than_naming_a_model() {
        let app = statusline_app(
            Arc::new(tuneloop_core::pin::LocalPins::new()),
            Some(branch_lists()),
        );

        let (status, body) = get_route(app, "session_id=sess-unknown").await;
        assert_eq!(status, StatusCode::OK, "a miss is an answer, not an error");
        assert_eq!(body["state"], "no_decision");
        assert!(body["model"].is_null(), "{body}");
        assert!(body["tier"].is_null());
    }

    /// The distinction `pin.rs:122-128` exists for, carried through to the
    /// renderer: "we don't know" and "there is nothing" are different lines.
    #[tokio::test]
    async fn a_table_that_does_not_answer_is_not_a_miss() {
        struct Broken;
        #[async_trait::async_trait]
        impl PinTable for Broken {
            async fn read(
                &self,
                _: &PinKey,
                _: u64,
            ) -> Result<Option<tuneloop_core::pin::Pin>, tuneloop_core::cache::TableError>
            {
                Err(tuneloop_core::cache::TableError("no route to host".into()))
            }
            async fn write(
                &self,
                _: &PinKey,
                _: &tuneloop_core::pin::Pin,
                _: u64,
                _: u64,
            ) -> Result<(), tuneloop_core::cache::TableError> {
                unreachable!("the endpoint never writes")
            }
            async fn read_stored(
                &self,
                _: &PinKey,
                _: u64,
            ) -> Result<Option<tuneloop_core::pin::Stored>, tuneloop_core::cache::TableError>
            {
                Err(tuneloop_core::cache::TableError("no route to host".into()))
            }
            async fn replace(
                &self,
                _: &PinKey,
                _: &tuneloop_core::pin::Stored,
                _: &tuneloop_core::pin::Pin,
                _: u64,
                _: u64,
            ) -> Result<bool, tuneloop_core::cache::TableError> {
                unreachable!("the endpoint never writes")
            }
        }

        let app = statusline_app(Arc::new(Broken), Some(branch_lists()));
        let (status, body) = get_route(app, "session_id=sess-a").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body["state"], "unavailable",
            "a Redis blip must be distinguishable from a lineage that has \
             genuinely decided nothing"
        );
    }

    /// §3.3: no rank is the honest answer for a model no list names, and must
    /// render as a line with no rank rather than an invented one — which is
    /// also what a gateway with no `routing:` section returns for every model.
    #[tokio::test]
    async fn a_model_no_list_names_carries_no_rank_rather_than_a_fabricated_one() {
        for routing in [Some(branch_lists()), None] {
            let pins = tuneloop_core::pin::LocalPins::new();
            let flight = InFlight::begin(
                TENANT,
                "k_ab",
                "tl_ab",
                "POST",
                "/v1/messages",
                &session_header("sess-c"),
            );
            pins.write(
                &PinKey::new(TENANT, &flight.lineage),
                &tuneloop_core::pin::Pin {
                    model: "gpt-6-astra".to_string(),
                    signals: [("task_type", "coding:implement"), ("complexity", "routine")]
                        .map(|(k, v)| (k.to_string(), v.to_string()))
                        .into(),
                    context_tokens: None,
                    recheck: None,
                },
                5 * 60 * 1000,
                flight.received_at_ms,
            )
            .await
            .unwrap();

            let app = statusline_app(Arc::new(pins), routing);
            let (_, body) = get_route(app, "session_id=sess-c").await;
            assert_eq!(body["state"], "pinned");
            assert_eq!(body["model"], "gpt-6-astra");
            assert!(
                body["rank"].is_null(),
                "a model no list names has no rank to colour by: {body}"
            );
            assert!(body["tier"].is_null(), "{body}");
        }
    }

    /// The one property that must not regress. The endpoint reads state the
    /// proxy path otherwise never exposes, so an unauthenticated caller
    /// reaching it is a different class of bug from a wrong line.
    #[tokio::test]
    async fn the_endpoint_refuses_a_caller_with_no_credential() {
        let (pins, _) = held_on_haiku().await;
        let app = statusline_app(Arc::new(pins), Some(branch_lists()));

        let (status, _) = get_route_with(app, "session_id=sess-a", &[]).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn the_endpoint_refuses_a_key_it_does_not_know() {
        let (pins, _) = held_on_haiku().await;
        let app = statusline_app(Arc::new(pins), Some(branch_lists()));

        let (status, _) = get_route_with(
            app,
            "session_id=sess-a",
            &[(GATEWAY_KEY_HEADER, "tl_sk_nope")],
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    /// All three presentation forms, because the script replays whatever
    /// `ANTHROPIC_CUSTOM_HEADERS` holds and `.claude.env.example` uses the
    /// `Authorization` form (§3.6).
    #[tokio::test]
    async fn the_endpoint_accepts_every_form_the_gateway_key_arrives_in() {
        for (name, value) in [
            (GATEWAY_KEY_HEADER, TEST_KEY.to_string()),
            ("x-api-key", TEST_KEY.to_string()),
            ("authorization", format!("Bearer {TEST_KEY}")),
        ] {
            let (pins, _) = held_on_haiku().await;
            let app = statusline_app(Arc::new(pins), Some(branch_lists()));
            let (status, body) = get_route_with(app, "session_id=sess-a", &[(name, &value)]).await;
            assert_eq!(status, StatusCode::OK, "{name}");
            assert_eq!(body["model"], "claude-haiku-4-5", "{name}");
        }
    }

    /// An expired key is refused, and told which of the two things went wrong.
    ///
    /// Expiry is enforced here rather than by the query that loads the key set,
    /// and this is the case that distinction exists for: the query keeps rows
    /// for a day past their expiry so the payload does not grow forever, so a
    /// key an hour past expiry is still in memory and still resolves. If the
    /// only check were in SQL, it would keep working for the rest of that day.
    ///
    /// The distinct message is not cosmetic. "Invalid" sends its holder looking
    /// for a typo in a key that is exactly right.
    #[tokio::test]
    async fn an_expired_key_is_refused_and_says_which_problem_it_is() {
        use tuneloop_core::keys::{hash_hex, prefix_of, KeyIdentity};

        let keys = KeySet::default();
        keys.replace([(
            hash_hex(TEST_KEY),
            KeyIdentity {
                org_id: TENANT.into(),
                key_id: "k_expired".into(),
                prefix: prefix_of(TEST_KEY),
                expires_at_ms: Some(crate::capture::now_ms() - 3_600_000),
            },
        )]);

        let (pins, _) = held_on_haiku().await;
        let app = router(AppState {
            orgs: one_org(branch_registry(), Some(branch_lists())),
            pins: Arc::new(pins),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys,
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let (status, body) =
            get_route_with(app, "session_id=sess-a", &[(GATEWAY_KEY_HEADER, TEST_KEY)]).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let message = body["error"]["message"].as_str().unwrap_or_default();
        assert!(
            message.contains("expired"),
            "an expired key must not read as an invalid one: {body}"
        );
    }

    /// `CONNECT.md:25`'s two-header form, which the script passes through
    /// verbatim. `x-tuneloop-repo` is not a header this route knows, and it
    /// must ride along ignored rather than refuse the request.
    #[tokio::test]
    async fn a_header_this_route_does_not_know_rides_along_ignored() {
        let (pins, _) = held_on_haiku().await;
        let app = statusline_app(Arc::new(pins), Some(branch_lists()));

        let (status, _) = get_route_with(
            app,
            "session_id=sess-a",
            &[
                (GATEWAY_KEY_HEADER, TEST_KEY),
                ("x-tuneloop-repo", "router"),
            ],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    /// An empty `session_id` is not a session. `Lineage::read` would fold it
    /// into the anonymous lineage — the one shared bucket every client with no
    /// headers writes to — and answering from it would show one developer a
    /// decision taken by a smoke test.
    #[tokio::test]
    async fn a_blank_session_id_is_refused_rather_than_read_as_the_anonymous_lineage() {
        let (pins, _) = held_on_haiku().await;
        let app = statusline_app(Arc::new(pins), Some(branch_lists()));

        let (status, _) = get_route(app, "session_id=").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    fn session_header(session: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("x-claude-code-session-id", session.parse().unwrap());
        headers
    }

    // --- the response headers, for every client that is not Claude Code -----

    /// The point of the header: a routed response says what *served*, where
    /// the body and the transcript say what was asked for. Pinning this to
    /// `gateway_model()` rather than `model_requested` is the whole feature —
    /// the latter is `tuneloop-auto` on every routed request.
    #[tokio::test]
    async fn a_routed_response_names_the_model_that_served_not_the_one_asked_for() {
        let mut flight = InFlight::begin(
            TENANT,
            "k_ab",
            "tl_ab",
            "POST",
            "/v1/messages",
            &session_header("sess-a"),
        );
        flight.model_requested = Some("tuneloop-auto".to_string());
        flight.record_route(Some(Route {
            list: tuneloop_core::routing::List::Default,
            model: "claude-opus-5".to_string(),
            predicted: Some("claude-opus-5".to_string()),
            target_prefix_tokens: None,
            reason: RouteReason::DefaultList,
        }));

        let response = build_response(
            StatusCode::OK,
            &HeaderMap::new(),
            axum::body::Body::empty(),
            &ServedBy::of(&flight),
        );
        assert_eq!(
            response.headers().get(ROUTE_MODEL_HEADER).unwrap(),
            "claude-opus-5"
        );
    }

    /// `downstream_headers` replaces the map wholesale. If ours were added at a
    /// call site rather than inside `build_response`, this is what would catch
    /// it — the upstream's own headers must survive alongside, not instead.
    #[tokio::test]
    async fn the_route_header_survives_the_downstream_filter() {
        let mut upstream = HeaderMap::new();
        upstream.insert("content-type", "application/json".parse().unwrap());

        let flight = InFlight::begin(
            TENANT,
            "k_ab",
            "tl_ab",
            "POST",
            "/v1/messages",
            &HeaderMap::new(),
        );
        let response = build_response(
            StatusCode::OK,
            &upstream,
            axum::body::Body::empty(),
            &ServedBy::of(&flight),
        );
        assert_eq!(
            response
                .headers()
                .get("content-type")
                .map(|v| v.to_str().unwrap()),
            Some("application/json"),
            "the upstream's headers must survive alongside ours"
        );
        assert!(response.headers().contains_key(ROUTE_MODEL_HEADER));
    }

    /// Absent rather than empty. A client reading `x-tuneloop-task-type: ""`
    /// would have to know that the empty string means "never classified",
    /// which is exactly the kind of thing `Pin`'s own encoding refuses to do.
    #[tokio::test]
    async fn a_turn_nothing_classified_sends_no_task_type_header() {
        let flight = InFlight::begin(
            TENANT,
            "k_ab",
            "tl_ab",
            "POST",
            "/v1/messages",
            &HeaderMap::new(),
        );
        assert!(ServedBy::of(&flight).task_type.is_none());

        let response = build_response(
            StatusCode::OK,
            &HeaderMap::new(),
            axum::body::Body::empty(),
            &ServedBy::of(&flight),
        );
        assert!(!response.headers().contains_key(TASK_TYPE_HEADER));
    }

    // --- two organizations in one process ----------------------------------
    //
    // The failure with the worst consequences this repo can have: a key
    // resolving to the wrong organization. It does not 500, it does not log,
    // and what it does instead is serve one customer's conversation through
    // another customer's credential and bill it to them. Nothing before this
    // milestone could catch it, because there was one of everything.
    //
    // These go through `router()` rather than calling handlers, because the
    // thing being asserted lives in the extractor -- a test that constructs an
    // `ApiKey` by hand and hands it to a function has already made the decision
    // it is supposed to be checking.

    const ALPHA_KEY: &str = "tl_sk_alpha_org";
    const BETA_KEY: &str = "tl_sk_beta_org";

    /// Two organizations that serve different models, so "which registry
    /// answered" is a question with a visible answer.
    fn beta_registry() -> Registry {
        let providers = tuneloop_core::config::Config::from_yaml(
            r#"
providers:
  - id: zai
    wire: anthropic_messages
    base_url: https://api.z.ai/api/anthropic
    models: [glm-5.3]
"#,
            "test",
        )
        .expect("parses")
        .resolve(&|_| Ok("beta-credential".to_string()))
        .expect("resolves");
        Registry::build(providers).expect("builds")
    }

    fn two_org_keys() -> KeySet {
        let keys = KeySet::default();
        let identity = |raw: &str, org: &str| {
            (
                tuneloop_core::keys::hash_hex(raw),
                tuneloop_core::keys::KeyIdentity {
                    org_id: org.to_string(),
                    key_id: format!("k_{org}"),
                    prefix: tuneloop_core::keys::prefix_of(raw),
                    expires_at_ms: None,
                },
            )
        };
        keys.replace([
            identity(ALPHA_KEY, "org_alpha"),
            identity(BETA_KEY, "org_beta"),
        ]);
        keys
    }

    /// One gateway, two tenants, one shared set of tables -- which is the real
    /// deployment shape and the one an isolation bug hides in. The pin table,
    /// the prefix table and the health memo are all *shared*; what keeps the
    /// two apart is that every key built from them carries a tenant.
    fn two_org_app(pins: Arc<dyn PinTable>, health: Arc<LocalHealth>) -> Router {
        let orgs = Orgs::default();
        orgs.set(
            "org_alpha",
            crate::orgs::OrgState::Live(Arc::new(org_runtime(
                branch_registry(),
                Some(branch_lists()),
            ))),
        );
        orgs.set(
            "org_beta",
            crate::orgs::OrgState::Live(Arc::new(org_runtime(beta_registry(), None))),
        );
        router(AppState {
            orgs,
            pins,
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: two_org_keys(),
            capture: None,
            health,
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        })
    }

    async fn models_via(app: Router, key: &str) -> serde_json::Value {
        use tower::ServiceExt;
        let response = app
            .oneshot(
                http::Request::builder()
                    .uri("/v1/models")
                    .header(GATEWAY_KEY_HEADER, key)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .expect("the router answers");
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&body).expect("json")
    }

    #[tokio::test]
    async fn a_key_reaches_its_own_organizations_registry_and_no_other() {
        let ids = |listing: &serde_json::Value| -> Vec<String> {
            listing["data"]
                .as_array()
                .expect("a list")
                .iter()
                .map(|entry| entry["id"].as_str().unwrap().to_string())
                .collect()
        };

        let pins: Arc<dyn PinTable> = Arc::new(tuneloop_core::pin::LocalPins::new());
        let health = Arc::new(LocalHealth::new());

        let alpha = ids(&models_via(two_org_app(pins.clone(), health.clone()), ALPHA_KEY).await);
        let beta = ids(&models_via(two_org_app(pins, health), BETA_KEY).await);

        assert!(alpha.contains(&"claude-opus-5".to_string()), "{alpha:?}");
        assert!(
            !alpha.contains(&"glm-5.3".to_string()),
            "alpha must not be able to see, let alone reach, beta's models: {alpha:?}"
        );
        assert_eq!(beta, vec!["glm-5.3".to_string()]);
    }

    /// The listing says how much a model holds when its config declares it, so
    /// a caller sizing its own context (task replay's history) needn't guess;
    /// a model that declares nothing says nothing, rather than a number we
    /// don't know.
    #[tokio::test]
    async fn a_listed_model_carries_its_window_when_it_declares_one() {
        let orgs = Orgs::default();
        orgs.set(
            "org_alpha",
            crate::orgs::OrgState::Live(Arc::new(org_runtime(windowed_registry(), None))),
        );
        let app = router(AppState {
            orgs,
            pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: two_org_keys(),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let listing = models_via(app, ALPHA_KEY).await;
        let entry = |id: &str| {
            listing["data"]
                .as_array()
                .expect("a list")
                .iter()
                .find(|e| e["id"] == id)
                .cloned()
                .unwrap_or_else(|| panic!("{id} is listed: {listing}"))
        };
        assert_eq!(entry("claude-haiku-4-5")["max_input_tokens"], 20000);
        assert!(
            entry("claude-opus-5").get("max_input_tokens").is_none(),
            "undeclared is unknown, not a default: {listing}"
        );
    }

    #[tokio::test]
    async fn a_pin_one_organization_wrote_is_invisible_to_another() {
        // The same session id in both requests, deliberately. Two developers at
        // two companies can absolutely be on `sess-a` at the same time, and the
        // only thing standing between them is the tenant in the pin key.
        let (pins, _) = held_on_haiku_for("org_alpha").await;
        let pins: Arc<dyn PinTable> = Arc::new(pins);
        let health = Arc::new(LocalHealth::new());

        let (status, alpha) = get_route_with(
            two_org_app(pins.clone(), health.clone()),
            "session_id=sess-a",
            &[(GATEWAY_KEY_HEADER, ALPHA_KEY)],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(alpha["model"], "claude-haiku-4-5");

        let (status, beta) = get_route_with(
            two_org_app(pins, health),
            "session_id=sess-a",
            &[(GATEWAY_KEY_HEADER, BETA_KEY)],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            beta["state"], "no_decision",
            "beta asked about its own `sess-a` and was told about alpha's: {beta}"
        );
    }

    /// The same pin fixture as `held_on_haiku`, for a tenant the caller names.
    async fn held_on_haiku_for(org_id: &str) -> (tuneloop_core::pin::LocalPins, HeaderMap) {
        let mut headers = HeaderMap::new();
        headers.insert("x-claude-code-session-id", "sess-a".parse().unwrap());
        let pins = tuneloop_core::pin::LocalPins::new();
        let flight = InFlight::begin(org_id, "k_ab", "tl_ab", "POST", "/v1/messages", &headers);
        pins.write(
            &PinKey::new(org_id, &flight.lineage),
            &tuneloop_core::pin::Pin {
                model: "claude-haiku-4-5".to_string(),
                signals: Default::default(),
                context_tokens: None,
                recheck: None,
            },
            5 * 60 * 1000,
            flight.received_at_ms,
        )
        .await
        .unwrap();
        (pins, headers)
    }

    #[tokio::test]
    async fn one_organizations_rate_limit_does_not_take_the_other_down() {
        // The memo is one table shared by every tenant, so this is the assertion
        // that its key is doing the work: alpha walks into a 429 on
        // `claude-opus-5`, and beta -- who happens to serve the same model id
        // through its own provider and its own account -- must not inherit the
        // cooldown.
        let health = Arc::new(LocalHealth::new());
        let now = now_ms();
        health.mark_down(
            &HealthKey::new("org_alpha", CredentialScope::Shared, "claude-opus-5"),
            now,
            60_000,
        );

        let registry = branch_registry();
        let down_for = |org_id: &str| {
            let models = RegistryModels::new(
                &registry,
                org_id,
                Wire::AnthropicMessages,
                health.as_ref(),
                None,
            );
            models
                .look_up("claude-opus-5")
                .map(|facts| facts.down)
                .expect("the model resolves in this registry")
        };

        assert!(down_for("org_alpha"), "alpha just saw it refuse");
        assert!(
            !down_for("org_beta"),
            "beta shares a process with alpha and nothing else"
        );
    }

    #[tokio::test]
    async fn a_key_whose_organization_has_nothing_to_serve_gets_503_not_401() {
        use tower::ServiceExt;

        let orgs = Orgs::default();
        orgs.set(
            "org_alpha",
            crate::orgs::OrgState::Broken {
                wanted: Some(4),
                error: "rule 2's `models` names `glm-5.3`, which no provider serves".into(),
            },
        );
        let app = router(AppState {
            orgs,
            pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: two_org_keys(),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let response = app
            .oneshot(
                http::Request::builder()
                    .uri("/v1/models")
                    .header(GATEWAY_KEY_HEADER, ALPHA_KEY)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .expect("the router answers");

        // Not a 401. The caller's key is fine and re-minting it would not help;
        // what is broken is on our side, and a harness is right to retry a 503
        // where it is right to give up on a 401.
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&body).expect("json");
        assert!(
            body["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .contains("glm-5.3"),
            "the reason has to reach whoever can act on it: {body}"
        );
    }

    #[tokio::test]
    async fn healthz_says_how_many_organizations_are_refusing_without_naming_one() {
        use tower::ServiceExt;

        let orgs = Orgs::default();
        orgs.set(
            "org_alpha",
            crate::orgs::OrgState::Live(Arc::new(org_runtime(branch_registry(), None))),
        );
        orgs.set(
            "org_beta",
            crate::orgs::OrgState::Stale {
                runtime: Arc::new(org_runtime(beta_registry(), None)),
                wanted: Some(9),
                since_ms: 0,
            },
        );
        orgs.set(
            "org_gamma",
            crate::orgs::OrgState::Broken {
                wanted: None,
                error: "nothing published".into(),
            },
        );
        let app = router(AppState {
            orgs,
            pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build(),
            keys: two_org_keys(),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let response = app
            .oneshot(
                http::Request::builder()
                    .uri("/healthz")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .expect("the router answers");
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&body).expect("json");

        assert_eq!(body["orgs_serving"], 2, "live and stale both serve: {body}");
        assert_eq!(
            body["orgs_stale"], 1,
            "a rollback is invisible without this number: {body}"
        );
        assert_eq!(body["orgs_refusing"], 1, "{body}");
        assert_eq!(body["status"], "degraded");

        // The same invariant R0 established for the health memo, restated for
        // the thing this milestone added: counts, never names.
        let rendered = body.to_string();
        for named in ["org_alpha", "org_beta", "org_gamma", "glm-5.3"] {
            assert!(
                !rendered.contains(named),
                "`/healthz` takes no gateway key and must name nothing: {rendered}"
            );
        }
    }

    // --- custom providers (docs/internal/custom-providers.md) ------------------------

    /// What a stub gateway saw of each request: path, headers and body.
    type Seen = Arc<std::sync::Mutex<Vec<(String, HeaderMap, serde_json::Value)>>>;

    /// A stub gateway at `127.0.0.1` answering both wires, and an app serving
    /// one custom provider at it, compiled from `provider` (YAML with `{url}`
    /// for the stub's address) through the real compiler.
    async fn custom_app(
        provider: &str,
        reach: crate::client::CustomReach,
    ) -> (Router, Seen, tokio::task::JoinHandle<std::io::Result<()>>) {
        let seen: Seen = Arc::default();
        let record = |seen: Seen, reply: serde_json::Value| {
            move |uri: http::Uri, headers: HeaderMap, body: Bytes| {
                let seen = seen.clone();
                let reply = reply.clone();
                async move {
                    let body = serde_json::from_slice(&body).unwrap_or_default();
                    seen.lock()
                        .unwrap()
                        .push((uri.path().to_string(), headers, body));
                    axum::Json(reply)
                }
            }
        };
        let stub = Router::new()
            .route(
                "/gw/v1/messages",
                post(record(
                    seen.clone(),
                    serde_json::json!({
                        "id": "msg_1", "type": "message", "role": "assistant",
                        "content": [], "stop_reason": "end_turn",
                        "usage": {"input_tokens": 1, "output_tokens": 1},
                    }),
                )),
            )
            .route(
                "/gw/v1/responses",
                post(record(
                    seen.clone(),
                    serde_json::json!({
                        "id": "resp_1", "object": "response", "status": "completed",
                        "output": [], "usage": {"input_tokens": 1, "output_tokens": 1},
                    }),
                )),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let yaml = provider.replace("{url}", &format!("http://127.0.0.1:{port}/gw"));
        let document = tuneloop_core::validate::parse_source(&yaml).expect("yaml");
        let compiled = tuneloop_core::compile::compile(document).expect("compiles");
        let config = tuneloop_core::config::Config::from_json(compiled.document).unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("sk-gateway".to_string()))
            .unwrap();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build_with(reach),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        (app, seen, server)
    }

    const LITELLM_PROVIDER: &str = "
providers:
  - id: litellm
    type: custom
    base_url: '{url}'
    credential: {kind: api_key, key: {nonce: '00', ciphertext: '00'}}
    headers: {x-litellm-include-cost-in-streaming-usage: 'true'}
    wires: [anthropic_messages, openai_responses]
    models:
      - id: opus
        upstream_id: bedrock/us.anthropic.claude-opus-4-7
        body: {disable_fallbacks: true}
";

    async fn send(app: &Router, path: &str, body: serde_json::Value) -> StatusCode {
        use tower::ServiceExt;
        let request = http::Request::builder()
            .method("POST")
            .uri(path)
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("authorization", "Bearer sk-ant-oat01-the-developers-own")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        app.clone().oneshot(request).await.unwrap().status()
    }

    /// A Claude Code turn and a Codex turn each reach the gateway on their own
    /// wire, untranslated, under its name for the model, with its key as a
    /// bearer token, its fixed header, and the model's fixed fields.
    #[tokio::test]
    async fn a_custom_provider_is_sent_each_wire_as_its_author_configured() {
        let (app, seen, server) =
            custom_app(LITELLM_PROVIDER, crate::client::CustomReach::Any).await;
        let messages = serde_json::json!({
            "model": "litellm/opus", "max_tokens": 16,
            "messages": [{"role": "user", "content": "hi"}],
        });
        let responses = serde_json::json!({
            "model": "litellm/opus", "stream": false, "input": "hi",
            "disable_fallbacks": false,
        });
        assert_eq!(send(&app, "/v1/messages", messages).await, StatusCode::OK);
        assert_eq!(
            send(&app, "/v1/responses", responses.clone()).await,
            StatusCode::OK
        );

        let seen = seen.lock().unwrap();
        let paths: Vec<&str> = seen.iter().map(|(path, ..)| path.as_str()).collect();
        assert_eq!(paths, ["/gw/v1/messages", "/gw/v1/responses"]);
        for (_, headers, body) in seen.iter() {
            assert_eq!(
                headers["authorization"], "Bearer sk-gateway",
                "its key, not the caller's"
            );
            assert!(headers.get("x-api-key").is_none());
            assert_eq!(headers["x-litellm-include-cost-in-streaming-usage"], "true");
            assert_eq!(body["model"], "bedrock/us.anthropic.claude-opus-4-7");
            assert_eq!(body["disable_fallbacks"], true, "over the client's own");
        }
        assert_eq!(
            seen[1].2["input"], responses["input"],
            "the rest is the client's"
        );
        drop(seen);
        server.abort();
    }

    #[tokio::test]
    async fn a_custom_provider_sends_its_key_in_the_header_it_names() {
        let provider = LITELLM_PROVIDER.replace(
            "    wires:",
            "    auth_header: x-litellm-api-key\n    wires:",
        );
        let (app, seen, server) = custom_app(&provider, crate::client::CustomReach::Any).await;
        let body = serde_json::json!({"model": "litellm/opus", "input": "hi", "stream": false});
        assert_eq!(send(&app, "/v1/responses", body).await, StatusCode::OK);
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].1["x-litellm-api-key"], "sk-gateway");
        assert!(seen[0].1.get("authorization").is_none());
        drop(seen);
        server.abort();
    }

    #[tokio::test]
    async fn a_custom_providers_auth_header_is_redacted_in_captured_headers() {
        use axum::routing::post;
        use http_body_util::BodyExt;
        use tower::ServiceExt;

        let stub = Router::new().route(
            "/gw/v1/responses",
            post(|| async {
                (
                    [(
                        http::header::HeaderName::from_static("x-litellm-api-key"),
                        http::HeaderValue::from_static("upstream-echoed-secret"),
                    )],
                    axum::Json(serde_json::json!({
                        "id": "resp_1", "object": "response", "status": "completed",
                        "output": [], "usage": {"input_tokens": 1, "output_tokens": 1},
                    })),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let provider = LITELLM_PROVIDER.replace(
            "    wires:",
            "    auth_header: x-litellm-api-key\n    wires:",
        );
        let yaml = provider.replace("{url}", &format!("http://127.0.0.1:{port}/gw"));
        let document = tuneloop_core::validate::parse_source(&yaml).expect("yaml");
        let compiled = tuneloop_core::compile::compile(document).expect("compiles");
        let config = tuneloop_core::config::Config::from_json(compiled.document).unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("sk-gateway".to_string()))
            .unwrap();
        let (capture, mut records) = crate::capture::for_test();
        let app = router(AppState {
            orgs: one_org(config.registry(providers).unwrap(), None),
            pins: Arc::new(tuneloop_core::pin::LocalPins::default()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build_with(crate::client::CustomReach::Any),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: Some(capture),
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });

        let body = serde_json::json!({"model": "litellm/opus", "input": "hi", "stream": false});
        let request = http::Request::builder()
            .method("POST")
            .uri("/v1/responses")
            .header(GATEWAY_KEY_HEADER, TEST_KEY)
            .header("X-LiteLLM-API-Key", "sk-client-secret-value")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let _ = response.into_body().collect().await.unwrap();

        let captured = tokio::time::timeout(Duration::from_secs(2), records.recv())
            .await
            .expect("capture record")
            .expect("channel open");
        let req_val = &captured.in_flight.request_headers["x-litellm-api-key"];
        assert!(
            !req_val.contains("sk-client-secret-value") && req_val.contains("redacted"),
            "request auth_header leaked: {req_val}"
        );
        let resp_val = &captured.response_headers["x-litellm-api-key"];
        assert!(
            !resp_val.contains("upstream-echoed-secret") && resp_val.contains("redacted"),
            "response auth_header leaked: {resp_val}"
        );
        server.abort();
    }

    /// On a hosted gateway a custom address is held to public https://, so a
    /// tenant cannot point it at this gateway's own network. Refused before
    /// anything is sent.
    #[tokio::test]
    async fn a_hosted_gateway_refuses_a_custom_provider_on_a_private_address() {
        let (app, seen, server) =
            custom_app(LITELLM_PROVIDER, crate::client::CustomReach::Public).await;
        let body = serde_json::json!({"model": "litellm/opus", "input": "hi", "stream": false});
        assert_eq!(
            send(&app, "/v1/responses", body).await,
            StatusCode::FORBIDDEN
        );
        assert!(seen.lock().unwrap().is_empty(), "nothing went upstream");
        server.abort();
    }

    // --- /internal/custom/fetch ---------------------------------------------

    async fn fetch_via(
        reach: crate::client::CustomReach,
        body: serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        use tower::ServiceExt;
        let app = router(AppState {
            orgs: Orgs::default(),
            pins: Arc::new(tuneloop_core::pin::LocalPins::new()),
            prefixes: Arc::new(tuneloop_core::cache::LocalTable::default()),
            client: crate::client::build_with(reach),
            keys: KeySet::for_tests(TEST_KEY, TENANT),
            capture: None,
            health: Arc::new(LocalHealth::new()),
            validator_token: TEST_VALIDATOR_TOKEN.into(),
            blobs: None,
        });
        let request = http::Request::builder()
            .method(Method::POST)
            .uri("/internal/custom/fetch")
            .header(
                http::header::AUTHORIZATION,
                format!("Bearer {TEST_VALIDATOR_TOKEN}"),
            )
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    /// A stub LiteLLM whose `/model/info` answers only its own key, and
    /// records the headers it was sent.
    async fn listing_stub() -> (u16, Seen, tokio::task::JoinHandle<std::io::Result<()>>) {
        let seen: Seen = Arc::default();
        let record = seen.clone();
        let stub = Router::new().route(
            "/gw/model/info",
            get(move |headers: HeaderMap| {
                let record = record.clone();
                async move {
                    let authorized = headers
                        .get("authorization")
                        .is_some_and(|v| v == "Bearer sk-litellm");
                    record.lock().unwrap().push((
                        "/gw/model/info".into(),
                        headers,
                        serde_json::Value::Null,
                    ));
                    if !authorized {
                        return (
                            StatusCode::UNAUTHORIZED,
                            axum::Json(serde_json::json!({"error": "no"})),
                        );
                    }
                    (
                        StatusCode::OK,
                        axum::Json(serde_json::json!({"data": [{"model_name": "gpt-6-luna"}]})),
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });
        (port, seen, server)
    }

    #[tokio::test]
    async fn a_custom_gateways_list_is_read_with_its_key_and_headers() {
        let (port, seen, server) = listing_stub().await;
        let (status, body) = fetch_via(
            crate::client::CustomReach::Any,
            serde_json::json!({
                "base_url": format!("http://127.0.0.1:{port}/gw"),
                "path": "/model/info",
                "api_key": "sk-litellm",
                "headers": {"x-litellm-include-cost-in-streaming-usage": "true"},
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["status"], 200);
        assert_eq!(body["body"]["data"][0]["model_name"], "gpt-6-luna");
        assert_eq!(body["problem"], serde_json::Value::Null);
        assert_eq!(
            seen.lock().unwrap()[0].1["x-litellm-include-cost-in-streaming-usage"],
            "true"
        );

        let (_, unkeyed) = fetch_via(
            crate::client::CustomReach::Any,
            serde_json::json!({"base_url": format!("http://127.0.0.1:{port}/gw"), "path": "/model/info"}),
        )
        .await;
        assert_eq!(
            unkeyed["status"], 401,
            "the gateway's own refusal, handed back"
        );
        server.abort();
    }

    /// The list call is the same exposure as a request, under the same rule.
    #[tokio::test]
    async fn a_hosted_gateway_will_not_list_a_custom_provider_on_a_private_address() {
        let (port, seen, server) = listing_stub().await;
        let (status, body) = fetch_via(
            crate::client::CustomReach::Public,
            serde_json::json!({
                "base_url": format!("http://127.0.0.1:{port}/gw"),
                "path": "/model/info",
                "api_key": "sk-litellm",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["status"], serde_json::Value::Null);
        assert!(
            body["problem"]
                .as_str()
                .unwrap()
                .contains(crate::client::CustomReach::VARIABLE),
            "{body}"
        );
        assert!(seen.lock().unwrap().is_empty(), "nothing was sent");
        server.abort();
    }

    #[tokio::test]
    async fn a_list_call_is_held_to_what_publish_accepts() {
        let (status, body) = fetch_via(
            crate::client::CustomReach::Any,
            serde_json::json!({"base_url": "ftp://gateway.example", "path": "/v1/models"}),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(
            body["error"].as_str().unwrap().contains("base_url"),
            "{body}"
        );

        let (status, _) = fetch_via(
            crate::client::CustomReach::Any,
            serde_json::json!({"base_url": "https://gateway.example", "path": "v1/models"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, body) = fetch_via(
            crate::client::CustomReach::Any,
            serde_json::json!({
                "base_url": "https://gateway.example",
                "path": "/v1/models",
                "headers": {"authorization": "Bearer sneaky"},
            }),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    }
}
