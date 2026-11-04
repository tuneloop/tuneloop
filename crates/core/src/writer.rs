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
use crate::spool::{Spool, SpoolReader};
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

    /// Drop a deleted file's offset. If a late frame re-creates the file, it
    /// starts at 0 and a stale offset would skip it for good.
    fn forget(&mut self, file: &Path) {
        if let Some(name) = file.file_name().and_then(|n| n.to_str()) {
            self.offsets.remove(name);
        }
    }
}

/// How long after midnight UTC yesterday's day-file stays protected.
///
/// A frame goes into the file of the day its request was *received* (see
/// `Spool::append`), so a stream that starts at 23:58 appends to yesterday's
/// file after midnight. If that file has been deleted, the frame is lost: it
/// goes either into the spool's still-open handle on the deleted file or into a
/// fresh file the checkpoint has a stale offset for. The gateway sets no total
/// request timeout, so no grace is a hard bound. Six hours is far past any one
/// model call, and [`reclaim_drained`] forgets offsets so a re-created file
/// still drains.
pub const RECLAIM_GRACE: std::time::Duration = std::time::Duration::from_secs(6 * 3600);

/// The earliest day-file a reclaim at `now_ms` must leave alone. It and every
/// later file are protected.
pub fn protected_from(now_ms: u64) -> String {
    let cutoff = now_ms.saturating_sub(RECLAIM_GRACE.as_millis() as u64);
    format!("{}.tlr", crate::time::date_of(cutoff))
}

/// Spool day-files that have been durably written and can be removed.
///
/// Not a retention policy: a drained spool file is a *redundant copy*. The
/// bodies live in the blob store and the metadata in Postgres, both written
/// before the checkpoint advanced, so deleting a fully-drained file loses
/// nothing. It matters because the spool holds bodies uncompressed while the
/// blob store zstds them — the write-ahead log runs several times the size of
/// what it is backing up.
///
/// Two kinds of file are never offered, whatever the checkpoint says. One is
/// the protected day and every day after it, because the gateway may still be
/// appending to them (see [`RECLAIM_GRACE`]). The other is the most recent
/// `keep` drained days, which exist to rebuild Postgres from if it is ever lost.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Reclaimable {
    /// Fully drained, older than the protected day, and past the `keep` newest.
    pub files: Vec<PathBuf>,
    pub bytes: u64,
    /// Drained, but held back as insurance.
    pub retained: usize,
    /// Not yet fully written to Postgres. Never offered.
    pub undrained: usize,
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

/// Which spool files are safe to delete, by the checkpoint on disk.
///
/// `protect_from` is the earliest day-file to keep: today's, or
/// [`protected_from`] for a caller racing a live gateway. It's named rather
/// than derived so a test can reason about a fixed clock. Day names sort
/// chronologically, so any file whose name sorts at or after it is kept,
/// including one dated ahead of this clock.
pub fn reclaimable(
    spool_dir: &Path,
    protect_from: &str,
    keep: usize,
) -> std::io::Result<Reclaimable> {
    offer(spool_dir, &Checkpoint::load(spool_dir), protect_from, keep)
}

fn offer(
    spool_dir: &Path,
    checkpoint: &Checkpoint,
    protect_from: &str,
    keep: usize,
) -> std::io::Result<Reclaimable> {
    let spool = Spool::open(spool_dir)?;

    let mut drained: Vec<(PathBuf, u64)> = Vec::new();
    let mut report = Reclaimable::default();

    for path in spool.files()? {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        if name.as_str() >= protect_from {
            continue;
        }
        let size = std::fs::metadata(&path)?.len();
        // Equality, not `>=`: a checkpoint claiming more than the file holds
        // means something is wrong, and deleting on that basis would be the
        // worst possible response to it.
        if checkpoint.offset_for(&path) == size {
            drained.push((path, size));
        } else {
            report.undrained += 1;
        }
    }

    // Newest first, so `keep` holds back the most useful ones.
    drained.sort_by(|a, b| b.0.cmp(&a.0));
    report.retained = drained.len().min(keep);
    for (path, size) in drained.into_iter().skip(keep) {
        report.bytes += size;
        report.files.push(path);
    }
    report.files.sort();
    Ok(report)
}

