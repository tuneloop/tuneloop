//! Gateway key verification.
//!
//! Keys are high-entropy random tokens, not passwords, so a single SHA-256 is
//! the right primitive — argon2 on every proxied request would be a non-starter
//! and buys nothing against 256 bits of entropy. Comparison is constant-time so
//! a timing signal cannot walk a key out of us one byte at a time.
//!
//! Verification is an axum **extractor** rather than middleware, so a route
//! opts in by naming it as an argument and cannot silently forget it.
//!
//! Keys come from Postgres and nowhere else, refreshed on a timer. The shape —
//! hash once, hold in memory, never touch a database on the request path — is
//! what makes a per-request tenant lookup free. `ROUTER_API_KEYS` was an
//! additive shim until R5, so that a deployment crossing the multi-tenant
//! cutover kept working while its keys were re-minted; a key is now a row, and
//! every row names the organization it authenticates as.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use axum::extract::FromRequestParts;
use axum::response::{IntoResponse, Response};
use http::request::Parts;
use http::StatusCode;
use tuneloop_core::keys::{hash_hex, prefix_of, KeyIdentity};

use crate::error::api_error;
use crate::orgs::{OrgRuntime, Orgs};

/// The keys the gateway currently accepts, and what each one authenticates as.
///
/// Shared and swappable, so a key revoked in the database stops working
/// without a restart. Cloning shares the map rather than copying it, which is
/// what lets the axum extractor hold one and a refresh task update it.
///
/// A set of hashes became a map to identities because a key is no longer a
/// yes/no question. It names the organization whose providers, credentials and
/// routing serve the request, so the answer the request path needs is *which
/// tenant*, not *is this known*.
#[derive(Debug, Default, Clone)]
pub struct KeySet {
    keys: Arc<RwLock<HashMap<String, KeyIdentity>>>,
}

impl KeySet {
    /// Swap in a fresh set, dropping anything no longer valid. This is how a
    /// revocation takes effect.
    pub fn replace<I: IntoIterator<Item = (String, KeyIdentity)>>(&self, entries: I) {
        if let Ok(mut guard) = self.keys.write() {
            *guard = entries.into_iter().collect();
        }
    }

    pub fn len(&self) -> usize {
        self.keys.read().map(|g| g.len()).unwrap_or(0)
    }

    /// Resolve a presented key to the identity it carries, or nothing.
    ///
    /// **This is a hash map lookup, where the previous set folded a
    /// constant-time comparison over every known hash, and that change is
    /// deliberate rather than overlooked.** What a map lookup leaks timing
    /// about is the *hash* of the presented key, not the key: the lookup only
    /// happens after SHA-256, so an attacker learning something about which
    /// bucket their guess landed in learns about a value they already computed
    /// themselves from a key they already hold. Walking a key out one byte at a
    /// time -- the attack constant-time comparison exists to stop -- needs a
    /// signal about the *secret*, and there is no longer a comparison against
    /// the secret to leak one.
    ///
    /// Expiry is not checked here. `identify` answers "whose key is this", and
    /// the caller decides what to do about a key that has expired, because
    /// "expired" and "never heard of it" deserve different answers.
    pub fn identify(&self, presented: &str) -> Option<KeyIdentity> {
        let candidate = hash_hex(presented);
        let Ok(guard) = self.keys.read() else {
            // A poisoned lock must fail closed. Rejecting every request is
            // loud; accepting every request is a silent open door.
            return None;
        };
        guard.get(&candidate).cloned()
    }

    /// One raw key belonging to one organization, for tests.
    ///
    /// Test-only because production has exactly one source -- the database --
    /// and every row names the organization it authenticates as. A convenience
    /// that takes a bare key and invents an org for it is precisely the
    /// accident this milestone removed.
    #[cfg(test)]
    pub fn for_tests(raw: &str, org_id: &str) -> Self {
        let set = Self::default();
        set.replace([(
            hash_hex(raw),
            KeyIdentity {
                org_id: org_id.to_string(),
                key_id: format!("k_test_{}", prefix_of(raw)),
                prefix: prefix_of(raw),
                expires_at_ms: None,
            },
        )]);
        set
    }
}

/// A short, non-secret label for logs and capture records.
pub fn key_prefix(raw: &str) -> String {
    prefix_of(raw)
}

