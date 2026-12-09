//! The translated response body: one SSE format in, another out.
//!
//! Structurally the same job as `bedrock.rs` — decode one wire format, emit
//! another, and keep the provider's own bytes as the ground truth for capture,
//! because what the client saw is derived from them and a transcoder bug has to
//! stay diagnosable after the fact.
//!
//! The one difference worth noting: SSE events do not align to socket reads, so
//! bytes are buffered until a blank line closes an event. A partial event at
//! end-of-stream is discarded rather than guessed at.

use std::collections::VecDeque;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Instant;

use bytes::Bytes;
use http::StatusCode;
use http_body::{Body, Frame};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use tuneloop_core::config::Wire;
use tuneloop_core::eventstream::{transcode, EventStreamDecoder};
use tuneloop_core::fold;
use tuneloop_core::translate::Encoder;

use crate::capture::{Capture, Captured, InFlight, Timings};

/// Beyond this, the raw bytes are recorded truncated rather than held whole.
const MAX_CAPTURED_RESPONSE: usize = 32 * 1024 * 1024;

pub struct TranslatedBody {
    inner: Incoming,
    encoder: Encoder,
    /// Set when the upstream answers a translated request in AWS event-stream
    /// frames rather than SSE -- Bedrock reached by translation. Decoding runs
    /// first and everything downstream is identical either way.
    frames: Option<EventStreamDecoder>,
    /// Upstream bytes not yet forming a complete SSE event.
    partial: Vec<u8>,
    /// Frames encoded but not yet handed to the client.
    ready: VecDeque<Bytes>,
    capture: Option<Capture>,
    state: Option<Pending>,
}

struct Pending {
    in_flight: InFlight,
    status: u16,
    upstream_request_id: Option<String>,
    response_headers: std::collections::BTreeMap<String, String>,
    /// Anthropic's own SSE, not the Responses SSE we emitted.
    raw: Vec<u8>,
    truncated: bool,
    timings: Timings,
    first_byte_at: Option<Instant>,
    finished: bool,
    /// Why a folded stream was answered with an error the encoder did not
    /// report. `None` everywhere else.
    error_kind: Option<&'static str>,
}

/// What a client that asked for one JSON body is sent instead of the stream.
pub struct Folded {
    pub status: StatusCode,
    pub body: Bytes,
}

