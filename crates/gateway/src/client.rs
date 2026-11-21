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

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::Full;
use hyper_util::client::legacy::connect::dns::{GaiResolver, Name};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::{Client, ResponseFuture};
use hyper_util::rt::TokioExecutor;
use tuneloop_core::constants::{
    DEFAULT_CONNECT_TIMEOUT, DEFAULT_POOL_IDLE_TIMEOUT, DEFAULT_POOL_MAX_IDLE_PER_HOST,
    DEFAULT_TCP_KEEPALIVE,
};

type Pool = Client<hyper_rustls::HttpsConnector<HttpConnector<Resolver>>, Full<Bytes>>;

pub use tuneloop_core::reach::{is_public, CustomReach};

/// The upstream connection pools: one for every catalog provider, and one for
/// custom providers, whose resolver holds them to [`CustomReach`].
#[derive(Clone)]
pub struct TransportClient {
    open: Pool,
    custom: Pool,
    reach: CustomReach,
}

impl TransportClient {
    /// Send on the pool every catalog provider shares.
    pub fn request(&self, request: http::Request<Full<Bytes>>) -> ResponseFuture {
        self.open.request(request)
    }

    /// Send a custom provider's request on its own pool.
    pub fn request_custom(&self, request: http::Request<Full<Bytes>>) -> ResponseFuture {
        self.custom.request(request)
    }

    /// Why a custom provider may not be sent `uri`, if it may not.
    ///
    /// The scheme and an address written as a literal IP, both of which the
    /// resolver never sees; a name is held to the rule when it resolves.
    pub fn refuses_custom(&self, uri: &http::Uri) -> Option<String> {
        tuneloop_core::reach::refuses(self.reach, uri.scheme_str(), uri.host(), &uri.to_string())
    }
}

/// The system resolver, with every address that is not public taken out of
/// its answer when `public_only`; a name with nothing left is an error.
#[derive(Clone)]
pub struct Resolver {
    inner: GaiResolver,
    public_only: bool,
}

type Addrs = std::vec::IntoIter<SocketAddr>;

impl tower::Service<Name> for Resolver {
    type Response = Addrs;
    type Error = std::io::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Addrs, std::io::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, name: Name) -> Self::Future {
        let public_only = self.public_only;
        let host = name.as_str().to_string();
        let lookup = self.inner.call(name);
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = lookup.await?.collect();
            if !public_only {
                return Ok(addrs.into_iter());
            }
            let public: Vec<SocketAddr> = addrs.into_iter().filter(|a| is_public(a.ip())).collect();
            if public.is_empty() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    tuneloop_core::reach::no_public_address(&host),
                ));
            }
            Ok(public.into_iter())
        })
    }
}

/// Install the rustls crypto provider. Must run once before any TLS use;
/// a second call is a no-op rather than an error.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Custom providers held to public addresses, the hosted default. Tests'
/// alone: the gateway reads the setting and calls [`build_with`].
#[cfg(test)]
pub fn build() -> TransportClient {
    build_with(CustomReach::Public)
}

pub fn build_with(reach: CustomReach) -> TransportClient {
    TransportClient {
        open: pool(false),
        custom: pool(reach == CustomReach::Public),
        reach,
    }
}

fn pool(public_only: bool) -> Pool {
    // Idempotent, and here rather than only in `main` because a client built
    // without it does not fail — it *panics* on the first TLS handshake, which
    // in a test means a confusing crash inside rustls and in any future caller
    // means a panic on the request path. The one line that makes it
    // unconditional is worth more than the convention that callers remember.
    install_crypto_provider();

    let mut http = HttpConnector::new_with_resolver(Resolver {
        inner: GaiResolver::new(),
        public_only,
    });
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;
    use tower::Service;

    /// A name is held to the rule on what it resolves to, which is what stops
    /// one being pointed inward after it was written.
    #[tokio::test]
    async fn a_name_that_resolves_inward_is_refused_when_held_to_public() {
        let mut held = Resolver {
            inner: GaiResolver::new(),
            public_only: true,
        };
        let refused = held
            .call(Name::from_str("localhost").unwrap())
            .await
            .expect_err("localhost is loopback");
        assert_eq!(refused.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(
            refused.to_string().contains(CustomReach::VARIABLE),
            "{refused}"
        );

        let mut open = Resolver {
            inner: GaiResolver::new(),
            public_only: false,
        };
        assert!(open
            .call(Name::from_str("localhost").unwrap())
            .await
            .unwrap()
            .any(|addr| addr.ip().is_loopback()));
    }

    #[test]
    fn a_custom_uri_must_be_public_https_unless_lifted() {
        let held = build_with(CustomReach::Public);
        let refuses = |uri: &str| held.refuses_custom(&uri.parse().unwrap());
        assert!(refuses("http://gateway.example.com/v1/messages").is_some());
        assert!(refuses("https://10.0.0.5/v1/messages").is_some());
        assert!(refuses("https://[::1]:4000/v1/messages").is_some());
        assert_eq!(refuses("https://openrouter.ai/api/v1/messages"), None);
        assert_eq!(refuses("https://1.1.1.1/v1/messages"), None);

        let lifted = build_with(CustomReach::Any);
        assert_eq!(
            lifted.refuses_custom(
                &"http://host.docker.internal:4000/v1/messages"
                    .parse()
                    .unwrap()
            ),
            None
        );
    }
}
