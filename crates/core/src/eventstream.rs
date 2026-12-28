//! AWS event stream framing, and the transcode to Anthropic SSE.
//!
//! Bedrock's `invoke-with-response-stream` does not speak SSE. It returns
//! `application/vnd.amazon.eventstream`: length-prefixed binary frames, each
//! carrying typed headers and a JSON payload whose `bytes` field is a
//! base64-encoded Anthropic event. An Anthropic-speaking client cannot read a
//! byte of that, so every frame has to be decoded and re-emitted.
//!
//! This is exactly the per-chunk parse-and-reserialize the rest of the gateway
//! exists to avoid, and on this path it is unavoidable — a property of Bedrock
//! rather than a flaw here. It is why `Upstream::relays_verbatim()` is false for
//! Bedrock and why the latency budget is stated per upstream.
//!
//! Frame layout, big-endian:
//!
//! ```text
//! total_len     u32   whole frame including this field and the trailing CRC
//! headers_len   u32   bytes of header block
//! prelude_crc   u32   CRC32 of the preceding 8 bytes
//! headers       headers_len bytes
//! payload       total_len - headers_len - 16 bytes
//! message_crc   u32   CRC32 of everything before it
//! ```
//!
//! Both CRCs are checked. A desync in a length-framed format otherwise produces
//! plausible-looking garbage rather than an error, and silent corruption in a
//! capture-first product is the worst failure available.

use std::collections::BTreeMap;

use bytes::{Buf, Bytes, BytesMut};

const PRELUDE_LEN: usize = 12;
const TRAILER_LEN: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DecodeError {
    #[error("prelude checksum mismatch: the stream is desynchronised")]
    PreludeCrc,
    #[error("message checksum mismatch: frame corrupt")]
    MessageCrc,
    #[error("frame declares {declared} bytes, which is outside anything sane")]
    AbsurdLength { declared: u32 },
    #[error("header block is malformed")]
    BadHeaders,
}

/// One decoded frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub headers: BTreeMap<String, String>,
    pub payload: Bytes,
}

impl Message {
    /// `:event-type`, which for Bedrock names the kind of chunk.
    pub fn event_type(&self) -> Option<&str> {
        self.headers.get(":event-type").map(String::as_str)
    }

    pub fn message_type(&self) -> Option<&str> {
        self.headers.get(":message-type").map(String::as_str)
    }

    /// True when the frame is an error or an exception rather than a chunk.
    pub fn is_error(&self) -> bool {
        matches!(self.message_type(), Some("exception") | Some("error"))
    }
}

/// A frame larger than this is not something Bedrock sent us.
const MAX_FRAME: u32 = 64 * 1024 * 1024;

/// Accumulates bytes and yields whole frames.
///
/// Frames do not align to TCP reads, so the decoder holds a partial frame
/// until the rest arrives rather than assuming one read is one message.
#[derive(Debug, Default)]
pub struct EventStreamDecoder {
    buf: BytesMut,
}

