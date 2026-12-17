//! A minimal HTTPS client, for the few calls the CLI makes: the classifier's,
//! and GitHub's for the repo mirror.
//!
//! Not `gateway::client`. That one is tuned for the data plane — pooling per
//! upstream host, `SO_KEEPALIVE` against NAT reaping, prewarmed connections,
//! effectively no total timeout because a thinking turn can run for minutes.
//! None of that applies to a worker making a handful of small, bounded calls a
//! day, and the tuning that matters there is exactly wrong here: a classifier
//! call that hangs should give up, not wait.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::connect::dns::{GaiResolver, Name};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use tuneloop_core::reach::CustomReach;

/// A classification is one small forced tool call. If it has not answered in
/// this long, something is wrong and the row is better left for the next pass.
const TIMEOUT: Duration = Duration::from_secs(30);

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

type Pool = hyper_util::client::legacy::Client<
    hyper_rustls::HttpsConnector<HttpConnector<Resolver>>,
    Full<bytes::Bytes>,
>;

/// Two pools: one for every catalog provider and for GitHub, and one for a
/// custom provider's classifier, held to [`CustomReach`] as the gateway holds
/// that provider's requests (docs/internal/custom-providers.md, "Network reach").
pub struct Client {
    inner: Pool,
    custom: Pool,
    reach: CustomReach,
}

impl Client {
    /// Custom providers held to public addresses, the hosted default.
    pub fn new() -> Self {
        Self::with_reach(CustomReach::Public)
    }

    /// With the reach `ROUTER_CUSTOM_PROVIDERS_PRIVATE` sets, as the gateway
    /// reads it.
    pub fn from_env() -> Result<Self> {
        let reach = CustomReach::from_env(std::env::var(CustomReach::VARIABLE).ok().as_deref())
            .map_err(anyhow::Error::msg)?;
        Ok(Self::with_reach(reach))
    }

    pub fn with_reach(reach: CustomReach) -> Self {
        Self {
            inner: pool(false),
            custom: pool(reach == CustomReach::Public),
            reach,
        }
    }

    /// POST JSON with a bearer token, and read the JSON back.
    ///
    /// A non-2xx carries the upstream's own body into the error, because the
    /// message Bedrock returns names the field it objected to and that is the
    /// whole diagnostic.
    /// POST a classifier call as `classify::Endpoint::call` built it --
    /// deliberately not through the gateway's own inbound route, where each
    /// classification would arrive as a captured request that satisfies the
    /// queue's own predicate and schedules another.
    pub async fn post(&self, call: &tuneloop_core::classify::Call) -> Result<serde_json::Value> {
        let headers: Vec<(&str, &str)> = call
            .headers
            .iter()
            .map(|(n, v)| (n.as_str(), v.as_str()))
            .collect();
        send_on(
            &self.inner,
            http::Method::POST,
            &call.url,
            &headers,
            call.secret_header.as_deref(),
            call.body.clone(),
        )
        .await
    }

    /// The same, for a custom provider's classifier: the address checked
    /// before anything is sent, and sent on the pool whose resolver holds a
    /// name to the rule.
    pub async fn post_custom(
        &self,
        call: &tuneloop_core::classify::Call,
    ) -> Result<serde_json::Value> {
        let uri: http::Uri = call
            .url
            .parse()
            .with_context(|| format!("`{}` is not a URL", call.url))?;
        if let Some(problem) =
            tuneloop_core::reach::refuses(self.reach, uri.scheme_str(), uri.host(), &call.url)
        {
            bail!("the classifier is a custom provider at {problem}");
        }
        let headers: Vec<(&str, &str)> = call
            .headers
            .iter()
            .map(|(n, v)| (n.as_str(), v.as_str()))
            .collect();
        send_on(
            &self.custom,
            http::Method::POST,
            &call.url,
            &headers,
            call.secret_header.as_deref(),
            call.body.clone(),
        )
        .await
    }
}

