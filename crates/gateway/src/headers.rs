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
use tuneloop_core::config::{Credential, Transport, Wire};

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
    "api-key",
    // Ours, and meaningless upstream.
    "x-tuneloop-key",
];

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
pub fn upstream_headers(inbound: &HeaderMap, plan: CredentialPlan<'_>, wire: Wire) -> HeaderMap {
    let connection_scoped = connection_scoped_names(inbound);
    let forwarding = matches!(plan, CredentialPlan::ForwardClient);

    let mut out = HeaderMap::with_capacity(inbound.len() + 2);
    for (name, value) in inbound {
        let lower = name.as_str().to_ascii_lowercase();
        // The one header whose treatment the plan changes.
        if forwarding && lower == "authorization" {
            out.append(name.clone(), value.clone());
            continue;
        }
        if is_hop_by_hop(&lower) || is_never_forward(&lower) || connection_scoped.contains(&lower) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }

    if let CredentialPlan::Provider(credential) = plan {
        apply_credential(&mut out, credential, wire);
    }
    out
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
/// Keyed on the *wire format*, not the transport: `x-api-key` versus
/// `Authorization: Bearer` is a property of the API being spoken, which is why
/// a z.ai endpoint speaking `anthropic_messages` wants the Anthropic header
/// even though z.ai is not Anthropic.
///
/// AWS is deliberately absent: SigV4 derives `authorization` and the
/// `x-amz-*` set from the finished request, so signing happens after the body
/// is final rather than here.
fn apply_credential(headers: &mut HeaderMap, credential: &Credential, wire: Wire) {
    match (credential, wire) {
        (Credential::ApiKey(key), Wire::AnthropicMessages) => {
            if let Ok(value) = HeaderValue::from_str(key) {
                insert_secret(headers, "x-api-key", value);
            }
        }
        (Credential::ApiKey(key), Wire::OpenaiResponses) => {
            if let Ok(value) = HeaderValue::from_str(&format!("Bearer {key}")) {
                insert_secret(headers, "authorization", value);
            }
        }
        // Chat completions uses the same bearer header as Responses.
        (Credential::ApiKey(key), Wire::OpenaiChatCompletions) => {
            if let Ok(value) = HeaderValue::from_str(&format!("Bearer {key}")) {
                insert_secret(headers, "authorization", value);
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
/// Only connection-scoped fields are removed. `content-length` survives because
/// we relay the body byte for byte and never decompress, so the length the
/// upstream declared is still true.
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
        );
        assert_eq!(anthropic.get("x-api-key").unwrap(), "k");
        assert!(anthropic.get("authorization").is_none());

        let openai = upstream_headers(
            &HeaderMap::new(),
            CredentialPlan::Provider(&credential),
            Wire::OpenaiResponses,
        );
        assert_eq!(openai.get("authorization").unwrap(), "Bearer k");
        assert!(openai.get("x-api-key").is_none());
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
        );
        assert_eq!(names(&out), vec!["content-type"]);
    }

    #[test]
    fn credential_values_are_marked_sensitive_so_they_stay_out_of_logs() {
        let out = upstream_headers(
            &HeaderMap::new(),
            CredentialPlan::Provider(&Credential::ApiKey("sk-ant-real".into())),
            Wire::AnthropicMessages,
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
        );
        assert_eq!(out.get_all("anthropic-beta").iter().count(), 2);
    }
}