impl EventStreamDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) {
        self.buf.extend_from_slice(chunk);
    }

    /// Bytes held back waiting for the rest of a frame.
    pub fn buffered(&self) -> usize {
        self.buf.len()
    }

    /// The next whole frame, if one has arrived.
    ///
    /// `None` means "not yet", not "end of stream" — the caller keeps pushing.
    pub fn next_message(&mut self) -> Option<Result<Message, DecodeError>> {
        if self.buf.len() < PRELUDE_LEN {
            return None;
        }

        let total_len = u32::from_be_bytes(self.buf[0..4].try_into().ok()?);
        let headers_len = u32::from_be_bytes(self.buf[4..8].try_into().ok()?);
        let prelude_crc = u32::from_be_bytes(self.buf[8..12].try_into().ok()?);

        if total_len > MAX_FRAME || (total_len as usize) < PRELUDE_LEN + TRAILER_LEN {
            return Some(Err(DecodeError::AbsurdLength {
                declared: total_len,
            }));
        }
        if crc32fast::hash(&self.buf[0..8]) != prelude_crc {
            return Some(Err(DecodeError::PreludeCrc));
        }

        let total = total_len as usize;
        if self.buf.len() < total {
            return None; // the rest is still in flight
        }

        let declared_crc =
            u32::from_be_bytes(self.buf[total - TRAILER_LEN..total].try_into().ok()?);
        if crc32fast::hash(&self.buf[0..total - TRAILER_LEN]) != declared_crc {
            return Some(Err(DecodeError::MessageCrc));
        }

        let headers_start = PRELUDE_LEN;
        let headers_end = headers_start + headers_len as usize;
        if headers_end > total - TRAILER_LEN {
            return Some(Err(DecodeError::BadHeaders));
        }

        let headers = match parse_headers(&self.buf[headers_start..headers_end]) {
            Some(headers) => headers,
            None => return Some(Err(DecodeError::BadHeaders)),
        };
        let payload = Bytes::copy_from_slice(&self.buf[headers_end..total - TRAILER_LEN]);

        self.buf.advance(total);
        Some(Ok(Message { headers, payload }))
    }
}

/// Header block: repeated `name_len:u8, name, value_type:u8, value`.
///
/// Only the string type is decoded to text; the numeric and binary types are
/// rendered rather than dropped, because a header we did not expect is
/// information and discarding it silently is how you fail to notice a protocol
/// change.
fn parse_headers(mut bytes: &[u8]) -> Option<BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    while !bytes.is_empty() {
        let name_len = *bytes.first()? as usize;
        bytes = bytes.get(1..)?;
        let name = std::str::from_utf8(bytes.get(..name_len)?)
            .ok()?
            .to_string();
        bytes = bytes.get(name_len..)?;

        let value_type = *bytes.first()?;
        bytes = bytes.get(1..)?;

        let value = match value_type {
            0 => "true".to_string(),
            1 => "false".to_string(),
            2 => {
                let v = *bytes.first()?;
                bytes = bytes.get(1..)?;
                v.to_string()
            }
            3 => {
                let v = i16::from_be_bytes(bytes.get(..2)?.try_into().ok()?);
                bytes = bytes.get(2..)?;
                v.to_string()
            }
            4 => {
                let v = i32::from_be_bytes(bytes.get(..4)?.try_into().ok()?);
                bytes = bytes.get(4..)?;
                v.to_string()
            }
            5 | 8 => {
                let v = i64::from_be_bytes(bytes.get(..8)?.try_into().ok()?);
                bytes = bytes.get(8..)?;
                v.to_string()
            }
            6 | 7 => {
                let len = u16::from_be_bytes(bytes.get(..2)?.try_into().ok()?) as usize;
                bytes = bytes.get(2..)?;
                let raw = bytes.get(..len)?;
                bytes = bytes.get(len..)?;
                if value_type == 7 {
                    std::str::from_utf8(raw).ok()?.to_string()
                } else {
                    format!("[{len} bytes]")
                }
            }
            9 => {
                bytes = bytes.get(16..)?;
                "[uuid]".to_string()
            }
            _ => return None,
        };
        out.insert(name, value);
    }
    Some(out)
}

/// Pull the Anthropic event out of a Bedrock chunk.
///
/// Bedrock wraps each event as `{"bytes": "<base64 of the Anthropic JSON>"}`.
/// Some responses inline the event instead, so both shapes are accepted.
pub fn anthropic_event_from(payload: &[u8]) -> Option<serde_json::Value> {
    let value: serde_json::Value = serde_json::from_slice(payload).ok()?;
    match value.get("bytes").and_then(serde_json::Value::as_str) {
        Some(encoded) => {
            use base64::Engine;
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .ok()?;
            serde_json::from_slice(&decoded).ok()
        }
        // Already an event, not a wrapper.
        None if value.get("type").is_some() => Some(value),
        None => None,
    }
}

