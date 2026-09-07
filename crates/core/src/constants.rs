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
