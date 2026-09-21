//! Gateway API keys: minting, hashing, and the record shape.
//!
//! These are high-entropy random tokens rather than passwords, so a single
//! SHA-256 is the right primitive. argon2 would buy nothing against 192 bits of
//! entropy and would cost a KDF on every proxied request.
//!
//! Only the hash is ever stored. The raw key is returned once, at creation, and
//! is unrecoverable afterwards — which is what makes losing the database an
//! availability problem rather than a credential disclosure.
//!
//! **This format is implemented twice.** `router keys create` mints here and
//! the control plane's keys screen mints in
//! `control-plane/packages/store/src/keys.ts`, and `auth.rs` verifies whichever
//! side produced the key it is handed — it looks a sha256 up in a map and has
//! no way to tell, which is exactly why the two must agree. `data/key-vectors.json`
//! is generated from the TypeScript minter and read by `the_typescript_keys_hash_to_what_this_gateway_will_look_up`
//! below, the same arrangement `sealed.rs` has. A drift here is louder than a
//! sealing drift — the gateway answers 401 — but its *cause* is not: a 401 on
//! a key minted a minute ago reads as the reconcile delay, as a revocation, or
//! as a mistyped header long before it reads as two minters disagreeing about
//! trimming.

use sha2::{Digest, Sha256};

/// Length of the visible prefix. Long enough to identify a key in a list or a
/// log line, far too short to be worth guessing the rest of.
pub const PREFIX_LEN: usize = 12;

const KEY_BYTES: usize = 24; // 192 bits
const PUBLIC_PREFIX: &str = "tl_sk_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRecord {
    pub id: String,
    /// The organization this key authenticates as. Every key has one; there is
    /// no orgless key and no default org to fall back to.
    pub org_id: String,
    pub name: String,
    pub prefix: String,
    pub hash: String,
    pub created_at_ms: u64,
    pub expires_at_ms: Option<u64>,
    pub revoked_at_ms: Option<u64>,
}

impl KeyRecord {
    pub fn is_active(&self) -> bool {
        self.revoked_at_ms.is_none()
    }
}

/// What a presented key resolves to.
///
/// The gateway holds these in memory keyed by hash and never touches the
/// database on the request path, so this carries everything a request needs to
/// know about the key that authenticated it. It is what turns a bearer token
/// into a tenant: the `org_id` here is the one that builds the request's pin,
/// cache and health keys and is stamped on its capture record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyIdentity {
    pub org_id: String,
    /// `api_keys.id` for a key that came from the database. The prefix is six
    /// hex characters and carries no uniqueness constraint, so this is the only
    /// stable name for *which* key.
    pub key_id: String,
    pub prefix: String,
    /// Absent means no expiry.
    ///
    /// Checked where the key is presented rather than where the set is loaded,
    /// so that a key expiring between two refreshes stops working at the moment
    /// it expires and not up to a refresh interval later.
    pub expires_at_ms: Option<u64>,
}

impl KeyIdentity {
    pub fn has_expired(&self, now_ms: u64) -> bool {
        self.expires_at_ms.is_some_and(|at| now_ms >= at)
    }
}

/// A freshly minted key. `raw` is shown to the operator once and then dropped.
pub struct Minted {
    pub raw: String,
    pub id: String,
    pub prefix: String,
    pub hash: String,
}

#[derive(Debug, thiserror::Error)]
#[error("reading system randomness: {0}")]
pub struct RandomError(#[from] getrandom::Error);

/// Mint a key from the operating system's CSPRNG.
pub fn mint() -> Result<Minted, RandomError> {
    let mut bytes = [0u8; KEY_BYTES];
    getrandom::getrandom(&mut bytes)?;
    let raw = format!("{PUBLIC_PREFIX}{}", hex(&bytes));

    let mut id_bytes = [0u8; 6];
    getrandom::getrandom(&mut id_bytes)?;

    Ok(Minted {
        id: format!("k_{}", hex(&id_bytes)),
        prefix: prefix_of(&raw),
        hash: hash_hex(&raw),
        raw,
    })
}

pub fn hash_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.trim().as_bytes());
    hex(&hasher.finalize())
}