/// The gateway's own credential header.
///
/// Its whole purpose is to leave `Authorization` alone. A developer on a
/// claude.ai subscription has their OAuth token in `Authorization`, and the
/// gateway must be able to authenticate them without consuming, or being
/// confused by, that token.
pub const GATEWAY_KEY_HEADER: &str = "x-tuneloop-key";

/// Whose credential the caller's `Authorization` is.
///
/// Nothing on the wire says: opencode and pi speak either API with whatever
/// they hold. What can be told is whether the caller is Claude Code, and that
/// is enough, because an Anthropic subscription is usable from Claude Code
/// alone. So Claude Code's credential is Anthropic's and anyone else's is not.
/// Which provider is sent which is `Provider::provider_type`'s to say.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientCredential {
    ClaudeCode,
    Other,
}

impl ClientCredential {
    /// Claude Code's if either thing it sends says so, which errs toward
    /// calling a credential Anthropic's: mistaking Claude Code for another
    /// client would send its token to OpenAI, while the opposite mistake
    /// costs a caller a fallback.
    ///
    /// - The user-agent's product token, `claude-cli/2.1.303 (external, cli)`.
    /// - `oauth-2025-04-20` in `anthropic-beta`, without which Anthropic
    ///   refuses an OAuth token -- so whatever carries a subscription token
    ///   sends it, whatever its user-agent.
    pub fn of(headers: &http::HeaderMap) -> Self {
        let user_agent = headers
            .get(http::header::USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let claude_cli = tuneloop_core::record::harness_from_user_agent(user_agent)
            .0
            .is_some_and(|name| name == "claude-cli");
        let oauth = headers
            .get_all("anthropic-beta")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .any(|beta| beta.trim() == "oauth-2025-04-20");
        if claude_cli || oauth {
            ClientCredential::ClaudeCode
        } else {
            ClientCredential::Other
        }
    }
}

/// The verified caller, carried into the handler.
///
/// **This is the tenancy choke point.** Every route that serves traffic already
/// took an `ApiKey`, so resolving the organization here means no handler gained
/// a parameter and none of them can forget to. A route that does not name an
/// `ApiKey` cannot reach an `OrgRuntime` at all, which is a stronger guarantee
/// than any amount of remembering to pass the right tenant down.
#[derive(Clone)]
pub struct ApiKey {
    /// First few characters of the presented key: safe to log, useless alone.
    pub prefix: String,
    /// The caller's own credential, when there is one to forward: the gateway
    /// key arrived in its own header, which leaves `Authorization` the
    /// caller's, and something is in it. `None` when the gateway key *was*
    /// `Authorization` or `x-api-key`, or when nothing else was sent.
    pub client_credential: Option<ClientCredential>,
    /// Whose request this is. The same string every pin, cache and health key
    /// built below is scoped by, and the one stamped on the capture record.
    pub org_id: String,
    /// `api_keys.id`: which key, exactly. The prefix is not unique, and this is
    /// what a request is attributed to a user through (`api_keys.user_id`).
    pub key_id: String,
    /// What serves it: this organization's registry, tier ladder and
    /// classifier. Held by `Arc` so a configuration swapped mid-request does not
    /// change what this request is being served by half way through.
    pub org: Arc<OrgRuntime>,
}

impl std::fmt::Debug for ApiKey {
    /// Hand-written, and it has to be. `ApiKey` derived `Debug` when it held two
    /// strings; it now holds an `OrgRuntime`, whose `Registry` holds every
    /// provider's resolved credential in plaintext. A `?key` in a `tracing` call
    /// would print all of them.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApiKey")
            .field("prefix", &self.prefix)
            .field("org_id", &self.org_id)
            .field("key_id", &self.key_id)
            .field("version", &self.org.version)
            .finish()
    }
}

/// Where the gateway key was found, and therefore what else is ours to read.
struct Presented {
    key: String,
    /// The key came from our own header, so the caller's credential headers
    /// are untouched and available.
    dedicated_header: bool,
}

