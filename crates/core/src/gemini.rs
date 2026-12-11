//! Reading and classifying the native Gemini `v1beta` (`generateContent` /
//! `streamGenerateContent` / `countTokens`) wire shape.
//!
//! Two structural differences from Anthropic Messages and OpenAI Responses
//! belong here so every caller agrees on them:
//!
//! * **The model and streaming mode live in the URL path**, as
//!   `/v1beta/models/{model}:{action}`, where `{model}` may itself contain
//!   slashes (`bedrock/claude-opus-5-5`, `custom/anthropic/claude-opus-5`).
//! * **Prompt token counts overlap cached tokens.** Gemini's `usageMetadata`
//!   reports `promptTokenCount` *inclusive* of `cachedContentTokenCount`, and
//!   bills `thoughtsTokenCount` as output separately from
//!   `candidatesTokenCount`. As in [`crate::openai`], counts are made disjoint
//!   on the way into [`Usage`] so the price table never bills cached prompt
//!   tokens twice.

use serde_json::Value;

use crate::record::{trim_ascii_bytes, Shape, StreamSummary, Usage, UsageSource};
use crate::translate::Effort;

/// Which RPC a `/v1beta/models/{model}:{action}` path names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeminiAction {
    GenerateContent,
    StreamGenerateContent,
    CountTokens,
}

impl GeminiAction {
    pub fn as_str(self) -> &'static str {
        match self {
            GeminiAction::GenerateContent => "generateContent",
            GeminiAction::StreamGenerateContent => "streamGenerateContent",
            GeminiAction::CountTokens => "countTokens",
        }
    }

    pub fn is_generation(self) -> bool {
        matches!(
            self,
            GeminiAction::GenerateContent | GeminiAction::StreamGenerateContent
        )
    }

    pub fn is_stream(self) -> bool {
        matches!(self, GeminiAction::StreamGenerateContent)
    }
}

/// Percent-decode `%2F` / `%2f` (and `%3A` / `%3a`) in a `/v1beta/models/...`
/// model segment so SDKs that URL-encode namespaced model ids
/// (`gemini%2Fgemini-3.5-flash-lite`) resolve identically to literal slashes.
pub fn decode_model_id(raw: &str) -> std::borrow::Cow<'_, str> {
    if !raw.as_bytes().contains(&b'%') {
        return std::borrow::Cow::Borrowed(raw);
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    match String::from_utf8(out) {
        Ok(decoded) => std::borrow::Cow::Owned(decoded),
        Err(_) => std::borrow::Cow::Borrowed(raw),
    }
}

/// Split `/v1beta/models/{model}:{action}[?...]` into `(model, action)`.
pub fn parse_model_action(path: &str) -> Option<(std::borrow::Cow<'_, str>, GeminiAction)> {
    let clean = path.split('?').next().unwrap_or(path).trim_end_matches('/');
    let rest = clean.strip_prefix("/v1beta/models/")?;
    let (model, action) = if let Some(m) = rest.strip_suffix(":streamGenerateContent") {
        (m, GeminiAction::StreamGenerateContent)
    } else if let Some(m) = rest.strip_suffix(":generateContent") {
        (m, GeminiAction::GenerateContent)
    } else {
        let m = rest.strip_suffix(":countTokens")?;
        (m, GeminiAction::CountTokens)
    };
    let decoded = decode_model_id(model);
    (!decoded.is_empty()).then_some((decoded, action))
}

/// Format an `Effort` rung as Gemini's `thinkingLevel` enum string.
pub fn thinking_level_for(effort: Effort) -> &'static str {
    match effort {
        Effort::None => "NONE",
        Effort::Minimal => "MINIMAL",
        Effort::Low => "LOW",
        Effort::Medium => "MEDIUM",
        Effort::High => "HIGH",
        Effort::XHigh => "XHIGH",
        Effort::Max => "MAX",
    }
}

/// Parse a Gemini `thinkingLevel` string into [`Effort`].
pub fn effort_from_thinking_level(level: &str) -> Option<Effort> {
    Some(match level.trim().to_ascii_uppercase().as_str() {
        "NONE" => Effort::None,
        "MINIMAL" => Effort::Minimal,
        "LOW" => Effort::Low,
        "MEDIUM" => Effort::Medium,
        "HIGH" => Effort::High,
        "XHIGH" => Effort::XHigh,
        "MAX" => Effort::Max,
        _ => return None,
    })
}

