//! One Anthropic message, folded out of the event stream that carried it.
//!
//! A client that asks for a single JSON body (`stream: false`) still gets one
//! when the model behind it speaks another protocol. The upstream is asked to
//! stream regardless, the response encoders in [`crate::translate`] turn that
//! into Anthropic events exactly as they do for a streaming client, and this
//! folds those events into the `Message` a non-streaming client reads.
//!
//! That ordering is the point. The encoders carry every rule learned from
//! providers -- reasoning under two keys, tool calls keyed by index, usage that
//! arrives after the finish, a failed or truncated stream told as an error
//! rather than an `end_turn` -- and a second pair of converters reading each
//! provider's non-streamed body would have to relearn all of it. This reads
//! only what the encoders write.
//!
//! Claude Code sends these as the fallback when a stream fails, so they arrive
//! exactly when a translated model is having trouble.

use std::collections::BTreeMap;

use serde_json::{Map, Value};

use crate::record::trim_ascii_bytes;

/// The message an Anthropic event stream describes.
///
/// `None` unless the stream answered: it must open with `message_start` and
/// close with `message_stop`, with no `error` in between. A failure is the
/// caller's to report, from the encoder that saw it, so there is nothing here
/// to read it from.
///
/// Strict where a summary would be tolerant. A frame that will not parse is
/// `None` rather than skipped: skipping a delta folds a message with a hole in
/// it, and nothing downstream could tell.
pub fn anthropic_message(sse: &[u8]) -> Option<Value> {
    let mut message: Option<Map<String, Value>> = None;
    // Keyed by the stream's own index, which is what orders the content.
    let mut blocks: BTreeMap<u64, Block> = BTreeMap::new();
    let mut stopped = false;

    for line in sse.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(payload) = line.strip_prefix(b"data:") else {
            continue;
        };
        let payload = trim_ascii_bytes(payload);
        if payload.is_empty() {
            continue;
        }
        let event: Value = serde_json::from_slice(payload).ok()?;
        match event.get("type")?.as_str()? {
            "message_start" => message = Some(event.get("message")?.as_object()?.clone()),
            "content_block_start" => {
                let block = event.get("content_block")?.as_object()?.clone();
                blocks.insert(event.get("index")?.as_u64()?, Block::new(block));
            }
            "content_block_delta" => {
                let index = event.get("index")?.as_u64()?;
                blocks.get_mut(&index)?.apply(event.get("delta")?);
            }
            "message_delta" => {
                let message = message.as_mut()?;
                if let Some(delta) = event.get("delta").and_then(Value::as_object) {
                    for (key, value) in delta {
                        message.insert(key.clone(), value.clone());
                    }
                }
                if let Some(usage) = event.get("usage").and_then(Value::as_object) {
                    let merged = message
                        .entry("usage")
                        .or_insert_with(|| Value::Object(Map::new()));
                    if let Some(merged) = merged.as_object_mut() {
                        for (key, value) in usage {
                            merged.insert(key.clone(), value.clone());
                        }
                    }
                }
            }
            "message_stop" => stopped = true,
            "error" => return None,
            // `content_block_stop`, `ping`, and anything added to the protocol
            // later: none of them changes what the message says.
            _ => {}
        }
    }

    let mut message = message.filter(|_| stopped)?;
    message.insert(
        "content".into(),
        Value::Array(blocks.into_values().map(Block::finish).collect()),
    );
    Some(Value::Object(message))
}