/// Look for the gateway key, ours-first.
///
/// Order matters. `x-tuneloop-key` is checked before anything else so that a
/// subscription caller -- whose `Authorization` holds an OAuth token we must
/// neither validate nor consume -- authenticates cleanly.
fn presented_key(parts: &Parts) -> Option<Presented> {
    if let Some(value) = parts
        .headers
        .get(GATEWAY_KEY_HEADER)
        .and_then(|v| v.to_str().ok())
    {
        return Some(Presented {
            key: value.trim().to_string(),
            dedicated_header: true,
        });
    }
    if let Some(value) = parts.headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
        return Some(Presented {
            key: value.trim().to_string(),
            dedicated_header: false,
        });
    }
    if let Some(value) = parts
        .headers
        .get("x-goog-api-key")
        .and_then(|v| v.to_str().ok())
    {
        return Some(Presented {
            key: value.trim().to_string(),
            dedicated_header: false,
        });
    }
    if let Some(value) = parts
        .headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
    {
        return Some(Presented {
            key: value.trim().to_string(),
            dedicated_header: false,
        });
    }
    if parts.uri.path().starts_with("/v1beta/") {
        if let Some(query) = parts.uri.query() {
            for pair in query.split('&') {
                if let Some(raw_val) = pair.strip_prefix("key=") {
                    let trimmed = raw_val.trim();
                    if !trimmed.is_empty() {
                        return Some(Presented {
                            key: trimmed.to_string(),
                            dedicated_header: false,
                        });
                    }
                }
            }
        }
    }
    None
}

impl<S> FromRequestParts<S> for ApiKey
where
    S: Send + Sync,
    KeySet: axum::extract::FromRef<S>,
    Orgs: axum::extract::FromRef<S>,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        use axum::extract::FromRef;
        let keys = KeySet::from_ref(state);
        let orgs = Orgs::from_ref(state);

        let Some(presented) = presented_key(parts) else {
            return Err(unauthorized(
                "missing credential: send the gateway key as `x-tuneloop-key`, `x-api-key`, \
                 `x-goog-api-key`, or `Authorization: Bearer`",
            ));
        };

        let Some(identity) = keys.identify(&presented.key) else {
            return Err(unauthorized("invalid gateway key"));
        };

        // Exact, and on purpose. The set is refreshed on a timer, so enforcing
        // expiry in the query that loads it would make a key work for up to one
        // refresh interval past the moment it expired. Revocation carries that
        // lag because nothing in the key itself says it was revoked; expiry
        // does not have to.
        if identity.has_expired(crate::capture::now_ms()) {
            return Err(unauthorized(
                "expired gateway key: mint a new one and update this client",
            ));
        }

        // Authenticated, and now the other half: what serves them.
        //
        // A 503 rather than a 401, because the caller's credential is fine and
        // the thing that is missing is on our side. Conflating the two would
        // have a team re-minting keys over a configuration that has not been
        // published.
        let org = match orgs.runtime(&identity.org_id) {
            Ok(org) => org,
            Err(unavailable) => {
                tracing::warn!(
                    org_id = %identity.org_id,
                    prefix = %identity.prefix,
                    "a key authenticated for an organization with nothing to serve from"
                );
                return Err(service_unavailable(&unavailable.to_string()));
            }
        };

        let client_credential = (presented.dedicated_header
            && parts.headers.contains_key(http::header::AUTHORIZATION))
        .then(|| ClientCredential::of(&parts.headers));

        Ok(ApiKey {
            prefix: key_prefix(&presented.key),
            client_credential,
            org_id: identity.org_id,
            key_id: identity.key_id,
            org,
        })
    }
}

fn unauthorized(message: &str) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        api_error("authentication_error", message),
    )
        .into_response()
}