/// Read `generationConfig.thinkingConfig` (either camelCase or snake_case).
pub fn thinking_config(body: &Value) -> Option<&Value> {
    body.get("generationConfig")
        .or_else(|| body.get("generation_config"))
        .and_then(|gc| {
            gc.get("thinkingConfig")
                .or_else(|| gc.get("thinking_config"))
        })
}

/// Read the requested reasoning effort out of a Gemini `GenerateContentRequest`.
pub fn effort_from_gemini(body: &Value) -> Option<Effort> {
    let tc = thinking_config(body)?;
    if let Some(level) = tc
        .get("thinkingLevel")
        .or_else(|| tc.get("thinking_level"))
        .and_then(Value::as_str)
        .and_then(effort_from_thinking_level)
    {
        return Some(level);
    }
    if let Some(budget) = tc
        .get("thinkingBudget")
        .or_else(|| tc.get("thinking_budget"))
        .and_then(Value::as_i64)
    {
        return if budget == 0 {
            // Antigravity (`agy` 1.5.25) sends `{"includeThoughts": false,
            // "thinkingBudget": 0}` on every model id without `"gemini"` in its
            // name (`openai/*`, `bedrock/*`, `tuneloop-auto`). Treating that
            // fallback as `Effort::None` would disable adaptive thinking on
            // Claude and send `reasoning.effort: "none"` to OpenAI models that
            // reject `"none"`. Explicit `thinkingLevel: "NONE"` above still
            // maps to `Effort::None`.
            None
        } else if budget > 0 {
            Some(Effort::from_thinking_budget(budget as u64))
        } else {
            // `-1` asks Gemini for dynamic/adaptive thinking with no cap.
            Some(Effort::High)
        };
    }
    if tc
        .get("includeThoughts")
        .or_else(|| tc.get("include_thoughts"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Some(Effort::High);
    }
    None
}

/// Whether a Gemini `Tool` entry activates Google's hosted search.
pub fn tool_has_google_search(tool: &Value) -> bool {
    tool.get("googleSearch").is_some()
        || tool.get("google_search").is_some()
        || tool.get("googleSearchRetrieval").is_some()
        || tool.get("google_search_retrieval").is_some()
}

/// Whether any part inside `contents` (including `functionResponse.parts`)
/// carries an `image/*` inline or file attachment.
pub fn contents_carry_image(body: &Value) -> bool {
    let Some(contents) = body.get("contents").and_then(Value::as_array) else {
        return false;
    };
    contents.iter().any(|turn| {
        turn.get("parts")
            .and_then(Value::as_array)
            .is_some_and(|parts| parts.iter().any(part_is_or_holds_image))
    })
}

fn part_is_or_holds_image(part: &Value) -> bool {
    let is_img_mime = |obj: &Value| {
        obj.get("mimeType")
            .or_else(|| obj.get("mime_type"))
            .and_then(Value::as_str)
            .is_some_and(|m| m.starts_with("image/"))
    };
    if part
        .get("inlineData")
        .or_else(|| part.get("inline_data"))
        .is_some_and(is_img_mime)
        || part
            .get("fileData")
            .or_else(|| part.get("file_data"))
            .is_some_and(is_img_mime)
    {
        return true;
    }
    part.get("functionResponse")
        .or_else(|| part.get("function_response"))
        .and_then(|fr| fr.get("parts"))
        .and_then(Value::as_array)
        .is_some_and(|nested| nested.iter().any(part_is_or_holds_image))
}

/// Structural counts for a Gemini `GenerateContentRequest`.
pub fn shape_from_gemini(body: &[u8]) -> Shape {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return Shape::default();
    };
    let contents = value.get("contents").and_then(Value::as_array);
    let system_bytes = value
        .get("systemInstruction")
        .or_else(|| value.get("system_instruction"))
        .and_then(|sys| sys.get("parts"))
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .map(|t| t.len() as u64)
                .sum()
        })
        .unwrap_or(0);
    let tool_count = value
        .get("tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .map(|t| {
                    let decls = t
                        .get("functionDeclarations")
                        .or_else(|| t.get("function_declarations"))
                        .and_then(Value::as_array)
                        .map_or(0, |d| d.len() as u32);
                    let hosted = u32::from(
                        tool_has_google_search(t)
                            || t.get("codeExecution").is_some()
                            || t.get("code_execution").is_some()
                            || t.get("urlContext").is_some()
                            || t.get("url_context").is_some(),
                    );
                    decls + hosted
                })
                .sum()
        })
        .unwrap_or(0);
    let effort = effort_from_gemini(&value);
    let thinking_enabled = match effort {
        Some(Effort::None) => false,
        Some(_) => true,
        None => thinking_config(&value).is_some(),
    };

    Shape {
        message_count: contents.map_or(0, |c| c.len() as u32),
        tool_count,
        system_bytes,
        has_images: contents_carry_image(&value),
        thinking_enabled,
        reasoning_effort: effort.map(|e| e.as_str().to_string()),
    }
}

