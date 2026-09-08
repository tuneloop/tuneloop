//! Turning an Anthropic Messages request into a Bedrock InvokeModel one.
//!
//! Three changes, all structurally required by the Bedrock contract:
//!
//! * `model` is dropped, because it moves into the URL.
//! * `stream` is dropped, because it moves into the URL too — the streaming and
//!   non-streaming forms are different endpoints.
//! * `anthropic_version` is injected, because Bedrock requires it and an
//!   Anthropic-speaking client never sends it.
//!
//! Deliberately nothing else. LiteLLM's equivalent additionally rewrites tool
//! `input_schema` types, hoists `custom.defer_loading` before dropping
//! `custom`, and strips unsupported `output_config` keys — but each of those is
//! a workaround for a particular model-and-feature combination, accumulated
//! over years, and much of it predates the models we care about. We add each
//! one when a real request fails, not on the strength of someone else's
//! history.

/// Top-level fields Bedrock's InvokeModel refuses.
///
/// Each entry earns its place by a real 400, quoted here, because Bedrock
/// validates strictly and answers "Extra inputs are not permitted" for
/// anything outside its schema. Adding a field on suspicion is how a transform
/// grows into the thousand-line accretion this one is deliberately not.
const UNSUPPORTED_FIELDS: &[&str] = &[
    // 400 `context_management: Extra inputs are not permitted`, observed on a
    // live Claude Code turn. It sends
    // {"edits":[{"keep":"all","type":"clear_thinking_20251015"}]} under the
    // context-management-2025-06-27 beta, which Bedrock does not implement.
    "context_management",
];

pub const ANTHROPIC_VERSION: &str = "bedrock-2023-05-31";
pub const SERVICE: &str = "bedrock";

