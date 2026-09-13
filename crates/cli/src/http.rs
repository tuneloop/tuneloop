//! A minimal HTTPS client, for the one call the CLI makes.
//!
//! Not `gateway::client`. That one is tuned for the data plane — pooling per
//! upstream host, `SO_KEEPALIVE` against NAT reaping, prewarmed connections,
//! effectively no total timeout because a thinking turn can run for minutes.
//! None of that applies to a worker making a handful of small, bounded calls a
//! day, and the tuning that matters there is exactly wrong here: a classifier
//! call that hangs should give up, not wait.

use std::time::Duration;

use anyhow::{bail, Context, Result};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;

/// A classification is one small forced tool call. If it has not answered in
/// this long, something is wrong and the row is better left for the next pass.
const TIMEOUT: Duration = Duration::from_secs(30);

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub struct Client {
    inner: hyper_util::client::legacy::Client<
        hyper_rustls::HttpsConnector<HttpConnector>,
        Full<bytes::Bytes>,
    >,
}

impl Client {
    pub fn new() -> Self {
        // Without this, the first TLS handshake panics rather than failing:
        // rustls cannot pick a provider on its own when the feature set allows
        // more than one. `gateway::client` installs the same one.
        let _ = rustls::crypto::ring::default_provider().install_default();

        let mut http = HttpConnector::new();
        http.enforce_http(false);
        http.set_nodelay(true);
        http.set_connect_timeout(Some(CONNECT_TIMEOUT));

        let https = hyper_rustls::HttpsConnectorBuilder::new()
            .with_webpki_roots()
            .https_or_http()
            .enable_all_versions()
            .wrap_connector(http);

        Self {
            inner: hyper_util::client::legacy::Client::builder(TokioExecutor::new()).build(https),
        }
    }

    /// POST JSON with a bearer token, and read the JSON back.
    ///
    /// A non-2xx carries the upstream's own body into the error, because the
    /// message Bedrock returns names the field it objected to and that is the
    /// whole diagnostic.
    pub async fn post_json(
        &self,
        url: &str,
        bearer: &str,
        payload: Vec<u8>,
    ) -> Result<serde_json::Value> {
        let mut authorization = http::HeaderValue::from_str(&format!("Bearer {bearer}"))
            .context("the configured Bedrock API key is not a valid header value")?;
        authorization.set_sensitive(true);

        let request = http::Request::builder()
            .method(http::Method::POST)
            .uri(url)
            .header(http::header::CONTENT_TYPE, "application/json")
            .header(http::header::AUTHORIZATION, authorization)
            .body(Full::new(bytes::Bytes::from(payload)))?;

        let response = tokio::time::timeout(TIMEOUT, self.inner.request(request))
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

impl Default for Client {
    fn default() -> Self {
        Self::new()
    }
}