/// Read a streamed Gemini `:streamGenerateContent?alt=sse` exchange back.
pub fn summarize_gemini_sse(raw: &[u8]) -> StreamSummary {
    let mut summary = StreamSummary::default();
    for line in raw.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(payload) = line.strip_prefix(b"data:") else {
            continue;
        };
        let payload = trim_ascii_bytes(payload);
        if payload.is_empty() || payload == b"[DONE]" {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(payload) else {
            continue;
        };
        summary.event_count += 1;
        absorb_response_chunk(&mut summary, &value);
    }
    summary
}

/// Read a non-streamed Gemini `:generateContent` JSON body back.
pub fn summarize_gemini_json(body: &[u8]) -> StreamSummary {
    let mut summary = StreamSummary::default();
    if let Ok(value) = serde_json::from_slice::<Value>(body) {
        absorb_response_chunk(&mut summary, &value);
    }
    summary
}

fn absorb_response_chunk(summary: &mut StreamSummary, value: &Value) {
    if let Some(id) = value
        .get("responseId")
        .or_else(|| value.get("response_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        summary.message_id = Some(id.to_string());
    }
    if let Some(model) = value
        .get("modelVersion")
        .or_else(|| value.get("model_version"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        summary.model = Some(model.to_string());
    }
    if let Some(reason) = value
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("finishReason").or_else(|| c.get("finish_reason")))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        summary.stop_reason = Some(reason.to_string());
    }
    if let Some(usage) = value
        .get("usageMetadata")
        .or_else(|| value.get("usage_metadata"))
        .and_then(usage_from_metadata)
    {
        summary.usage = usage;
    }
}

