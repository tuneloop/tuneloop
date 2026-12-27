//! Turning an Anthropic Messages request into a Bedrock InvokeModel one, and
//! handling the separate CountTokens API.
//!
//! Four changes, all structurally required by the Bedrock contract:
//!
//! * `model` is dropped, because it moves into the URL.
//! * `stream` is dropped, because it moves into the URL too — the streaming and
//!   non-streaming forms are different endpoints.
//! * `anthropic_version` is injected, because Bedrock requires it and an
//!   Anthropic-speaking client never sends it.
//! * `anthropic_beta` is injected, because **Bedrock reads betas from the body
//!   and not from the header.** See [`betas_for`].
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

/// A beta Bedrock accepts, and where.
///
/// **Bedrock takes betas in the body, as `anthropic_beta`.** The first-party
/// Anthropic API takes them in an `anthropic-beta` header, which this gateway
/// forwards like every other header — and which Bedrock ignores. So before
/// this existed every beta a client asked for was *transmitted and inert* on
/// the Bedrock path: the header arrived, nothing read it, and the request was
/// served as though no beta had been requested. The symptom is not a refusal
/// of the beta but a refusal of whatever the beta was going to make legal —
/// `Input tag 'tool_addition' ... does not match any of the expected tags`,
/// from a model whose documentation says it supports exactly that.
///
/// **An allowlist, not a pass-through**, and the asymmetry is deliberate.
/// Bedrock validates strictly — `safeguards: Extra inputs are not permitted`
/// is a real 400 from a real turn — so a beta name it does not know may refuse
/// the whole request rather than be ignored the way the header was. Forwarding
/// the fifteen betas Claude Code sends would trade one dead feature for a dead
/// request. Every entry here therefore cites what says it belongs.
///
/// `models` is what makes this more than a name list. A beta documented for one
/// model is not a beta the others accept, and the tier ladder puts Haiku and
/// Opus behind the same provider — so an unqualified allowlist would enable a
/// beta on Bedrock Haiku that only Bedrock Opus has.
struct BedrockBeta {
    /// The name as the client asks for it, and — for now — as Bedrock knows it.
    ///
    /// The two can differ: `docs/internal/litellm-notes.md` records
    /// `advanced-tool-use-2025-11-20` being called `tool-search-tool-2025-10-19`
    /// on Bedrock and Vertex. Nothing here needs renaming yet, and the field to
    /// do it with is deliberately not invented until one does.
    name: &'static str,
    /// The models this beta is documented for, as the **bare** names AWS
    /// writes them — `claude-opus-5`, not `us.anthropic.claude-opus-5-v1:0`.
    ///
    /// Compared against [`crate::pricing::bedrock_model_name`] rather than by
    /// substring, and the difference is not cosmetic: `claude-opus-5` is a
    /// substring of `claude-opus-5-1`, so a substring match would enable this
    /// on a successor model that may never have had it — and Bedrock *refuses*
    /// a beta it does not know rather than ignoring it, so the false positive
    /// costs the whole request rather than one feature.
    ///
    /// Empty would mean "any model", and nothing claims that yet.
    models: &'static [&'static str],
}

/// The allowlist.
///
/// This grows the way `UNSUPPORTED_FIELDS` below does: from a documented fact
/// or a real request, never from someone else's list. A beta enabled on
/// suspicion is a behaviour change nobody asked for — `interleaved-thinking`
/// and `effort` both alter what comes back — and the cost of leaving one out is
/// exactly the behaviour every one of them has today.
const SUPPORTED_BETAS: &[BedrockBeta] = &[
    // AWS's own Bedrock documentation, on mid-conversation tool changes:
    // "This feature requires the beta flag mid-conversation-tool-changes-2026-07-01
    // in anthropic_beta. Currently supported on Claude Opus 5 only." Claude Code
    // sends the header on every turn and the content blocks whenever it adds or
    // removes a tool mid-conversation, which Bedrock then refused by tag name.
    BedrockBeta {
        name: "mid-conversation-tool-changes-2026-07-01",
        models: &["claude-opus-5"],
    },
    // `thinking.block_binding`, which a client that rewrites its system
    // prompt sends (opencode does on a Claude 5.1+ id). Each of these refuses
    // the field without the beta ("Extra inputs are not permitted") and serves
    // it with, tested on Bedrock 2026-10-09; Haiku 4.5 on 2026-10-14, for a
    // client that forces the field on `tuneloop-auto` and so sends it to t1;
    // Fable 5.2 on 2026-11-12; Opus 5.6 and Sonnet 5.6 on 2026-12-27.
    BedrockBeta {
        name: crate::capability::THINKING_BINDING_BETA,
        models: &[
            "claude-opus-5",
            "claude-opus-5-6",
            "claude-opus-5-5",
            "claude-sonnet-5-6",
            "claude-sonnet-5-5",
            "claude-haiku-5-5",
            "claude-fable-5-2",
            "claude-fable-5-1",
            "claude-haiku-4-5",
        ],
    },
];

