//! Header hygiene on the way upstream.
//!
//! Everything the client sent is forwarded except what we must not forward, and
//! the exceptions are the whole point: `anthropic-beta`, `anthropic-version`,
//! `user-agent`, `x-app` and the `x-claude-code-*` session headers all carry
//! signal we need, so the default is to pass a header through untouched.
//!
//! Two categories are removed. Hop-by-hop headers describe *this* connection
//! and are meaningless on the next one. The never-forward list is either
//! headers we compute (`host`, `content-length`) or credentials we replace, and
//! a client must not be able to override those by sending its own.

use http::header::{HeaderMap, HeaderName, HeaderValue};
use tuneloop_core::capability::{Capabilities, LONG_CONTEXT_BETA};
use tuneloop_core::config::{Credential, Wire};

/// Headers scoped to a single connection (RFC 9110 §7.6.1).
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// How the upstream request gets its credential.
pub enum CredentialPlan<'a> {
    /// Substitute the provider's credential, dropping whatever the caller sent.
    Provider(&'a Credential),
    /// The same, with an API key sent as `Authorization: Bearer` whatever the
    /// wire. See `Provider::bearer_auth`.
    ProviderBearer(&'a Credential),
    /// The same, with an API key sent as itself in the named header. See
    /// `Provider::auth_header`.
    ProviderHeader(&'a Credential, &'a str),
    /// Forward the caller's own `Authorization` untouched and attach nothing.
    ///
    /// Only `Authorization` is forwarded. `x-api-key` deliberately is not: a
    /// developer may be carrying the gateway key there, and forwarding a
    /// gateway key to a provider would be a credential leak rather than a
    /// feature.
    ForwardClient,
}

/// Headers a client can never place on the upstream request.
///
/// `accept-encoding` is dropped so the upstream answers in identity encoding.
/// That costs some bytes on a link that is usually cheap, and buys an
/// invariant worth more: the bytes we relay and the bytes we capture are the
/// same plaintext bytes, with no decompression step anywhere and no risk of an
/// upstream buffering a compressed SSE stream and hurting time-to-first-token.
const NEVER_FORWARD: &[&str] = &[
    "host",
    "content-length",
    "accept-encoding",
    "authorization",
    "x-api-key",
    "x-goog-api-key",
    "api-key",
    // Ours, and meaningless upstream.
    "x-tuneloop-key",
];

const ANTHROPIC_VERSION: &str = "anthropic-version";
/// The account a ChatGPT token belongs to, which Codex sends beside it.
const CHATGPT_ACCOUNT: &str = "chatgpt-account-id";
/// The only version Anthropic has published, and what its SDKs send.
const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";

/// Prefixes a client can never set: these are computed by the SigV4 signer.
const NEVER_FORWARD_PREFIXES: &[&str] = &["x-amz-"];

fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
}

