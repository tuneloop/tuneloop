//! The upstream call, and the tee that feeds capture.
//!
//! The ordering here is load-bearing. We check the upstream status and drain a
//! failure body *before* handing back anything streamable, because once the
//! first byte has left for the client we can no longer answer with a clean JSON
//! error. LiteLLM's Rust does the same and has a dedicated test for it; the
//! shape is worth copying exactly.

use bytes::Bytes;
use http::{HeaderMap, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;

use crate::capture::Timings;
use crate::client::TransportClient;

#[derive(Debug, thiserror::Error)]
pub enum ForwardError {
    #[error("building the upstream url from `{base}{path}`: {source}")]
    BadUri {
        base: String,
        path: String,
        #[source]
        source: http::uri::InvalidUri,
    },
    #[error("building the upstream request: {0}")]
    BadRequest(#[from] http::Error),
    #[error("reaching the upstream: {0}")]
    Unreachable(#[from] hyper_util::client::legacy::Error),
    #[error("reading the upstream error body: {0}")]
    ErrorBody(#[source] hyper::Error),
}

pub struct Outbound {
    pub method: http::Method,
    pub uri: Uri,
    pub headers: HeaderMap,
    pub body: Bytes,
    /// A custom provider's request, sent on the pool that holds it to
    /// `CustomReach`.
    pub custom: bool,
}

impl Outbound {
    /// Join a provider's base URL to a request path. The base has already had
    /// any trailing slash removed at config load, so this is unambiguous.
    pub fn uri_for(base_url: &str, path_and_query: &str) -> Result<Uri, ForwardError> {
        format!("{base_url}{path_and_query}")
            .parse()
            .map_err(|source| ForwardError::BadUri {
                base: base_url.to_string(),
                path: path_and_query.to_string(),
                source,
            })
    }
}

/// What came back, split by whether it is safe to stream.
pub enum Relay {
    /// A success. The body is still live and streams through to the client.
    Stream {
        status: StatusCode,
        headers: HeaderMap,
        body: Incoming,
    },
    /// A failure, already drained, so the caller can shape a clean error and
    /// still record what the upstream actually said.
    Failed {
        status: StatusCode,
        headers: HeaderMap,
        body: Bytes,
    },
}

impl Relay {
    pub fn status(&self) -> StatusCode {
        match self {
            Relay::Stream { status, .. } | Relay::Failed { status, .. } => *status,
        }
    }
}

/// Make the upstream call, marking the dispatch instant as it goes.
///
/// `timings` is threaded through rather than marked by the caller so the mark
/// sits on the same line as the send. A caller that had to remember would
/// eventually forget, and the resulting number would be quietly wrong rather
/// than obviously missing — which is the failure mode this field exists to end.
pub async fn forward(
    client: &TransportClient,
    outbound: Outbound,
    timings: &mut Timings,
) -> Result<Relay, ForwardError> {
    let mut builder = http::Request::builder()
        .method(outbound.method)
        .uri(outbound.uri);

    if let Some(headers) = builder.headers_mut() {
        *headers = outbound.headers;
    }

    let request = builder.body(Full::new(outbound.body))?;
    timings.dispatched();
    let response = if outbound.custom {
        client.request_custom(request).await?
    } else {
        client.request(request).await?
    };

    let (parts, body) = response.into_parts();
    let status = parts.status;
    let headers = parts.headers;

    if status.is_success() {
        Ok(Relay::Stream {
            status,
            headers,
            body,
        })
    } else {
        // Draining here is what preserves the option of a clean error
        // response. It is bounded by the upstream's own error body, which is
        // small, and only happens off the success path.
        let collected = body.collect().await.map_err(ForwardError::ErrorBody)?;
        Ok(Relay::Failed {
            status,
            headers,
            body: collected.to_bytes(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_base_and_path_without_doubling_the_slash() {
        let uri = Outbound::uri_for("https://api.anthropic.com", "/v1/messages").unwrap();
        assert_eq!(uri.to_string(), "https://api.anthropic.com/v1/messages");
    }

    #[test]
    fn preserves_a_query_string() {
        let uri = Outbound::uri_for("https://api.openai.com", "/v1/models?limit=5").unwrap();
        assert_eq!(uri.to_string(), "https://api.openai.com/v1/models?limit=5");
    }

    #[test]
    fn a_bad_url_names_both_halves_so_the_config_error_is_findable() {
        let err = Outbound::uri_for("not a url", "/v1/messages").unwrap_err();
        let message = err.to_string();
        assert!(message.contains("not a url"), "{message}");
        assert!(message.contains("/v1/messages"), "{message}");
    }

    #[tokio::test]
    async fn the_tee_forwards_every_frame_and_keeps_the_body_intact() {
        use http_body_util::StreamBody;

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let frames = vec![
            Ok::<_, std::convert::Infallible>(hyper::body::Frame::data(Bytes::from("event: a\n"))),
            Ok(hyper::body::Frame::data(Bytes::from("data: {}\n\n"))),
        ];
        let body = StreamBody::new(futures_util::stream::iter(frames));

        let teed = axum::body::Body::new(body.map_frame(move |frame| {
            if let Some(data) = frame.data_ref() {
                let _ = tx.send(data.clone());
            }
            frame
        }));

        let collected = teed.collect().await.unwrap().to_bytes();
        assert_eq!(&collected[..], b"event: a\ndata: {}\n\n");

        let mut captured = Vec::new();
        while let Ok(chunk) = rx.try_recv() {
            captured.extend_from_slice(&chunk);
        }
        assert_eq!(
            captured,
            &collected[..],
            "capture must see exactly the bytes the client saw"
        );
    }
}
