//! AWS Signature Version 4, for Bedrock.
//!
//! Hand-rolled rather than pulled from the AWS SDK. The algorithm is fully
//! specified and deterministic, we sign exactly one shape of request, and the
//! alternative is six `aws-*` crates for something that fits in a page. It also
//! means we control precisely which headers are signed, which is the part that
//! bites.
//!
//! **Sign a subset, not everything.** From LiteLLM's `aws_base.rs`, having
//! learned it the hard way: *"Python signs only these and reattaches the rest
//! afterwards, so a forwarded [header breaks the] signature. Signing everything
//! instead makes the request 403..."* We forward a coding agent's headers
//! verbatim — `anthropic-beta`, `user-agent`, the `x-stainless-*` set — and any
//! of those changing between signing and sending would invalidate the request.
//! So `SignedHeaders` names only headers we control, and AWS ignores the rest.
//!
//! The failure mode when this is wrong is a 403 that reads like a credential
//! problem, which is why it gets its own tests.

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::time::{amz_datetime, basic_date};

type HmacSha256 = Hmac<Sha256>;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";

/// What the signer needs about the caller.
pub struct AwsCredentials<'a> {
    pub access_key: &'a str,
    pub secret_key: &'a str,
    pub session_token: Option<&'a str>,
    pub region: &'a str,
}

/// Headers the caller must add to the outbound request, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedRequest {
    pub authorization: String,
    pub amz_date: String,
    pub content_sha256: String,
    pub session_token: Option<String>,
}

/// Sign a POST.
///
/// `path` is the raw request path as it will be sent, with no query in it:
/// SigV4 canonicalises the two separately, and `query` is what carries the
/// parameters. `host` must match the `Host` the request carries, since it is
/// signed.
// Every argument is a distinct part of the canonical request; bundling them
// into a struct would add ceremony without removing a decision.
#[allow(clippy::too_many_arguments)]
pub fn sign_post(
    credentials: &AwsCredentials<'_>,
    service: &str,
    host: &str,
    path: &str,
    query: &str,
    content_type: &str,
    body: &[u8],
    now_secs: u64,
) -> SignedRequest {
    let amz_date = amz_datetime(now_secs);
    let date = basic_date(now_secs);
    let payload_hash = hex(&Sha256::digest(body));

    // The signed set: only headers we set ourselves. Everything the client
    // forwarded stays unsigned and AWS ignores it.
    let mut signed: Vec<(String, String)> = vec![
        ("content-type".into(), content_type.trim().to_string()),
        ("host".into(), host.trim().to_string()),
        ("x-amz-content-sha256".into(), payload_hash.clone()),
        ("x-amz-date".into(), amz_date.clone()),
    ];
    if let Some(token) = credentials.session_token {
        signed.push(("x-amz-security-token".into(), token.trim().to_string()));
    }
    signed.sort_by(|a, b| a.0.cmp(&b.0));

    let canonical_headers: String = signed
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect();
    let signed_names: Vec<&str> = signed.iter().map(|(name, _)| name.as_str()).collect();
    let signed_header_list = signed_names.join(";");

    let canonical_request = format!(
        "POST\n{}\n{}\n{}\n{}\n{}",
        canonical_path(path),
        canonical_query(query),
        canonical_headers,
        signed_header_list,
        payload_hash
    );

    let scope = format!("{date}/{}/{service}/aws4_request", credentials.region);
    let string_to_sign = format!(
        "{ALGORITHM}\n{amz_date}\n{scope}\n{}",
        hex(&Sha256::digest(canonical_request.as_bytes()))
    );

    let signing_key = derive_key(credentials.secret_key, &date, credentials.region, service);
    let signature = hex(&hmac(&signing_key, string_to_sign.as_bytes()));

    SignedRequest {
        authorization: format!(
            "{ALGORITHM} Credential={}/{scope}, SignedHeaders={signed_header_list}, Signature={signature}",
            credentials.access_key
        ),
        amz_date,
        content_sha256: payload_hash,
        session_token: credentials.session_token.map(str::to_string),
    }
}