/// The `GenerateContentResponse` a Gemini `:streamGenerateContent` SSE stream
/// describes.
pub fn gemini_response(sse: &[u8]) -> Option<Value> {
    let mut parts: Vec<Value> = Vec::new();
    let mut finish_reason: Option<String> = None;
    let mut usage_metadata: Option<Value> = None;
    let mut model_version: Option<String> = None;
    let mut response_id: Option<String> = None;
    let mut saw_chunk = false;

    for line in sse.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(payload) = line.strip_prefix(b"data:") else {
            continue;
        };
        let payload = trim_ascii_bytes(payload);
        if payload.is_empty() || payload == b"[DONE]" {
            continue;
        }
        let chunk: Value = serde_json::from_slice(payload).ok()?;
        if chunk.get("error").is_some() {
            return None;
        }
        saw_chunk = true;
        if let Some(id) = chunk.get("responseId").and_then(Value::as_str) {
            response_id = Some(id.to_string());
        }
        if let Some(mv) = chunk.get("modelVersion").and_then(Value::as_str) {
            model_version = Some(mv.to_string());
        }
        if let Some(u) = chunk.get("usageMetadata") {
            usage_metadata = Some(u.clone());
        }
        if let Some(cand) = chunk
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
        {
            if let Some(fr) = cand.get("finishReason").and_then(Value::as_str) {
                finish_reason = Some(fr.to_string());
            }
            if let Some(chunk_parts) = cand
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
            {
                for part in chunk_parts {
                    append_gemini_part(&mut parts, part);
                }
            }
        }
    }

    if !saw_chunk || finish_reason.is_none() {
        return None;
    }

    let mut cand = Map::new();
    let mut content = Map::new();
    content.insert("role".into(), Value::String("model".into()));
    content.insert("parts".into(), Value::Array(parts));
    cand.insert("content".into(), Value::Object(content));
    cand.insert("index".into(), Value::from(0));
    if let Some(fr) = finish_reason {
        cand.insert("finishReason".into(), Value::String(fr));
    }

    let mut out = Map::new();
    out.insert("candidates".into(), Value::Array(vec![Value::Object(cand)]));
    if let Some(usage) = usage_metadata {
        out.insert("usageMetadata".into(), usage);
    }
    if let Some(mv) = model_version {
        out.insert("modelVersion".into(), Value::String(mv));
    }
    if let Some(id) = response_id {
        out.insert("responseId".into(), Value::String(id));
    }
    Some(Value::Object(out))
}

fn append_gemini_part(parts: &mut Vec<Value>, incoming: &Value) {
    let is_thought = incoming.get("thought").and_then(Value::as_bool) == Some(true);
    let incoming_text = incoming.get("text").and_then(Value::as_str);
    let has_call = incoming.get("functionCall").is_some();

    if !has_call {
        if let Some(more) = incoming_text {
            if let Some(Value::Object(last)) = parts.last_mut() {
                let last_thought = last.get("thought").and_then(Value::as_bool) == Some(true);
                let last_has_call = last.get("functionCall").is_some();
                if !last_has_call && last_thought == is_thought && last.contains_key("text") {
                    if let Some(Value::String(existing)) = last.get_mut("text") {
                        existing.push_str(more);
                    }
                    if let Some(sig) = incoming.get("thoughtSignature") {
                        last.insert("thoughtSignature".into(), sig.clone());
                    }
                    return;
                }
            }
        }
    }
    parts.push(incoming.clone());
}

/// One content block, and the argument fragments it has been sent so far.
struct Block {
    block: Map<String, Value>,
    /// `input_json_delta` fragments, joined. A tool's input is a JSON document
    /// that only parses once it is whole.
    input: String,
}

impl Block {
    fn new(block: Map<String, Value>) -> Self {
        Self {
            block,
            input: String::new(),
        }
    }

    fn apply(&mut self, delta: &Value) {
        let text = |key: &str| delta.get(key).and_then(Value::as_str).unwrap_or("");
        match delta.get("type").and_then(Value::as_str) {
            Some("text_delta") => self.append("text", text("text")),
            Some("thinking_delta") => self.append("thinking", text("thinking")),
            Some("signature_delta") => self.append("signature", text("signature")),
            Some("input_json_delta") => self.input.push_str(text("partial_json")),
            Some("citations_delta") => {
                if let Some(citation) = delta.get("citation") {
                    if let Value::Array(citations) = self
                        .block
                        .entry("citations")
                        .or_insert_with(|| Value::Array(Vec::new()))
                    {
                        citations.push(citation.clone());
                    }
                }
            }
            _ => {}
        }
    }

    /// In place. Copying the text so far on every delta is quadratic in the
    /// block, and a long reasoning block arrives a token at a time.
    fn append(&mut self, key: &str, more: &str) {
        match self.block.get_mut(key) {
            Some(Value::String(joined)) => joined.push_str(more),
            _ => {
                self.block
                    .insert(key.into(), Value::String(more.to_string()));
            }
        }
    }

