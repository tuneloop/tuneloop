//! Credential material at rest: AES-256-GCM, sealed by the control plane and
//! opened by the gateway.
//!
//! The two sides are different languages, which is the whole risk here. Node's
//! `crypto` hands the GCM authentication tag back *separately*, from
//! `getAuthTag()`; RustCrypto's `aes-gcm` expects it *appended* to the
//! ciphertext. Nothing about either API forces the question, and getting it
//! wrong is not a partial failure — it is every credential in every
//! organization failing to decrypt, at once, with an error that says only
//! "aead". So the wire format states it: `ciphertext` is the hex of
//! `ciphertext || tag`, and `data/sealed-vectors.json` pins it with blobs a
//! Node implementation actually produced. `the_typescript_vectors_open` is the
//! test that fails if either side drifts.
//!
//! The AAD is the organization id alone, never `org_id || version`: a
//! credential is sealed when its provider is saved, which is before any config
//! version exists to name. What it buys is that a blob lifted out of one org's
//! row and dropped into another's will not open.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};

/// Bytes in an AES-256 key.
const KEY_BYTES: usize = 32;
/// Bytes in the GCM nonce. 96 bits is the size GCM is specified around, and
/// the only one both implementations use without configuration.
const NONCE_BYTES: usize = 12;
/// Bytes in the GCM authentication tag, appended to the ciphertext.
const TAG_BYTES: usize = 16;

/// The environment variable holding the master key, as 64 hex characters.
pub const CONFIG_KEY_ENV: &str = "TUNELOOP_CONFIG_KEY";

/// One sealed string: a credential, or one leg of an AWS triple.
///
/// Hex rather than base64 because this crosses a `jsonb` column, a TypeScript
/// `Buffer` and a Rust `Vec<u8>`, and hex has exactly one spelling in all
/// three — no padding, no URL-safe variant, no question about which alphabet.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct Sealed {
    /// 24 hex characters. Fresh per seal; reusing one under the same key
    /// destroys GCM's guarantees outright.
    pub nonce: String,
    /// Hex of `ciphertext || tag`. See the module note.
    pub ciphertext: String,
    /// Which master key sealed this, so a rotation can re-seal on a schedule
    /// rather than in one transaction.
    #[serde(default = "default_key_version")]
    pub key_version: i32,
}

fn default_key_version() -> i32 {
    1
}

/// Why a blob would not open.
///
/// `Aead` is deliberately opaque: GCM cannot distinguish a wrong key from a
/// wrong AAD from a flipped bit, and inventing a distinction would be a lie
/// the caller might act on. The other variants are shape errors, which are
/// knowable and worth naming because they point at a specific bug — a
/// truncated column, a base64 blob, a 128-bit key.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OpenError {
    #[error("the sealed blob is not valid hex: {0}")]
    NotHex(String),
    #[error("the nonce is {0} bytes; expected {NONCE_BYTES}")]
    NonceSize(usize),
    #[error("the ciphertext is {0} bytes, too short to carry a {TAG_BYTES}-byte tag")]
    TooShort(usize),
    #[error("sealed under key version {found}; this gateway holds version {holding}")]
    KeyVersion { found: i32, holding: i32 },
    #[error("authentication failed: wrong key, wrong organization, or altered ciphertext")]
    Aead,
    #[error("the decrypted material is not UTF-8")]
    NotUtf8,
}

/// Why a master key would not load.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KeyError {
    #[error("${CONFIG_KEY_ENV} is not set")]
    Unset,
    #[error("${CONFIG_KEY_ENV} is not valid hex")]
    NotHex,
    #[error(
        "${CONFIG_KEY_ENV} decodes to {found} bytes; expected {KEY_BYTES} (64 hex characters)"
    )]
    Size { found: usize },
}

/// The master key, and the version it answers to.
///
/// `Debug` prints the version and nothing else. This type is held in
/// `AppState` for the life of the process, so it will eventually appear inside
/// something a `tracing` macro formats.
#[derive(Clone)]
pub struct ConfigKey {
    key: [u8; KEY_BYTES],
    version: i32,
}

impl std::fmt::Debug for ConfigKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConfigKey")
            .field("key", &"[REDACTED]")
            .field("version", &self.version)
            .finish()
    }
}