pub fn prefix_of(raw: &str) -> String {
    raw.chars().take(PREFIX_LEN).collect()
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn a_minted_key_is_recognisable_and_long_enough() {
        let key = mint().unwrap();
        assert!(key.raw.starts_with(PUBLIC_PREFIX));
        assert_eq!(key.raw.len(), PUBLIC_PREFIX.len() + KEY_BYTES * 2);
        assert_eq!(key.hash.len(), 64);
        assert!(key.id.starts_with("k_"));
    }

    #[test]
    fn keys_do_not_repeat() {
        let keys: HashSet<String> = (0..500).map(|_| mint().unwrap().raw).collect();
        assert_eq!(keys.len(), 500);
    }

    #[test]
    fn the_prefix_identifies_without_revealing() {
        let key = mint().unwrap();
        assert_eq!(key.prefix.len(), PREFIX_LEN);
        assert!(key.raw.starts_with(&key.prefix));
        assert!(
            key.raw.len() - key.prefix.len() > 32,
            "the prefix must leave the overwhelming majority of the key secret"
        );
    }

    #[test]
    fn the_hash_matches_what_verification_will_compute() {
        let key = mint().unwrap();
        assert_eq!(hash_hex(&key.raw), key.hash);
    }

    #[test]
    fn surrounding_whitespace_does_not_change_a_key() {
        // A key pasted out of a terminal often carries a trailing newline.
        let key = mint().unwrap();
        assert_eq!(hash_hex(&format!("  {}\n", key.raw)), key.hash);
    }

    #[test]
    fn a_record_knows_whether_it_is_revoked() {
        let key = mint().unwrap();
        let mut record = KeyRecord {
            id: key.id,
            org_id: "org_acme".into(),
            name: "laptop".into(),
            prefix: key.prefix,
            hash: key.hash,
            created_at_ms: 0,
            expires_at_ms: None,
            revoked_at_ms: None,
        };
        assert!(record.is_active());
        record.revoked_at_ms = Some(1);
        assert!(!record.is_active());
    }

    fn identity(expires_at_ms: Option<u64>) -> KeyIdentity {
        KeyIdentity {
            org_id: "org_acme".into(),
            key_id: "k_abc".into(),
            prefix: "tl_sk_abcdef".into(),
            expires_at_ms,
        }
    }

    #[test]
    fn a_key_with_no_expiry_never_expires() {
        assert!(!identity(None).has_expired(u64::MAX));
    }

    #[test]
    fn expiry_is_reached_not_merely_approached() {
        let key = identity(Some(1_000));
        assert!(!key.has_expired(999));
        // The moment itself is past, not the last instant of validity. A key
        // that expires "at noon" must not still work at noon.
        assert!(key.has_expired(1_000));
        assert!(key.has_expired(1_001));
    }

    /// The vector the control plane's minter generated. `pnpm emit-vectors`
    /// writes it; `control-plane/packages/store/src/keys.test.ts` fails if the
    /// checked-in copy has drifted from what that minter writes today, and
    /// this side fails if Rust would not agree with what is checked in.
    fn key_vectors() -> serde_json::Value {
        serde_json::from_str(include_str!("../data/key-vectors.json")).unwrap()
    }

    /// The constants, not just the outputs.
    ///
    /// A hash case cannot see `PREFIX_LEN`: it pins what `prefix_of` returns
    /// for one string, and a side that changed the length would simply write a
    /// different vector. So the two implementations state the shape in the
    /// fixture and each checks its own minter against it.
    #[test]
    fn the_typescript_vector_states_the_format_this_module_mints() {
        let v = key_vectors();
        let format = &v["format"];
        assert_eq!(format["public_prefix"].as_str().unwrap(), PUBLIC_PREFIX);
        assert_eq!(format["prefix_len"].as_u64().unwrap() as usize, PREFIX_LEN);
        assert_eq!(format["key_bytes"].as_u64().unwrap() as usize, KEY_BYTES);

        let minted = mint().unwrap();
        assert_eq!(minted.raw.len(), PUBLIC_PREFIX.len() + KEY_BYTES * 2);
        let id_prefix = format["id_prefix"].as_str().unwrap();
        let id_bytes = format["id_bytes"].as_u64().unwrap() as usize;
        assert!(minted.id.starts_with(id_prefix));
        assert_eq!(minted.id.len(), id_prefix.len() + id_bytes * 2);
    }

    /// The test this pair exists for.
    ///
    /// These are keys the TypeScript minter hashed. If either side ever stops
    /// agreeing — about trimming, about UTF-8, about where the prefix ends —
    /// this is what says so, rather than a customer whose freshly minted key
    /// answers 401.
    #[test]
    fn the_typescript_keys_hash_to_what_this_gateway_will_look_up() {
        let v = key_vectors();
        let cases = v["cases"].as_array().expect("the vector carries cases");
        assert!(!cases.is_empty(), "no key vectors to check");
        for case in cases {
            let raw = case["raw"].as_str().expect("a raw key");
            assert_eq!(
                hash_hex(raw),
                case["hash"].as_str().unwrap(),
                "case {}",
                case["name"]
            );
            assert_eq!(
                prefix_of(raw),
                case["prefix"].as_str().unwrap(),
                "case {}",
                case["name"]
            );
        }
    }
}