/// URI-encode each path segment, leaving separators alone.
///
/// A Bedrock model id carries a colon — `us.anthropic.claude-opus-4-5-v1:0` —
/// which must appear percent-encoded here. AWS applies the same rule to the
/// path it receives, so a raw colon on the wire still canonicalises to the same
/// string on both sides.
fn canonical_path(path: &str) -> String {
    if path.is_empty() {
        return "/".to_string();
    }
    path.split('/')
        .map(uri_encode)
        .collect::<Vec<_>>()
        .join("/")
}

fn uri_encode(segment: &str) -> String {
    uri_encode_bytes(segment.as_bytes())
}

fn uri_encode_bytes(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for byte in bytes {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The canonical query string: each name and value encoded and sorted.
///
/// AWS sorts after encoding, so the order here is not the order on the wire --
/// `/v1/responses?version=2&trace=1` signs as `trace=1&version=2`. The input
/// is already URL-encoded, so decode its escapes once before encoding the raw
/// bytes again; a `%20` must not become `%2520`. `+` is a literal plus, not a
/// space.
fn canonical_query(query: &str) -> String {
    let mut pairs: Vec<(String, String)> = query
        .split('&')
        .filter(|field| !field.is_empty())
        .map(|field| {
            let (name, value) = field.split_once('=').unwrap_or((field, ""));
            (
                uri_encode_bytes(&percent_decode(name)),
                uri_encode_bytes(&percent_decode(value)),
            )
        })
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// Decode `%XX` escapes without interpreting the bytes as text.
fn percent_decode(value: &str) -> Vec<u8> {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_digit(bytes[i + 1]), hex_digit(bytes[i + 2])) {
                out.push(high << 4 | low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn derive_key(secret: &str, date: &str, region: &str, service: &str) -> Vec<u8> {
    let k_date = hmac(format!("AWS4{secret}").as_bytes(), date.as_bytes());
    let k_region = hmac(&k_date, region.as_bytes());
    let k_service = hmac(&k_region, service.as_bytes());
    hmac(&k_service, b"aws4_request")
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn creds<'a>(token: Option<&'a str>) -> AwsCredentials<'a> {
        AwsCredentials {
            access_key: "AKIDEXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            session_token: token,
            region: "us-east-1",
        }
    }

    fn sign(token: Option<&str>, body: &[u8]) -> SignedRequest {
        sign_post(
            &creds(token),
            "bedrock",
            "bedrock-runtime.us-east-1.amazonaws.com",
            "/model/us.anthropic.claude-opus-4-5-v1:0/invoke",
            "",
            "application/json",
            body,
            1_440_938_160, // 2015-08-30T12:36:00Z
        )
    }

    #[test]
    fn the_derived_key_matches_aws_published_test_vector() {
        // From AWS's own SigV4 documentation: the signing key for
        // 20150830/us-east-1/iam/aws4_request with the example secret.
        let key = derive_key(
            "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            "20150830",
            "us-east-1",
            "iam",
        );
        assert_eq!(
            hex(&key),
            "c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9"
        );
    }

    #[test]
    fn signing_is_deterministic_for_the_same_inputs() {
        let a = sign(None, b"{}");
        let b = sign(None, b"{}");
        assert_eq!(a, b, "same inputs must produce the same signature");
    }

    #[test]
    fn a_different_body_produces_a_different_signature() {
        // SigV4 signs the payload hash, so two different bodies cannot share
        // an authorization header even when their path and headers match.
        let a = sign(None, br#"{"model":"x"}"#);
        let b = sign(None, br#"{"model":"y"}"#);
        assert_ne!(a.authorization, b.authorization);
        assert_ne!(a.content_sha256, b.content_sha256);
    }

    #[test]
    fn only_headers_we_control_are_signed() {
        // The whole lesson: a forwarded header must not appear here, or
        // changing it between signing and sending is a 403 that reads like a
        // credential problem.
        let signed = sign(None, b"{}");
        let list = signed
            .authorization
            .split("SignedHeaders=")
            .nth(1)
            .unwrap()
            .split(',')
            .next()
            .unwrap();
        assert_eq!(list, "content-type;host;x-amz-content-sha256;x-amz-date");

        for forwarded in ["anthropic-beta", "user-agent", "x-stainless-lang", "accept"] {
            assert!(!list.contains(forwarded), "{forwarded} must not be signed");
        }
    }

    #[test]
    fn a_session_token_joins_the_signed_set() {
        let signed = sign(Some("FQoGZXIvYXdzEP//"), b"{}");
        assert!(signed.authorization.contains("x-amz-security-token"));
        assert_eq!(signed.session_token.as_deref(), Some("FQoGZXIvYXdzEP//"));
    }

    #[test]
    fn query_parameters_are_sorted_after_encoding() {
        assert_eq!(canonical_query("version=2&trace=1"), "trace=1&version=2");
        assert_eq!(canonical_query(""), "");
        assert_eq!(canonical_query("acl"), "acl=");
    }

    #[test]
    fn an_already_encoded_query_is_not_encoded_twice() {
        assert_eq!(canonical_query("q=hello%20world"), "q=hello%20world");
        assert_eq!(canonical_query("q=%FF"), "q=%FF");
        assert_eq!(canonical_query("q=a+b"), "q=a%2Bb");
        assert_eq!(canonical_query("a=2&a=1&a=10"), "a=1&a=10&a=2");
    }

    #[test]
    fn a_query_is_signed_into_the_canonical_request() {
        // The regression: a path carrying its own query signed differently
        // from the same path and query passed separately, and only the second
        // is what AWS recomputes.
        let sign = |path: &str, query: &str| {
            sign_post(
                &creds(None),
                "bedrock",
                "bedrock-runtime.us-east-1.amazonaws.com",
                path,
                query,
                "application/json",
                b"{}",
                1_440_938_160,
            )
            .authorization
        };
        assert_eq!(
            sign("/openai/v1/responses", "version=2&trace=1"),
            sign("/openai/v1/responses", "trace=1&version=2")
        );
        assert_ne!(
            sign("/openai/v1/responses", "trace=1"),
            sign("/openai/v1/responses", "trace=2")
        );
        assert_ne!(
            sign("/openai/v1/responses?trace=1", ""),
            sign("/openai/v1/responses", "trace=1")
        );
    }

    #[test]
    fn the_authorization_header_has_the_shape_aws_expects() {
        let signed = sign(None, b"{}");
        assert!(signed.authorization.starts_with(
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/bedrock/aws4_request, "
        ));
        assert!(signed.authorization.contains(", Signature="));
        assert_eq!(signed.amz_date, "20150830T123600Z");
    }

    #[test]
    fn a_model_id_colon_is_percent_encoded_in_the_canonical_path() {
        // The Bedrock-specific trap: inference profile ids carry a colon.
        assert_eq!(
            canonical_path("/model/us.anthropic.claude-opus-4-5-v1:0/invoke"),
            "/model/us.anthropic.claude-opus-4-5-v1%3A0/invoke"
        );
    }

    #[test]
    fn path_separators_survive_encoding() {
        assert_eq!(canonical_path("/a/b/c"), "/a/b/c");
        assert_eq!(canonical_path(""), "/");
        assert_eq!(canonical_path("/"), "/");
    }

    #[test]
    fn unreserved_characters_are_left_alone() {
        assert_eq!(uri_encode("aZ0-_.~"), "aZ0-_.~");
        assert_eq!(uri_encode("a b"), "a%20b");
        assert_eq!(uri_encode("v1:0"), "v1%3A0");
    }

    #[test]
    fn the_streaming_and_non_streaming_paths_sign_differently() {
        // The two live at different URLs, so a signature for one cannot be
        // reused for the other.
        let base = |path: &str| {
            sign_post(
                &creds(None),
                "bedrock",
                "bedrock-runtime.us-east-1.amazonaws.com",
                path,
                "",
                "application/json",
                b"{}",
                1_440_938_160,
            )
            .authorization
        };
        assert_ne!(
            base("/model/m/invoke"),
            base("/model/m/invoke-with-response-stream")
        );
    }
}