impl ConfigKey {
    /// Parse 64 hex characters. `version` is what this key answers to; a blob
    /// sealed under any other version is refused rather than attempted.
    pub fn from_hex(hex_key: &str, version: i32) -> Result<Self, KeyError> {
        let bytes = hex::decode(hex_key.trim()).map_err(|_| KeyError::NotHex)?;
        let key: [u8; KEY_BYTES] = bytes
            .as_slice()
            .try_into()
            .map_err(|_| KeyError::Size { found: bytes.len() })?;
        Ok(Self { key, version })
    }

    /// Read `TUNELOOP_CONFIG_KEY`.
    pub fn from_env() -> Result<Self, KeyError> {
        let raw = std::env::var(CONFIG_KEY_ENV).map_err(|_| KeyError::Unset)?;
        Self::from_hex(&raw, 1)
    }

    /// A secondary secret derived from this key, for a purpose that is not
    /// encryption.
    ///
    /// The control plane and the gateway both hold `TUNELOOP_CONFIG_KEY`, and
    /// the control plane has to prove that to the gateway when it posts a
    /// candidate configuration to `/internal/config/validate`. Deriving the
    /// bearer token from the key they already share beats a second environment
    /// variable that has to be generated, distributed and rotated in step with
    /// the first -- and that a deployment would eventually be found running
    /// without.
    ///
    /// HMAC with a domain-separating `label` rather than the key itself, which
    /// is the standard way to get a second key from one: the token can be given
    /// to a service that must not be able to decrypt credentials, and it tells
    /// that service nothing about the key it came from.
    ///
    /// Unlike sealing, this crosses the language boundary with no room for
    /// disagreement -- there is one spelling of HMAC-SHA256 over a key and a
    /// byte string, and both sides emit lower-case hex. `data/sealed-vectors`
    /// pins it anyway, beside the AEAD vectors, because "it is obviously the
    /// same on both sides" is what was said about the GCM tag.
    pub fn derive_token(&self, label: &str) -> String {
        use hmac::Mac;
        // Qualified: `aes_gcm::aead::KeyInit` is in scope for this module and
        // also offers `new_from_slice`, so a bare call is ambiguous.
        let mut mac = <hmac::Hmac<sha2::Sha256> as Mac>::new_from_slice(&self.key)
            .expect("HMAC accepts a key of any length");
        mac.update(label.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    pub fn version(&self) -> i32 {
        self.version
    }

    /// Open a blob sealed for `aad` — which is always the organization id.
    pub fn open(&self, sealed: &Sealed, aad: &str) -> Result<String, OpenError> {
        if sealed.key_version != self.version {
            return Err(OpenError::KeyVersion {
                found: sealed.key_version,
                holding: self.version,
            });
        }

        let nonce = hex::decode(&sealed.nonce).map_err(|e| OpenError::NotHex(e.to_string()))?;
        if nonce.len() != NONCE_BYTES {
            return Err(OpenError::NonceSize(nonce.len()));
        }
        let body = hex::decode(&sealed.ciphertext).map_err(|e| OpenError::NotHex(e.to_string()))?;
        // `aes-gcm` would report this as a plain authentication failure, which
        // would send anyone debugging it at the key rather than at the column
        // that truncated.
        if body.len() < TAG_BYTES {
            return Err(OpenError::TooShort(body.len()));
        }

        let plaintext = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|_| OpenError::Aead)?
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &body,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| OpenError::Aead)?;

        String::from_utf8(plaintext).map_err(|_| OpenError::NotUtf8)
    }