/// Usage from a Gemini `usageMetadata` object, converted to disjoint buckets.
pub fn usage_from_metadata(metadata: &Value) -> Option<Usage> {
    let metadata = metadata.as_object()?;
    let n = |camel: &str, snake: &str| -> u64 {
        metadata
            .get(camel)
            .or_else(|| metadata.get(snake))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    let prompt = n("promptTokenCount", "prompt_token_count")
        + n("toolUsePromptTokenCount", "tool_use_prompt_token_count");
    let cached = n("cachedContentTokenCount", "cached_content_token_count");
    let candidates = n("candidatesTokenCount", "candidates_token_count");
    let thoughts = n("thoughtsTokenCount", "thoughts_token_count");
    let total = n("totalTokenCount", "total_token_count");

    Some(Usage {
        source: UsageSource::Reported,
        input_tokens: prompt.saturating_sub(cached),
        output_tokens: (candidates + thoughts).max(total.saturating_sub(prompt)),
        cache_read_tokens: cached,
        cache_creation_tokens: 0,
        cache_creation_5m: 0,
        cache_creation_1h: 0,
        thinking_tokens: thoughts,
        reports_cache_writes: false,
    })
}

/// How a `thoughtSignature` this gateway wrote opens, raw and in base64: the
/// encoding of the nine bytes `tuneloop:` is exactly `dHVuZWxvb3A6`, so the
/// prefix survives the base64 an SDK that holds the field as bytes writes.
const CARRIER_OPENINGS: [&[u8]; 2] = [b"\"tuneloop:", b"\"dHVuZWxvb3A6"];

/// Put Gemini's stand-in where a conversation carries a `thoughtSignature`
/// this gateway wrote, before the body reaches Google.
///
/// A turn another model served reaches a Gemini-wire client with that model's
/// reasoning carried in `thoughtSignature` (see `GeminiEncoder`), and agy hands
/// it back on every later request. That is what lets Claude or GPT read its
/// own reasoning again, and a 400 "Corrupted thought signature" the moment the
/// conversation moves to Gemini, which reads every signature it is sent, on a
/// call or a text part, in any turn. The stand-in is the value Google documents
/// for history it did not sign; a call in the current turn needs some
/// signature, so it replaces the carrier rather than the carrier being removed.
///
/// Gemini's own signatures go as sent. The hot path stays a byte relay: the
/// body is parsed only when a scan finds a string opening like a carrier.
/// `None` means send the original bytes.
pub fn replace_gateway_signatures(body: &[u8]) -> Option<Vec<u8>> {
    if !CARRIER_OPENINGS
        .iter()
        .any(|opening| memchr::memmem::find(body, opening).is_some())
    {
        return None;
    }
    let mut value: Value = serde_json::from_slice(body).ok()?;
    let contents = value.get_mut("contents")?.as_array_mut()?;
    let mut replaced = false;
    let parts = contents
        .iter_mut()
        .filter_map(|content| content.get_mut("parts")?.as_array_mut())
        .flatten();
    for part in parts {
        for key in ["thoughtSignature", "thought_signature"] {
            let Some(signature) = part.get_mut(key) else {
                continue;
            };
            let ours = signature
                .as_str()
                .is_some_and(|s| !crate::translate_gemini::decode_signature_carriers(s).is_empty());
            if ours {
                *signature = Value::String(crate::translate::GEMINI_UNSIGNED.to_string());
                replaced = true;
            }
        }
    }
    if !replaced {
        return None;
    }
    serde_json::to_vec(&value).ok()
}

/// All text slices inside `systemInstruction` / `system_instruction`.
pub fn system_instruction_texts(body: &Value) -> Vec<&str> {
    let Some(sys) = body
        .get("systemInstruction")
        .or_else(|| body.get("system_instruction"))
    else {
        return Vec::new();
    };
    match sys {
        Value::String(s) => vec![s.as_str()],
        Value::Object(map) => map
            .get("parts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect(),
        _ => Vec::new(),
    }
}

/// Whether a Gemini `GenerateContentRequest` body carries Antigravity's
/// `<user_information>` / `<identity>` system prompt markers.
pub fn is_antigravity_body(body: &Value) -> bool {
    system_instruction_texts(body).into_iter().any(|text| {
        text.contains("You are Antigravity")
            || (text.contains("<user_information>")
                && text.to_ascii_lowercase().contains("antigravity"))
    })
}

/// Extract `Conversation ID: <id>` from `<user_information>` in `systemInstruction`.
pub fn antigravity_conversation_id(body: &Value) -> Option<String> {
    for text in system_instruction_texts(body) {
        let Some(start) = text.find("<user_information>") else {
            continue;
        };
        let block = &text[start..];
        let end = block.find("</user_information>").unwrap_or(block.len());
        for line in block[..end].lines() {
            if let Some(rest) = line.trim().strip_prefix("Conversation ID:") {
                let id = rest.trim();
                if !id.is_empty() {
                    return Some(id.to_string());
                }
            }
        }
    }
    None
}

/// Extract `sender=<token>` from a `[Message] ... sender=...` header line,
/// allowing optional leading list numbering (`1. [Message] ...`) as written in
/// compacted `# Parent Agent Messages` sections.
fn sender_from_message_line(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    let rest = trimmed
        .strip_prefix("[Message]")
        .or_else(|| {
            let (_, after_dot) = trimmed.split_once(". ")?;
            after_dot.strip_prefix("[Message]")
        })
        .or_else(|| trimmed.strip_prefix("- [Message]"))?;
    let idx = rest.find("sender=")?;
    let after = &rest[idx + "sender=".len()..];
    let sender = after.split_whitespace().next().unwrap_or("");
    (!sender.is_empty()).then_some(sender)
}

/// Extract `sender=<token>` from a `<SYSTEM_MESSAGE>` `[Message]` header.
pub fn system_message_sender(text: &str) -> Option<&str> {
    let start = text.find("<SYSTEM_MESSAGE>")?;
    let inner = &text[start + "<SYSTEM_MESSAGE>".len()..];
    inner.lines().find_map(sender_from_message_line)
}

/// Extract `sender=<token>` from `# Parent Agent Messages` inside a compacted
/// subagent's `<CONTEXT_SUMMARY>` / checkpoint text.
fn summary_parent_sender(text: &str) -> Option<&str> {
    let trimmed = text.trim_start();
    if !trimmed.starts_with("<CONTEXT_SUMMARY>")
        && !trimmed.starts_with("# Resuming from a compaction")
    {
        return None;
    }
    let idx = trimmed.find("# Parent Agent Messages")?;
    let after = &trimmed[idx + "# Parent Agent Messages".len()..];
    for line in after.lines() {
        let t = line.trim();
        if t.starts_with("# ") || t.starts_with("## ") {
            break;
        }
        if let Some(sender) = sender_from_message_line(t) {
            return Some(sender);
        }
    }
    None
}

/// When `contents[0]` opens a subagent conversation via `<SYSTEM_MESSAGE>` from
/// a parent agent (`sender=<parent-uuid>`, distinct from `conv_id` and not a
/// `<conv_id>/task-...` background task), or resumes a compacted subagent whose
/// `<CONTEXT_SUMMARY>` records `# Parent Agent Messages`, return `<parent-uuid>`.
pub fn antigravity_subagent_parent_id(body: &Value, conv_id: Option<&str>) -> Option<String> {
    let first = body.get("contents")?.as_array()?.first()?;
    if first.get("role").and_then(Value::as_str).unwrap_or("user") != "user" {
        return None;
    }
    let parts = first.get("parts")?.as_array()?;
    for part in parts {
        let Some(text) = part.get("text").and_then(Value::as_str) else {
            continue;
        };
        if text.contains("<USER_REQUEST>") {
            return None;
        }
        if let Some(sender) = system_message_sender(text).or_else(|| summary_parent_sender(text)) {
            if !sender.contains('/') && conv_id != Some(sender) {
                return Some(sender.to_string());
            }
        }
    }
    None
}

/// Extract the inner prompt of `<USER_REQUEST>...</USER_REQUEST>`, discarding
/// trailing `<ADDITIONAL_METADATA>` and `<USER_SETTINGS_CHANGE>` envelopes.
pub fn unwrap_user_request(text: &str) -> Option<String> {
    let start = text.find("<USER_REQUEST>")?;
    let after = &text[start + "<USER_REQUEST>".len()..];
    let end = after.find("</USER_REQUEST>")?;
    Some(after[..end].trim_matches(['\r', '\n']).to_string())
}

/// Extract the briefing `content=...` from a subagent's opening `<SYSTEM_MESSAGE>`.
pub fn unwrap_subagent_briefing(text: &str) -> Option<String> {
    let sender = system_message_sender(text)?;
    if sender.contains('/') {
        return None;
    }
    let start = text.find("<SYSTEM_MESSAGE>")?;
    let after = &text[start + "<SYSTEM_MESSAGE>".len()..];
    let end = after.find("</SYSTEM_MESSAGE>").unwrap_or(after.len());
    let inner = &after[..end];
    let idx = inner.find("content=")?;
    let content = inner[idx + "content=".len()..].trim();
    (!content.is_empty()).then(|| content.to_string())
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;
    use serde_json::json;

    use super::*;

    fn b64(raw: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(raw)
    }

    #[test]
    fn a_carried_signature_becomes_geminis_stand_in_on_any_part() {
        // agy's `genai` SDK holds `thoughtSignature` as bytes and writes it
        // back as base64, so a Claude turn's carrier arrives encoded; a
        // hand-written client may send it raw. Google answers both with
        // "Corrupted thought signature", on a call and on a text part alike.
        let claude = b64(
            r#"tuneloop:anthropic:{"provider":"bedrock","model":"us.anthropic.claude-opus-5-5","signature":"EqQB","thinking":"plan"}"#,
        );
        let gpt =
            r#"tuneloop:responses:{"provider":"openai-platform","model":"gpt-6.2-sol","item":{}}"#;
        // Gemini's own signature is opaque binary; agy's stand-in for an
        // unsigned call is the documented string in base64. Both are Google's
        // to read and go as sent.
        let own = "CiQBcsjafE8vAp0E2y6Z8Q==";
        let agy_stand_in = b64("skip_thought_signature_validator");
        let body = json!({
            "contents": [
                {"role": "user", "parts": [{"text": "hi"}]},
                {"role": "model", "parts": [
                    {"functionCall": {"name": "read_file", "args": {}}, "thoughtSignature": claude},
                    {"functionCall": {"name": "run_command", "args": {}}}
                ]},
                {"role": "user", "parts": [{"functionResponse": {"name": "read_file", "response": {}}}]},
                {"role": "model", "parts": [
                    {"functionCall": {"name": "read_file", "args": {}}, "thought_signature": gpt}
                ]},
                {"role": "user", "parts": [{"functionResponse": {"name": "read_file", "response": {}}}]},
                {"role": "model", "parts": [
                    {"text": "Done."},
                    {"text": "", "thoughtSignature": claude}
                ]},
                {"role": "model", "parts": [
                    {"functionCall": {"name": "read_file", "args": {}}, "thoughtSignature": own},
                    {"functionCall": {"name": "run_command", "args": {}}, "thoughtSignature": agy_stand_in}
                ]},
                {"role": "user", "parts": [{"text": "next"}]}
            ]
        });
        let replaced: Value = serde_json::from_slice(
            &replace_gateway_signatures(&serde_json::to_vec(&body).unwrap())
                .expect("carriers are replaced"),
        )
        .unwrap();

        let mut expected = body.clone();
        expected["contents"][1]["parts"][0]["thoughtSignature"] =
            json!("skip_thought_signature_validator");
        expected["contents"][3]["parts"][0]["thought_signature"] =
            json!("skip_thought_signature_validator");
        expected["contents"][5]["parts"][1]["thoughtSignature"] =
            json!("skip_thought_signature_validator");
        assert_eq!(replaced, expected);
    }

    #[test]
    fn a_conversation_without_carriers_is_relayed_as_sent() {
        // Gemini's own signatures, and a carrier's text quoted by the person
        // rather than held as a signature, are no reason to rewrite the body.
        let body = json!({
            "contents": [
                {"role": "user", "parts": [{"text": "why does \"dHVuZWxvb3A6 decode to \"tuneloop:?"}]},
                {"role": "model", "parts": [
                    {"functionCall": {"name": "read_file", "args": {}}, "thoughtSignature": "CiQBcsjafE8vAp0E2y6Z8Q=="}
                ]}
            ]
        });
        assert_eq!(
            replace_gateway_signatures(&serde_json::to_vec(&body).unwrap()),
            None
        );
    }

    #[test]
    fn parses_model_and_action_across_namespaced_and_colon_bearing_ids() {
        assert_eq!(
            parse_model_action("/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse")
                .map(|(m, a)| (m.into_owned(), a)),
            Some((
                "gemini-4-carbon".to_string(),
                GeminiAction::StreamGenerateContent
            ))
        );
        assert_eq!(
            parse_model_action("/v1beta/models/bedrock/claude-opus-5-5:generateContent")
                .map(|(m, a)| (m.into_owned(), a)),
            Some((
                "bedrock/claude-opus-5-5".to_string(),
                GeminiAction::GenerateContent
            ))
        );
        assert_eq!(
            parse_model_action("/v1beta/models/gemini%2Fgemini-3.5-flash-lite:generateContent")
                .map(|(m, a)| (m.into_owned(), a)),
            Some((
                "gemini/gemini-3.5-flash-lite".to_string(),
                GeminiAction::GenerateContent
            ))
        );
        assert_eq!(
            parse_model_action(
                "/v1beta/models/custom/anthropic/claude-opus-5:thinking:countTokens"
            )
            .map(|(m, a)| (m.into_owned(), a)),
            Some((
                "custom/anthropic/claude-opus-5:thinking".to_string(),
                GeminiAction::CountTokens
            ))
        );
        assert_eq!(parse_model_action("/v1beta/models/:generateContent"), None);
        assert_eq!(parse_model_action("/v1beta/models/gemini-4-carbon"), None);
        assert_eq!(parse_model_action("/v1/messages"), None);
    }

    #[test]
    fn zero_thinking_budget_without_thinking_level_leaves_effort_unset() {
        let agy_fallback = json!({
            "generationConfig": {
                "maxOutputTokens": 4096,
                "thinkingConfig": {"includeThoughts": false, "thinkingBudget": 0}
            }
        });
        assert_eq!(effort_from_gemini(&agy_fallback), None);

        let explicit_none = json!({
            "generationConfig": {
                "thinkingConfig": {"thinkingLevel": "NONE"}
            }
        });
        assert_eq!(effort_from_gemini(&explicit_none), Some(Effort::None));
    }

    #[test]
    fn shape_counts_system_bytes_tools_images_and_thinking_level() {
        let req = json!({
            "systemInstruction": {
                "parts": [{"text": "You are Antigravity."}]
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"text": "Inspect this screenshot"},
                        {"inlineData": {"mimeType": "image/png", "data": "iVBORw0KGgo="}}
                    ]
                },
                {
                    "role": "model",
                    "parts": [
                        {"thought": true, "text": "Checking image"},
                        {"functionCall": {"id": "c1", "name": "read_file", "args": {"Path": "/a"}}}
                    ]
                }
            ],
            "tools": [
                {
                    "functionDeclarations": [
                        {"name": "read_file", "description": "Read"},
                        {"name": "edit_file", "description": "Edit"}
                    ]
                },
                {"googleSearch": {}}
            ],
            "generationConfig": {
                "thinkingConfig": {
                    "thinkingLevel": "HIGH",
                    "includeThoughts": true
                }
            }
        });
        let shape = shape_from_gemini(&serde_json::to_vec(&req).unwrap());
        assert_eq!(shape.message_count, 2);
        assert_eq!(shape.system_bytes, "You are Antigravity.".len() as u64);
        assert_eq!(shape.tool_count, 3);
        assert!(shape.has_images);
        assert!(shape.thinking_enabled);
        assert_eq!(shape.reasoning_effort.as_deref(), Some("high"));
    }

    #[test]
    fn usage_subtracts_cached_prompt_tokens_and_includes_thought_output_tokens() {
        let sse = concat!(
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"thought\":true,\"text\":\"hmm\"}]}}],\"modelVersion\":\"gemini-4-carbon\",\"responseId\":\"resp_g1\"}\r\n\r\n",
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"done\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":1000,\"cachedContentTokenCount\":750,\"candidatesTokenCount\":40,\"thoughtsTokenCount\":60,\"totalTokenCount\":1100}}\r\n\r\n"
        );
        let summary = summarize_gemini_sse(sse.as_bytes());
        assert_eq!(summary.event_count, 2);
        assert_eq!(summary.message_id.as_deref(), Some("resp_g1"));
        assert_eq!(summary.model.as_deref(), Some("gemini-4-carbon"));
        assert_eq!(summary.stop_reason.as_deref(), Some("STOP"));
        assert_eq!(
            summary.usage,
            Usage {
                source: UsageSource::Reported,
                input_tokens: 250,
                cache_read_tokens: 750,
                output_tokens: 100,
                thinking_tokens: 60,
                cache_creation_tokens: 0,
                cache_creation_5m: 0,
                cache_creation_1h: 0,
                reports_cache_writes: false,
            }
        );
    }

    #[test]
    fn compacted_subagent_summary_preserves_parent_conversation_id() {
        let body = json!({
            "contents": [{
                "role": "user",
                "parts": [{
                    "text": "<CONTEXT_SUMMARY>\n# Resuming from a compaction\n\n# Parent Agent Messages\nThe following were messages from your parent agent:\n1. [Message] timestamp=2026-12-07T05:57:56Z sender=7d8424dd-64b3-44e4-bccb-a1ea5c5de819 priority=MESSAGE_PRIORITY_HIGH content=Research repo\n\n# Previous Session Summary:\n</CONTEXT_SUMMARY>"
                }]
            }]
        });
        assert_eq!(
            antigravity_subagent_parent_id(&body, Some("06e894d2-8802-4e7a-92a8-b140a9ec4ef6")),
            Some("7d8424dd-64b3-44e4-bccb-a1ea5c5de819".to_string())
        );
    }
}