fn pool(public_only: bool) -> Pool {
    // Without this, the first TLS handshake panics rather than failing:
    // rustls cannot pick a provider on its own when the feature set allows
    // more than one. `gateway::client` installs the same one.
    let _ = rustls::crypto::ring::default_provider().install_default();

    let mut http = HttpConnector::new_with_resolver(Resolver {
        inner: GaiResolver::new(),
        public_only,
    });
    http.enforce_http(false);
    http.set_nodelay(true);
    http.set_connect_timeout(Some(CONNECT_TIMEOUT));

    let https = hyper_rustls::HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_all_versions()
        .wrap_connector(http);

    hyper_util::client::legacy::Client::builder(TokioExecutor::new()).build(https)
}

/// Any method, with these headers, and the JSON answer. `authorization` and
/// `x-api-key` are marked sensitive, so they never reach a log line.
async fn send_on(
    pool: &Pool,
    method: http::Method,
    url: &str,
    headers: &[(&str, &str)],
    secret_header: Option<&str>,
    body: Vec<u8>,
) -> Result<serde_json::Value> {
    {
        let mut request = http::Request::builder().method(method).uri(url);
        for (name, value) in headers {
            let mut value = http::HeaderValue::from_str(value)
                .with_context(|| format!("`{name}` is not a valid header value"))?;
            if matches!(*name, "authorization" | "x-api-key") || secret_header == Some(*name) {
                value.set_sensitive(true);
            }
            request = request.header(*name, value);
        }
        let request = request.body(Full::new(bytes::Bytes::from(body)))?;

        let response = tokio::time::timeout(TIMEOUT, pool.request(request))
            .await
            .map_err(|_| anyhow::anyhow!("no answer within {}s", TIMEOUT.as_secs()))?
            .with_context(|| format!("reaching {url}"))?;

        let status = response.status();
        let body = response.into_body().collect().await?.to_bytes();

        if !status.is_success() {
            bail!("{status}: {}", String::from_utf8_lossy(&body).trim());
        }
        serde_json::from_slice(&body)
            .context("the upstream answered with something that is not JSON")
    }
}

/// The system resolver, with every address that is not public taken out of
/// its answer when `public_only`; a name with nothing left is an error. The
/// gateway's, on the same rule (`tuneloop_core::reach`).
#[derive(Clone)]
struct Resolver {
    inner: GaiResolver,
    public_only: bool,
}

type Addrs = std::vec::IntoIter<SocketAddr>;

impl tower_service::Service<Name> for Resolver {
    type Response = Addrs;
    type Error = std::io::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Addrs, std::io::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut TaskContext<'_>) -> Poll<Result<(), Self::Error>> {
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
            let public: Vec<SocketAddr> = addrs
                .into_iter()
                .filter(|a| tuneloop_core::reach::is_public(a.ip()))
                .collect();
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

impl Default for Client {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A listener answering every request `{}`, counting them.
    async fn stub() -> (u16, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let counted = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                counted.fetch_add(1, Ordering::SeqCst);
                let mut buffer = [0u8; 4096];
                let _ = socket.read(&mut buffer).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}")
                    .await;
            }
        });
        (port, hits)
    }

    fn call(port: u16) -> tuneloop_core::classify::Call {
        tuneloop_core::classify::Call {
            url: format!("http://127.0.0.1:{port}/v1/responses"),
            headers: vec![("content-type".into(), "application/json".into())],
            secret_header: None,
            body: b"{}".to_vec(),
        }
    }

    #[tokio::test]
    async fn a_custom_classifier_call_to_a_private_address_is_refused_unless_lifted() {
        let (port, hits) = stub().await;
        let refused = Client::with_reach(CustomReach::Public)
            .post_custom(&call(port))
            .await
            .expect_err("a private address");
        assert!(
            refused.to_string().contains(CustomReach::VARIABLE),
            "{refused}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0, "nothing was sent");

        Client::with_reach(CustomReach::Any)
            .post_custom(&call(port))
            .await
            .expect("lifted, it is sent");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
}
