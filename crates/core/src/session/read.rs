//! Layer 2: a stored request, read into the conversation it carries.
//!
//! Capture stores a request as the client sent it, after remedies and before
//! any translation (`migrations/025_remedies_applied.sql`), so there is one
//! reader per client format, whoever the provider was.

use serde_json::Value;

use super::{messages, Item, RebuildError, Turn};
use crate::config::Wire;

pub struct Request {
    /// The conversation so far, as the client sent it.
    pub history: Vec<Item>,
    /// The agent's own call rather than the conversation, read from the body.
    ///
    /// The stored tag is not enough: rows captured before the turn reader
    /// recognised a side call's tool loop tag it as the main thread's
    /// continuation, and a request refused before it was read has no tag.
    pub side_call: bool,
}

pub fn request(turn: &Turn) -> Result<Request, RebuildError> {
    if !messages::is_messages(&turn.inbound_protocol) {
        return Err(RebuildError::UnsupportedRequest {
            inbound: turn.inbound_protocol.clone(),
        });
    }
    let body: Value =
        serde_json::from_slice(&turn.request_body).map_err(|_| RebuildError::BadRequestBody)?;
    let history = messages::history(&body).ok_or(RebuildError::BadRequestBody)?;
    let side_call = matches!(
        crate::turn::read_of(Wire::AnthropicMessages, |_| None, &body).turn,
        crate::turn::Turn::Harness(_)
    );
    Ok(Request { history, side_call })
}
