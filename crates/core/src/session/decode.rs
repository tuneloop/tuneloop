//! Layer 1: a stored response, decoded into the reply the client received.
//!
//! Capture stores the provider's own bytes, in the upstream's format, and not
//! what the client was sent: what the client saw is derived from them, and a
//! translation bug has to stay diagnosable afterwards (`gateway/src/translate.rs`).
//! So decoding is the gateway's response path run again over stored bytes,
//! with the same pieces in the same order:
//!
//! 1. Bedrock's event-stream envelope is unwrapped (`eventstream.rs`).
//! 2. When the upstream spoke another format than the client, its events go
//!    through the gateway's own encoder (`translate::Encoder`), built from
//!    what the gateway built it from: the client's request, which says how
//!    the client declared its tools, and the provider and model that served.
//! 3. The client's stream is folded into the one reply it amounts to.

use serde_json::Value;

use super::{gemini, messages, responses, Item, RebuildError, Turn};
use crate::config::Wire;
use crate::eventstream::{transcode, EventStreamDecoder};
use crate::translate::{self, Encoder, Translation, Upstream};

pub struct Reply {
    pub item: Item,
    /// The provider's id for it, which a later request can continue from.
    pub id: Option<String>,
    /// The model as the reply names it: the upstream's own name on a relayed
    /// reply, and on a translated one the served model, which is the name the
    /// encoder is given here.
    pub model: Option<String>,
}

/// `Ok(None)` for a request that got no reply the client kept: one that
/// failed, or a stream that did not finish.
pub fn reply(turn: &Turn) -> Result<Option<Reply>, RebuildError> {
    let unsupported = || RebuildError::UnsupportedReply {
        inbound: turn.inbound_protocol.clone(),
        wire: turn.wire.clone(),
        transport: turn.transport.clone(),
    };
    // Messages, Responses, and Gemini v1beta: the formats the gateway takes requests in.
    let client = turn
        .client()
        .filter(|wire| {
            matches!(
                wire,
                Wire::AnthropicMessages | Wire::OpenaiResponses | Wire::GeminiGenerateContent
            )
        })
        .ok_or_else(unsupported)?;
    if !matches!(turn.transport.as_str(), "http" | "bedrock") {
        return Err(unsupported());
    }
    if !(200..300).contains(&turn.status) {
        return Ok(None);
    }

    let body = match turn.transport.as_str() {
        "bedrock" => match unwrapped(&turn.response_body) {
            Some(body) => body,
            None => return Ok(None),
        },
        _ => turn.response_body.to_vec(),
    };
    // `openai` was recorded for Responses and chat completions alike, and
    // provider names for a while after; for those, the bytes decide.
    let upstream = super::wire_named(&turn.wire)
        .or_else(|| wire_of(&body))
        .ok_or_else(unsupported)?;
    let body = if upstream == client {
        body
    } else {
        translated(turn, client, upstream, &body).ok_or_else(unsupported)?
    };

    if client == Wire::OpenaiResponses {
        return Ok(responses_reply(&body));
    }
    if client == Wire::GeminiGenerateContent {
        return Ok(gemini_reply(turn, &body));
    }
    let Some(message) = anthropic_message(&body) else {
        return Ok(None);
    };
    Ok(messages::item(&message).map(|item| Reply {
        id: None,
        model: message
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string),
        item,
    }))
}

/// A Responses client's reply: a stream folded, or a body as it came.
fn responses_reply(body: &[u8]) -> Option<Reply> {
    let body = body.trim_ascii_start();
    let folded = if body.starts_with(b"event:") || body.starts_with(b"data:") {
        responses::folded(body)?
    } else {
        responses::body(&serde_json::from_slice(body).ok()?)?
    };
    Some(Reply {
        item: responses::reply(&folded.output)?,
        id: folded.id,
        model: folded.model,
    })
}

fn gemini_reply(turn: &Turn, body: &[u8]) -> Option<Reply> {
    let trimmed = body.trim_ascii_start();
    let response = if trimmed.starts_with(b"event:") || trimmed.starts_with(b"data:") {
        crate::fold::gemini_response(trimmed)?
    } else {
        serde_json::from_slice::<Value>(trimmed).ok()?
    };
    let turn_idx = gemini::request_contents_len(&turn.request_body);
    let item = gemini::reply_item(&response, turn_idx)?;
    let model = response
        .get("modelVersion")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| (!turn.model_upstream.is_empty()).then(|| turn.model_upstream.clone()));
    let id = response
        .get("responseId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(Reply { item, id, model })
}

