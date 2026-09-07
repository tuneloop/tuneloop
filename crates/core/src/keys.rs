//! Gateway API keys: minting, hashing, and the record shape.
//!
//! These are high-entropy random tokens rather than passwords, so a single
//! SHA-256 is the right primitive. argon2 would buy nothing against 192 bits of
//! entropy and would cost a KDF on every proxied request.
//!
//! Only the hash is ever stored. The raw key is returned once, at creation, and
//! is unrecoverable afterwards — which is what makes losing the database an
//! availability problem rather than a credential disclosure.

use sha2::{Digest, Sha256};

/// Length of the visible prefix. Long enough to identify a key in a list or a
/// log line, far too short to be worth guessing the rest of.
pub const PREFIX_LEN: usize = 12;

const KEY_BYTES: usize = 24; // 192 bits
const PUBLIC_PREFIX: &str = "tl_sk_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRecord {
    pub id: String,
    pub name: String,
    pub prefix: String,
    pub hash: String,
    pub created_at_ms: u64,
    pub revoked_at_ms: Option<u64>,
}

impl KeyRecord {
    pub fn is_active(&self) -> bool {
        self.revoked_at_ms.is_none()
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
            name: "laptop".into(),
            prefix: key.prefix,
            hash: key.hash,
            created_at_ms: 0,
            revoked_at_ms: None,
        };
        assert!(record.is_active());
        record.revoked_at_ms = Some(1);
        assert!(!record.is_active());
    }
}
