//! Turning an Anthropic Messages request into a Bedrock InvokeModel one, and
//! handling the separate CountTokens API.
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
//!
//! CountTokens is a completely different API from InvokeModel. The URL path is
//! different, the body wraps the inner Anthropic Messages JSON inside
//! `{"input": {"invokeModel": {"body": "<string>"}}}`, and the response is
//! `{"inputTokens": N}` rather than an Anthropic-shaped reply.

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
    #[error("request body has no top-level `model` string")]
    MissingModel,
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

/// The path for Bedrock's CountTokens API.
///
/// Separate from `upstream_path` because CountTokens is a different endpoint
/// entirely — not invoke or invoke-with-response-stream.
pub fn count_tokens_path(model_id: &str) -> String {
    format!("/model/{model_id}/count-tokens")
}

/// The outcome of rewriting a CountTokens request for Bedrock.
pub struct CountTokensRequest {
    /// The full body to send to Bedrock's CountTokens API:
    /// `{"input": {"invokeModel": {"body": "..."}}}`.
    pub body: Vec<u8>,
    /// Fields removed because Bedrock refuses them. Surfaced rather than
    /// silently dropped.
    pub dropped: Vec<&'static str>,
}

/// Rewrite the body for Bedrock's CountTokens API.
///
/// Unlike `transform_request`, this wraps the inner Anthropic Messages JSON
/// inside `{"input": {"invokeModel": {"body": "<string>"}}}` rather than
/// emitting it directly. The response is `{"inputTokens": N}`, which the caller
/// must normalise to Anthropic's `{"input_tokens": N}`.
pub fn transform_count_tokens_request(body: &[u8]) -> Result<CountTokensRequest, BedrockError> {
    let mut value: serde_json::Value =
        serde_json::from_slice(body).map_err(BedrockError::Serialise)?;
    let object = value.as_object_mut().ok_or(BedrockError::NotAnObject)?;

    // Removed, not returned. The model belongs in the URL, and the id that
    // goes there is the *upstream* one the registry resolved -- this is the
    // client's name for it, which would build a path Bedrock rejects. Handing
    // it back would be an invitation to use the wrong one.
    if !object.remove("model").is_some_and(|v| v.is_string()) {
        return Err(BedrockError::MissingModel);
    }

    object.remove("stream");

    let dropped: Vec<&'static str> = UNSUPPORTED_FIELDS
        .iter()
        .filter(|field| object.remove(**field).is_some())
        .copied()
        .collect();

    object
        .entry("anthropic_version")
        .or_insert_with(|| serde_json::Value::String(ANTHROPIC_VERSION.to_string()));

    // The inner body is stringified JSON (a JSON *string*, not nested JSON).
    let inner_body = serde_json::to_string(&value)?;

    let wrapped = serde_json::json!({
        "input": {
            "invokeModel": {
                "body": inner_body
            }
        }
    });

    Ok(CountTokensRequest {
        body: serde_json::to_vec(&wrapped)?,
        dropped,
    })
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

    // ── CountTokens transforms ──────────────────────────────────────

    fn count_tokens_out(body: &[u8]) -> (serde_json::Value, bool) {
        let out = transform_count_tokens_request(body).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&out.body).unwrap();
        let inner: serde_json::Value = serde_json::from_str(
            parsed["input"]["invokeModel"]["body"].as_str().unwrap(),
        )
        .unwrap();
        (inner, out.dropped.is_empty())
    }

    #[test]
    fn count_tokens_wraps_body_in_the_correct_envelope() {
        let body = br#"{"model":"claude-opus-5","messages":[{"role":"user","content":"hi"}]}"#;
        let out = transform_count_tokens_request(body).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&out.body).unwrap();

        // The outer envelope.
        assert!(
            parsed.get("input").is_some(),
            "must nest inside `input`"
        );
        let invoke_model = &parsed["input"]["invokeModel"];
        assert!(
            invoke_model.get("body").is_some(),
            "must have an invokeModel body"
        );
        assert!(
            invoke_model["body"].is_string(),
            "the invokeModel body must be a JSON string"
        );

        // The inner body is a parseable Anthropic Messages shape.
        let inner: serde_json::Value =
            serde_json::from_str(invoke_model["body"].as_str().unwrap()).unwrap();
        assert!(inner.get("messages").is_some(), "messages survive inside");

    }

    #[test]
    fn count_tokens_strips_model_from_inner_body() {
        let body = br#"{"model":"us.example:0","messages":[]}"#;
        let (inner, _) = count_tokens_out(body);
        assert!(inner.get("model").is_none(), "model belongs in the URL");
    }

    #[test]
    fn count_tokens_strips_stream_from_inner_body() {
        let body = br#"{"model":"m","stream":true,"messages":[]}"#;
        let (inner, _) = count_tokens_out(body);
        assert!(inner.get("stream").is_none(), "stream is not meaningful here");
    }

    #[test]
    fn count_tokens_injects_anthropic_version() {
        let (inner, _) = count_tokens_out(br#"{"model":"m","messages":[]}"#);
        assert_eq!(inner["anthropic_version"], ANTHROPIC_VERSION);
    }

    #[test]
    fn count_tokens_preserves_client_anthropic_version() {
        let body = br#"{"model":"m","anthropic_version":"custom","messages":[]}"#;
        let (inner, _) = count_tokens_out(body);
        assert_eq!(inner["anthropic_version"], "custom");
    }

    #[test]
    fn count_tokens_strips_unsupported_fields_from_inner_body() {
        let body = br#"{"model":"m","context_management":{"edits":[]},"messages":[]}"#;
        let (inner, _) = count_tokens_out(body);
        assert!(
            inner.get("context_management").is_none(),
            "context_management is refused by bedrock"
        );
    }

    #[test]
    fn count_tokens_path_is_correct() {
        assert_eq!(
            count_tokens_path("m"),
            "/model/m/count-tokens"
        );
        assert_eq!(
            count_tokens_path("us.anthropic.claude-opus-4-5-v1:0"),
            "/model/us.anthropic.claude-opus-4-5-v1:0/count-tokens"
        );
    }

    #[test]
    fn count_tokens_rejects_body_without_model() {
        let body = br#"{"messages":[]}"#;
        assert!(
            transform_count_tokens_request(body).is_err(),
            "missing model should be an error"
        );
    }

    #[test]
    fn count_tokens_rejects_non_object_body() {
        assert!(
            transform_count_tokens_request(b"[1,2,3]").is_err()
        );
        assert!(
            transform_count_tokens_request(b"not json").is_err()
        );
    }

    #[test]
    fn count_tokens_preserves_unknown_fields_in_inner_body() {
        let body = br#"{"model":"m","max_tokens":100,"system":[{"type":"text","text":"hello"}],"tools":[{"name":"t","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"hi"}]}"#;
        let (inner, _) = count_tokens_out(body);
        assert_eq!(inner["max_tokens"], 100);
        assert_eq!(inner["system"][0]["text"], "hello");
        assert_eq!(inner["tools"][0]["name"], "t");
        assert_eq!(inner["messages"][0]["content"], "hi");
    }
}