    /// Seal `plaintext` for `aad`.
    ///
    /// The control plane is what seals in production. This exists so the
    /// round-trip is testable from one side, and so a future `router` command
    /// can seal a credential without a browser.
    pub fn seal(&self, plaintext: &str, aad: &str) -> Result<Sealed, OpenError> {
        let mut nonce = [0u8; NONCE_BYTES];
        getrandom::getrandom(&mut nonce).map_err(|_| OpenError::Aead)?;

        let body = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|_| OpenError::Aead)?
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| OpenError::Aead)?;

        Ok(Sealed {
            nonce: hex::encode(nonce),
            // `encrypt` already returns `ciphertext || tag`, which is the
            // format the module note pins. Nothing to append on this side.
            ciphertext: hex::encode(body),
            key_version: self.version,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The throwaway key `data/sealed-vectors.mjs` seals under. Committed on
    /// purpose: it protects a format, not a secret.
    const VECTOR_KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    fn vectors() -> serde_json::Value {
        serde_json::from_str(include_str!("../data/sealed-vectors.json")).unwrap()
    }

    fn vector_key() -> ConfigKey {
        ConfigKey::from_hex(VECTOR_KEY, 1).unwrap()
    }

    /// The derived bearer token, pinned across the language boundary for the
    /// same reason the AEAD blobs are.
    ///
    /// This one is genuinely less hazardous -- there is one spelling of
    /// HMAC-SHA256 over a key and a byte string, and no separate tag to
    /// misplace. It is pinned anyway. "It is obviously the same on both sides"
    /// is what would have been said about the GCM tag, and the failure here is
    /// the same shape: the control plane cannot publish at all, and the reason
    /// would read as a 401 from a service that is up.
    #[test]
    fn the_typescript_derived_tokens_match() {
        let key = vector_key();
        let tokens = vectors()["tokens"]
            .as_array()
            .expect("the vectors carry derived tokens")
            .clone();
        assert!(!tokens.is_empty(), "no token vectors to check");
        for token in tokens {
            let label = token["label"].as_str().expect("a label");
            let expected = token["token"].as_str().expect("a token");
            assert_eq!(
                key.derive_token(label),
                expected,
                "derived token for label `{label}` disagrees with the TypeScript one"
            );
        }
    }

    /// A derived token is not the key, and two labels do not share one.
    #[test]
    fn derivation_separates_by_label_and_hides_the_key() {
        let key = vector_key();
        let a = key.derive_token("tuneloop-validator-v1");
        let b = key.derive_token("tuneloop-validator-v2");
        assert_ne!(a, b, "domain separation is the whole point of the label");
        assert!(
            !a.contains(&VECTOR_KEY[..16]),
            "the token leaks key material"
        );
        assert_eq!(a.len(), 64, "sha256 as lower-case hex");
    }

    /// The test this module exists for.
    ///
    /// These blobs were produced by Node's `crypto`, which returns the tag
    /// from a separate call. If either side ever stops agreeing about where
    /// the tag goes, this is what says so — before a deployment says it by
    /// failing to open every credential in every org.
    #[test]
    fn the_typescript_vectors_open() {
        let v = vectors();
        assert_eq!(v["key"].as_str().unwrap(), VECTOR_KEY, "key drifted");
        let cases = v["cases"].as_array().unwrap();
        assert!(!cases.is_empty());

        for case in cases {
            let sealed = Sealed {
                nonce: case["nonce"].as_str().unwrap().to_string(),
                ciphertext: case["ciphertext"].as_str().unwrap().to_string(),
                key_version: case["key_version"].as_i64().unwrap() as i32,
            };
            let opened = vector_key()
                .open(&sealed, case["aad"].as_str().unwrap())
                .unwrap_or_else(|e| panic!("case {}: {e}", case["name"]));
            assert_eq!(
                opened,
                case["plaintext"].as_str().unwrap(),
                "case {}",
                case["name"]
            );
        }
    }

    /// The tag is appended, not separate. A zero-length plaintext seals to
    /// exactly the tag, so this asserts the length arithmetic with nothing
    /// else in the way.
    #[test]
    fn an_empty_plaintext_seals_to_exactly_the_tag() {
        let v = vectors();
        let case = v["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "empty_plaintext")
            .expect("the vector file carries an empty-plaintext case");
        let hex_len = case["ciphertext"].as_str().unwrap().len();
        assert_eq!(hex_len, TAG_BYTES * 2);
    }

    #[test]
    fn a_seal_opens_under_its_own_aad() {
        let key = vector_key();
        let sealed = key.seal("sk-round-trip", "org_1").unwrap();
        assert_eq!(key.open(&sealed, "org_1").unwrap(), "sk-round-trip");
    }

    /// Why the AAD is the org id: a row lifted from one org and dropped into
    /// another does not open. This is the cross-tenant guarantee the crypto
    /// contributes; everything else about isolation is a `where org_id = $1`.
    #[test]
    fn a_blob_sealed_for_one_org_does_not_open_under_another() {
        let key = vector_key();
        let sealed = key.seal("sk-org-a", "org_a").unwrap();
        assert_eq!(key.open(&sealed, "org_b"), Err(OpenError::Aead));
    }

    /// The same, asserted against material Node produced rather than material
    /// this module produced — so it holds across the seam, not just within it.
    #[test]
    fn a_typescript_blob_is_bound_to_its_org_too() {
        let v = vectors();
        let case = v["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "other_org")
            .unwrap();
        let sealed = Sealed {
            nonce: case["nonce"].as_str().unwrap().to_string(),
            ciphertext: case["ciphertext"].as_str().unwrap().to_string(),
            key_version: 1,
        };
        assert_eq!(vector_key().open(&sealed, "org_2abc"), Err(OpenError::Aead));
        assert!(vector_key().open(&sealed, "org_9zzz").is_ok());
    }

    #[test]
    fn a_wrong_key_does_not_open() {
        let sealed = vector_key().seal("sk-a", "org_1").unwrap();
        let other = ConfigKey::from_hex(&"ab".repeat(32), 1).unwrap();
        assert_eq!(other.open(&sealed, "org_1"), Err(OpenError::Aead));
    }

    /// A flipped bit anywhere -- body or tag -- is a failure, not a garbled
    /// credential sent upstream.
    #[test]
    fn an_altered_ciphertext_does_not_open() {
        let key = vector_key();
        let mut sealed = key.seal("sk-a", "org_1").unwrap();
        let mut bytes = hex::decode(&sealed.ciphertext).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0x01;
        sealed.ciphertext = hex::encode(&bytes);
        assert_eq!(key.open(&sealed, "org_1"), Err(OpenError::Aead));

        let mut flipped_body = key.seal("sk-a", "org_1").unwrap();
        let mut bytes = hex::decode(&flipped_body.ciphertext).unwrap();
        bytes[0] ^= 0x01;
        flipped_body.ciphertext = hex::encode(&bytes);
        assert_eq!(key.open(&flipped_body, "org_1"), Err(OpenError::Aead));
    }

    /// Rotation is a schedule, not a transaction: a blob sealed under the
    /// previous version must say so rather than fail as an authentication
    /// error, or the first rotation looks like a total key compromise.
    #[test]
    fn a_blob_from_another_key_version_names_the_version() {
        let sealed = ConfigKey::from_hex(VECTOR_KEY, 2)
            .unwrap()
            .seal("sk-a", "org_1")
            .unwrap();
        assert_eq!(sealed.key_version, 2);
        assert_eq!(
            vector_key().open(&sealed, "org_1"),
            Err(OpenError::KeyVersion {
                found: 2,
                holding: 1
            })
        );
    }

    /// Shape errors point at a specific bug. A truncated column reported as an
    /// authentication failure sends the reader at the key instead.
    #[test]
    fn shape_errors_are_distinguished_from_authentication_failures() {
        let key = vector_key();
        let good = key.seal("sk-a", "org_1").unwrap();

        let short_nonce = Sealed {
            nonce: "0011".to_string(),
            ..good.clone()
        };
        assert_eq!(
            key.open(&short_nonce, "org_1"),
            Err(OpenError::NonceSize(2))
        );

        let truncated = Sealed {
            ciphertext: "00112233".to_string(),
            ..good.clone()
        };
        assert_eq!(key.open(&truncated, "org_1"), Err(OpenError::TooShort(4)));

        let not_hex = Sealed {
            ciphertext: "zz".repeat(20),
            ..good.clone()
        };
        assert!(matches!(
            key.open(&not_hex, "org_1"),
            Err(OpenError::NotHex(_))
        ));
    }

    #[test]
    fn a_master_key_must_be_thirty_two_bytes() {
        assert_eq!(
            ConfigKey::from_hex("abcd", 1).unwrap_err(),
            KeyError::Size { found: 2 }
        );
        assert_eq!(
            ConfigKey::from_hex("zz".repeat(32).as_str(), 1).unwrap_err(),
            KeyError::NotHex
        );
        assert!(ConfigKey::from_hex(VECTOR_KEY, 1).is_ok());
        // Whitespace from a heredoc'd secret is the common operational slip.
        assert!(ConfigKey::from_hex(&format!("  {VECTOR_KEY}\n"), 1).is_ok());
    }

    /// `ConfigKey` lives in `AppState`, so something will eventually format it.
    #[test]
    fn debug_never_prints_the_key() {
        let rendered = format!("{:?}", vector_key());
        assert!(!rendered.contains("0001020304"), "{rendered}");
        assert!(rendered.contains("REDACTED"), "{rendered}");
    }

    /// A nonce is generated per seal. Repeating one under the same key is the
    /// one mistake GCM does not survive.
    #[test]
    fn every_seal_draws_a_fresh_nonce() {
        let key = vector_key();
        let nonces: std::collections::HashSet<String> = (0..64)
            .map(|_| key.seal("same-plaintext", "org_1").unwrap().nonce)
            .collect();
        assert_eq!(nonces.len(), 64);
    }
}