    /// The block as a non-streamed message carries it.
    ///
    /// Arguments that will not parse leave the `{}` the block opened with.
    /// The case that produces them is `max_tokens` landing mid-call, which the
    /// stop reason already reports; failing the whole message over it would
    /// turn an answer into a retry. The provider's bytes are captured, so what
    /// was cut stays recoverable.
    fn finish(mut self) -> Value {
        if !self.input.is_empty() {
            if let Ok(input) = serde_json::from_str::<Value>(&self.input) {
                self.block.insert("input".into(), input);
            }
        }
        Value::Object(self.block)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::translate::{AnthropicEncoder, ChatEncoder, Upstream};

    /// What `AnthropicEncoder` emits for a Responses stream.
    fn from_responses(events: &[&str]) -> Vec<u8> {
        let mut enc = AnthropicEncoder::new(
            "gpt-5.6-sol",
            "msg_test".into(),
            Upstream::new("openai-platform", "gpt-5.6-sol"),
        );
        let mut out = Vec::new();
        for raw in events {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        out
    }

    /// What `ChatEncoder` emits for a chat-completions stream.
    fn from_chat(chunks: &[&str]) -> Vec<u8> {
        let mut enc = ChatEncoder::new("glm-5.3", "msg_test".into());
        let mut out = Vec::new();
        for raw in chunks {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        out
    }

    #[test]
    fn a_text_answer_folds_into_one_message() {
        let sse = from_responses(&[
            r#"{"type":"response.created","response":{"id":"resp_1","model":"gpt-5.6-sol"}}"#,
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}"#,
            r#"{"type":"response.output_text.delta","delta":"hel"}"#,
            r#"{"type":"response.output_text.delta","delta":"lo"}"#,
            r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"message"}}"#,
            r#"{"type":"response.completed","response":{"status":"completed","usage":{
                "input_tokens":1000,"input_tokens_details":{"cached_tokens":900,"cache_write_tokens":40},
                "output_tokens":12}}}"#,
        ]);
        let message = anthropic_message(&sse).expect("an answered stream folds");
        assert_eq!(
            message,
            json!({
                "id": "msg_test",
                "type": "message",
                "role": "assistant",
                "model": "gpt-5.6-sol",
                "content": [{"type": "text", "text": "hello"}],
                "stop_reason": "end_turn",
                "stop_sequence": null,
                "usage": {
                    "input_tokens": 60,
                    "cache_read_input_tokens": 900,
                    "cache_creation_input_tokens": 40,
                    "output_tokens": 12,
                },
            })
        );
    }

    /// The arguments arrive as fragments of a JSON document, and a
    /// non-streaming client reads `input` as the object they spell.
    #[test]
    fn a_tool_call_split_across_deltas_becomes_its_parsed_input() {
        let sse = from_chat(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{\"com"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"mand\":\"ls\"}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ]);
        let message = anthropic_message(&sse).expect("an answered stream folds");
        assert_eq!(
            message["content"],
            json!([{"type": "tool_use", "id": "call_1", "name": "Bash",
                    "input": {"command": "ls"}}])
        );
        assert_eq!(message["stop_reason"], "tool_use");
    }

    /// Blocks keep the order their indices give them, thinking first.
    #[test]
    fn thinking_text_and_a_tool_call_keep_their_order() {
        let sse = from_chat(&[
            r#"{"choices":[{"delta":{"reasoning_content":"Let me "}}]}"#,
            r#"{"choices":[{"delta":{"reasoning_content":"look."}}]}"#,
            r#"{"choices":[{"delta":{"content":"Listing."}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{\"command\":\"ls\"}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
            r#"{"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":7}}"#,
        ]);
        let message = anthropic_message(&sse).expect("an answered stream folds");
        assert_eq!(
            message["content"],
            json!([
                {"type": "thinking", "thinking": "Let me look.", "signature": ""},
                {"type": "text", "text": "Listing."},
                {"type": "tool_use", "id": "call_1", "name": "Bash",
                 "input": {"command": "ls"}},
            ])
        );
        assert_eq!(message["usage"]["output_tokens"], 7);
    }

    /// A tool that takes no arguments may never see a fragment. Its input is
    /// still an object, as Anthropic's own non-streamed answer would carry.
    #[test]
    fn a_tool_call_with_no_arguments_has_an_empty_object_for_input() {
        let sse = b"event: message_start\n\
data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"m\",\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":3,\"output_tokens\":0}}}\n\n\
event: content_block_start\n\
data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"Now\",\"input\":{}}}\n\n\
event: content_block_stop\n\
data: {\"type\":\"content_block_stop\",\"index\":0}\n\n\
event: message_delta\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":4}}\n\n\
event: message_stop\n\
data: {\"type\":\"message_stop\"}\n\n";
        let message = anthropic_message(sse).expect("an answered stream folds");
        assert_eq!(message["content"][0]["input"], json!({}));
    }

    /// `max_tokens` can land in the middle of a call's arguments. That is still
    /// an answer -- the stop reason says what happened -- so the half-written
    /// call keeps its place with an empty input rather than sinking the turn.
    #[test]
    fn arguments_cut_off_by_max_tokens_leave_an_empty_input() {
        let sse = b"event: message_start\n\
data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"m\",\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":3,\"output_tokens\":0}}}\n\n\
event: content_block_start\n\
data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"Write\",\"input\":{}}}\n\n\
event: content_block_delta\n\
data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"content\\\":\\\"half a fi\"}}\n\n\
event: content_block_stop\n\
data: {\"type\":\"content_block_stop\",\"index\":0}\n\n\
event: message_delta\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":4}}\n\n\
event: message_stop\n\
data: {\"type\":\"message_stop\"}\n\n";
        let message = anthropic_message(sse).expect("a cut-off answer is still an answer");
        assert_eq!(message["content"][0]["input"], json!({}));
        assert_eq!(message["stop_reason"], "max_tokens");
    }

    /// Anthropic reports input on `message_start` and output on
    /// `message_delta`; a key the delta does not carry keeps the start's value,
    /// and one it does carry replaces it -- the merge Claude Code itself does.
    #[test]
    fn usage_merges_the_start_with_the_delta() {
        let sse = b"event: message_start\n\
data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"m\",\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":5,\"cache_read_input_tokens\":3,\"output_tokens\":1}}}\n\n\
event: ping\n\
data: {\"type\":\"ping\"}\n\n\
event: message_delta\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":9}}\n\n\
event: message_stop\n\
data: {\"type\":\"message_stop\"}\n\n";
        let message = anthropic_message(sse).expect("an answered stream folds");
        assert_eq!(
            message["usage"],
            json!({"input_tokens": 5, "cache_read_input_tokens": 3, "output_tokens": 9})
        );
        assert_eq!(message["content"], json!([]));
    }

    /// The encoder ends a failed stream with a bare `error` event. There is
    /// no message in that, and folding one out would hand the client an empty
    /// answer where the upstream gave none.
    #[test]
    fn a_failed_stream_does_not_fold() {
        let sse = from_responses(&[
            r#"{"type":"response.created","response":{"id":"resp_1"}}"#,
            r#"{"type":"response.failed","response":{"error":{"code":"server_error","message":"Connection reset by peer"}}}"#,
        ]);
        assert_eq!(anthropic_message(&sse), None);
    }

    /// Nothing at all, or a stream cut before `message_stop`.
    #[test]
    fn a_stream_that_never_finished_does_not_fold() {
        assert_eq!(anthropic_message(b""), None);
        let sse = from_responses(&[
            r#"{"type":"response.created","response":{"id":"resp_1"}}"#,
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}"#,
            r#"{"type":"response.output_text.delta","delta":"hel"}"#,
        ]);
        let text = String::from_utf8(sse).unwrap();
        let cut = &text[..text.rfind("event: error").unwrap()];
        assert_eq!(anthropic_message(cut.as_bytes()), None);
    }

    #[test]
    fn gemini_sse_folds_thoughts_text_tool_calls_and_usage_into_one_response() {
        let sse = concat!(
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"thought\":true,\"text\":\"Plan \"},{\"thought\":true,\"text\":\"first.\",\"thoughtSignature\":\"sig_1\"}]}}],\"modelVersion\":\"claude-opus-5-5\",\"responseId\":\"resp_1\"}\r\n\r\n",
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"Let me \"},{\"text\":\"read it.\"}]}}]}\r\n\r\n",
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"functionCall\":{\"id\":\"c1\",\"name\":\"read_file\",\"args\":{\"Path\":\"/a\"}}}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":120,\"cachedContentTokenCount\":80,\"candidatesTokenCount\":15,\"thoughtsTokenCount\":25,\"totalTokenCount\":160}}\r\n\r\n"
        );
        let folded = gemini_response(sse.as_bytes()).expect("gemini stream folds");
        assert_eq!(folded["responseId"], json!("resp_1"));
        assert_eq!(folded["modelVersion"], json!("claude-opus-5-5"));
        assert_eq!(folded["candidates"][0]["finishReason"], json!("STOP"));
        assert_eq!(
            folded["candidates"][0]["content"]["parts"],
            json!([
                {"thought": true, "text": "Plan first.", "thoughtSignature": "sig_1"},
                {"text": "Let me read it."},
                {"functionCall": {"id": "c1", "name": "read_file", "args": {"Path": "/a"}}}
            ])
        );
        assert_eq!(folded["usageMetadata"]["promptTokenCount"], json!(120));
        assert_eq!(folded["usageMetadata"]["thoughtsTokenCount"], json!(25));
        assert_eq!(gemini_response(b""), None);
        assert_eq!(
            gemini_response(b"data: {\"error\":{\"code\":502,\"message\":\"boom\"}}\r\n\r\n"),
            None
        );
    }
}
