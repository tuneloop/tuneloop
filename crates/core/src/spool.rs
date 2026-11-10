//! A durable append-only log of captured requests.
//!
//! This is the thing that makes capture the product rather than a nice-to-have.
//! LiteLLM's equivalent is an in-process queue that silently drops on overflow
//! and vanishes on crash — the correct trade when logging is secondary to
//! serving traffic, and the wrong one when the traces *are* the deliverable.
//!
//! So bytes land here first, before any database or object store is involved.
//! A Postgres outage, a slow blob upload or a process crash cannot lose a trace
//! that reached the spool; the writer catches up afterwards.
//!
//! Frame layout, little-endian:
//!
//! ```text
//! magic     4 bytes  "TLR1"
//! meta_len  u32      length of the JSON record
//! req_len   u32      length of the raw request body
//! resp_len  u32      length of the raw response bytes
//! meta      meta_len JSON
//! req       req_len  raw
//! resp      resp_len raw
//! ```
//!
//! Bodies stay raw rather than being base64'd into the JSON, because they are
//! the ground truth we most care about keeping byte-exact and they are large.
//!
//! We flush to the OS on every frame but do not `fsync`. A process crash — the
//! failure that actually happens — keeps everything already written, because
//! the page cache outlives the process. Paying an fsync per record to also
//! survive a machine losing power is not worth the throughput.

use std::fs::{File, OpenOptions};
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use bytes::Bytes;

use crate::record::CaptureRecord;

const MAGIC: &[u8; 4] = b"TLR1";
const HEADER_LEN: usize = 4 + 4 + 4 + 4;

/// One captured exchange, as read back off disk.
#[derive(Debug, Clone)]
pub struct Frame {
    pub record: CaptureRecord,
    pub request_body: Bytes,
    pub response_body: Bytes,
}

pub struct Spool {
    dir: PathBuf,
    /// The day the open file belongs to, so we roll at midnight without a timer.
    open_day: Option<String>,
    file: Option<File>,
}

impl Spool {
    pub fn open(dir: impl Into<PathBuf>) -> std::io::Result<Self> {
        let dir = dir.into();
        std::fs::create_dir_all(&dir)?;
        Ok(Self {
            dir,
            open_day: None,
            file: None,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Append one exchange. Returns the number of bytes written.
    pub fn append(
        &mut self,
        record: &CaptureRecord,
        request_body: &[u8],
        response_body: &[u8],
    ) -> std::io::Result<usize> {
        let meta = serde_json::to_vec(record)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;

        let day = day_of(record.received_at_ms);
        let file = self.file_for(&day)?;

        let mut frame =
            Vec::with_capacity(HEADER_LEN + meta.len() + request_body.len() + response_body.len());
        frame.extend_from_slice(MAGIC);
        frame.extend_from_slice(&(meta.len() as u32).to_le_bytes());
        frame.extend_from_slice(&(request_body.len() as u32).to_le_bytes());
        frame.extend_from_slice(&(response_body.len() as u32).to_le_bytes());
        frame.extend_from_slice(&meta);
        frame.extend_from_slice(request_body);
        frame.extend_from_slice(response_body);

        // One write call, so a frame is never interleaved with another writer's.
        file.write_all(&frame)?;
        file.flush()?;
        Ok(frame.len())
    }

    fn file_for(&mut self, day: &str) -> std::io::Result<&mut File> {
        if self.open_day.as_deref() != Some(day) {
            let path = self.dir.join(format!("{day}.tlr"));
            let file = OpenOptions::new().create(true).append(true).open(path)?;
            self.file = Some(file);
            self.open_day = Some(day.to_string());
        }
        Ok(self.file.as_mut().expect("just set"))
    }

    /// Every spool file, oldest first.
    pub fn files(&self) -> std::io::Result<Vec<PathBuf>> {
        let mut paths: Vec<PathBuf> = std::fs::read_dir(&self.dir)?
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "tlr"))
            .collect();
        paths.sort();
        Ok(paths)
    }
}

/// Read frames back from one spool file.
///
/// A torn tail — the last frame of a process that died mid-append — ends
/// iteration cleanly rather than erroring. Everything fully written is
/// readable, and a partial frame is discarded, which is the durability
/// semantic the writer is built around.
pub struct SpoolReader {
    reader: BufReader<File>,
    /// Bytes consumed by frames returned so far. A partially-read torn frame
    /// does not advance this, so resuming from it re-reads the tear rather
    /// than starting mid-frame.
    offset: u64,
    pending: u64,
    skipped: u64,
}

impl SpoolReader {
    /// Records skipped because their metadata did not deserialize.
    ///
    /// Non-zero means this build is reading a log written by a different one.
    /// Surfaced rather than swallowed: silently returning fewer records than
    /// the file holds is how a capture bug hides.
    pub fn skipped(&self) -> u64 {
        self.skipped
    }

