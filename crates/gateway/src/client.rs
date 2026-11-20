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
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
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

/// Where a custom provider's gateway may be (docs/custom-providers.md,
/// "Network reach").
///
/// A custom `base_url` is any address its author wrote, so on a hosted
/// gateway it could name this gateway's own network: a cluster service, the
/// cloud metadata address. A catalog type only ever reaches its vendor's
/// fixed host and is never subject to this.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustomReach {
    /// `https://` to a public address only, checked on the address a name
    /// resolves to when the connection is made, so a name cannot later be
    /// pointed inward. The default.
    Public,
    /// Any address over `http://` or `https://`: a gateway on the same
    /// machine or behind the same VPN, which is where a company LiteLLM
    /// usually is. For a gateway run locally, as the compose stack is.
    Any,
}

impl CustomReach {
    /// The environment variable that lifts the rule, and the one value that
    /// does.
    pub const VARIABLE: &'static str = "ROUTER_CUSTOM_PROVIDERS_PRIVATE";
    pub const LIFTED: &'static str = "allow";

    /// From the variable: absent is [`CustomReach::Public`], `allow` is
    /// [`CustomReach::Any`], and anything else is refused rather than read as
    /// either.
    pub fn from_env(value: Option<&str>) -> Result<CustomReach, String> {
        match value {
            None | Some("") => Ok(CustomReach::Public),
            Some(Self::LIFTED) => Ok(CustomReach::Any),
            Some(other) => Err(format!(
                "{}={other} is not a setting; leave it unset, or set `{}` to let custom \
                 providers reach private addresses",
                Self::VARIABLE,
                Self::LIFTED
            )),
        }
    }
}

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
        if self.reach == CustomReach::Any {
            return None;
        }
        let lift = format!(
            "this gateway lets custom providers reach public https:// addresses only; a \
             gateway run on your own network can set {}={}",
            CustomReach::VARIABLE,
            CustomReach::LIFTED
        );
        if uri.scheme_str() != Some("https") {
            return Some(format!("`{uri}` is not https://, and {lift}"));
        }
        let host = uri.host()?.trim_start_matches('[').trim_end_matches(']');
        match host.parse::<IpAddr>() {
            Ok(ip) if !is_public(ip) => {
                Some(format!("`{host}` is not a public address, and {lift}"))
            }
            _ => None,
        }
    }
}

/// Whether `ip` is on the public internet: not loopback, private, link-local
/// (169.254/16 holds the cloud metadata address), carrier-grade NAT,
/// unspecified, multicast, broadcast or reserved, and not an IPv6 address
/// carrying one of those IPv4 addresses inside it.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_v4(v4);
            }
            let segments = v6.segments();
            // NAT64's well-known prefix, 64:ff9b::/96, routes to the IPv4
            // address in its last 32 bits.
            if segments[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let [.., hi, lo] = segments;
                return is_public_v4(Ipv4Addr::from(((hi as u32) << 16) | lo as u32));
            }
            !(v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                // fc00::/7, unique local.
                || (segments[0] & 0xfe00) == 0xfc00
                // fe80::/10, link-local.
                || (segments[0] & 0xffc0) == 0xfe80
                // The deprecated IPv4-compatible form, ::a.b.c.d.
                || segments[..6] == [0; 6])
        }
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    !(ip.is_unspecified()
        || a == 0
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_multicast()
        // 100.64/10, carrier-grade NAT.
        || (a == 100 && (b & 0xc0) == 64)
        // 192.0.0/24, IETF protocol assignments.
        || ip.octets()[..3] == [192, 0, 0]
        // 198.18/15, benchmarking.
        || (a == 198 && (b & 0xfe) == 18)
        // 240/4, reserved.
        || a >= 240)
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
                    format!(
                        "`{host}` resolves to no public address; this gateway lets custom \
                         providers reach public addresses only ({}={} lifts that)",
                        CustomReach::VARIABLE,
                        CustomReach::LIFTED
                    ),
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
    use std::net::Ipv6Addr;
    use std::str::FromStr;
    use tower::Service;

    #[test]
    fn only_public_addresses_are_public() {
        let inward = [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            // The cloud metadata address.
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "224.0.0.1",
            "240.0.0.1",
            "::1",
            "::",
            "fd00::1",
            "fe80::1",
            // IPv4 addresses carried inside IPv6 ones.
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::a9fe:a9fe",
            "::127.0.0.1",
        ];
        for address in inward {
            assert!(!is_public(address.parse().unwrap()), "{address}");
        }
        let public = [
            "1.1.1.1",
            "104.18.2.15",
            "172.32.0.1",
            "2606:4700::6810:20f",
            "::ffff:1.1.1.1",
        ];
        for address in public {
            assert!(is_public(address.parse().unwrap()), "{address}");
        }
        assert_eq!(
            is_public(IpAddr::V6(Ipv6Addr::LOCALHOST)),
            is_public(IpAddr::V4(Ipv4Addr::LOCALHOST))
        );
    }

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

    #[test]
    fn the_setting_is_unset_or_allow() {
        assert_eq!(CustomReach::from_env(None), Ok(CustomReach::Public));
        assert_eq!(CustomReach::from_env(Some("")), Ok(CustomReach::Public));
        assert_eq!(CustomReach::from_env(Some("allow")), Ok(CustomReach::Any));
        assert!(CustomReach::from_env(Some("true")).is_err());
    }
}