#[derive(Debug, thiserror::Error)]
pub enum BedrockError {
    #[error("request body is not a JSON object")]
    NotAnObject,
    #[error("re-serialising the transformed body: {0}")]
    Serialise(#[from] serde_json::Error),
}

/// The path for a model, chosen by whether the client wants a stream.
///
/// Bedrock splits what Anthropic expresses as a body field across two
/// endpoints, which is also why the signature for one cannot serve the other.
pub fn upstream_path(model_id: &str, stream: bool) -> String {
    let verb = if stream {
        "invoke-with-response-stream"
    } else {
        "invoke"
    };
    format!("/model/{model_id}/{verb}")
}

/// The outcome of rewriting a request for Bedrock.
pub struct Transformed {
    pub body: Vec<u8>,
    /// Whether the client asked to stream, which picks the endpoint.
    pub stream: bool,
    /// Fields removed because Bedrock refuses them. Surfaced rather than
    /// silently dropped: a client asked for something it is not getting, and
    /// that should be visible in a log rather than inferred from a behaviour
    /// difference later.
    pub dropped: Vec<&'static str>,
}

/// Rewrite the body for Bedrock.
///
/// The stream flag is read here rather than peeked from the raw bytes because
/// this path has already paid for a full parse — SigV4 signs a hash of the
/// body, so the body must be final before signing and there is no verbatim
/// relay to protect.
pub fn transform_request(body: &[u8]) -> Result<Transformed, BedrockError> {
    let mut value: serde_json::Value =
        serde_json::from_slice(body).map_err(BedrockError::Serialise)?;
    let object = value.as_object_mut().ok_or(BedrockError::NotAnObject)?;

    object.remove("model");
    let stream = object
        .remove("stream")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let dropped: Vec<&'static str> = UNSUPPORTED_FIELDS
        .iter()
        .filter(|field| object.remove(**field).is_some())
        .copied()
        .collect();

    object
        .entry("anthropic_version")
        .or_insert_with(|| serde_json::Value::String(ANTHROPIC_VERSION.to_string()));

    Ok(Transformed {
        body: serde_json::to_vec(&value)?,
        stream,
        dropped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn transformed(body: &[u8]) -> (serde_json::Value, bool) {
        let out = transform_request(body).unwrap();
        (serde_json::from_slice(&out.body).unwrap(), out.stream)
    }

    #[test]
    fn model_and_stream_move_out_of_the_body() {
        let (value, stream) = transformed(
            br#"{"model":"claude-opus-5","stream":true,"max_tokens":16,"messages":[]}"#,
        );
        assert!(value.get("model").is_none(), "model belongs in the URL");
        assert!(value.get("stream").is_none(), "stream belongs in the URL");
        assert!(stream, "and the caller needs to know which URL to use");
        assert_eq!(value["max_tokens"], 16);
    }

    #[test]
    fn anthropic_version_is_injected_because_bedrock_demands_it() {
        let (value, _) = transformed(br#"{"model":"m","messages":[]}"#);
        assert_eq!(value["anthropic_version"], ANTHROPIC_VERSION);
    }

    #[test]
    fn a_version_the_client_already_set_is_left_alone() {
        let (value, _) = transformed(br#"{"model":"m","anthropic_version":"custom"}"#);
        assert_eq!(value["anthropic_version"], "custom");
    }

    #[test]
    fn absent_stream_means_the_non_streaming_endpoint() {
        let (_, stream) = transformed(br#"{"model":"m","messages":[]}"#);
        assert!(!stream);
    }

    #[test]
    fn everything_else_survives_untouched() {
        // The minimal transform: we are not in the business of rewriting a
        // request we have no evidence Bedrock rejects.
        let original = br#"{"model":"m","stream":false,"system":[{"type":"text","text":"s"}],"tools":[{"name":"t","input_schema":{"type":"object"}}],"thinking":{"type":"adaptive"},"metadata":{"user_id":"u"},"max_tokens":8}"#;
        let (value, _) = transformed(original);

        assert_eq!(value["system"][0]["text"], "s");
        assert_eq!(value["tools"][0]["name"], "t");
        assert_eq!(value["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(value["thinking"]["type"], "adaptive");
        assert_eq!(value["metadata"]["user_id"], "u");
        assert_eq!(value["max_tokens"], 8);
    }

    #[test]
    fn the_streaming_and_non_streaming_paths_differ() {
        assert_eq!(upstream_path("m", false), "/model/m/invoke");
        assert_eq!(
            upstream_path("m", true),
            "/model/m/invoke-with-response-stream"
        );
    }

    #[test]
    fn an_inference_profile_id_goes_into_the_path_as_written() {
        // Encoding of the colon happens in the signer's canonical form, not
        // here; the wire path carries it raw.
        assert_eq!(
            upstream_path("us.anthropic.claude-opus-4-5-v1:0", true),
            "/model/us.anthropic.claude-opus-4-5-v1:0/invoke-with-response-stream"
        );
    }

    #[test]
    fn a_body_that_is_not_an_object_is_refused() {
        assert!(matches!(
            transform_request(b"[1,2,3]"),
            Err(BedrockError::NotAnObject)
        ));
        assert!(transform_request(b"not json").is_err());
    }

    #[test]
    fn context_management_is_dropped_because_bedrock_refuses_it() {
        // Observed on a live turn: Bedrock answers 400 `context_management:
        // Extra inputs are not permitted`. Claude Code sends it under the
        // context-management-2025-06-27 beta.
        let body = br#"{"model":"m","context_management":{"edits":[{"keep":"all","type":"clear_thinking_20251015"}]},"messages":[]}"#;
        let out = transform_request(body).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&out.body).unwrap();

        assert!(value.get("context_management").is_none());
        assert_eq!(out.dropped, vec!["context_management"]);
    }

    #[test]
    fn a_request_without_an_unsupported_field_drops_nothing() {
        let out = transform_request(br#"{"model":"m","messages":[]}"#).unwrap();
        assert!(
            out.dropped.is_empty(),
            "nothing to report is the normal case"
        );
    }
}