fn is_never_forward(name: &str) -> bool {
    NEVER_FORWARD.contains(&name)
        || NEVER_FORWARD_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

/// Build the upstream header map from the client's, then attach our credential.
///
/// Note that headers named in the client's own `Connection:` value are dropped
/// too — that field lists further headers scoped to that connection, and
/// forwarding one is a request-smuggling foothold.
///
/// `capabilities` belongs to the model this request is actually going to, which
/// on a routed request is the one the router picked and not the one the client
/// named. It is read for exactly one thing today — see
/// [`drop_betas`] — and the removal happens here rather than at the
/// capture site on purpose: the record must keep saying what the *client* sent,
/// or the evidence that a beta was ever asked for disappears along with it.
pub fn upstream_headers(
    inbound: &HeaderMap,
    plan: CredentialPlan<'_>,
    wire: Wire,
    capabilities: &Capabilities,
) -> HeaderMap {
    let connection_scoped = connection_scoped_names(inbound);
    let forwarding = matches!(plan, CredentialPlan::ForwardClient);

    let mut out = HeaderMap::with_capacity(inbound.len() + 2);
    for (name, value) in inbound {
        let lower = name.as_str().to_ascii_lowercase();
        // The headers whose treatment the plan changes: the caller's
        // credential, and the ChatGPT account Codex names beside it, which
        // travels with that credential and to nobody it is not sent to.
        if lower == "authorization" || lower == CHATGPT_ACCOUNT {
            if forwarding {
                out.append(name.clone(), value.clone());
            }
            continue;
        }
        if is_hop_by_hop(&lower) || is_never_forward(&lower) || connection_scoped.contains(&lower) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }

    // Gated on the wire because `anthropic-beta` only means anything on it, and
    // on the wire rather than the transport because Bedrock speaks it too. On
    // that path the header is already inert -- `bedrock::betas_for` rebuilds the
    // list into the body from a strict allowlist that does not carry this beta,
    // and Bedrock reads the body -- so this is belt and braces there and the
    // actual fix on the direct Anthropic path, which forwards the header as sent.
    if wire == Wire::AnthropicMessages && capabilities.declines_long_context() {
        drop_betas(&mut out, |beta| beta == LONG_CONTEXT_BETA);
    }

    match plan {
        CredentialPlan::Provider(credential) => apply_credential(
            &mut out,
            credential,
            match wire {
                Wire::AnthropicMessages => WireAuth::AnthropicKey,
                Wire::GeminiGenerateContent => WireAuth::GoogleKey,
                Wire::OpenaiResponses | Wire::OpenaiChatCompletions => WireAuth::Bearer,
            },
        ),
        CredentialPlan::ProviderBearer(credential) => {
            apply_credential(&mut out, credential, WireAuth::Bearer)
        }
        CredentialPlan::ProviderHeader(Credential::ApiKey(key), name) => {
            if let (Ok(name), Ok(mut value)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(key),
            ) {
                value.set_sensitive(true);
                out.insert(name, value);
            }
        }
        // Only an API key has a header of its own to go in.
        CredentialPlan::ProviderHeader(..) => {}
        CredentialPlan::ForwardClient => {}
    }
    out
}

/// A provider's fixed headers, each over any the client sent by that name.
/// See `Provider::headers`; the compiler has refused a name that would carry
/// a credential or frame the request.
pub fn apply_fixed(out: &mut HeaderMap, fixed: &std::collections::BTreeMap<String, String>) {
    for (name, value) in fixed {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            out.insert(name, value);
        }
    }
}

/// Give a request translated onto Anthropic's wire the version header its
/// client never sent.
///
/// Anthropic's API and Azure's `/anthropic` refuse a request without
/// `anthropic-version`, and a Responses client (Codex) has none to send. Only
/// translated requests: a client speaking Anthropic sends its own, and its
/// headers are relayed as they came. Bedrock reads the version from the body,
/// so the header is inert there.
pub fn ensure_anthropic_version(out: &mut HeaderMap) {
    if !out.contains_key(ANTHROPIC_VERSION) {
        out.insert(
            HeaderName::from_static(ANTHROPIC_VERSION),
            HeaderValue::from_static(DEFAULT_ANTHROPIC_VERSION),
        );
    }
}

