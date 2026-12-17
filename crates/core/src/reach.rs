//! Where a custom provider's gateway may be (docs/internal/custom-providers.md,
//! "Network reach"): the one rule, for every client that sends to one.
//!
//! The gateway's request path and its classifier, and the CLI's offline
//! classifier, each hold a custom provider's calls to this. Each client applies
//! it in two places: here, before sending, for the scheme and for an address
//! written as an IP (which no resolver sees); and in its resolver, for a name,
//! on what it resolves to when the connection is made.

use std::net::{IpAddr, Ipv4Addr};

/// Where a custom provider's gateway may be (docs/internal/custom-providers.md,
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

/// Why a custom provider may not be sent to `shown`, if it may not: the
/// scheme, and a host written as a literal IP. A name passes here and is held
/// to the rule by the resolver.
pub fn refuses(
    reach: CustomReach,
    scheme: Option<&str>,
    host: Option<&str>,
    shown: &str,
) -> Option<String> {
    if reach == CustomReach::Any {
        return None;
    }
    let lift = format!(
        "this gateway lets custom providers reach public https:// addresses only; a \
         gateway run on your own network can set {}={}",
        CustomReach::VARIABLE,
        CustomReach::LIFTED
    );
    if scheme != Some("https") {
        return Some(format!("`{shown}` is not https://, and {lift}"));
    }
    let host = host?.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<IpAddr>() {
        Ok(ip) if !is_public(ip) => Some(format!("`{host}` is not a public address, and {lift}")),
        _ => None,
    }
}

/// What a resolver answers for a name with no public address left.
pub fn no_public_address(host: &str) -> String {
    format!(
        "`{host}` resolves to no public address; this gateway lets custom providers reach \
         public addresses only ({}={} lifts that)",
        CustomReach::VARIABLE,
        CustomReach::LIFTED
    )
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv6Addr;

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

    #[test]
    fn a_custom_address_must_be_public_https_unless_lifted() {
        let held = |scheme, host| refuses(CustomReach::Public, Some(scheme), Some(host), "u");
        assert!(held("http", "gateway.example.com").is_some());
        assert!(held("https", "10.0.0.5").is_some());
        assert!(held("https", "[::1]").is_some());
        assert_eq!(held("https", "openrouter.ai"), None);
        assert_eq!(held("https", "1.1.1.1"), None);
        assert_eq!(
            refuses(
                CustomReach::Any,
                Some("http"),
                Some("host.docker.internal"),
                "u"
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