/// Which of the betas a client asked for belong in this request's body.
///
/// Takes the raw header values — plural, because a client may send several
/// `anthropic-beta` headers as well as one comma-separated list, and both
/// spellings mean the same thing. Order follows the allowlist rather than the
/// client, so the output is stable for a given request and a test can compare
/// it without sorting.
///
/// Returns an empty vector when nothing applies, and the caller then writes no
/// `anthropic_beta` field at all — an empty array is a claim, and the claim it
/// makes to a strict validator is not one worth risking.
pub fn betas_for<'a>(
    requested: impl IntoIterator<Item = &'a str>,
    upstream_model: &str,
) -> Vec<String> {
    let asked: Vec<&str> = requested
        .into_iter()
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .collect();

    SUPPORTED_BETAS
        .iter()
        .filter(|beta| asked.contains(&beta.name))
        .filter(|beta| {
            if beta.models.is_empty() {
                return true;
            }
            // `None` is an id that names no model — an application inference
            // profile ARN carries an opaque id and nothing else. Unmatchable
            // rather than wrongly matched: the beta is not sent, which is what
            // this path did for every beta until now. The same id is unpriceable
            // for the same reason, so it is a known shape of blind spot rather
            // than a new one.
            let Some(name) = crate::pricing::bedrock_model_name(upstream_model) else {
                return false;
            };
            beta.models.contains(&name.as_str())
        })
        .map(|beta| beta.name.to_string())
        .collect()
}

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

/// Where an OpenAI-format model on `bedrock-runtime` is served. Bedrock has no
/// InvokeModel for these; the body keeps `model` and `stream`, so one base
/// serves both forms, with the client's `/v1/...` path joined on as it is.
pub fn openai_base_url(runtime: &str) -> String {
    format!("{runtime}/openai")
}

/// Whether `region` is an AWS region name: lowercase letters, then hyphenated
/// words, then a number -- `us-east-1`, `us-gov-west-1`, `ap-southeast-2`.
///
/// The region becomes the host the credential is sent to
/// (`bedrock-runtime.{region}.amazonaws.com`), so this is what stops a provider
/// field from naming another one: nothing that passes can carry a dot, a slash,
/// an `@` or a port. A shape rather than a list of regions, so a region AWS
/// opens tomorrow needs no release; a well-formed name that does not exist
/// fails to resolve, with nothing sent anywhere.
pub fn is_region(region: &str) -> bool {
    let parts: Vec<&str> = region.split('-').collect();
    let lower = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase());
    match parts.as_slice() {
        [area, words @ .., number] if !words.is_empty() => {
            (2..=4).contains(&area.len())
                && lower(area)
                && words.iter().all(|word| lower(word))
                && (1..=2).contains(&number.len())
                && number.bytes().all(|b| b.is_ascii_digit())
        }
        _ => false,
    }
}