/// Render one Anthropic event as an SSE frame.
///
/// The `event:` line carries the event's own `type`, which is what the
/// Anthropic client dispatches on.
pub fn sse_frame(event: &serde_json::Value) -> Option<Bytes> {
    let kind = event.get("type").and_then(serde_json::Value::as_str)?;
    let data = serde_json::to_string(event).ok()?;
    Some(Bytes::from(format!("event: {kind}\ndata: {data}\n\n")))
}

/// The Anthropic `error` event for a frame that says the stream failed, or
/// `None` for any other frame.
///
/// Bedrock fails after its 200 with an exception frame, whose payload is only
/// `{"message": ...}`: which exception it was is in the headers. The protocol's
/// `error` frame says both in headers. It ends the stream either way, so a
/// client not told sees an answer that just stops.
///
/// The type is the one Anthropic gives the same failure, and what it does not
/// name is `api_error`, its word for a 500.
pub fn error_event(message: &Message) -> Option<serde_json::Value> {
    if !message.is_error() {
        return None;
    }
    let header = |name: &str| message.headers.get(name).map(String::as_str);
    let name = header(":exception-type")
        .or_else(|| header(":error-code"))
        .unwrap_or("error");
    let kind = match name {
        "throttlingException" => "rate_limit_error",
        "serviceUnavailableException" => "overloaded_error",
        "validationException" => "invalid_request_error",
        _ => "api_error",
    };
    let payload: Option<serde_json::Value> = serde_json::from_slice(&message.payload).ok();
    let says = payload
        .as_ref()
        .and_then(|p| p.get("message"))
        .and_then(serde_json::Value::as_str)
        .or_else(|| header(":error-message"))
        // Failed without saying why: its name is all there is to pass on.
        .unwrap_or(name);
    Some(serde_json::json!({
        "type": "error",
        "error": {"type": kind, "message": says},
    }))
}