/// Add `beta` to `anthropic-beta` unless it is already there, keeping every
/// other beta the client sent.
///
/// For a field the gateway itself writes into the body that only parses with
/// a beta: `thinking.block_binding` needs `thinking-binding-controls-2026-08-01`.
pub fn ensure_beta(out: &mut HeaderMap, beta: &str) {
    let name = HeaderName::from_static("anthropic-beta");
    let present: Vec<String> = out
        .get_all(&name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect();
    if present.iter().any(|seen| seen == beta) {
        return;
    }
    let mut all = present;
    all.push(beta.to_string());
    if let Ok(value) = HeaderValue::from_str(&all.join(",")) {
        out.insert(name, value);
    }
}

/// Remove the betas `refused` names from `anthropic-beta`, leaving every other.
///
/// Used for [`LONG_CONTEXT_BETA`] and for a provider's own `refused_betas`
/// (see `Provider::refused_betas`), which `app` applies once the provider is
/// known.
///
/// Anthropic refuses the whole request when a model is handed a beta it has no
/// variant for — "The long context beta is not yet available for this
/// subscription", which names the subscription and means the model: the same
/// 400 arrives on a plain API key, and never on Sonnet or Opus through either.
/// Claude Code attaches it for the life of a `[1m]` session, so a router free to
/// send a small turn to Haiku will do exactly that and be refused.
///
/// Surgical rather than dropping the header: a session carrying this one also
/// carries `fine-grained-tool-streaming`, `context-management` and others that
/// the model does support, and taking the list down with it would trade one 400
/// for a quieter set of broken features.
///
/// Absent is the common case and costs one scan with no allocation — the map is
/// only rebuilt once the beta is actually found.
pub fn drop_betas(out: &mut HeaderMap, refused: impl Fn(&str) -> bool) {
    let name = HeaderName::from_static("anthropic-beta");
    let carries = |value: &HeaderValue| {
        value
            .to_str()
            .is_ok_and(|text| text.split(',').any(|beta| refused(beta.trim())))
    };
    if !out.get_all(&name).iter().any(carries) {
        return;
    }

    let kept: Vec<HeaderValue> = out
        .get_all(&name)
        .iter()
        .filter_map(|value| match value.to_str() {
            // Not UTF-8, so it cannot be the beta being removed and is not ours
            // to rewrite. Forwarded exactly as it arrived.
            Err(_) => Some(value.clone()),
            Ok(text) => {
                let remaining = text
                    .split(',')
                    .map(str::trim)
                    .filter(|beta| !beta.is_empty() && !refused(beta))
                    .collect::<Vec<_>>()
                    .join(", ");
                // A header that held nothing else is dropped rather than sent
                // empty: `anthropic-beta: ` is not the same request as one with
                // no betas, and one upstream reading it as a malformed list is
                // a worse failure than the one being fixed.
                (!remaining.is_empty())
                    .then(|| HeaderValue::from_str(&remaining).ok())
                    .flatten()
            }
        })
        .collect();

    out.remove(&name);
    for value in kept {
        out.append(&name, value);
    }
}

/// The header names listed inside a `Connection:` header value.
fn connection_scoped_names(inbound: &HeaderMap) -> Vec<String> {
    inbound
        .get_all(http::header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .filter(|name| !name.is_empty())
        .collect()
}

/// Attach the provider's credential in the shape that provider expects.
///
/// `bearer` is decided by [`upstream_headers`] from the *wire format* by
/// default, not the transport: `x-api-key` versus `Authorization: Bearer` is a
/// property of the API being spoken, which is why a z.ai endpoint speaking
/// `anthropic_messages` wants the Anthropic header even though z.ai is not
/// Anthropic. A host that takes a bearer on Anthropic's wire too (Meta) says so
/// with `Provider::bearer_auth`.
///
/// AWS is deliberately absent: SigV4 derives `authorization` and the
/// `x-amz-*` set from the finished request, so signing happens after the body
/// is final rather than here.
#[derive(Clone, Copy)]
enum WireAuth {
    Bearer,
    AnthropicKey,
    GoogleKey,
}

fn apply_credential(headers: &mut HeaderMap, credential: &Credential, auth: WireAuth) {
    match (credential, auth) {
        (Credential::ApiKey(key), WireAuth::Bearer) => {
            if let Ok(value) = HeaderValue::from_str(&format!("Bearer {key}")) {
                insert_secret(headers, "authorization", value);
            }
        }
        (Credential::ApiKey(key), WireAuth::AnthropicKey) => {
            if let Ok(value) = HeaderValue::from_str(key) {
                insert_secret(headers, "x-api-key", value);
            }
        }
        (Credential::ApiKey(key), WireAuth::GoogleKey) => {
            if let Ok(value) = HeaderValue::from_str(key) {
                insert_secret(headers, "x-goog-api-key", value);
            }
        }
        // Bedrock signs later; None has nothing to attach.
        _ => {}
    }
}

fn insert_secret(headers: &mut HeaderMap, name: &'static str, mut value: HeaderValue) {
    value.set_sensitive(true);
    headers.insert(HeaderName::from_static(name), value);
}

/// Response headers on the way back to the client.
///
/// Only connection-scoped fields are removed. `content-length` survives here
/// for byte-for-byte relays; the streaming response wrapper removes it when it
/// adds synthesized pings.
pub fn downstream_headers(upstream: &HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::with_capacity(upstream.len());
    for (name, value) in upstream {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop(&lower) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(
                HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        map
    }

    fn names(map: &HeaderMap) -> Vec<String> {
        let mut out: Vec<String> = map.keys().map(|k| k.as_str().to_string()).collect();
        out.sort();
        out
    }

    /// A model that declares nothing, which is every model but one. Absent is
    /// permissive, so this is also what the default path does.
    fn unrestricted() -> Capabilities {
        Capabilities::default()
    }

    /// Haiku 4.5, as the shipped config annotates it: a 200K window and no 1M
    /// variant to be moved to.
    fn haiku() -> Capabilities {
        Capabilities {
            max_input_tokens: Some(200_000),
            ..Capabilities::default()
        }
    }

    fn betas(map: &HeaderMap) -> Vec<String> {
        map.get_all("anthropic-beta")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .map(|beta| beta.trim().to_string())
            .collect()
    }

    #[test]
    fn forwards_the_headers_that_carry_signal() {
        let inbound = headers(&[
            ("anthropic-version", "2023-06-01"),
            ("anthropic-beta", "context-management-2025-06-27"),
            ("user-agent", "claude-cli/2.1.233 (external, cli)"),
            ("x-app", "cli"),
            ("x-claude-code-session-id", "abc12345"),
            ("content-type", "application/json"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );

        for name in [
            "anthropic-version",
            "anthropic-beta",
            "user-agent",
            "x-app",
            "x-claude-code-session-id",
            "content-type",
        ] {
            assert!(out.contains_key(name), "dropped {name}: {:?}", names(&out));
        }
    }

    /// A Responses client (Codex) translated onto Azure's `/anthropic` sends
    /// no version of its own, and Azure refuses the request without one.
    #[test]
    fn a_translated_anthropic_request_gets_a_version_and_keeps_its_own() {
        let mut out = headers(&[("content-type", "application/json")]);
        ensure_anthropic_version(&mut out);
        assert_eq!(out["anthropic-version"], "2023-06-01");

        let mut own = headers(&[("anthropic-version", "2024-01-01")]);
        ensure_anthropic_version(&mut own);
        assert_eq!(own.get_all("anthropic-version").iter().count(), 1);
        assert_eq!(own["anthropic-version"], "2024-01-01");
    }

    #[test]
    fn a_beta_is_added_once_beside_the_clients_own() {
        let mut out = headers(&[("anthropic-beta", "interleaved-thinking-2025-05-14")]);
        ensure_beta(&mut out, "thinking-binding-controls-2026-08-01");
        ensure_beta(&mut out, "thinking-binding-controls-2026-08-01");
        assert_eq!(
            betas(&out),
            [
                "interleaved-thinking-2025-05-14",
                "thinking-binding-controls-2026-08-01"
            ]
        );
        let mut empty = headers(&[]);
        ensure_beta(&mut empty, "thinking-binding-controls-2026-08-01");
        assert_eq!(betas(&empty), ["thinking-binding-controls-2026-08-01"]);
    }

    #[test]
    fn drops_hop_by_hop_headers() {
        let inbound = headers(&[
            ("transfer-encoding", "chunked"),
            ("keep-alive", "timeout=5"),
            ("upgrade", "h2c"),
            ("te", "trailers"),
            ("content-type", "application/json"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(names(&out), vec!["content-type"]);
    }

    #[test]
    fn drops_headers_the_client_named_in_its_own_connection_header() {
        // `Connection: x-custom` means x-custom is scoped to that hop.
        // Forwarding it anyway is a request-smuggling foothold.
        let inbound = headers(&[
            ("connection", "x-custom, keep-alive"),
            ("x-custom", "secret-ish"),
            ("content-type", "application/json"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(names(&out), vec!["content-type"]);
    }

    #[test]
    fn strips_host_and_content_length_because_the_client_computes_them() {
        let inbound = headers(&[
            ("host", "localhost:4318"),
            ("content-length", "9999"),
            ("content-type", "application/json"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(names(&out), vec!["content-type"]);
    }

    #[test]
    fn strips_accept_encoding_so_the_bytes_we_relay_are_the_bytes_we_capture() {
        let inbound = headers(&[("accept-encoding", "gzip, deflate, br")]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert!(out.is_empty(), "{:?}", names(&out));
    }

    #[test]
    fn forwarding_keeps_the_callers_authorization_and_attaches_nothing() {
        // The subscription shape: an OAuth token that must reach Anthropic
        // exactly as sent, and a gateway key that must not.
        let inbound = headers(&[
            ("authorization", "Bearer sk-ant-oat01-USERS-OWN-TOKEN"),
            ("x-tuneloop-key", "tl_sk_gateway"),
            ("anthropic-beta", "oauth-2025-04-20"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::AnthropicMessages,
            &unrestricted(),
        );

        assert_eq!(
            out.get("authorization").unwrap(),
            "Bearer sk-ant-oat01-USERS-OWN-TOKEN"
        );
        assert!(out.get("x-api-key").is_none(), "nothing of ours attached");
        assert!(
            out.get("x-tuneloop-key").is_none(),
            "our key must not travel"
        );
        assert_eq!(
            out.get("anthropic-beta").unwrap(),
            "oauth-2025-04-20",
            "the OAuth capability must survive or the token is refused"
        );
    }

    /// Codex names the ChatGPT account beside its token. It travels with the
    /// token it belongs to, and to nobody the token is not sent to.
    #[test]
    fn the_chatgpt_account_travels_only_with_the_callers_token() {
        let inbound = headers(&[
            ("authorization", "Bearer chatgpt-token"),
            ("chatgpt-account-id", "acct_1"),
        ]);
        let forwarded = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::OpenaiResponses,
            &unrestricted(),
        );
        assert_eq!(forwarded.get("chatgpt-account-id").unwrap(), "acct_1");

        let ours = Credential::ApiKey("sk-org".to_string());
        let substituted = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&ours),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert!(substituted.get("chatgpt-account-id").is_none());
    }

    #[test]
    fn forwarding_still_refuses_to_carry_an_x_api_key() {
        // A developer may have the gateway key in x-api-key. Forwarding that
        // upstream would be a credential leak dressed as a feature.
        let inbound = headers(&[
            ("authorization", "Bearer users-own"),
            ("x-api-key", "tl_sk_gateway"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(out.get("authorization").unwrap(), "Bearer users-own");
        assert!(out.get("x-api-key").is_none());
    }

    #[test]
    fn the_clients_credential_never_reaches_the_upstream() {
        let inbound = headers(&[
            ("x-api-key", "tl_sk_gateway_key"),
            ("authorization", "Bearer tl_sk_gateway_key"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::ApiKey("sk-ant-real".into())),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        let sent = out.get("x-api-key").unwrap().to_str().unwrap();
        assert_eq!(sent, "sk-ant-real");
        assert!(
            out.get("authorization").is_none(),
            "the client's bearer token must not survive"
        );
    }

    #[test]
    fn anthropic_gets_x_api_key_and_openai_gets_a_bearer() {
        let credential = Credential::ApiKey("k".into());

        let anthropic = upstream_headers(
            &HeaderMap::new(),
            CredentialPlan::Provider(&credential),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(anthropic.get("x-api-key").unwrap(), "k");
        assert!(anthropic.get("authorization").is_none());

        let openai = upstream_headers(
            &HeaderMap::new(),
            CredentialPlan::Provider(&credential),
            Wire::OpenaiResponses,
            &unrestricted(),
        );
        assert_eq!(openai.get("authorization").unwrap(), "Bearer k");
        assert!(openai.get("x-api-key").is_none());
    }

    /// Meta's Messages endpoint takes a bearer token and nothing else.
    #[test]
    fn a_bearer_host_gets_its_key_as_a_bearer_on_anthropics_wire_too() {
        let credential = Credential::ApiKey("k".into());
        let out = upstream_headers(
            &HeaderMap::new(),
            CredentialPlan::ProviderBearer(&credential),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(out.get("authorization").unwrap(), "Bearer k");
        assert!(out.get("x-api-key").is_none());
    }

    #[test]
    fn bedrock_attaches_nothing_here_because_signing_happens_after_the_body_is_final() {
        let credential = Credential::Aws {
            access_key: "AKIA".into(),
            secret_key: "secret".into(),
            session_token: None,
            region: "us-east-1".into(),
        };
        let out = upstream_headers(
            &HeaderMap::new(),
            CredentialPlan::Provider(&credential),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert!(out.is_empty(), "{:?}", names(&out));
    }

    #[test]
    fn a_client_cannot_forge_the_signers_headers() {
        let inbound = headers(&[
            ("x-amz-date", "20260101T000000Z"),
            ("x-amz-security-token", "forged"),
            ("x-amz-content-sha256", "deadbeef"),
            ("content-type", "application/json"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(names(&out), vec!["content-type"]);
    }

    #[test]
    fn credential_values_are_marked_sensitive_so_they_stay_out_of_logs() {
        let out = upstream_headers(
            &HeaderMap::new(),
            CredentialPlan::Provider(&Credential::ApiKey("sk-ant-real".into())),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert!(out.get("x-api-key").unwrap().is_sensitive());
    }

    #[test]
    fn header_matching_is_case_insensitive() {
        let inbound = headers(&[
            ("HOST", "x"),
            ("Transfer-Encoding", "chunked"),
            ("X-Amz-Date", "y"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert!(out.is_empty(), "{:?}", names(&out));
    }

    #[test]
    fn repeated_headers_all_survive() {
        let inbound = headers(&[
            ("anthropic-beta", "one-2025-01-01"),
            ("anthropic-beta", "two-2025-01-01"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert_eq!(out.get_all("anthropic-beta").iter().count(), 2);
    }

    /// The exact list Claude Code sent on request `179001823424156ef0053`, a
    /// `tuneloop-auto[1m]` session's first real turn. It routed to t1 and came
    /// back 400 "The long context beta is not yet available for this
    /// subscription"; the turn itself was trivial and well inside 200K, so the
    /// beta was the only thing wrong with it.
    const AS_CLAUDE_CODE_SENT_IT: &str = "claude-code-20250219,oauth-2025-04-20,\
        context-1m-2025-08-07,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,\
        thinking-token-count-2026-05-13,context-management-2025-06-27,\
        prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,\
        mid-conversation-tool-changes-2026-07-01,advisor-tool-2026-03-01,\
        effort-2025-11-24,structured-outputs-2025-12-15";

    #[test]
    fn the_1m_beta_comes_off_a_model_whose_window_is_smaller() {
        let inbound = headers(&[("anthropic-beta", AS_CLAUDE_CODE_SENT_IT)]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::AnthropicMessages,
            &haiku(),
        );
        assert!(
            !betas(&out).contains(&LONG_CONTEXT_BETA.to_string()),
            "still carrying the beta that 400s: {:?}",
            betas(&out)
        );
    }

    #[test]
    fn every_other_beta_survives_the_removal() {
        let inbound = headers(&[("anthropic-beta", AS_CLAUDE_CODE_SENT_IT)]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::AnthropicMessages,
            &haiku(),
        );
        let kept = betas(&out);
        // One removed, twelve untouched -- the removal is surgical, not a drop
        // of the whole list.
        assert_eq!(kept.len(), 12, "{kept:?}");
        for beta in [
            "claude-code-20250219",
            "oauth-2025-04-20",
            "effort-2025-11-24",
        ] {
            assert!(kept.contains(&beta.to_string()), "lost {beta}: {kept:?}");
        }
    }

    /// The polarity rule, on the path that matters most. Sonnet, Opus and Fable
    /// declare no window, and a request that reaches one of them must arrive
    /// with the beta intact or `[1m]` stops meaning anything at all.
    #[test]
    fn a_model_that_declares_no_window_keeps_the_beta() {
        let inbound = headers(&[("anthropic-beta", AS_CLAUDE_CODE_SENT_IT)]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::AnthropicMessages,
            &unrestricted(),
        );
        assert!(betas(&out).contains(&LONG_CONTEXT_BETA.to_string()));
    }

    /// Azure AI Foundry, 2026-10-08: of the betas Claude Code sends it 400s on
    /// `advisor-tool-2026-03-01` alone, naming it. Only that one goes.
    #[test]
    fn a_provider_refused_beta_goes_and_the_rest_stay() {
        let mut out = headers(&[(
            "anthropic-beta",
            "claude-code-20250219,advisor-tool-2026-03-01,effort-2025-11-24",
        )]);
        drop_betas(&mut out, |beta| beta == "advisor-tool-2026-03-01");
        assert_eq!(
            betas(&out),
            ["claude-code-20250219", "effort-2025-11-24"].map(String::from)
        );
    }

    #[test]
    fn the_header_goes_entirely_when_it_held_nothing_else() {
        let inbound = headers(&[("anthropic-beta", LONG_CONTEXT_BETA)]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::AnthropicMessages,
            &haiku(),
        );
        assert!(
            !out.contains_key("anthropic-beta"),
            "left an empty header behind: {:?}",
            out.get("anthropic-beta")
        );
    }

    /// A client may split the list across several headers, and the one carrying
    /// the beta is not necessarily the first.
    #[test]
    fn the_beta_is_found_whichever_header_carries_it() {
        let inbound = headers(&[
            ("anthropic-beta", "oauth-2025-04-20"),
            ("anthropic-beta", "context-1m-2025-08-07, effort-2025-11-24"),
        ]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::ForwardClient,
            Wire::AnthropicMessages,
            &haiku(),
        );
        assert_eq!(betas(&out), vec!["oauth-2025-04-20", "effort-2025-11-24"]);
    }

    /// Nothing to do on a wire that has no such header. Gated rather than
    /// merely inert so the intent survives someone adding an OpenAI-side beta.
    #[test]
    fn a_non_anthropic_wire_is_left_alone() {
        let inbound = headers(&[("anthropic-beta", AS_CLAUDE_CODE_SENT_IT)]);
        let out = upstream_headers(
            &inbound,
            CredentialPlan::Provider(&Credential::None),
            Wire::OpenaiResponses,
            &haiku(),
        );
        assert!(betas(&out).contains(&LONG_CONTEXT_BETA.to_string()));
    }
}