/// The geography prefix of the cross-region inference profiles invocable from
/// `region`, or `None` for a region this does not know one for.
///
/// A profile id names its geography (`us.`, `eu.`, `apac.`) and Bedrock only
/// accepts it from a source region inside that geography. The catalog writes
/// US profiles; [`crate::compile`] moves each into the provider's own.
pub fn inference_profile_geography(region: &str) -> Option<&'static str> {
    const GEOGRAPHIES: [(&str, &str); 4] = [
        ("us-gov-", "us-gov"),
        ("us-", "us"),
        ("eu-", "eu"),
        ("ap-", "apac"),
    ];
    GEOGRAPHIES
        .iter()
        .find(|(prefix, _)| region.starts_with(prefix))
        .map(|(_, geography)| *geography)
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
/// Write `anthropic_beta` into a body that is about to go to Bedrock.
///
/// `or_insert` rather than overwrite: a client that put the field in its own
/// body meant it, and this is a translation of a header it may not have sent.
/// Nothing is written for an empty list — see [`betas_for`].
fn put_betas(object: &mut serde_json::Map<String, serde_json::Value>, betas: &[String]) {
    if betas.is_empty() {
        return;
    }
    object.entry("anthropic_beta").or_insert_with(|| {
        serde_json::Value::Array(
            betas
                .iter()
                .map(|beta| serde_json::Value::String(beta.clone()))
                .collect(),
        )
    });
}