/// The format a stored body is in, read from its first event.
fn wire_of(body: &[u8]) -> Option<Wire> {
    let first = payloads(body).next()?;
    if first.get("candidates").is_some() || first.get("usageMetadata").is_some() {
        return Some(Wire::GeminiGenerateContent);
    }
    if first.get("choices").is_some() {
        return Some(Wire::OpenaiChatCompletions);
    }
    let kind = first
        .get("type")
        .or_else(|| first.get("object"))?
        .as_str()?;
    if kind.starts_with("chat.completion") {
        Some(Wire::OpenaiChatCompletions)
    } else if kind.starts_with("response") {
        Some(Wire::OpenaiResponses)
    } else {
        Some(Wire::AnthropicMessages)
    }
}

/// Bedrock's frames, as the SSE the gateway turned them into. A body that is
/// not framed -- a non-streamed reply -- is already what the client got.
/// `None` when the framing will not decode: the gateway stops there too.
fn unwrapped(body: &[u8]) -> Option<Vec<u8>> {
    if body.trim_ascii_start().starts_with(b"{") {
        return Some(body.to_vec());
    }
    let mut decoder = EventStreamDecoder::new();
    decoder.push(body);
    let mut sse = Vec::new();
    while let Some(message) = decoder.next_message() {
        if let Some(frame) = transcode(&message.ok()?) {
            sse.extend_from_slice(&frame);
        }
    }
    Some(sse)
}

/// The upstream's events through the gateway's encoder into the client's
/// format. `None` for a pair no encoder covers.
fn translated(turn: &Turn, client: Wire, upstream: Wire, body: &[u8]) -> Option<Vec<u8>> {
    let provider = Upstream::new(&turn.provider_id, &turn.model_upstream);
    let conversion = Translation::new(client, upstream);
    // How the client declared its tools, which the reply's tool calls are
    // shaped by. Translating the stored request again is how the gateway got
    // it the first time.
    let client_tools = translate::request(&turn.request_body, conversion, &provider)
        .map(|translated| translated.client_tools)
        .unwrap_or_default();
    // Built as the gateway built it, so the ids it mints are the ones the
    // client got and re-sends.
    let mut encoder = Encoder::for_conversion(
        conversion,
        &turn.model_upstream,
        turn.id.clone(),
        turn.received_at_ms / 1000,
        &client_tools,
        &provider,
    )?;
    let mut out = Vec::new();
    for event in payloads(body) {
        out.extend(encoder.push(&event));
    }
    out.extend(encoder.finish());
    Some(out)
}