impl TranslatedBody {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        inner: Incoming,
        encoder: Encoder,
        frames: Option<EventStreamDecoder>,
        capture: Option<Capture>,
        in_flight: InFlight,
        status: u16,
        upstream_request_id: Option<String>,
        response_headers: std::collections::BTreeMap<String, String>,
        timings: Timings,
    ) -> Self {
        Self {
            inner,
            encoder,
            frames,
            partial: Vec::new(),
            ready: VecDeque::new(),
            capture,
            state: Some(Pending {
                in_flight,
                status,
                upstream_request_id,
                response_headers,
                raw: Vec::new(),
                truncated: false,
                timings,
                first_byte_at: None,
                finished: false,
                error_kind: None,
            }),
        }
    }

    /// Read the whole stream and answer with the one message it describes.
    ///
    /// For a client that did not ask to stream. The status is the client's:
    /// a 200 with the message, or -- since nothing has been sent yet -- the
    /// status a failure would have had before the stream started, with an
    /// Anthropic error body. That status is recorded as the request's, which
    /// for this client is what it got.
    pub async fn into_message(mut self) -> Folded {
        let mut sse = Vec::new();
        while let Some(frame) = self.frame().await {
            match frame {
                Ok(frame) => {
                    if let Ok(data) = frame.into_data() {
                        sse.extend_from_slice(&data);
                    }
                }
                Err(error) => {
                    // The connection broke mid-stream. Closing is what makes the
                    // encoder call it the truncation it is.
                    tracing::warn!(%error, "upstream stream broke while folding it");
                    self.close();
                    while let Some(frame) = self.ready.pop_front() {
                        sse.extend_from_slice(&frame);
                    }
                    break;
                }
            }
        }

        let client_wire = self
            .state
            .as_ref()
            .map_or(Wire::AnthropicMessages, |s| s.in_flight.wire);
        let (status, body, error_kind) = match self.encoder.failure() {
            Some(failure) => {
                let status =
                    StatusCode::from_u16(failure.status).unwrap_or(StatusCode::BAD_GATEWAY);
                let body = if client_wire == Wire::GeminiGenerateContent {
                    gemini_error_body(status.as_u16(), &failure.message)
                } else {
                    error_body(failure.kind, &failure.message)
                };
                (status, body, None)
            }
            None => {
                let folded = if client_wire == Wire::GeminiGenerateContent {
                    fold::gemini_response(&sse)
                } else {
                    fold::anthropic_message(&sse)
                };
                match folded {
                    Some(message) => (
                        StatusCode::from_u16(self.state.as_ref().map_or(200, |s| s.status))
                            .unwrap_or(StatusCode::OK),
                        Bytes::from(serde_json::to_vec(&message).unwrap_or_default()),
                        None,
                    ),
                    // The encoder answered and the fold could not read it. Only a
                    // bug between the two gets here, so it is named rather than
                    // dressed up as the upstream's failure.
                    None => {
                        let msg = "the upstream's answer could not be assembled into a message";
                        let body = if client_wire == Wire::GeminiGenerateContent {
                            gemini_error_body(StatusCode::BAD_GATEWAY.as_u16(), msg)
                        } else {
                            error_body("api_error", msg)
                        };
                        (StatusCode::BAD_GATEWAY, body, Some("unfoldable_stream"))
                    }
                }
            }
        };
        if let Some(state) = self.state.as_mut() {
            state.status = status.as_u16();
            state.error_kind = error_kind;
        }
        Folded { status, body }
    }

    /// Push upstream bytes through the encoder, queueing whatever comes out.
    ///
    /// A Bedrock upstream answers a translated request too, and it answers in
    /// binary frames. Those are decoded to SSE here so the rest of this path
    /// does not have to know which kind of upstream it is reading.
    fn absorb(&mut self, chunk: &[u8]) {
        let Some(mut decoder) = self.frames.take() else {
            self.absorb_sse(chunk);
            return;
        };
        let mut decoded = Vec::new();
        let mut usable = true;
        decoder.push(chunk);
        while let Some(message) = decoder.next_message() {
            match message {
                Ok(message) => {
                    if let Some(sse) = transcode(&message) {
                        decoded.extend_from_slice(&sse);
                    }
                }
                Err(error) => {
                    // A desync cannot be recovered from by guessing where the
                    // next frame starts. The raw bytes are still captured.
                    tracing::error!(%error, "bedrock event stream decode failed under translation");
                    usable = false;
                    break;
                }
            }
        }
        if usable {
            self.frames = Some(decoder);
        }
        self.absorb_sse(&decoded);
    }

    /// The SSE half, which is all there is on a non-Bedrock upstream.
    fn absorb_sse(&mut self, chunk: &[u8]) {
        self.partial.extend_from_slice(chunk);

        // An SSE event ends at a blank line. Anything after the last one is a
        // partial event and stays buffered.
        while let Some(end) = find_event_end(&self.partial) {
            let event: Vec<u8> = self.partial.drain(..end).collect();
            for line in event.split(|b| *b == b'\n') {
                let line = line.strip_suffix(b"\r").unwrap_or(line);
                let Some(payload) = line.strip_prefix(b"data:") else {
                    continue;
                };
                let payload = trim(payload);
                if payload.is_empty() || payload == b"[DONE]" {
                    continue;
                }
                // An event we cannot parse is skipped, not fatal: the raw bytes
                // are captured, so it stays recoverable.
                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(payload) {
                    let out = self.encoder.push(&value);
                    if !out.is_empty() {
                        self.ready.push_back(Bytes::from(out));
                    }
                }
            }
        }
    }

    /// Emit the terminal event if the upstream never did. Idempotent.
    fn close(&mut self) {
        let out = self.encoder.finish();
        if !out.is_empty() {
            self.ready.push_back(Bytes::from(out));
        }
    }
}

/// An Anthropic error body, as `crate::error` writes one.
fn error_body(kind: &str, message: &str) -> Bytes {
    Bytes::from(
        serde_json::to_vec(&serde_json::json!({
            "type": "error",
            "error": {"type": kind, "message": message},
        }))
        .unwrap_or_default(),
    )
}

pub(crate) fn gemini_error_body(code: u16, message: &str) -> Bytes {
    let status = match code {
        400 => "INVALID_ARGUMENT",
        401 => "UNAUTHENTICATED",
        403 => "PERMISSION_DENIED",
        404 => "NOT_FOUND",
        429 => "RESOURCE_EXHAUSTED",
        501 => "UNIMPLEMENTED",
        503 | 529 => "UNAVAILABLE",
        _ => "INTERNAL",
    };
    Bytes::from(
        serde_json::to_vec(&serde_json::json!({
            "error": {
                "code": code,
                "message": message,
                "status": status,
            }
        }))
        .unwrap_or_default(),
    )
}

