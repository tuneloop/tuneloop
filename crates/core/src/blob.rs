//! Content-addressed storage for request and response bodies.
//!
//! Bodies are the ground truth we most care about keeping byte-exact, and they
//! are large — 150KB requests are ordinary for a coding agent. Putting them in
//! Postgres means WAL amplification and TOAST churn on every insert, for data
//! no query needs. So they live here, referenced from the row by digest.
//!
//! Addressing by digest rather than by request id is what makes the store
//! deduplicating for free: a coding agent resends nearly the same body every
//! turn, and identical bytes are stored once.
//!
//! The trait is the seam. `LocalFs` is what we run today; S3 is the same
//! interface with a different `put`.

use std::path::{Path, PathBuf};

use bytes::Bytes;
use sha2::{Digest, Sha256};

/// A handle to stored bytes. The hex digest of the *uncompressed* content, so
/// the same body always has the same reference regardless of how it was stored.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BlobRef(String);

impl BlobRef {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn from_digest(digest: impl Into<String>) -> Self {
        Self(digest.into())
    }
}

impl std::fmt::Display for BlobRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub trait BlobStore: Send + Sync {
    /// Store bytes and return their reference. Storing the same bytes twice is
    /// a no-op that returns the same reference.
    fn put(&self, bytes: &[u8]) -> std::io::Result<BlobRef>;

    /// Retrieve bytes previously stored.
    fn get(&self, reference: &BlobRef) -> std::io::Result<Bytes>;

    fn exists(&self, reference: &BlobRef) -> bool;
}

pub fn digest_of(bytes: &[u8]) -> BlobRef {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    BlobRef(format!("{:x}", hasher.finalize()))
}

/// Blobs on the local filesystem, zstd-compressed, fanned out by digest prefix
/// so no single directory collects every object.
pub struct LocalFs {
    root: PathBuf,
    level: i32,
}

impl LocalFs {
    /// zstd level 3: roughly 3-4x on JSON and SSE at a cost small enough to sit
    /// in the writer without thought. Higher levels buy little on this data.
    pub const DEFAULT_LEVEL: i32 = 3;

    pub fn open(root: impl Into<PathBuf>) -> std::io::Result<Self> {
        let root = root.into();
        std::fs::create_dir_all(&root)?;
        Ok(Self {
            root,
            level: Self::DEFAULT_LEVEL,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn path_for(&self, reference: &BlobRef) -> PathBuf {
        let digest = reference.as_str();
        let (prefix, rest) = digest.split_at(2.min(digest.len()));
        self.root.join(prefix).join(format!("{rest}.zst"))
    }
}

impl BlobStore for LocalFs {
    fn put(&self, bytes: &[u8]) -> std::io::Result<BlobRef> {
        let reference = digest_of(bytes);
        let path = self.path_for(&reference);
        if path.exists() {
            return Ok(reference);
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let compressed = zstd::encode_all(bytes, self.level)?;

        // Write to a temporary name and rename into place, so a crash mid-write
        // cannot leave a truncated blob at a digest that claims to be complete.
        let temp = path.with_extension(format!("zst.tmp{}", std::process::id()));
        std::fs::write(&temp, &compressed)?;
        std::fs::rename(&temp, &path)?;
        Ok(reference)
    }

    fn get(&self, reference: &BlobRef) -> std::io::Result<Bytes> {
        let compressed = std::fs::read(self.path_for(reference))?;
        Ok(Bytes::from(zstd::decode_all(&compressed[..])?))
    }

    fn exists(&self, reference: &BlobRef) -> bool {
        self.path_for(reference).exists()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tlr-blob-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn round_trips_bytes_exactly() {
        let store = LocalFs::open(temp_root("roundtrip")).unwrap();
        // SSE padding is the detail that must survive compression.
        let body = b"event: message_stop\ndata: {\"type\":\"message_stop\"}       \n\n";
        let reference = store.put(body).unwrap();
        assert_eq!(&store.get(&reference).unwrap()[..], body);
    }

    #[test]
    fn identical_bodies_are_stored_once() {
        let store = LocalFs::open(temp_root("dedupe")).unwrap();
        // A coding agent resends nearly the same body every turn; identical
        // ones should cost storage once.
        let body = vec![b'x'; 4096];
        let first = store.put(&body).unwrap();
        let second = store.put(&body).unwrap();
        assert_eq!(first, second);

        let files: Vec<_> = walk(store.root());
        assert_eq!(files.len(), 1, "{files:?}");
    }

    #[test]
    fn different_bodies_get_different_references() {
        let store = LocalFs::open(temp_root("distinct")).unwrap();
        assert_ne!(store.put(b"a").unwrap(), store.put(b"b").unwrap());
    }

    #[test]
    fn a_large_body_survives_intact() {
        let store = LocalFs::open(temp_root("large")).unwrap();
        // 150KB is an ordinary Claude Code request.
        let body: Vec<u8> = (0..150_000).map(|i| (i % 251) as u8).collect();
        let reference = store.put(&body).unwrap();
        assert_eq!(&store.get(&reference).unwrap()[..], &body[..]);
    }

    #[test]
    fn compression_actually_helps_on_this_data() {
        let store = LocalFs::open(temp_root("ratio")).unwrap();
        let body = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\"}\n\n"
            .repeat(500)
            .into_bytes();
        let reference = store.put(&body).unwrap();
        let stored = std::fs::metadata(store.path_for(&reference)).unwrap().len();
        assert!(
            stored < body.len() as u64 / 4,
            "stored {stored} of {} raw",
            body.len()
        );
    }

    #[test]
    fn an_empty_body_is_storable() {
        let store = LocalFs::open(temp_root("empty")).unwrap();
        let reference = store.put(b"").unwrap();
        assert!(store.exists(&reference));
        assert!(store.get(&reference).unwrap().is_empty());
    }

    #[test]
    fn a_missing_blob_is_an_error_not_a_panic() {
        let store = LocalFs::open(temp_root("missing")).unwrap();
        let absent = BlobRef::from_digest("0".repeat(64));
        assert!(!store.exists(&absent));
        assert!(store.get(&absent).is_err());
    }

    #[test]
    fn no_temporary_files_are_left_behind() {
        let store = LocalFs::open(temp_root("clean")).unwrap();
        store.put(b"something").unwrap();
        assert!(
            walk(store.root()).iter().all(|p| p.ends_with(".zst")),
            "a crash-safe rename must not leave .tmp files: {:?}",
            walk(store.root())
        );
    }

    fn walk(root: &Path) -> Vec<String> {
        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir(root) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(walk(&path));
            } else {
                out.push(path.to_string_lossy().to_string());
            }
        }
        out
    }
}
