//! The Bedrock response body: decode AWS event-stream frames, emit Anthropic SSE.
//!
//! One upstream read can contain several frames, part of one, or both, so
//! decoded frames queue and are handed out one at a time. The raw frames are
//! accumulated alongside — they are the provider's actual bytes and therefore
//! the ground truth for capture, while what the client sees is derived from
//! them by this transcoder.
//!
//! Emission is in `Drop`, same as the passthrough body, so a client that
//! disconnects mid-turn is recorded as an abort with whatever arrived.

use std::collections::VecDeque;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Instant;

use bytes::Bytes;
use http_body::{Body, Frame};
use hyper::body::Incoming;
use tuneloop_core::eventstream::{error_event, transcode, EventStreamDecoder};
use tuneloop_core::translate::StreamFailure;

use crate::capture::{Capture, Captured, InFlight, Timings};

/// Beyond this, the raw frames are recorded truncated rather than held whole.
const MAX_CAPTURED_RESPONSE: usize = 32 * 1024 * 1024;

pub struct BedrockBody {
    inner: Incoming,
    decoder: EventStreamDecoder,
    /// SSE frames decoded but not yet handed to the client.
    ready: VecDeque<Bytes>,
    capture: Option<Capture>,
    state: Option<Pending>,
}

struct Pending {
    in_flight: InFlight,
    status: u16,
    upstream_request_id: Option<String>,
    response_headers: std::collections::BTreeMap<String, String>,
    /// The provider's own bytes, not ours. What the client saw is a function of
    /// these, so keeping them keeps a transcoder bug diagnosable after the fact
    /// rather than only reproducible live.
    raw: Vec<u8>,
    truncated: bool,
    timings: Timings,
    first_byte_at: Option<Instant>,
    finished: bool,
    decode_error: Option<String>,
    /// Bedrock's word that the stream failed after its 200.
    failure: Option<StreamFailure>,
}

impl BedrockBody {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        inner: Incoming,
        capture: Option<Capture>,
        in_flight: InFlight,
        status: u16,
        upstream_request_id: Option<String>,
        response_headers: std::collections::BTreeMap<String, String>,
        timings: Timings,
    ) -> Self {
        Self {
            inner,
            decoder: EventStreamDecoder::new(),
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
                decode_error: None,
                failure: None,
            }),
        }
    }

    /// Push upstream bytes through the decoder and queue whatever comes out.
    fn absorb(&mut self, chunk: &[u8]) {
        self.decoder.push(chunk);
        while let Some(message) = self.decoder.next_message() {
            match message {
                Ok(message) => {
                    if let (Some(event), Some(state)) = (error_event(&message), &mut self.state) {
                        state
                            .failure
                            .get_or_insert_with(|| StreamFailure::from_error(&event["error"]));
                    }
                    if let Some(sse) = transcode(&message) {
                        self.ready.push_back(sse);
                    }
                }
                Err(error) => {
                    // A desync cannot be recovered from by guessing where the
                    // next frame starts, so stop decoding and say so. The raw
                    // bytes are still captured, which is what makes this
                    // debuggable rather than merely lost.
                    tracing::error!(%error, "bedrock event stream decode failed");
                    if let Some(state) = self.state.as_mut() {
                        state.decode_error.get_or_insert_with(|| error.to_string());
                    }
                    break;
                }
            }
        }
    }
}

impl Body for BedrockBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let this = self.get_mut();

        loop {
            if let Some(sse) = this.ready.pop_front() {
                return Poll::Ready(Some(Ok(Frame::data(sse))));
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
                    // Loop: the chunk may have produced frames, or none yet.
                }
                Poll::Ready(None) => {
                    if let Some(state) = this.state.as_mut() {
                        state.finished = true;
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

impl Drop for BedrockBody {
    fn drop(&mut self) {
        let (Some(state), Some(capture)) = (self.state.take(), self.capture.as_ref()) else {
            return;
        };
        let now = Instant::now();
        // Read before `in_flight` is moved into the struct below.
        let first_byte_at_ms = state
            .timings
            .first_byte_at_ms(state.in_flight.received_at_ms, state.first_byte_at);
        capture.submit(Captured {
            stream_failure_status: state.failure.as_ref().map(|failure| failure.status),
            in_flight: state.in_flight,
            status: state.status,
            error_kind: state
                .decode_error
                .map(|_| "eventstream_decode")
                .or(state.failure.as_ref().map(|failure| failure.error_kind))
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
            // A client that hangs up once told the stream failed cut nothing short.
            client_aborted: !state.finished && state.failure.is_none(),
        });
    }
}