/// Normalize a non-2xx error body from a translated upstream (OpenAI's string
/// `error.code`, Anthropic's `error.type`, or Bedrock's top-level `message`)
/// into Google's `v1beta` `google.rpc.Status` shape so Go's `genai` SDK (`agy`)
/// can unmarshal `error.code` (`int`) and surface `error.message`.
pub(crate) fn normalize_gemini_upstream_error(code: u16, raw: &Bytes) -> Bytes {
    if let Ok(val) = serde_json::from_slice::<serde_json::Value>(raw) {
        if val
            .pointer("/error/code")
            .is_some_and(serde_json::Value::is_i64)
            && val
                .pointer("/error/message")
                .is_some_and(serde_json::Value::is_string)
        {
            return raw.clone();
        }
        if let Some(msg) = val
            .pointer("/error/message")
            .or_else(|| val.get("message"))
            .and_then(serde_json::Value::as_str)
            .filter(|m| !m.is_empty())
        {
            return gemini_error_body(code, msg);
        }
    }
    let fallback = std::str::from_utf8(raw)
        .ok()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("upstream error");
    gemini_error_body(code, fallback)
}

/// Index just past the blank line ending the first complete event, if any.
fn find_event_end(buffer: &[u8]) -> Option<usize> {
    let lf = buffer.windows(2).position(|w| w == b"\n\n").map(|i| i + 2);
    let crlf = buffer
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4);
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

fn trim(mut bytes: &[u8]) -> &[u8] {
    while let Some((first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((last, rest)) = bytes.split_last() {
        if last.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

impl Body for TranslatedBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let this = self.get_mut();

        loop {
            if let Some(frame) = this.ready.pop_front() {
                return Poll::Ready(Some(Ok(Frame::data(frame))));
            }

            match Pin::new(&mut this.inner).poll_frame(cx) {
                Poll::Ready(Some(Ok(frame))) => {
                    if let Some(data) = frame.data_ref() {
                        if let Some(state) = this.state.as_mut() {
                            if state.first_byte_at.is_none() {
                                state.first_byte_at = Some(Instant::now());
                            }
                            let room = MAX_CAPTURED_RESPONSE.saturating_sub(state.raw.len());
                            if room >= data.len() {
                                state.raw.extend_from_slice(data);
                            } else {
                                state.raw.extend_from_slice(&data[..room]);
                                state.truncated = true;
                            }
                        }
                        let owned = data.clone();
                        this.absorb(&owned);
                    }
                    // Loop: the chunk may have completed events, or none yet.
                }
                Poll::Ready(None) => {
                    // An upstream that ends without `message_stop` still owes
                    // the client a terminal event, or Codex waits forever.
                    this.close();
                    if let Some(state) = this.state.as_mut() {
                        state.finished = true;
                    }
                    if let Some(frame) = this.ready.pop_front() {
                        return Poll::Ready(Some(Ok(Frame::data(frame))));
                    }
                    return Poll::Ready(None);
                }
                Poll::Ready(Some(Err(error))) => {
                    if let Some(state) = this.state.as_mut() {
                        state.finished = true;
                    }
                    return Poll::Ready(Some(Err(error)));
                }
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

impl Drop for TranslatedBody {
    fn drop(&mut self) {
        let (Some(state), Some(capture)) = (self.state.take(), self.capture.as_ref()) else {
            return;
        };
        let now = Instant::now();
        // Read before `in_flight` is moved into the struct below.
        let first_byte_at_ms = state
            .timings
            .first_byte_at_ms(state.in_flight.received_at_ms, state.first_byte_at);
        // The status is the upstream's 200; a stream that failed after it is
        // only visible here. Unset when the client left early, since the
        // encoder never saw the end.
        let failure = self.encoder.failure().filter(|_| state.finished);
        capture.submit(Captured {
            stream_failure_status: failure.map(|failure| failure.status),
            in_flight: state.in_flight,
            status: state.status,
            error_kind: failure
                .map(|failure| failure.error_kind)
                .or(state.error_kind)
                .map(str::to_string),
            upstream_request_id: state.upstream_request_id,
            response_body: Bytes::from(state.raw),
            response_headers: state.response_headers,
            response_truncated: state.truncated,
            ttft_ms: state.timings.ttft_ms(state.first_byte_at),
            duration_ms: state.timings.duration_ms(now),
            dispatch_ms: state.timings.dispatch_ms(),
            upstream_ttft_ms: state.timings.upstream_ttft_ms(state.first_byte_at),
            classifier_ms: state.timings.classifier_ms(),
            failover_ms: state.timings.failover_ms(),
            first_byte_at_ms,
            client_aborted: !state.finished,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_is_only_complete_at_a_blank_line() {
        assert_eq!(find_event_end(b"data: {}\n\n"), Some(10));
        assert_eq!(find_event_end(b"data: {}\r\n\r\n"), Some(12));
        assert_eq!(find_event_end(b"data: {}\n"), None, "not yet closed");
        assert_eq!(find_event_end(b"data: {"), None);
    }

    #[test]
    fn the_first_complete_event_wins_when_several_arrive_together() {
        let buffer = b"event: a\ndata: 1\n\nevent: b\ndata: 2\n\n";
        let end = find_event_end(buffer).unwrap();
        assert_eq!(&buffer[..end], b"event: a\ndata: 1\n\n");
    }
}
