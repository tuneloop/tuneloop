//! Sessions rebuilt from capture (docs/session-analytics.md, E2).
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

mod assemble;
pub mod claude_code;
mod decode;
mod messages;
pub mod model;
mod read;

use bytes::Bytes;

pub use assemble::{rebuild, Rebuilder, Totals};
use model::{ContentBlock, TokenUsage};

use crate::store::SessionOutcome;

/// Bumped whenever the same captured requests would rebuild into a different
/// session. Stored per session, so a bump rebuilds every one of them.
pub const PARSE_VERSION: i32 = 1;

/// One captured request, as the rebuild reads it.
#[derive(Debug, Clone, Default)]
pub struct Turn {
    pub received_at_ms: u64,
    pub duration_ms: u64,
    pub status: u16,
    /// The client's format (`anthropic_messages`, `openai_responses`, ...):
    /// what the request body is in.
    pub inbound_protocol: String,
    /// The upstream's format: what the stored response is in.
    pub wire: String,
    /// `http`, or `bedrock` for the event-stream envelope.
    pub transport: String,
    pub agent_id: Option<String>,
    pub turn_kind: Option<String>,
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
    /// Whether the stored tags put this on the main thread: not a subagent,
    /// not the agent's own side call. A cheap first cut that needs no body;
    /// [`read`] looks again at the body for what the tags miss.
    pub fn is_main_thread(&self) -> bool {
        self.agent_id.is_none() && self.turn_kind.as_deref() != Some("harness")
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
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
        Some(name) => name.to_string(),
        None => "unknown".to_string(),
    }
}

/// Sources this build can rebuild.
pub const SUPPORTED_SOURCES: &[&str] = &["claude-code"];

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
