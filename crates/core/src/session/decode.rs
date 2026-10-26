//! Layer 1: a stored response, decoded into the reply the client received.
//!
//! Capture stores the provider's own bytes, in the upstream's format, and not
//! what the client was sent: what the client saw is derived from them, and a
//! translation bug has to stay diagnosable afterwards (`gateway/src/translate.rs`).
//! So decoding is the gateway's response path run again over stored bytes,
//! once per pair of upstream format and client format.
//!
//! Only Messages from the upstream to a Messages client over plain HTTP so
//! far, where the bytes the client got are the provider's. The rest is refused
//! by name rather than guessed at.

use serde_json::Value;

use super::{messages, Item, RebuildError, Turn};

pub struct Reply {
    pub item: Item,
    /// The model as the reply names it.
    pub model: Option<String>,
}

/// `Ok(None)` for a request that got no reply the client kept: one that
/// failed, or a stream that did not finish.
pub fn reply(turn: &Turn) -> Result<Option<Reply>, RebuildError> {
    let relayed = messages::is_messages(&turn.inbound_protocol)
        && messages::is_messages(&turn.wire)
        && turn.transport == "http";
    if !relayed {
        return Err(RebuildError::UnsupportedReply {
            inbound: turn.inbound_protocol.clone(),
            wire: turn.wire.clone(),
            transport: turn.transport.clone(),
        });
    }
    if !(200..300).contains(&turn.status) {
        return Ok(None);
    }
    let Some(message) = anthropic_message(&turn.response_body) else {
        return Ok(None);
    };
    Ok(messages::item(&message).map(|item| Reply {
        model: message
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string),
        item,
    }))
}

/// One Messages object: a stream folded, or a body as it came.
fn anthropic_message(body: &[u8]) -> Option<Value> {
    let body = body.trim_ascii_start();
    let message = if body.starts_with(b"event:") || body.starts_with(b"data:") {
        crate::fold::anthropic_message(body)?
    } else {
        serde_json::from_slice::<Value>(body).ok()?
    };
    (message.get("type").and_then(Value::as_str) == Some("message")).then_some(message)
}
