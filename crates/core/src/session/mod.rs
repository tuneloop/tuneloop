//! Sessions rebuilt from capture (docs/internal/session-analytics.md, E2).
//!
//! The gateway is one more adapter for enterprise's session model: a source
//! with no transcript file, whose sessions are rebuilt from the requests it
//! captured. `router sessions` runs the rebuild; this module is what it runs.
//!
//! A rebuild is three layers, because capture stores the two sides of an
//! exchange differently:
//!
//! - **Read** ([`read`]): a request is stored as the client sent it, in the
//!   client's format. One reader per client format turns its history into
//!   [`Item`]s.
//! - **Decode** ([`decode`]): a response is stored as the provider sent it,
//!   in the upstream's format, and not as the client received it. Decoding
//!   runs it back through the gateway's translation to the reply the client
//!   saw, as an [`Item`].
//! - **Assemble** ([`assemble`]): format-neutral. Places items into one
//!   history across requests and builds the session from it.
//!
//! Formats sit below the layers ([`messages`]), so the reader and the decoder
//! for one format share one conversion.

pub mod antigravity;
mod assemble;
mod attachment;
pub mod claude_code;
pub mod codex;
mod decode;
mod exec;
mod gemini;
pub mod git;
pub mod imported;
mod messages;
pub mod model;
pub mod opencode;
pub mod pi;
mod read;
mod responses;

use bytes::Bytes;

pub use assemble::{rebuild, Rebuilder, Totals};
use model::{ContentBlock, TokenUsage};

use crate::config::Wire;
use crate::store::SessionOutcome;
use crate::turn::HarnessPrompt;

/// Bumped whenever the same captured requests would rebuild into a different
/// session. Stored per session, so a bump rebuilds every one of them.
pub const PARSE_VERSION: i32 = 10;

/// One captured request, as the rebuild reads it.
#[derive(Debug, Clone, Default)]
pub struct Turn {
    /// The request's id, which the gateway mints a translated reply's own ids
    /// from: a tool call the upstream left unnamed is named after it.
    pub id: String,
    pub received_at_ms: u64,
    pub duration_ms: u64,
    pub status: u16,
    /// The client's format as recorded (`anthropic_messages`,
    /// `openai_responses`, ...). Older rows can be wrong; see [`Turn::client`].
    pub inbound_protocol: String,
    /// The path the request was sent to.
    pub path: String,
    /// The upstream's format: what the stored response is in.
    pub wire: String,
    /// `http`, or `bedrock` for the event-stream envelope.
    pub transport: String,
    /// The configured provider that served it, which a translated reply's
    /// encoder is built for.
    pub provider_id: String,
    pub agent_id: Option<String>,
    pub turn_kind: Option<String>,
    /// Which of the agent's own calls a side call is, when it is one.
    pub harness_prompt_kind: Option<String>,
    /// The headers the client sent, as capture recorded them: Codex says in
    /// `x-codex-turn-metadata` which thread a request is on.
    pub request_headers: serde_json::Value,
    pub model_upstream: String,
    pub usage: TokenUsage,
    pub cost_usd: Option<f64>,
    pub request_blob: Option<String>,
    pub response_blob: Option<String>,
    /// Empty for a turn that is not on the main thread: its body is not read.
    pub request_body: Bytes,
    pub response_body: Bytes,
}

impl Turn {
    /// Whether this is read at all: not the agent's own side call, by its
    /// stored tag, and not a count of a request's tokens. A cheap first cut
    /// that needs no body; [`read`] looks again at the body for what the tag
    /// misses.
    pub fn is_read(&self) -> bool {
        let side_call = self.turn_kind.as_deref() == Some("harness")
            && self
                .harness_prompt_kind
                .as_deref()
                .and_then(HarnessPrompt::parse)
                .is_none_or(HarnessPrompt::is_side_call);
        !side_call && !self.path.ends_with("/count_tokens") && !self.path.ends_with(":countTokens")
    }

    /// The format the client sent, from the path the gateway routed it on.
    /// The recorded format is the fallback: rows from before the names
    /// settled record `anthropic` for a request to `/v1/responses`.
    pub fn client(&self) -> Option<Wire> {
        match self.path.as_str() {
            "/v1/messages" => Some(Wire::AnthropicMessages),
            "/v1/responses" => Some(Wire::OpenaiResponses),
            path if crate::gemini::parse_model_action(path).is_some() => {
                Some(Wire::GeminiGenerateContent)
            }
            _ => wire_named(&self.inbound_protocol),
        }
    }
}

/// One message of a conversation, in the session model's own terms: what a
/// reader makes of a request's history and a decoder makes of a reply, and
/// all that assembly reads.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub role: Role,
    pub blocks: Vec<ContentBlock>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Role {
    User,
    Assistant,
    /// What the agent puts into the conversation that neither side said: a
    /// developer message, the environment, a project's instructions.
    Context,
}

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum RebuildError {
    #[error("not read yet: a request in {inbound}")]
    UnsupportedRequest { inbound: String },
    #[error("not decoded yet: {wire} over {transport}, for a client in {inbound}")]
    UnsupportedReply {
        inbound: String,
        wire: String,
        transport: String,
    },
    #[error("no request on the main thread")]
    Empty,
    #[error("the model never answered")]
    NeverAnswered,
    #[error("a request body this format's reader cannot read")]
    BadRequestBody,
}

/// A session's turns, rebuilt into what is stored for it.
pub fn outcome_of(source: &str, session_id: &str, turns: &[Turn]) -> SessionOutcome {
    let mut rebuilder = Rebuilder::new(source, session_id);
    for turn in turns {
        if let Err(error) = rebuilder.push(turn) {
            return SessionOutcome::Refused(error.to_string());
        }
    }
    rebuilder.outcome()
}

/// A format by the name a row records it under. `anthropic` is the spelling
/// before the rename to `anthropic_messages`; `openai`, and the provider names
/// recorded from 2026-09-27 to 2026-10-15, name no format.
fn wire_named(name: &str) -> Option<Wire> {
    match name {
        "anthropic" | "anthropic_messages" => Some(Wire::AnthropicMessages),
        "openai_responses" => Some(Wire::OpenaiResponses),
        "openai_chat_completions" => Some(Wire::OpenaiChatCompletions),
        "gemini_generate_content" => Some(Wire::GeminiGenerateContent),
        _ => None,
    }
}

/// The adapter id for a harness, as enterprise names them.
///
/// The gateway labels a harness by its user agent's first token. A harness
/// with no adapter keeps that label, so its sessions are still counted and are
/// picked up once one exists.
pub fn source_of(harness: Option<&str>) -> String {
    match harness {
        Some("claude-cli") => "claude-code".to_string(),
        // `codex-tui`, `codex_exec`: every Codex front end, one transcript shape.
        Some(name) if name.starts_with("codex") => "codex".to_string(),
        Some(name)
            if name.eq_ignore_ascii_case("antigravity")
                || name.eq_ignore_ascii_case("agy")
                || name.to_ascii_lowercase().starts_with("antigravity-")
                || name.to_ascii_lowercase().starts_with("agy-") =>
        {
            "antigravity".to_string()
        }
        Some(name) => name.to_string(),
        None => "unknown".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_harness_is_named_the_way_enterprise_names_it() {
        assert_eq!(source_of(Some("claude-cli")), "claude-code");
        assert_eq!(source_of(Some("codex-tui")), "codex");
        assert_eq!(source_of(Some("codex_exec")), "codex");
        assert_eq!(source_of(Some("opencode")), "opencode");
        assert_eq!(source_of(Some("curl")), "curl");
        assert_eq!(source_of(None), "unknown");
    }
}
