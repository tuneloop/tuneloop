//! Every tunable lives here with a DEFAULT_ prefix. Reading the environment is
//! the host layer's job; nothing in this crate touches `std::env` outside
//! `config`'s explicit interpolation pass.

use std::time::Duration;

/// Bytes of the request body scanned for top-level routing keys before giving
/// up and falling back to a full parse.
pub const DEFAULT_PEEK_LIMIT_BYTES: usize = 64 * 1024;

/// Upstream connect timeout. Short: a provider that cannot be reached quickly
/// is not going to serve a 60-second completion.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Idle timeout for pooled upstream connections. Kept well under the 350s
/// AWS NAT Gateway idle reap that silently kills long thinking turns.
pub const DEFAULT_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// Max idle connections retained per upstream host.
pub const DEFAULT_POOL_MAX_IDLE_PER_HOST: usize = 32;

/// TCP keepalive probe interval on upstream sockets. Same reason as above.
pub const DEFAULT_TCP_KEEPALIVE: Duration = Duration::from_secs(60);

/// How long a verified gateway key stays trusted in memory before re-checking.
pub const DEFAULT_KEY_CACHE_TTL: Duration = Duration::from_secs(60);

/// How long a tier option stays avoided after it failed in a way worth avoiding.
///
/// Milliseconds rather than a `Duration` because it is configured, serialised
/// and compared against `observed_at_ms` — the same units the pin TTL and the
/// warmth table already speak.
///
/// Sixty seconds is a judgement rather than a measurement, and the two failures
/// we have measured bracket it: auto-routing.md §13's Bedrock 503s came in a
/// 33-minute burst, so a cooldown this short re-probes many times inside one
/// incident; Anthropic's own `anthropic-ratelimit-*` reset lands within the
/// same second as the request, so a longer one would keep avoiding a model that
/// recovered immediately. Re-probing is the cheaper mistake — it costs one
/// request's round trip, where over-avoiding costs a prompt-cache rebuild on
/// every request until it lapses.
pub const DEFAULT_HEALTH_COOLDOWN_MS: u64 = 60_000;

/// The longest a refusal's own rate-limit header may keep a model avoided.
///
/// The paragraph above reasons about an API key's continuously refilling token
/// bucket, and is right about it. It is wrong about the other shape this
/// gateway sees: a subscription's `-unified-5h-` and `-7d-` windows are epochs
/// hours or days out, and sixty seconds re-probes one of them hundreds of
/// times. [`crate::health::cooldown_ms`] reads that epoch when the upstream
/// states it, and this bounds what it may conclude.
///
/// A day, because the 7-day window is the only stated reset that can exceed it
/// and parking a model for a week on one misread header is the mistake worth
/// refusing outright — a day is long enough that the header is doing real work
/// and short enough that a human notices before a week of traffic has moved.
/// A cooldown configured above this is honoured as written: the cap guards
/// against a header we misread, not against an operator who meant it.
pub const MAX_HEALTH_COOLDOWN_MS: u64 = 24 * 60 * 60 * 1_000;