/// Delete what `checkpoint` says is drained, and forget those files' offsets.
///
/// For the process that owns the checkpoint. It works from the in-memory copy
/// and saves it, so a later save can't write the deleted offsets back.
pub fn reclaim_drained(
    spool_dir: &Path,
    checkpoint: &mut Checkpoint,
    protect_from: &str,
    keep: usize,
) -> std::io::Result<Reclaimable> {
    let report = offer(spool_dir, checkpoint, protect_from, keep)?;
    if report.files.is_empty() {
        return Ok(report);
    }
    reclaim(&report)?;
    for file in &report.files {
        checkpoint.forget(file);
    }
    checkpoint.save(spool_dir)?;
    Ok(report)
}

/// Delete the files a [`reclaimable`] report named. Returns bytes freed.
///
/// A file that vanished between the two calls is not an error: something else
/// removing a redundant copy is the outcome we wanted anyway.
pub fn reclaim(report: &Reclaimable) -> std::io::Result<u64> {
    let mut freed = 0;
    for path in &report.files {
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        match std::fs::remove_file(path) {
            Ok(()) => freed += size,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(freed)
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

    /// Delete drained day-files older than the protected day, keeping the
    /// newest `keep` of them. See [`reclaim_drained`].
    pub fn reclaim(&mut self, protect_from: &str, keep: usize) -> std::io::Result<Reclaimable> {
        reclaim_drained(&self.spool_dir, &mut self.checkpoint, protect_from, keep)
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

                let request_blob = self.put(&frame.request_body).await?;
                let response_blob = self.put(&frame.response_body).await?;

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

    async fn put(&self, body: &[u8]) -> Result<Option<BlobRef>, WriterError> {
        if body.is_empty() {
            return Ok(None);
        }
        self.blobs
            .put(body)
            .await
            .map(Some)
            .map_err(WriterError::Blob)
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

    #[test]
    fn only_fully_drained_files_older_than_the_grace_window_are_offered() {
        let dir = std::env::temp_dir().join(format!("tlr-reclaim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let write = |name: &str, bytes: usize| {
            std::fs::write(dir.join(name), vec![b'x'; bytes]).unwrap();
        };
        write("2026-09-05.tlr", 100);
        write("2026-09-06.tlr", 200);
        write("2026-09-07.tlr", 300);
        write("2026-09-08.tlr", 400);

        let mut checkpoint = Checkpoint::default();
        checkpoint.set(&dir.join("2026-09-05.tlr"), 100);
        checkpoint.set(&dir.join("2026-09-06.tlr"), 200);
        // Partially drained: still holds records Postgres has not seen.
        checkpoint.set(&dir.join("2026-09-07.tlr"), 150);
        checkpoint.save(&dir).unwrap();

        let report = reclaimable(&dir, "2026-09-08.tlr", 1).unwrap();
        assert_eq!(
            report.files,
            vec![dir.join("2026-09-05.tlr")],
            "the oldest drained file, with the newest drained one held back"
        );
        assert_eq!(report.bytes, 100);
        assert_eq!(report.retained, 1, "2026-09-06 is the insurance copy");
        assert_eq!(report.undrained, 1, "2026-09-07 is not fully written");

        assert_eq!(reclaim(&report).unwrap(), 100);
        assert!(!dir.join("2026-09-05.tlr").exists());
        assert!(
            dir.join("2026-09-06.tlr").exists(),
            "insurance must survive"
        );
        assert!(
            dir.join("2026-09-07.tlr").exists(),
            "undrained must survive"
        );
        assert!(dir.join("2026-09-08.tlr").exists(), "today must survive");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn every_day_file_from_the_protected_one_on_is_kept() {
        let dir = temp_dir("protected");
        let mut checkpoint = Checkpoint::default();
        for (name, bytes) in [
            ("2026-09-05.tlr", 100),
            ("2026-09-06.tlr", 200),
            ("2026-09-07.tlr", 300),
        ] {
            std::fs::write(dir.join(name), vec![b'x'; bytes]).unwrap();
            checkpoint.set(&dir.join(name), bytes as u64);
        }
        checkpoint.save(&dir).unwrap();

        // Inside the grace window after midnight on 09-07, the protected day
        // is still 09-06: a stream received on 09-06 can still be appending.
        let report = reclaimable(&dir, "2026-09-06.tlr", 0).unwrap();
        assert_eq!(
            report.files,
            vec![dir.join("2026-09-05.tlr")],
            "09-06 is inside the grace window and 09-07 is today"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn yesterday_stays_protected_through_the_grace_window() {
        const MIDNIGHT_NOV_5: u64 = 1_793_836_800_000;
        let grace = RECLAIM_GRACE.as_millis() as u64;

        assert_eq!(protected_from(MIDNIGHT_NOV_5 - 1), "2026-11-04.tlr");
        assert_eq!(
            protected_from(MIDNIGHT_NOV_5 + 30 * 60 * 1000),
            "2026-11-04.tlr",
            "half an hour past midnight, yesterday's streams may still be landing"
        );
        assert_eq!(protected_from(MIDNIGHT_NOV_5 + grace - 1), "2026-11-04.tlr");
        assert_eq!(protected_from(MIDNIGHT_NOV_5 + grace), "2026-11-05.tlr");
    }

    #[test]
    fn a_reclaimed_file_leaves_no_offset_behind() {
        let dir = temp_dir("forget");
        std::fs::write(dir.join("2026-09-05.tlr"), vec![b'x'; 100]).unwrap();
        let mut checkpoint = Checkpoint::default();
        checkpoint.set(&dir.join("2026-09-05.tlr"), 100);
        checkpoint.save(&dir).unwrap();

        let report = reclaim_drained(&dir, &mut checkpoint, "2026-09-08.tlr", 0).unwrap();
        assert_eq!(report.files, vec![dir.join("2026-09-05.tlr")]);
        assert!(!dir.join("2026-09-05.tlr").exists());

        // A request longer than the grace window re-creates the file. Its
        // first frame is at offset 0, and a stale offset of 100 would skip it.
        assert_eq!(checkpoint.offset_for(&dir.join("2026-09-05.tlr")), 0);
        assert_eq!(
            Checkpoint::load(&dir).offset_for(&dir.join("2026-09-05.tlr")),
            0,
            "and not on disk either, or a restart brings the stale offset back"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_checkpoint_claiming_more_than_the_file_holds_reclaims_nothing() {
        // Something is wrong if this happens, and deleting the evidence is the
        // worst available response to it.
        let dir = std::env::temp_dir().join(format!("tlr-reclaim-odd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("2026-09-05.tlr"), vec![b'x'; 100]).unwrap();

        let mut checkpoint = Checkpoint::default();
        checkpoint.set(&dir.join("2026-09-05.tlr"), 500);
        checkpoint.save(&dir).unwrap();

        let report = reclaimable(&dir, "2026-09-08.tlr", 0).unwrap();
        assert!(report.files.is_empty());
        assert_eq!(report.undrained, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_undrained_spool_offers_nothing_at_all() {
        let dir = std::env::temp_dir().join(format!("tlr-reclaim-none-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("2026-09-07.tlr"), vec![b'x'; 10]).unwrap();

        let report = reclaimable(&dir, "2026-09-08.tlr", 1).unwrap();
        assert!(
            report.files.is_empty(),
            "no checkpoint means nothing is durable yet"
        );
        assert_eq!(report.bytes, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