/// The caller is who they say they are; we cannot serve them.
///
/// Distinct from every 401 above on purpose. A 401 is something the caller can
/// fix with a different key; this is something only whoever administers their
/// organization can fix, and a harness retrying on a 503 is the correct
/// behaviour where retrying a 401 is not.
fn service_unavailable(message: &str) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        api_error("service_unavailable", message),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Raw keys and the org each belongs to, in the shape the database hands
    /// back.
    fn key_set(entries: &[(&str, &str)]) -> KeySet {
        let keys = KeySet::default();
        keys.replace(entries.iter().map(|(raw, org)| {
            (
                hash_hex(raw),
                KeyIdentity {
                    org_id: (*org).to_string(),
                    key_id: format!("k_{org}"),
                    prefix: prefix_of(raw),
                    expires_at_ms: None,
                },
            )
        }));
        keys
    }

    fn headers(pairs: &[(&str, &str)]) -> http::HeaderMap {
        let mut out = http::HeaderMap::new();
        for (name, value) in pairs {
            out.append(
                http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                value.parse().unwrap(),
            );
        }
        out
    }

    #[test]
    fn claude_codes_user_agent_marks_its_credential() {
        let sent = headers(&[("user-agent", "claude-cli/2.1.303 (external, cli)")]);
        assert_eq!(ClientCredential::of(&sent), ClientCredential::ClaudeCode);
    }

    /// Anthropic refuses an OAuth token without this beta, so whatever carries
    /// one of its subscription tokens sends it, Claude Code's user-agent or
    /// not -- here split across two headers, as a client may.
    #[test]
    fn the_oauth_beta_marks_an_anthropic_credential() {
        let sent = headers(&[
            ("user-agent", "opencode/1.17"),
            ("anthropic-beta", "claude-code-20250219"),
            (
                "anthropic-beta",
                "interleaved-thinking-2025-05-14, oauth-2025-04-20",
            ),
        ]);
        assert_eq!(ClientCredential::of(&sent), ClientCredential::ClaudeCode);
    }

    #[test]
    fn any_other_client_is_not_claude_code() {
        for sent in [
            headers(&[("user-agent", "codex_cli_rs/0.162.0 (Mac OS 15.0.0)")]),
            headers(&[("user-agent", "opencode/1.17"), ("anthropic-beta", "oauth")]),
            // The product token, not a substring of it.
            headers(&[("user-agent", "not-claude-cli/1.0")]),
            headers(&[]),
        ] {
            assert_eq!(
                ClientCredential::of(&sent),
                ClientCredential::Other,
                "{sent:?}"
            );
        }
    }

    #[test]
    fn identifies_a_configured_key_and_rejects_anything_else() {
        let keys = key_set(&[("tl_sk_alpha", "org_a"), ("tl_sk_beta", "org_b")]);
        assert!(keys.identify("tl_sk_alpha").is_some());
        assert!(keys.identify("tl_sk_beta").is_some());
        assert!(keys.identify("tl_sk_gamma").is_none());
        assert!(keys.identify("").is_none());
    }

    #[test]
    fn a_key_resolves_to_its_own_organization_and_no_other() {
        // The property the whole milestone exists for: two tenants' keys in one
        // process, each answering with itself. Nothing today can catch a
        // cross-org key mix-up, and it is the failure with the worst
        // consequences -- one customer's traffic billed to, and served with,
        // another's credentials.
        let keys = key_set(&[("tl_sk_alpha", "org_a"), ("tl_sk_beta", "org_b")]);
        assert_eq!(keys.identify("tl_sk_alpha").unwrap().org_id, "org_a");
        assert_eq!(keys.identify("tl_sk_beta").unwrap().org_id, "org_b");
    }

    #[test]
    fn surrounding_whitespace_does_not_change_a_key() {
        // A key pasted out of a terminal often carries a trailing newline; the
        // hash is taken over the trimmed value at both ends.
        let keys = key_set(&[("  tl_sk_alpha  ", "org_a")]);
        assert_eq!(keys.identify("tl_sk_alpha").unwrap().org_id, "org_a");
    }

    #[test]
    fn an_empty_set_identifies_nothing() {
        let keys = KeySet::default();
        assert_eq!(keys.len(), 0);
        assert!(keys.identify("tl_sk_alpha").is_none());
        assert!(keys.identify("").is_none());
    }

    #[test]
    fn expiry_travels_with_the_key_rather_than_the_set() {
        let keys = KeySet::default();
        keys.replace([(
            hash_hex("tl_sk_alpha"),
            KeyIdentity {
                org_id: "org_a".into(),
                key_id: "k_a".into(),
                prefix: prefix_of("tl_sk_alpha"),
                expires_at_ms: Some(1_000),
            },
        )]);
        // `identify` still resolves it: an expired key is a known key, and the
        // caller owes its holder a different answer than "invalid".
        let found = keys.identify("tl_sk_alpha").expect("still identifiable");
        assert!(found.has_expired(1_001));
        assert!(!found.has_expired(999));
    }

    #[test]
    fn a_prefix_is_short_enough_to_be_useless_on_its_own() {
        let prefix = key_prefix("tl_sk_abcdefghijklmnopqrstuvwxyz");
        assert_eq!(prefix, "tl_sk_abcdef");
        assert!(prefix.len() < 16);
    }

    #[test]
    fn the_hash_is_what_is_stored_never_the_key() {
        // A full-length key on purpose. `KeyIdentity` carries the prefix and
        // prints it, which is safe only because a prefix is 12 characters of a
        // 54-character key; a short fixture would pass this assertion by
        // printing the entire secret and calling it a prefix.
        let raw = "tl_sk_0123456789abcdef0123456789abcdef0123456789abcdef";
        let keys = key_set(&[(raw, "org_a")]);
        let rendered = format!("{keys:?}");
        assert!(!rendered.contains(raw), "{rendered}");
        assert!(
            rendered.contains("tl_sk_012345"),
            "the prefix is meant to be printable -- that is what it is for: {rendered}"
        );
    }

    #[test]
    fn replacing_the_set_is_how_a_revocation_takes_effect() {
        let keys = key_set(&[("tl_sk_alpha", "org_a"), ("tl_sk_beta", "org_b")]);
        let clone = keys.clone();
        assert!(clone.identify("tl_sk_beta").is_some());

        keys.replace([(
            hash_hex("tl_sk_alpha"),
            KeyIdentity {
                org_id: "org_a".into(),
                key_id: "k_a".into(),
                prefix: prefix_of("tl_sk_alpha"),
                expires_at_ms: None,
            },
        )]);
        assert!(clone.identify("tl_sk_alpha").is_some());
        assert!(
            clone.identify("tl_sk_beta").is_none(),
            "a clone must see the revocation, not a stale copy"
        );
    }

    #[test]
    fn a_key_that_changes_organization_changes_what_it_serves() {
        // Not a rename: the refresh replaces the map wholesale, so a row whose
        // org_id was edited in the database takes effect on the next pass
        // rather than keeping the identity the set was built with.
        let keys = key_set(&[("tl_sk_alpha", "org_a")]);
        keys.replace([(
            hash_hex("tl_sk_alpha"),
            KeyIdentity {
                org_id: "org_b".into(),
                key_id: "k_a".into(),
                prefix: prefix_of("tl_sk_alpha"),
                expires_at_ms: None,
            },
        )]);
        assert_eq!(keys.identify("tl_sk_alpha").unwrap().org_id, "org_b");
    }

    fn parts_with(pairs: &[(&str, &str)]) -> Parts {
        let mut builder = http::Request::builder();
        for (name, value) in pairs {
            builder = builder.header(*name, *value);
        }
        builder.body(()).unwrap().into_parts().0
    }

    #[test]
    fn reads_the_key_from_any_header_a_harness_might_use() {
        for (name, value) in [
            ("x-tuneloop-key", "tl_sk_one"),
            ("x-api-key", "tl_sk_one"),
            ("x-goog-api-key", "tl_sk_one"),
            ("authorization", "Bearer tl_sk_one"),
        ] {
            let found = presented_key(&parts_with(&[(name, value)])).expect(name);
            assert_eq!(found.key, "tl_sk_one", "{name}");
        }
        assert!(presented_key(&parts_with(&[])).is_none());
    }

    #[test]
    fn our_own_header_wins_and_leaves_authorization_to_the_caller() {
        // The subscription shape: an OAuth token in Authorization that we must
        // neither validate nor consume, and our key in a header of our own.
        let parts = parts_with(&[
            ("x-tuneloop-key", "tl_sk_gateway"),
            ("authorization", "Bearer sk-ant-oat01-USERS-OWN-TOKEN"),
        ]);
        let found = presented_key(&parts).unwrap();
        assert_eq!(found.key, "tl_sk_gateway");
        assert!(
            found.dedicated_header,
            "the caller's Authorization must be recognised as theirs to forward"
        );
    }

    #[test]
    fn a_key_in_authorization_is_ours_so_there_is_nothing_to_forward() {
        let parts = parts_with(&[("authorization", "Bearer tl_sk_gateway")]);
        let found = presented_key(&parts).unwrap();
        assert!(!found.dedicated_header);

        let parts = parts_with(&[("x-api-key", "tl_sk_gateway")]);
        assert!(!presented_key(&parts).unwrap().dedicated_header);
    }

    #[test]
    fn x_api_key_still_wins_over_authorization_when_ours_is_absent() {
        let parts = parts_with(&[
            ("x-api-key", "tl_sk_one"),
            ("authorization", "Bearer tl_sk_two"),
        ]);
        assert_eq!(presented_key(&parts).unwrap().key, "tl_sk_one");
    }

    #[test]
    fn a_non_bearer_authorization_scheme_is_not_a_key() {
        let parts = parts_with(&[("authorization", "Basic dXNlcjpwYXNz")]);
        assert!(presented_key(&parts).is_none());
    }
}