pub fn transform_count_tokens_request(
    body: &[u8],
    betas: &[String],
) -> Result<CountTokensRequest, BedrockError> {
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
    // CountTokens validates the same body shape InvokeModel does, so a turn
    // carrying a block a beta makes legal is refused here too -- and this
    // endpoint never fails over, so its refusal is the answer the client gets.
    put_betas(object, betas);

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
pub fn transform_request(body: &[u8], betas: &[String]) -> Result<Transformed, BedrockError> {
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
    put_betas(object, betas);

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
        let out = transform_request(body, &[]).unwrap();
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

    /// The beta list Claude Code actually sends, as one comma-separated header.
    const CLAUDE_CODE_BETAS: &str = "claude-code-20250219,oauth-2025-04-20,\
        interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,\
        thinking-token-count-2026-05-13,context-management-2025-06-27,\
        prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,\
        mid-conversation-tool-changes-2026-07-01,advisor-tool-2026-03-01,\
        advanced-tool-use-2025-11-20,effort-2025-11-24,\
        dangerous-tool-use-2026-09-03,afk-mode-2026-01-31,\
        extended-cache-ttl-2025-04-11";

    const OPUS: &str = "us.anthropic.claude-opus-5";
    const HAIKU: &str = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

    /// Tested on Bedrock directly: Opus 5, Fable 5.1, Fable 5.2 (2026-11-12:
    /// "thinking.adaptive.block_binding: Extra inputs are not permitted"
    /// without, 200 with), Opus 5.6 and Sonnet 5.6 (2026-12-27, the same
    /// answers) and Haiku 4.5 refuse `thinking.block_binding`
    /// without this beta and serve it with. Haiku 4.5
    /// matters because a client that forces the field on `tuneloop-auto` sends
    /// it to t1 too (2026-10-14: "thinking.enabled.block_binding: Extra inputs
    /// are not permitted" without, 200 with). A model nobody measured is not
    /// sent it.
    #[test]
    fn the_thinking_binding_beta_reaches_the_models_that_take_it() {
        let asked = [crate::capability::THINKING_BINDING_BETA];
        assert_eq!(
            betas_for(asked, OPUS),
            vec![crate::capability::THINKING_BINDING_BETA]
        );
        assert!(!betas_for(asked, "us.anthropic.claude-fable-5-1").is_empty());
        assert!(!betas_for(asked, "us.anthropic.claude-fable-5-2").is_empty());
        assert!(!betas_for(asked, "us.anthropic.claude-opus-5-6").is_empty());
        assert!(!betas_for(asked, "us.anthropic.claude-sonnet-5-6").is_empty());
        assert_eq!(
            betas_for(asked, HAIKU),
            vec![crate::capability::THINKING_BINDING_BETA]
        );
        assert!(betas_for(asked, "us.anthropic.claude-opus-4-8").is_empty());
    }

    #[test]
    fn the_one_documented_beta_is_taken_and_the_other_fourteen_are_not() {
        let betas = betas_for([CLAUDE_CODE_BETAS], OPUS);
        assert_eq!(betas, vec!["mid-conversation-tool-changes-2026-07-01"]);
    }

    /// AWS: "Currently supported on Claude Opus 5 only." Haiku and Opus sit
    /// behind the same provider in a tier ladder, so an allowlist that did not
    /// ask which model would enable this on a model that has never had it --
    /// and Bedrock refuses what it does not know rather than ignoring it.
    #[test]
    fn a_beta_documented_for_one_model_is_not_sent_to_another() {
        assert!(betas_for([CLAUDE_CODE_BETAS], HAIKU).is_empty());
        assert!(betas_for([CLAUDE_CODE_BETAS], "us.anthropic.claude-opus-4-8").is_empty());
    }

    /// Every id shape a Bedrock provider can resolve to, pinned.
    ///
    /// The `-1` case is why this matches a parsed name rather than a substring:
    /// `claude-opus-5` is a substring of `claude-opus-5-1`, and enabling a beta
    /// on a successor that may not have it refuses the whole request, because
    /// Bedrock rejects a beta name it does not know rather than ignoring it.
    /// The live configuration's five Bedrock ids are here too, so the entry
    /// that matters is checked against the deployment it was written for.
    #[test]
    fn the_model_is_matched_by_name_and_not_by_substring() {
        let asked = ["mid-conversation-tool-changes-2026-07-01"];
        let allowed = |id: &str| !betas_for(asked, id).is_empty();

        // The one it is documented for, however the id is spelled.
        assert!(allowed("us.anthropic.claude-opus-5"));
        assert!(allowed("anthropic.claude-opus-5-v1:0"));
        assert!(allowed("eu.anthropic.claude-opus-5-v1:0"));
        assert!(allowed(
            "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-v1:0"
        ));

        // Its siblings in the same provider, which a tier ladder routes to.
        assert!(!allowed("us.anthropic.claude-haiku-4-5-20251001-v1:0"));
        assert!(!allowed("us.anthropic.claude-sonnet-5"));
        assert!(!allowed("us.anthropic.claude-opus-4-8"));
        assert!(!allowed("us.anthropic.claude-fable-5-1"));

        // A successor whose name *contains* the documented one.
        assert!(
            !allowed("us.anthropic.claude-opus-5-1"),
            "a substring match would send a beta to a model nobody has checked"
        );

        // An application inference profile names no model, so nothing can be
        // claimed about it and nothing is.
        assert!(!allowed(
            "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6"
        ));
    }

    /// A client may spell one list as several headers. Both mean the same
    /// thing, and `headers.rs` preserves the plural form.
    #[test]
    fn several_headers_say_the_same_as_one_list() {
        let split = betas_for(
            [
                "effort-2025-11-24",
                "mid-conversation-tool-changes-2026-07-01",
            ],
            OPUS,
        );
        assert_eq!(split, vec!["mid-conversation-tool-changes-2026-07-01"]);
        // Whitespace around a comma is a client's business, not a mismatch.
        assert_eq!(
            betas_for(
                [" mid-conversation-tool-changes-2026-07-01 , effort-2025-11-24 "],
                OPUS
            ),
            vec!["mid-conversation-tool-changes-2026-07-01"]
        );
    }

    #[test]
    fn a_beta_nobody_asked_for_is_not_volunteered() {
        assert!(betas_for(["effort-2025-11-24"], OPUS).is_empty());
        assert!(betas_for([""], OPUS).is_empty());
        assert!(betas_for(std::iter::empty(), OPUS).is_empty());
    }

    /// The placement this module exists to fix: the body, not the header.
    #[test]
    fn an_allowed_beta_lands_in_the_body() {
        let betas = betas_for([CLAUDE_CODE_BETAS], OPUS);
        let out =
            transform_request(br#"{"model":"m","max_tokens":16,"messages":[]}"#, &betas).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(
            value["anthropic_beta"],
            serde_json::json!(["mid-conversation-tool-changes-2026-07-01"])
        );
    }

    /// An empty array is a claim of its own to a validator that refuses what it
    /// does not expect, and it is not a claim worth making for nothing.
    #[test]
    fn no_betas_writes_no_field() {
        let out = transform_request(br#"{"model":"m","messages":[]}"#, &[]).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&out.body).unwrap();
        assert!(value.get("anthropic_beta").is_none());
    }

    /// A client that wrote the field itself meant it; this translates a header
    /// it may never have sent.
    #[test]
    fn a_body_that_already_states_its_betas_is_left_alone() {
        let out = transform_request(
            br#"{"model":"m","messages":[],"anthropic_beta":["something-2026-01-01"]}"#,
            &["mid-conversation-tool-changes-2026-07-01".to_string()],
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(
            value["anthropic_beta"],
            serde_json::json!(["something-2026-01-01"])
        );
    }

    /// CountTokens validates the same shape and never fails over, so a turn it
    /// refuses is a refusal the client sees.
    #[test]
    fn count_tokens_carries_the_betas_too() {
        let out = transform_count_tokens_request(
            br#"{"model":"m","messages":[]}"#,
            &["mid-conversation-tool-changes-2026-07-01".to_string()],
        )
        .unwrap();
        let wrapper: serde_json::Value = serde_json::from_slice(&out.body).unwrap();
        let inner: serde_json::Value =
            serde_json::from_str(wrapper["input"]["invokeModel"]["body"].as_str().unwrap())
                .unwrap();
        assert_eq!(
            inner["anthropic_beta"],
            serde_json::json!(["mid-conversation-tool-changes-2026-07-01"])
        );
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
            transform_request(b"[1,2,3]", &[]),
            Err(BedrockError::NotAnObject)
        ));
        assert!(transform_request(b"not json", &[]).is_err());
    }

    #[test]
    fn context_management_is_dropped_because_bedrock_refuses_it() {
        // Observed on a live turn: Bedrock answers 400 `context_management:
        // Extra inputs are not permitted`. Claude Code sends it under the
        // context-management-2025-06-27 beta.
        let body = br#"{"model":"m","context_management":{"edits":[{"keep":"all","type":"clear_thinking_20251015"}]},"messages":[]}"#;
        let out = transform_request(body, &[]).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&out.body).unwrap();

        assert!(value.get("context_management").is_none());
        assert_eq!(out.dropped, vec!["context_management"]);
    }

    #[test]
    fn a_request_without_an_unsupported_field_drops_nothing() {
        let out = transform_request(br#"{"model":"m","messages":[]}"#, &[]).unwrap();
        assert!(
            out.dropped.is_empty(),
            "nothing to report is the normal case"
        );
    }

    // ── CountTokens transforms ──────────────────────────────────────

    fn count_tokens_out(body: &[u8]) -> (serde_json::Value, bool) {
        let out = transform_count_tokens_request(body, &[]).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&out.body).unwrap();
        let inner: serde_json::Value =
            serde_json::from_str(parsed["input"]["invokeModel"]["body"].as_str().unwrap()).unwrap();
        (inner, out.dropped.is_empty())
    }

    #[test]
    fn count_tokens_wraps_body_in_the_correct_envelope() {
        let body = br#"{"model":"claude-opus-5","messages":[{"role":"user","content":"hi"}]}"#;
        let out = transform_count_tokens_request(body, &[]).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&out.body).unwrap();

        // The outer envelope.
        assert!(parsed.get("input").is_some(), "must nest inside `input`");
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
        assert!(
            inner.get("stream").is_none(),
            "stream is not meaningful here"
        );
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
        assert_eq!(count_tokens_path("m"), "/model/m/count-tokens");
        assert_eq!(
            count_tokens_path("us.anthropic.claude-opus-4-5-v1:0"),
            "/model/us.anthropic.claude-opus-4-5-v1:0/count-tokens"
        );
    }

    #[test]
    fn count_tokens_rejects_body_without_model() {
        let body = br#"{"messages":[]}"#;
        assert!(
            transform_count_tokens_request(body, &[]).is_err(),
            "missing model should be an error"
        );
    }

    #[test]
    fn count_tokens_rejects_non_object_body() {
        assert!(transform_count_tokens_request(b"[1,2,3]", &[]).is_err());
        assert!(transform_count_tokens_request(b"not json", &[]).is_err());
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
