//! Drains the spool into the blob store and Postgres.
//!
//! This is the second half of the durability story. The gateway's only
//! obligation during a request is to get bytes onto the spool; everything
//! expensive — compression, hashing, a database round trip — happens here,
//! afterwards, on a task nothing is waiting for.
//!
//! The checkpoint is what makes an outage cost throughput instead of traces.
//! It advances only after a record is durably in Postgres, so a database that
//! is down simply means the spool grows and the writer catches up later. The
//! cost of being wrong in the safe direction is a re-offered record, and
//! inserts are idempotent precisely so that costs nothing.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::blob::{BlobRef, BlobStore};
use crate::spool::SpoolReader;
use crate::store::Store;

const CHECKPOINT: &str = ".checkpoint";

/// How far into each spool file we have durably written.
#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
pub struct Checkpoint {
    /// File name to byte offset. Names rather than paths, so moving the spool
    /// directory does not orphan progress.
    offsets: BTreeMap<String, u64>,
}

impl Checkpoint {
    pub fn load(dir: &Path) -> Self {
        std::fs::read(dir.join(CHECKPOINT))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        let path = dir.join(CHECKPOINT);
        let temp = path.with_extension(format!("tmp{}", std::process::id()));
        std::fs::write(&temp, serde_json::to_vec_pretty(self)?)?;
        // Rename so a crash mid-write cannot leave a checkpoint that claims
        // more progress than was made.
        std::fs::rename(&temp, &path)
    }

    fn offset_for(&self, file: &Path) -> u64 {
        file.file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| self.offsets.get(n))
            .copied()
            .unwrap_or(0)
    }

    fn set(&mut self, file: &Path, offset: u64) {
        if let Some(name) = file.file_name().and_then(|n| n.to_str()) {
            self.offsets.insert(name.to_string(), offset);
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DrainReport {
    pub read: usize,
    pub written: usize,
    /// Already present, which is the normal outcome of re-offering after a
    /// checkpoint that did not advance.
    pub duplicates: usize,
}

pub struct Writer<B: BlobStore> {
    spool_dir: PathBuf,
    blobs: B,
    store: Store,
    checkpoint: Checkpoint,
}

impl<B: BlobStore> Writer<B> {
    pub fn new(spool_dir: impl Into<PathBuf>, blobs: B, store: Store) -> Self {
        let spool_dir = spool_dir.into();
        let checkpoint = Checkpoint::load(&spool_dir);
        Self {
            spool_dir,
            blobs,
            store,
            checkpoint,
        }
    }

    pub fn checkpoint(&self) -> &Checkpoint {
        &self.checkpoint
    }

    /// Read everything not yet written, and write it.
    ///
    /// Stops at the first failure rather than skipping past it: the offset for
    /// that file stays put, so the next pass retries from the same record. A
    /// record that can never be written would block its file, which is the
    /// right trade for a capture-first product — silence about a stuck trace
    /// is worse than a stalled queue that reports itself.
    pub async fn drain_once(&mut self) -> Result<DrainReport, WriterError> {
        let mut report = DrainReport::default();
        let mut files: Vec<PathBuf> = std::fs::read_dir(&self.spool_dir)
            .map_err(WriterError::Spool)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "tlr"))
            .collect();
        files.sort();

        for file in files {
            let start = self.checkpoint.offset_for(&file);
            let mut reader = SpoolReader::open_at(&file, start).map_err(WriterError::Spool)?;

            loop {
                let Some(frame) = reader.next() else { break };
                report.read += 1;

                let request_blob = self.put(&frame.request_body)?;
                let response_blob = self.put(&frame.response_body)?;

                match self
                    .store
                    .insert(&frame.record, request_blob.as_ref(), response_blob.as_ref())
                    .await
                {
                    Ok(true) => report.written += 1,
                    Ok(false) => report.duplicates += 1,
                    Err(source) => {
                        // Persist progress up to the record before this one,
                        // then surface the failure.
                        self.checkpoint.save(&self.spool_dir).ok();
                        return Err(WriterError::Store(source));
                    }
                }

                self.checkpoint.set(&file, reader.offset());
            }
        }

        if report.read > 0 {
            self.checkpoint
                .save(&self.spool_dir)
                .map_err(WriterError::Spool)?;
        }
        Ok(report)
    }

    fn put(&self, body: &[u8]) -> Result<Option<BlobRef>, WriterError> {
        if body.is_empty() {
            return Ok(None);
        }
        self.blobs.put(body).map(Some).map_err(WriterError::Blob)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum WriterError {
    #[error("reading the spool: {0}")]
    Spool(#[source] std::io::Error),
    #[error("writing a blob: {0}")]
    Blob(#[source] std::io::Error),
    #[error("writing to postgres: {0}")]
    Store(#[source] crate::store::StoreError),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tlr-ckpt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_checkpoint_round_trips() {
        let dir = temp_dir("roundtrip");
        let mut cp = Checkpoint::default();
        cp.set(Path::new("/spool/2026-09-07.tlr"), 4096);
        cp.save(&dir).unwrap();

        let loaded = Checkpoint::load(&dir);
        assert_eq!(
            loaded.offset_for(Path::new("/elsewhere/2026-09-07.tlr")),
            4096,
            "offsets key on the file name, so moving the directory keeps progress"
        );
    }

    #[test]
    fn an_absent_checkpoint_starts_from_the_beginning() {
        let dir = temp_dir("absent");
        let cp = Checkpoint::load(&dir);
        assert_eq!(cp.offset_for(Path::new("anything.tlr")), 0);
    }

    #[test]
    fn a_corrupt_checkpoint_starts_over_rather_than_failing() {
        // Re-reading the spool is free, because inserts are idempotent.
        // Refusing to start because a small JSON file is damaged is not.
        let dir = temp_dir("corrupt");
        std::fs::write(dir.join(CHECKPOINT), b"{ not json").unwrap();
        assert_eq!(Checkpoint::load(&dir).offset_for(Path::new("x.tlr")), 0);
    }

    #[test]
    fn saving_leaves_no_temporary_file_behind() {
        let dir = temp_dir("clean");
        Checkpoint::default().save(&dir).unwrap();
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec![CHECKPOINT.to_string()], "{names:?}");
    }
}