/// A whole Bedrock frame turned into the SSE a client expects, or `None` when
/// the frame carries nothing a client should see.
pub fn transcode(message: &Message) -> Option<Bytes> {
    error_event(message)
        .or_else(|| anthropic_event_from(&message.payload))
        .and_then(|event| sse_frame(&event))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a frame the way Bedrock does, so the decoder is tested against
    /// the real layout rather than against itself.
    fn frame(headers: &[(&str, &str)], payload: &[u8]) -> Vec<u8> {
        let mut header_bytes = Vec::new();
        for (name, value) in headers {
            header_bytes.push(name.len() as u8);
            header_bytes.extend_from_slice(name.as_bytes());
            header_bytes.push(7); // string
            header_bytes.extend_from_slice(&(value.len() as u16).to_be_bytes());
            header_bytes.extend_from_slice(value.as_bytes());
        }

        let total = (PRELUDE_LEN + header_bytes.len() + payload.len() + TRAILER_LEN) as u32;
        let mut out = Vec::with_capacity(total as usize);
        out.extend_from_slice(&total.to_be_bytes());
        out.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(&crc32fast::hash(&out[0..8]).to_be_bytes());
        out.extend_from_slice(&header_bytes);
        out.extend_from_slice(payload);
        let crc = crc32fast::hash(&out);
        out.extend_from_slice(&crc.to_be_bytes());
        out
    }

    fn wrapped(event: &str) -> Vec<u8> {
        use base64::Engine;
        let encoded = base64::engine::general_purpose::STANDARD.encode(event);
        format!("{{\"bytes\":\"{encoded}\"}}").into_bytes()
    }

    #[test]
    fn decodes_one_frame_with_its_headers() {
        let mut decoder = EventStreamDecoder::new();
        decoder.push(&frame(
            &[(":event-type", "chunk"), (":message-type", "event")],
            b"{}",
        ));
        let message = decoder.next_message().unwrap().unwrap();
        assert_eq!(message.event_type(), Some("chunk"));
        assert_eq!(message.message_type(), Some("event"));
        assert_eq!(&message.payload[..], b"{}");
        assert!(decoder.next_message().is_none());
    }

    #[test]
    fn a_frame_split_across_reads_is_held_until_whole() {
        // Frames do not align to TCP reads; assuming one read is one message is
        // the classic way to lose a stream.
        let bytes = frame(&[(":event-type", "chunk")], &wrapped(r#"{"type":"ping"}"#));

        for cut in [1, 5, 11, 13, bytes.len() - 1] {
            let mut decoder = EventStreamDecoder::new();
            decoder.push(&bytes[..cut]);
            assert!(decoder.next_message().is_none(), "emitted early at {cut}");
            decoder.push(&bytes[cut..]);
            assert!(decoder.next_message().unwrap().is_ok(), "lost it at {cut}");
        }
    }

    #[test]
    fn several_frames_in_one_read_all_come_out() {
        let mut buf = Vec::new();
        for kind in ["message_start", "content_block_delta", "message_stop"] {
            buf.extend_from_slice(&frame(
                &[(":event-type", "chunk")],
                &wrapped(&format!(r#"{{"type":"{kind}"}}"#)),
            ));
        }
        let mut decoder = EventStreamDecoder::new();
        decoder.push(&buf);

        let mut kinds = Vec::new();
        while let Some(message) = decoder.next_message() {
            let event = anthropic_event_from(&message.unwrap().payload).unwrap();
            kinds.push(event["type"].as_str().unwrap().to_string());
        }
        assert_eq!(
            kinds,
            ["message_start", "content_block_delta", "message_stop"]
        );
        assert_eq!(decoder.buffered(), 0);
    }

    #[test]
    fn a_corrupt_prelude_is_an_error_rather_than_garbage() {
        let mut bytes = frame(&[(":event-type", "chunk")], b"{}");
        bytes[9] ^= 0xff; // damage the prelude CRC
        let mut decoder = EventStreamDecoder::new();
        decoder.push(&bytes);
        assert_eq!(
            decoder.next_message().unwrap(),
            Err(DecodeError::PreludeCrc)
        );
    }

    #[test]
    fn a_corrupt_payload_is_caught_by_the_message_crc() {
        let mut bytes = frame(&[(":event-type", "chunk")], b"{\"a\":1}");
        let last = bytes.len() - TRAILER_LEN - 1;
        bytes[last] ^= 0xff; // damage the payload, leave both lengths intact
        let mut decoder = EventStreamDecoder::new();
        decoder.push(&bytes);
        assert_eq!(
            decoder.next_message().unwrap(),
            Err(DecodeError::MessageCrc)
        );
    }

    #[test]
    fn an_absurd_length_is_refused_before_allocating() {
        let mut bytes = vec![0u8; PRELUDE_LEN];
        bytes[0..4].copy_from_slice(&u32::MAX.to_be_bytes());
        let mut decoder = EventStreamDecoder::new();
        decoder.push(&bytes);
        assert!(matches!(
            decoder.next_message().unwrap(),
            Err(DecodeError::AbsurdLength { .. })
        ));
    }

    #[test]
    fn unwraps_the_base64_anthropic_event() {
        let payload = wrapped(r#"{"type":"content_block_delta","index":0}"#);
        let event = anthropic_event_from(&payload).unwrap();
        assert_eq!(event["type"], "content_block_delta");
        assert_eq!(event["index"], 0);
    }

    #[test]
    fn an_already_unwrapped_event_is_accepted_too() {
        let event = anthropic_event_from(br#"{"type":"message_stop"}"#).unwrap();
        assert_eq!(event["type"], "message_stop");
    }

    #[test]
    fn transcodes_a_frame_into_the_sse_a_client_expects() {
        let message = Message {
            headers: BTreeMap::new(),
            payload: Bytes::from(wrapped(
                r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}"#,
            )),
        };
        let sse = transcode(&message).unwrap();
        let text = String::from_utf8(sse.to_vec()).unwrap();

        assert!(
            text.starts_with("event: content_block_delta\ndata: {"),
            "{text}"
        );
        assert!(
            text.ends_with("\n\n"),
            "SSE frames end blank-line delimited"
        );
        assert!(text.contains("\"text\":\"hi\""), "{text}");
    }

    #[test]
    fn a_frame_carrying_nothing_a_client_needs_transcodes_to_nothing() {
        let message = Message {
            headers: BTreeMap::new(),
            payload: Bytes::from_static(b"{\"not-an-event\":true}"),
        };
        assert!(transcode(&message).is_none());
    }

    #[test]
    fn an_exception_frame_is_recognisable() {
        let mut decoder = EventStreamDecoder::new();
        decoder.push(&frame(
            &[
                (":message-type", "exception"),
                (":exception-type", "throttlingException"),
            ],
            br#"{"message":"slow down"}"#,
        ));
        let message = decoder.next_message().unwrap().unwrap();
        assert!(message.is_error());
        assert_eq!(
            message.headers.get(":exception-type").map(String::as_str),
            Some("throttlingException")
        );
    }

    /// An exception's payload is only `{"message": ...}`; what went wrong is in
    /// the frame's headers. Dropped, the stream just stops, and Codex reads that
    /// as the end of its turn.
    #[test]
    fn an_exception_frame_transcodes_to_an_anthropic_error_event() {
        for (exception, kind) in [
            ("internalServerException", "api_error"),
            ("modelStreamErrorException", "api_error"),
            ("modelTimeoutException", "api_error"),
            ("throttlingException", "rate_limit_error"),
            ("serviceUnavailableException", "overloaded_error"),
            ("validationException", "invalid_request_error"),
            ("somethingNewException", "api_error"),
        ] {
            let mut decoder = EventStreamDecoder::new();
            decoder.push(&frame(
                &[
                    (":message-type", "exception"),
                    (":exception-type", exception),
                ],
                br#"{"message":"Try your request again."}"#,
            ));
            let message = decoder.next_message().unwrap().unwrap();
            let sse = String::from_utf8(transcode(&message).unwrap().to_vec()).unwrap();
            let data = sse.strip_prefix("event: error\ndata: ").expect(&sse);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(data).unwrap(),
                serde_json::json!({
                    "type": "error",
                    "error": {"type": kind, "message": "Try your request again."},
                }),
                "{exception}"
            );
        }
    }

    /// The protocol's other failure frame says everything in headers and has no
    /// payload.
    #[test]
    fn an_error_frame_transcodes_from_its_headers() {
        let mut decoder = EventStreamDecoder::new();
        decoder.push(&frame(
            &[
                (":message-type", "error"),
                (":error-code", "InternalError"),
                (":error-message", "An internal server error occurred"),
            ],
            b"",
        ));
        let message = decoder.next_message().unwrap().unwrap();
        let event = error_event(&message).unwrap();
        assert_eq!(event["error"]["type"], "api_error");
        assert_eq!(
            event["error"]["message"],
            "An internal server error occurred"
        );
    }

    #[test]
    fn non_string_header_types_are_rendered_rather_than_dropped() {
        // A header we did not expect is information; discarding it silently is
        // how a protocol change goes unnoticed.
        let mut header_bytes = Vec::new();
        header_bytes.push(5u8);
        header_bytes.extend_from_slice(b"count");
        header_bytes.push(4); // i32
        header_bytes.extend_from_slice(&7i32.to_be_bytes());

        let total = (PRELUDE_LEN + header_bytes.len() + TRAILER_LEN) as u32;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&total.to_be_bytes());
        bytes.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&crc32fast::hash(&bytes[0..8]).to_be_bytes());
        bytes.extend_from_slice(&header_bytes);
        let crc = crc32fast::hash(&bytes);
        bytes.extend_from_slice(&crc.to_be_bytes());

        let mut decoder = EventStreamDecoder::new();
        decoder.push(&bytes);
        let message = decoder.next_message().unwrap().unwrap();
        assert_eq!(message.headers.get("count").map(String::as_str), Some("7"));
    }
}