    pub fn open(path: impl AsRef<Path>) -> std::io::Result<Self> {
        Self::open_at(path, 0)
    }

    /// Resume reading from a byte offset a previous run recorded.
    pub fn open_at(path: impl AsRef<Path>, offset: u64) -> std::io::Result<Self> {
        let mut file = File::open(path)?;
        if offset > 0 {
            file.seek(SeekFrom::Start(offset))?;
        }
        Ok(Self {
            reader: BufReader::new(file),
            offset,
            pending: 0,
            skipped: 0,
        })
    }

    /// The offset just past the last complete frame returned. Safe to persist:
    /// resuming here yields exactly the frames not yet seen.
    pub fn offset(&self) -> u64 {
        self.offset
    }

    fn read_exact_or_eof(&mut self, buf: &mut [u8]) -> std::io::Result<bool> {
        let mut filled = 0;
        while filled < buf.len() {
            match self.reader.read(&mut buf[filled..])? {
                0 => return Ok(false), // clean EOF, or a torn frame
                n => filled += n,
            }
        }
        self.pending += buf.len() as u64;
        Ok(true)
    }
}

impl Iterator for SpoolReader {
    type Item = Frame;

    fn next(&mut self) -> Option<Frame> {
        self.pending = 0;
        let mut header = [0u8; HEADER_LEN];
        if !self.read_exact_or_eof(&mut header).ok()? {
            return None;
        }
        if &header[0..4] != MAGIC {
            // Desync: refuse to guess where the next frame starts.
            return None;
        }

        let meta_len = u32::from_le_bytes(header[4..8].try_into().ok()?) as usize;
        let req_len = u32::from_le_bytes(header[8..12].try_into().ok()?) as usize;
        let resp_len = u32::from_le_bytes(header[12..16].try_into().ok()?) as usize;

        let mut meta = vec![0u8; meta_len];
        if !self.read_exact_or_eof(&mut meta).ok()? {
            return None;
        }
        let mut request_body = vec![0u8; req_len];
        if !self.read_exact_or_eof(&mut request_body).ok()? {
            return None;
        }
        let mut response_body = vec![0u8; resp_len];
        if !self.read_exact_or_eof(&mut response_body).ok()? {
            return None;
        }

        // A record whose metadata will not deserialize is skipped, not fatal.
        //
        // The framing is self-describing -- magic plus three lengths -- so we
        // know exactly where the next record starts even when this one's JSON
        // is a shape this build no longer understands. Stopping here would
        // conflate "this record is unreadable" with "the log ends here", and
        // hide every record after it. That is the opposite of what a durable
        // append-only log is for. A magic desync is different and still stops
        // the read: there, we genuinely do not know where the next frame is.
        match serde_json::from_slice::<CaptureRecord>(&meta) {
            Ok(record) => {
                self.offset += self.pending;
                Some(Frame {
                    record,
                    request_body: Bytes::from(request_body),
                    response_body: Bytes::from(response_body),
                })
            }
            Err(_) => {
                self.offset += self.pending;
                self.skipped += 1;
                self.next()
            }
        }
    }
}

/// `YYYY-MM-DD` from a unix-millis timestamp, so retention is a file operation.
fn day_of(millis: u64) -> String {
    crate::time::date_of(millis)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::record::{Shape, Usage};

    pub(crate) fn record(id: &str, millis: u64) -> CaptureRecord {
        CaptureRecord {
            id: id.to_string(),
            received_at_ms: millis,
            key_prefix: "tl_sk_abcdef".into(),
            org_id: Some("org_test".into()),
            key_id: Some("k_test".into()),
            signals: None,
            classifier_fingerprint: None,
            failover_ms: None,
            failover_status: None,
            remedies_applied: Vec::new(),
            inbound_protocol: "anthropic".into(),
            method: "POST".into(),
            path: "/v1/messages".into(),
            unmatched_route: false,
            provider_id: "anthropic".into(),
            wire: "anthropic_messages".into(),
            transport: "http".into(),
            model_requested: Some("claude-opus-5".into()),
            model_upstream: "claude-opus-5".into(),
            upstream_url: "https://api.anthropic.com/v1/messages".into(),
            body_rewritten: false,
            stream: true,
            status: 200,
            stop_reason: Some("end_turn".into()),
            error_kind: None,
            client_aborted: false,
            upstream_request_id: None,
            upstream_message_id: None,
            previous_response_id: None,
            store: None,
            ttft_ms: Some(600),
            dispatch_ms: Some(4),
            upstream_ttft_ms: Some(596),
            classifier_ms: None,
            legacy_task_type: None,
            legacy_predicted_complexity: None,
            classifier_status: None,
            classifier_error: None,
            classifier_model: None,
            classifier_input_tokens: None,
            classifier_output_tokens: None,
            classifier_cost_usd: None,
            duration_ms: 2110,
            request_bytes: 9,
            response_bytes: 11,
            response_truncated: false,
            sse_event_count: 6,
            usage: Usage::default(),
            harness: Some("claude-cli".into()),
            harness_version: Some("2.1.233".into()),
            session_id: None,
            agent_id: None,
            synthetic: None,
            betas: vec![],
            shape: Shape::default(),
            request_headers: Default::default(),
            response_headers: Default::default(),
            credential_mode: "provider".into(),
            cost: Default::default(),
            anthropic_limits: None,
            turn_kind: None,
            harness_prompt_kind: None,
            turn_id: None,
            cache_warmth: None,
            cache_prefix_tokens: None,
            pin_hit: None,
            pin_model: None,
            route_model: None,
            route_reason: None,
            predicted_model: None,
            target_prefix_tokens: None,
            recheck_attempt: None,
            config_version: None,
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tlr-spool-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn round_trips_records_and_bodies_byte_for_byte() {
        let dir = temp_dir("roundtrip");
        let mut spool = Spool::open(&dir).unwrap();

        // Anthropic's SSE padding is the detail that proves byte fidelity.
        let req = br#"{"model":"claude-opus-5"}"#;
        let resp = b"event: message_stop\ndata: {\"type\":\"message_stop\"}       \n\n";
        spool
            .append(&record("a", 1_760_000_000_000), req, resp)
            .unwrap();
        spool
            .append(&record("b", 1_760_000_000_001), req, resp)
            .unwrap();

        let files = spool.files().unwrap();
        assert_eq!(files.len(), 1);

        let frames: Vec<Frame> = SpoolReader::open(&files[0]).unwrap().collect();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].record.id, "a");
        assert_eq!(frames[1].record.id, "b");
        assert_eq!(&frames[0].request_body[..], req);
        assert_eq!(&frames[0].response_body[..], resp);
    }

    #[test]
    fn a_torn_tail_ends_iteration_instead_of_losing_the_file() {
        let dir = temp_dir("torn");
        let mut spool = Spool::open(&dir).unwrap();
        spool
            .append(&record("good", 1_760_000_000_000), b"{}", b"ok")
            .unwrap();
        spool
            .append(&record("also-good", 1_760_000_000_001), b"{}", b"ok")
            .unwrap();

        // Simulate a process dying mid-append: the tail of the second frame
        // never reached disk.
        let path = spool.files().unwrap()[0].clone();
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.truncate(bytes.len() - 12);
        std::fs::write(&path, bytes).unwrap();

        let frames: Vec<Frame> = SpoolReader::open(&path).unwrap().collect();
        assert_eq!(
            frames.len(),
            1,
            "the whole frames before the tear must survive"
        );
        assert_eq!(frames[0].record.id, "good");
    }

    #[test]
    fn an_empty_spool_reads_as_no_frames() {
        let dir = temp_dir("empty");
        let mut spool = Spool::open(&dir).unwrap();
        spool
            .append(&record("x", 1_760_000_000_000), b"", b"")
            .unwrap();
        let frames: Vec<Frame> = SpoolReader::open(&spool.files().unwrap()[0])
            .unwrap()
            .collect();
        assert_eq!(frames.len(), 1);
        assert!(frames[0].request_body.is_empty());
    }

    #[test]
    fn reopening_appends_rather_than_truncating() {
        let dir = temp_dir("reopen");
        Spool::open(&dir)
            .unwrap()
            .append(&record("first", 1_760_000_000_000), b"{}", b"a")
            .unwrap();
        let mut second = Spool::open(&dir).unwrap();
        second
            .append(&record("second", 1_760_000_000_001), b"{}", b"b")
            .unwrap();

        let frames: Vec<Frame> = SpoolReader::open(&second.files().unwrap()[0])
            .unwrap()
            .collect();
        assert_eq!(
            frames.len(),
            2,
            "a restart must not lose yesterday's traces"
        );
    }

    #[test]
    fn rolls_to_a_new_file_on_a_new_day() {
        let dir = temp_dir("roll");
        let mut spool = Spool::open(&dir).unwrap();
        spool
            .append(&record("day1", 1_760_000_000_000), b"{}", b"a")
            .unwrap();
        spool
            .append(&record("day2", 1_760_000_000_000 + 86_400_000), b"{}", b"b")
            .unwrap();
        assert_eq!(spool.files().unwrap().len(), 2, "retention wants day files");
    }

    #[test]
    fn an_unreadable_record_does_not_hide_the_ones_after_it() {
        // A log written by a build with a different record shape. One record
        // this build cannot deserialize must cost that record, not the rest of
        // the file -- the framing says exactly where the next one starts.
        let dir = temp_dir("skip-unreadable");
        let mut spool = Spool::open(&dir).unwrap();
        spool.append(&record("a", 1), b"req-a", b"resp-a").unwrap();

        // Hand-write a frame whose metadata is valid JSON but not a record.
        let path = spool.files().unwrap()[0].clone();
        let meta = br#"{"id":"legacy","upstream":"anthropic"}"#;
        let mut frame = Vec::new();
        frame.extend_from_slice(MAGIC);
        frame.extend_from_slice(&(meta.len() as u32).to_le_bytes());
        frame.extend_from_slice(&3u32.to_le_bytes());
        frame.extend_from_slice(&4u32.to_le_bytes());
        frame.extend_from_slice(meta);
        frame.extend_from_slice(b"req");
        frame.extend_from_slice(b"resp");
        {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            file.write_all(&frame).unwrap();
        }

        let mut spool = Spool::open(&dir).unwrap();
        spool.append(&record("c", 3), b"req-c", b"resp-c").unwrap();

        let mut reader = SpoolReader::open(&path).unwrap();
        let ids: Vec<String> = reader.by_ref().map(|f| f.record.id).collect();
        assert_eq!(
            ids,
            vec!["a".to_string(), "c".to_string()],
            "the record after the unreadable one must still arrive"
        );
        assert_eq!(reader.skipped(), 1, "and the skip must be visible");
    }

    /// A frame written before the gateway knew about organizations must still
    /// drain after the upgrade.
    ///
    /// The spool needs no format change for `org_id`: `MAGIC` is unchanged and
    /// the metadata is the whole `CaptureRecord` as JSON, so an added field
    /// costs a frame only if serde makes it. `#[serde(default)]` is what stops
    /// the upgrade stranding whatever is already on disk — and
    /// `skip_serializing_if` is the other half, keeping a frame this build
    /// writes readable by the build before it, which is what makes a rollback
    /// safe rather than a decision about the queue.
    ///
    /// `None` here is not "unknown tenant" — it is *captured before the gateway
    /// had tenants*, which is exactly why `requests.org_id` is nullable.
    #[test]
    fn a_frame_written_before_org_id_still_drains() {
        let dir = temp_dir("legacy-no-org");
        let mut spool = Spool::open(&dir).unwrap();
        spool
            .append(&record("current", 1), b"req-a", b"resp-a")
            .unwrap();
        let path = spool.files().unwrap()[0].clone();

        // The same record as the previous build would have written it: every
        // field this one writes, minus the one it did not know about.
        let mut meta = serde_json::to_value(record("legacy", 2)).unwrap();
        assert!(
            meta.as_object_mut().unwrap().remove("org_id").is_some(),
            "the record must carry org_id, or this test is asserting nothing"
        );
        let meta = serde_json::to_vec(&meta).unwrap();

        let mut frame = Vec::new();
        frame.extend_from_slice(MAGIC);
        frame.extend_from_slice(&(meta.len() as u32).to_le_bytes());
        frame.extend_from_slice(&5u32.to_le_bytes());
        frame.extend_from_slice(&6u32.to_le_bytes());
        frame.extend_from_slice(&meta);
        frame.extend_from_slice(b"req-b");
        frame.extend_from_slice(b"resp-b");
        {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            file.write_all(&frame).unwrap();
        }

        let mut reader = SpoolReader::open(&path).unwrap();
        let frames: Vec<_> = reader.by_ref().collect();
        assert_eq!(reader.skipped(), 0, "the legacy frame must not be skipped");

        let ids: Vec<&str> = frames.iter().map(|f| f.record.id.as_str()).collect();
        assert_eq!(ids, vec!["current", "legacy"]);
        assert_eq!(
            frames[1].record.org_id, None,
            "a frame from before org_id reads as no tenant, not as a made-up one"
        );
        assert_eq!(
            frames[1].record.key_prefix, "tl_sk_abcdef",
            "and the rest of the record survives the missing field"
        );
        assert_eq!(&frames[1].request_body[..], b"req-b");
    }

    #[test]
    fn a_multi_megabyte_body_survives_intact() {
        let dir = temp_dir("big");
        let mut spool = Spool::open(&dir).unwrap();
        let big = vec![b'x'; 3 * 1024 * 1024];
        spool
            .append(&record("big", 1_760_000_000_000), &big, b"ok")
            .unwrap();

        let frames: Vec<Frame> = SpoolReader::open(&spool.files().unwrap()[0])
            .unwrap()
            .collect();
        assert_eq!(frames[0].request_body.len(), big.len());
        assert_eq!(&frames[0].request_body[..], &big[..]);
    }

    #[test]
    fn day_names_are_calendar_correct() {
        // 2025-10-09T07:33:20Z
        assert_eq!(day_of(1_760_000_000_000), "2025-10-09");
        assert_eq!(day_of(0), "1970-01-01");
        // A leap day, since the civil-date maths is the risky part.
        assert_eq!(day_of(1_709_164_800_000), "2024-02-29");
    }

    #[test]
    fn an_offset_resumes_exactly_where_reading_stopped() {
        let dir = temp_dir("offset");
        let mut spool = Spool::open(&dir).unwrap();
        for (i, id) in ["a", "b", "c"].iter().enumerate() {
            spool
                .append(&record(id, 1_760_000_000_000 + i as u64), b"{}", b"ok")
                .unwrap();
        }
        let path = spool.files().unwrap()[0].clone();

        let mut reader = SpoolReader::open(&path).unwrap();
        let first = reader.next().unwrap();
        assert_eq!(first.record.id, "a");
        let after_first = reader.offset();

        let rest: Vec<Frame> = SpoolReader::open_at(&path, after_first).unwrap().collect();
        assert_eq!(
            rest.iter()
                .map(|f| f.record.id.as_str())
                .collect::<Vec<_>>(),
            vec!["b", "c"],
            "resuming must not repeat or skip"
        );
    }

    #[test]
    fn a_torn_frame_does_not_advance_the_offset() {
        let dir = temp_dir("torn-offset");
        let mut spool = Spool::open(&dir).unwrap();
        spool
            .append(&record("whole", 1_760_000_000_000), b"{}", b"ok")
            .unwrap();
        spool
            .append(&record("torn", 1_760_000_000_001), b"{}", b"ok")
            .unwrap();

        let path = spool.files().unwrap()[0].clone();
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.truncate(bytes.len() - 12);
        std::fs::write(&path, &bytes).unwrap();

        let mut reader = SpoolReader::open(&path).unwrap();
        assert_eq!(reader.next().unwrap().record.id, "whole");
        let after_whole = reader.offset();
        assert!(reader.next().is_none());
        assert_eq!(
            reader.offset(),
            after_whole,
            "the offset must stay before the tear so a later, complete write is read"
        );
    }
}
