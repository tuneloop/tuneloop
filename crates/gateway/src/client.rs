//! The upstream HTTP client.
//!
//! One client, pooling per destination host — not one per route. LiteLLM's Rust
//! keeps a separate `OnceLock<reqwest::Client>` per route module, which
//! fragments the connection pool along our internal taxonomy rather than along
//! the thing pooling actually cares about, which is the host.
//!
//! Every setting here is defensive against a specific failure:
//!
//! * `set_keepalive` turns on `SO_KEEPALIVE`. AWS NAT Gateway reaps idle
//!   connections at 350s, and a long thinking turn can idle a connection past
//!   that and have it killed silently mid-stream.
//! * `set_nodelay` disables Nagle, which would otherwise hold small SSE frames
//!   waiting for a full segment.
//! * A short connect timeout, because an upstream we cannot reach quickly is
//!   not going to serve a sixty-second completion.
//! * No total request timeout at all. Long agentic turns legitimately run for
//!   many minutes, and hyper-util has no default here, which is what we want.

use std::time::Duration;

use bytes::Bytes;
use http_body_util::Full;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use tuneloop_core::constants::{
    DEFAULT_CONNECT_TIMEOUT, DEFAULT_POOL_IDLE_TIMEOUT, DEFAULT_POOL_MAX_IDLE_PER_HOST,
    DEFAULT_TCP_KEEPALIVE,
};

pub type TransportClient = Client<hyper_rustls::HttpsConnector<HttpConnector>, Full<Bytes>>;

/// Install the rustls crypto provider. Must run once before any TLS use;
/// a second call is a no-op rather than an error.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub fn build() -> TransportClient {
    // Idempotent, and here rather than only in `main` because a client built
    // without it does not fail — it *panics* on the first TLS handshake, which
    // in a test means a confusing crash inside rustls and in any future caller
    // means a panic on the request path. The one line that makes it
    // unconditional is worth more than the convention that callers remember.
    install_crypto_provider();

    let mut http = HttpConnector::new();
    http.enforce_http(false);
    http.set_nodelay(true);
    http.set_keepalive(Some(DEFAULT_TCP_KEEPALIVE));
    http.set_connect_timeout(Some(DEFAULT_CONNECT_TIMEOUT));

    let https = hyper_rustls::HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_all_versions()
        .wrap_connector(http);

    Client::builder(TokioExecutor::new())
        .pool_idle_timeout(DEFAULT_POOL_IDLE_TIMEOUT)
        .pool_max_idle_per_host(DEFAULT_POOL_MAX_IDLE_PER_HOST)
        .build(https)
}

/// Open and immediately drop a connection to each configured upstream, so the
/// first real request does not pay a TLS handshake.
///
/// A cold handshake to a provider is 60-150ms, which dwarfs every other
/// overhead in this gateway. LiteLLM's only quantified benchmark is this exact
/// effect on their WebSocket pool: p50 session establishment 367ms to under 1ms.
pub async fn prewarm(client: &TransportClient, base_urls: &[String]) {
    for base in base_urls {
        let Ok(uri) = base.parse::<http::Uri>() else {
            continue;
        };
        let request = http::Request::builder()
            .method(http::Method::HEAD)
            .uri(uri)
            .body(Full::new(Bytes::new()));
        let Ok(request) = request else { continue };

        // Any response, including a 404, means the connection is established
        // and pooled. Failures are not worth reporting: the next real request
        // simply pays the handshake it would have paid anyway.
        match tokio::time::timeout(Duration::from_secs(5), client.request(request)).await {
            Ok(Ok(_)) => tracing::debug!(upstream = %base, "prewarmed"),
            Ok(Err(error)) => tracing::debug!(upstream = %base, %error, "prewarm failed"),
            Err(_) => tracing::debug!(upstream = %base, "prewarm timed out"),
        }
    }
}
