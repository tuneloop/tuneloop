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
//! V0 loads keys from the environment at boot. The `router keys` CLI and a
//! Postgres-backed set land with the capture milestone; the shape here — hash
//! once, hold in memory, never touch a database on the request path — is what
//! that will keep.

use std::collections::HashSet;
use std::sync::{Arc, RwLock};

use axum::extract::FromRequestParts;
use axum::response::{IntoResponse, Response};
use http::request::Parts;
use http::StatusCode;
use subtle::ConstantTimeEq;
use tuneloop_core::keys::{hash_hex, prefix_of};

use crate::error::api_error;

/// The keys the gateway currently accepts.
///
/// Shared and swappable, so a key revoked in the database stops working
/// without a restart. Cloning shares the set rather than copying it, which is
/// what lets the axum extractor hold one and a refresh task update it.
#[derive(Debug, Default, Clone)]
pub struct KeySet {
    hashes: Arc<RwLock<HashSet<String>>>,
}

impl KeySet {
    pub fn from_raw_keys<I, S>(keys: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let set = Self::default();
        set.extend_hashes(keys.into_iter().map(|key| hash_hex(key.as_ref())));
        set
    }

    pub fn extend_hashes<I: IntoIterator<Item = String>>(&self, hashes: I) {
        if let Ok(mut guard) = self.hashes.write() {
            guard.extend(hashes);
        }
    }

    /// Swap in a fresh set, dropping anything no longer valid. This is how a
    /// revocation takes effect.
    pub fn replace_hashes<I: IntoIterator<Item = String>>(&self, hashes: I) {
        if let Ok(mut guard) = self.hashes.write() {
            *guard = hashes.into_iter().collect();
        }
    }

    pub fn len(&self) -> usize {
        self.hashes.read().map(|g| g.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn accepts(&self, presented: &str) -> bool {
        let candidate = hash_hex(presented);
        let Ok(guard) = self.hashes.read() else {
            // A poisoned lock must fail closed. Rejecting every request is
            // loud; accepting every request is a silent open door.
            return false;
        };
        // Folding over the whole set keeps the work independent of which key
        // matched, rather than short-circuiting on the first hit.
        guard.iter().fold(0u8, |seen, known| {
            seen | known.as_bytes().ct_eq(candidate.as_bytes()).unwrap_u8()
        }) == 1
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

/// The verified caller, carried into the handler.
#[derive(Debug, Clone)]
pub struct ApiKey {
    /// First few characters of the presented key: safe to log, useless alone.
    pub prefix: String,
    /// True when the gateway key arrived in its own header, which means
    /// `Authorization` belongs to the caller and is theirs to have forwarded.
    /// False when the gateway key *was* `Authorization` or `x-api-key`, in
    /// which case there is nothing of the caller's to forward.
    pub client_credential_available: bool,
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
    parts
        .headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|token| Presented {
            key: token.trim().to_string(),
            dedicated_header: false,
        })
}

impl<S> FromRequestParts<S> for ApiKey
where
    S: Send + Sync,
    KeySet: axum::extract::FromRef<S>,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        use axum::extract::FromRef;
        let keys = KeySet::from_ref(state);

        let Some(presented) = presented_key(parts) else {
            return Err(unauthorized(
                "missing credential: send the gateway key as `x-tuneloop-key`, `x-api-key`, \
                 or `Authorization: Bearer`",
            ));
        };

        if !keys.accepts(&presented.key) {
            return Err(unauthorized("invalid gateway key"));
        }

        Ok(ApiKey {
            prefix: key_prefix(&presented.key),
            client_credential_available: presented.dedicated_header,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_configured_key_and_rejects_anything_else() {
        let keys = KeySet::from_raw_keys(["tl_sk_alpha", "tl_sk_beta"]);
        assert!(keys.accepts("tl_sk_alpha"));
        assert!(keys.accepts("tl_sk_beta"));
        assert!(!keys.accepts("tl_sk_gamma"));
        assert!(!keys.accepts(""));
    }

    #[test]
    fn surrounding_whitespace_does_not_change_a_key() {
        let keys = KeySet::from_raw_keys(["  tl_sk_alpha  "]);
        assert!(keys.accepts("tl_sk_alpha"));
    }

    #[test]
    fn an_empty_set_accepts_nothing() {
        let keys = KeySet::default();
        assert!(keys.is_empty());
        assert!(!keys.accepts("tl_sk_alpha"));
        assert!(!keys.accepts(""));
    }

    #[test]
    fn a_prefix_is_short_enough_to_be_useless_on_its_own() {
        let prefix = key_prefix("tl_sk_abcdefghijklmnopqrstuvwxyz");
        assert_eq!(prefix, "tl_sk_abcdef");
        assert!(prefix.len() < 16);
    }

    #[test]
    fn the_hash_is_what_is_stored_never_the_key() {
        let keys = KeySet::from_raw_keys(["tl_sk_secret"]);
        let rendered = format!("{keys:?}");
        assert!(!rendered.contains("tl_sk_secret"), "{rendered}");
    }

    #[test]
    fn replacing_the_set_is_how_a_revocation_takes_effect() {
        let keys = KeySet::from_raw_keys(["tl_sk_alpha", "tl_sk_beta"]);
        let clone = keys.clone();
        assert!(clone.accepts("tl_sk_beta"));

        keys.replace_hashes([hash_hex("tl_sk_alpha")]);
        assert!(clone.accepts("tl_sk_alpha"));
        assert!(
            !clone.accepts("tl_sk_beta"),
            "a clone must see the revocation, not a stale copy"
        );
    }

    #[test]
    fn extending_adds_without_dropping() {
        let keys = KeySet::from_raw_keys(["tl_sk_alpha"]);
        keys.extend_hashes([hash_hex("tl_sk_beta")]);
        assert!(keys.accepts("tl_sk_alpha"));
        assert!(keys.accepts("tl_sk_beta"));
        assert_eq!(keys.len(), 2);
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