/// Each event's JSON, from a stream; or the one body, from a body that is not
/// a stream.
fn payloads(body: &[u8]) -> Box<dyn Iterator<Item = Value> + '_> {
    let body = body.trim_ascii_start();
    if !(body.starts_with(b"event:") || body.starts_with(b"data:")) {
        return Box::new(serde_json::from_slice::<Value>(body).ok().into_iter());
    }
    Box::new(body.split(|b| *b == b'\n').filter_map(|line| {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let payload = line.strip_prefix(b"data:")?.trim_ascii();
        if payload.is_empty() || payload == b"[DONE]" {
            return None;
        }
        serde_json::from_slice(payload).ok()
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::model::ContentBlock;
    use bytes::Bytes;
    use serde_json::json;

    /// Claude Code's request, as stored: the client's format, untranslated.
    fn turn(wire: &str, transport: &str, response: Vec<u8>) -> Turn {
        Turn {
            status: 200,
            inbound_protocol: "anthropic_messages".into(),
            wire: wire.into(),
            transport: transport.into(),
            provider_id: "fireworks".into(),
            model_upstream: "glm-5p3".into(),
            request_body: Bytes::from(
                json!({
                    "model": "tuneloop-auto", "max_tokens": 1000, "stream": true,
                    "messages": [{"role": "user", "content": "list the files"}],
                    "tools": [{"name": "ls", "description": "list", "input_schema": {"type": "object"}}]
                })
                .to_string(),
            ),
            response_body: Bytes::from(response),
            ..Default::default()
        }
    }

    fn sse(events: &[&str]) -> Vec<u8> {
        events
            .iter()
            .map(|event| format!("data: {}\n\n", event.replace('\n', "")))
            .collect::<String>()
            .into_bytes()
    }

    const RESPONSES: &[&str] = &[
        r#"{"type":"response.created","response":{"id":"resp_1","model":"glm-5p3"}}"#,
        r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}"#,
        r#"{"type":"response.output_text.delta","delta":"Listing."}"#,
        r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"message"}}"#,
        r#"{"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call_1","name":"ls"}}"#,
        r#"{"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\"path\":\".\"}"}"#,
        r#"{"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","call_id":"call_1","name":"ls","arguments":"{\"path\":\".\"}"}}"#,
        r#"{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}"#,
    ];

    const CHAT: &[&str] = &[
        r#"{"choices":[{"delta":{"content":"Hello"}}]}"#,
        r#"{"choices":[{"finish_reason":"stop","delta":{}}]}"#,
        r#"{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}"#,
    ];

    fn decoded(turn: &Turn) -> Reply {
        reply(turn)
            .expect("decodable")
            .expect("a reply the client kept")
    }

    fn text(blocks: &[ContentBlock]) -> String {
        blocks
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    /// Auto-routing sends Claude Code to a Responses model: the provider's
    /// events are stored, and the client got them as Messages.
    #[test]
    fn a_reply_from_a_responses_upstream_is_the_messages_reply_the_client_got() {
        let got = decoded(&turn("openai_responses", "http", sse(RESPONSES)));
        assert_eq!(got.item.role, crate::session::Role::Assistant);
        assert_eq!(text(&got.item.blocks), "Listing.");
        let calls: Vec<_> = got
            .item
            .blocks
            .iter()
            .filter_map(|b| match b {
                ContentBlock::ToolUse { name, input, .. } => Some((name.as_str(), input.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(calls, [("ls", json!({"path": "."}))]);
        assert_eq!(
            got.model.as_deref(),
            Some("glm-5p3"),
            "the model that served it"
        );
    }

    #[test]
    fn a_reply_from_a_chat_upstream_is_the_messages_reply_the_client_got() {
        let got = decoded(&turn("openai_chat_completions", "http", sse(CHAT)));
        assert_eq!(text(&got.item.blocks), "Hello");
    }

    /// A call id that only numbers the calls in one response (Kimi K3 on
    /// Together) is replaced with one the gateway mints from the request's id.
    /// The client's copy carries that id, so the rebuild has to mint the same.
    #[test]
    fn a_call_id_the_gateway_minted_is_the_one_the_client_got() {
        let numbered = [
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"ls_0","function":{"name":"ls","arguments":"{}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ];
        let mut turn = turn("openai_chat_completions", "http", sse(&numbered));
        turn.id = "0179300000000ab120007".into();
        let got = decoded(&turn);
        let ids: Vec<&str> = got
            .item
            .blocks
            .iter()
            .filter_map(|b| match b {
                ContentBlock::ToolUse { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(ids, ["toolu_msg_0179300000000ab120007_0"]);
    }

    /// Bedrock wraps each event in its own binary framing, which the client
    /// never saw.
    #[test]
    fn a_bedrock_reply_is_unwrapped() {
        let events = [
            r#"{"type":"message_start","message":{"id":"msg_b","type":"message","role":"assistant","model":"claude-opus-5","content":[],"usage":{"input_tokens":3,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"From Bedrock."}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}"#,
            r#"{"type":"message_stop"}"#,
        ];
        let body: Vec<u8> = events.iter().flat_map(|e| bedrock_frame(e)).collect();
        let mut turn = turn("anthropic_messages", "bedrock", body);
        turn.provider_id = "bedrock".into();
        let got = decoded(&turn);
        assert_eq!(text(&got.item.blocks), "From Bedrock.");
        assert_eq!(got.model.as_deref(), Some("claude-opus-5"));
    }

    /// Rows from September spell the upstream `openai` for Responses and for
    /// chat completions alike. The bytes say which.
    #[test]
    fn an_older_spelling_is_read_from_the_bytes() {
        let responses = decoded(&turn("openai", "http", sse(RESPONSES)));
        assert_eq!(text(&responses.item.blocks), "Listing.");
        let chat = decoded(&turn("openai", "http", sse(CHAT)));
        assert_eq!(text(&chat.item.blocks), "Hello");
    }

    /// Codex's request, as stored.
    fn codex(wire: &str, response: Vec<u8>) -> Turn {
        Turn {
            status: 200,
            inbound_protocol: "openai_responses".into(),
            wire: wire.into(),
            transport: "http".into(),
            provider_id: "openai".into(),
            model_upstream: "gpt-6.1-sol".into(),
            request_body: Bytes::from(
                json!({"model": "gpt-6.1-sol", "stream": true, "store": false, "input": [
                    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "list the files"}]}
                ]})
                .to_string(),
            ),
            response_body: Bytes::from(response),
            ..Default::default()
        }
    }

    const CODEX_REPLY: &[&str] = &[
        r#"{"type":"response.created","response":{"id":"resp_9","status":"in_progress"}}"#,
        r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","summary":[{"type":"summary_text","text":"look first"}]}}"#,
        r#"{"type":"response.output_item.done","output_index":1,"item":{"type":"custom_tool_call","call_id":"c1","name":"exec","input":"await tools.exec_command({cmd: 'ls'})"}}"#,
        r#"{"type":"response.completed","response":{"id":"resp_9","status":"completed","model":"gpt-6.1-sol","output":[]}}"#,
    ];

    /// A Responses client served over Responses gets the provider's stream as
    /// it came; the reply is the items it finished.
    #[test]
    fn a_codex_reply_relayed_is_the_items_it_finished() {
        let got = decoded(&codex("openai_responses", sse(CODEX_REPLY)));
        assert_eq!(
            got.item.blocks,
            [
                ContentBlock::Thinking {
                    text: "look first".into()
                },
                ContentBlock::ToolUse {
                    id: "c1".into(),
                    name: "exec".into(),
                    input: json!("await tools.exec_command({cmd: 'ls'})")
                }
            ]
        );
        assert_eq!(
            got.id.as_deref(),
            Some("resp_9"),
            "what a later turn continues from"
        );
        assert_eq!(got.model.as_deref(), Some("gpt-6.1-sol"));
    }

    /// Codex routed to a Messages model: the gateway's encoder turned the
    /// provider's events into Responses ones.
    #[test]
    fn a_codex_reply_from_a_messages_upstream_is_translated() {
        let events = [
            r#"{"type":"message_start","message":{"id":"msg_c","type":"message","role":"assistant","model":"claude-opus-5","content":[],"usage":{"input_tokens":3,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done."}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}"#,
            r#"{"type":"message_stop"}"#,
        ];
        let mut turn = codex("anthropic_messages", sse(&events));
        turn.model_upstream = "claude-opus-5".into();
        let got = decoded(&turn);
        assert_eq!(text(&got.item.blocks), "Done.");
        assert_eq!(got.model.as_deref(), Some("claude-opus-5"));
    }

    #[test]
    fn a_codex_stream_that_failed_is_no_reply() {
        let failed = [
            r#"{"type":"response.created","response":{"id":"resp_f"}}"#,
            r#"{"type":"response.failed","response":{"id":"resp_f","status":"failed"}}"#,
        ];
        assert!(reply(&codex("openai_responses", sse(&failed)))
            .unwrap()
            .is_none());
    }

    /// One event in Bedrock's framing: the layout `eventstream.rs` decodes,
    /// built the same way its own tests build it.
    fn bedrock_frame(event: &str) -> Vec<u8> {
        use base64::Engine;
        let payload = format!(
            r#"{{"bytes":"{}"}}"#,
            base64::engine::general_purpose::STANDARD.encode(event)
        );
        let mut headers = Vec::new();
        for (name, value) in [(":event-type", "chunk"), (":message-type", "event")] {
            headers.push(name.len() as u8);
            headers.extend_from_slice(name.as_bytes());
            headers.push(7);
            headers.extend_from_slice(&(value.len() as u16).to_be_bytes());
            headers.extend_from_slice(value.as_bytes());
        }
        let total = (12 + headers.len() + payload.len() + 4) as u32;
        let mut out = Vec::new();
        out.extend_from_slice(&total.to_be_bytes());
        out.extend_from_slice(&(headers.len() as u32).to_be_bytes());
        out.extend_from_slice(&crc32fast::hash(&out[0..8]).to_be_bytes());
        out.extend_from_slice(&headers);
        out.extend_from_slice(payload.as_bytes());
        let crc = crc32fast::hash(&out);
        out.extend_from_slice(&crc.to_be_bytes());
        out
    }
}
