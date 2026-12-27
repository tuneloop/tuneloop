//! Native Gemini `v1beta` (`GenerateContentRequest` /
//! `GenerateContentResponse`) pairwise request converters and streaming
//! response encoder.

use std::collections::{BTreeMap, VecDeque};

use base64::Engine as _;
use serde_json::{json, Map, Value};

use crate::config::Wire;
use crate::gemini;
use crate::translate::{
    is_gemini, mark_anthropic_cache_points, note_once, portable_patterns, sign_gemini_turn,
    ClientTools, StreamFailure, TranslateError, Translated, Upstream, DEFAULT_MAX_TOKENS,
    REASONING_SIGNATURE_PREFIX, WEB_SEARCH,
};

const ANTHROPIC_SIGNATURE_PREFIX: &str = "tuneloop:anthropic:";
const ANTHROPIC_WEB_SEARCH_TYPE: &str = "web_search_20250305";

/// Normalize a Gemini `Schema` (`parameters`) or `parametersJsonSchema` into
/// portable lowercase JSON Schema accepted by Anthropic and OpenAI upstreams.
fn normalize_gemini_schema(schema: Value) -> Value {
    let normalized = normalize_schema_inner(schema);
    portable_patterns(normalized)
}

fn normalize_schema_inner(schema: Value) -> Value {
    match schema {
        Value::Object(mut map) => {
            map.remove("propertyOrdering");
            map.remove("property_ordering");

            // OpenAPI 3.0 singular `example` is not part of JSON Schema draft 2020-12.
            if let Some(ex) = map.remove("example") {
                map.entry("examples".to_string())
                    .or_insert_with(|| Value::Array(vec![ex]));
            }

            let nullable = map
                .remove("nullable")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            if let Some(Value::String(ty)) = map.get("type").cloned() {
                let lower = match ty.as_str() {
                    "OBJECT" | "object" => Some("object"),
                    "STRING" | "string" => Some("string"),
                    "INTEGER" | "integer" => Some("integer"),
                    "NUMBER" | "number" => Some("number"),
                    "BOOLEAN" | "boolean" => Some("boolean"),
                    "ARRAY" | "array" => Some("array"),
                    "NULL" | "null" => Some("null"),
                    "TYPE_UNSPECIFIED" => None,
                    _ => None,
                };
                match (lower, nullable) {
                    (Some("null"), _) => {
                        map.insert("type".into(), json!("null"));
                    }
                    (Some(t), true) => {
                        map.insert("type".into(), json!([t, "null"]));
                    }
                    (Some(t), false) => {
                        map.insert("type".into(), json!(t));
                    }
                    (None, _) => {
                        if ty == "TYPE_UNSPECIFIED" {
                            map.remove("type");
                        }
                    }
                }
            }

            let mut out = Map::new();
            for (raw_key, v) in map {
                // Google's `v1beta.Schema` protobuf defines integer bounds as
                // `int64`, which ProtoJSON serializes as strings (`"maxItems": "12"`,
                // `"minLength": "1"`). Draft 2020-12 validators on Anthropic,
                // Bedrock, and OpenAI reject stringified integers with HTTP 400.
                let key = match raw_key.as_str() {
                    "min_items" => "minItems",
                    "max_items" => "maxItems",
                    "min_length" => "minLength",
                    "max_length" => "maxLength",
                    "min_properties" => "minProperties",
                    "max_properties" => "maxProperties",
                    "any_of" => "anyOf",
                    "additional_properties" => "additionalProperties",
                    other => other,
                };
                let next = match (key, v) {
                    ("properties", Value::Object(props)) => Value::Object(
                        props
                            .into_iter()
                            .map(|(pk, pv)| (pk, normalize_schema_inner(pv)))
                            .collect(),
                    ),
                    (
                        "minItems" | "maxItems" | "minLength" | "maxLength" | "minProperties"
                        | "maxProperties",
                        Value::String(s),
                    ) => match s.trim().parse::<u64>() {
                        Ok(n) => json!(n),
                        Err(_) => match s.trim().parse::<i64>() {
                            Ok(n) => json!(n),
                            Err(_) => Value::String(s),
                        },
                    },
                    ("minimum" | "maximum", Value::String(s)) => match s.trim().parse::<i64>() {
                        Ok(n) => json!(n),
                        Err(_) => match s.trim().parse::<f64>() {
                            Ok(n) => json!(n),
                            Err(_) => Value::String(s),
                        },
                    },
                    (_, other) => normalize_schema_inner(other),
                };
                out.insert(key.to_string(), next);
            }
            Value::Object(out)
        }
        Value::Array(items) => {
            Value::Array(items.into_iter().map(normalize_schema_inner).collect())
        }
        other => other,
    }
}

fn decl_schema(decl: &Value) -> Value {
    decl.get("parametersJsonSchema")
        .or_else(|| decl.get("parameters_json_schema"))
        .or_else(|| decl.get("parameters"))
        .cloned()
        .map(normalize_gemini_schema)
        .unwrap_or_else(|| json!({"type": "object", "properties": {}}))
}

fn sanitize_tool_id(raw: &str) -> String {
    let mut out: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if out.is_empty() {
        out.push_str("call_0");
    }
    if out.len() > 64 {
        out.truncate(64);
    }
    out
}

fn resolve_call_id(
    call: &Value,
    turn_idx: usize,
    call_idx: usize,
    pending: &mut VecDeque<(String, String)>,
) -> (String, String) {
    let name = call
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("tool")
        .to_string();
    let id = call
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(sanitize_tool_id)
        .unwrap_or_else(|| format!("call_{turn_idx}_{call_idx}"));
    pending.push_back((name.clone(), id.clone()));
    (name, id)
}

fn match_response_id(resp: &Value, pending: &mut VecDeque<(String, String)>) -> String {
    if let Some(explicit) = resp
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(sanitize_tool_id)
    {
        if let Some(pos) = pending.iter().position(|(_, id)| *id == explicit) {
            pending.remove(pos);
        }
        return explicit;
    }
    let name = resp.get("name").and_then(Value::as_str).unwrap_or("");
    if let Some(pos) = pending.iter().position(|(n, _)| n == name) {
        return pending.remove(pos).unwrap().1;
    }
    pending
        .pop_front()
        .map(|(_, id)| id)
        .unwrap_or_else(|| "call_0_0".to_string())
}

fn format_response_payload(response: Option<&Value>) -> String {
    match response {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(map))
            if map.len() == 1 && map.get("output").and_then(Value::as_str).is_some() =>
        {
            map["output"].as_str().unwrap_or("").to_string()
        }
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn system_text_parts(request: &Map<String, Value>) -> Vec<String> {
    request
        .get("systemInstruction")
        .or_else(|| request.get("system_instruction"))
        .and_then(|sys| sys.get("parts"))
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn inline_data_of(part: &Value) -> Option<(&str, &str)> {
    let inline = part.get("inlineData").or_else(|| part.get("inline_data"))?;
    let mime = inline
        .get("mimeType")
        .or_else(|| inline.get("mime_type"))
        .and_then(Value::as_str)?;
    let data = inline.get("data").and_then(Value::as_str)?;
    Some((mime, data))
}

fn is_supported_image_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/jpeg" | "image/png" | "image/gif" | "image/webp"
    )
}

/// Decode a `thoughtSignature` into raw `tuneloop:...` carrier lines.
///
/// ProtoJSON declares `Part.thought_signature` as `bytes`, so Go's `genai` SDK
/// (`agy`) base64-decodes it on read and re-encodes it on write. Raw
/// `tuneloop:...` strings are also accepted so unencoded fixtures round-trip.
pub(crate) fn decode_signature_carriers(sig: &str) -> Vec<String> {
    if sig.starts_with("tuneloop:") {
        return sig
            .lines()
            .filter(|l| l.starts_with("tuneloop:"))
            .map(str::to_string)
            .collect();
    }
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(sig.trim()) else {
        return Vec::new();
    };
    let Ok(decoded) = String::from_utf8(bytes) else {
        return Vec::new();
    };
    decoded
        .lines()
        .filter(|l| l.starts_with("tuneloop:"))
        .map(str::to_string)
        .collect()
}

fn carried_anthropic_thinking(
    carrier: &str,
    fallback_text: &str,
    upstream: &Upstream,
) -> Option<(String, String)> {
    let payload = carrier.strip_prefix(ANTHROPIC_SIGNATURE_PREFIX)?;
    let parsed: Value = serde_json::from_str(payload).ok()?;
    if parsed["provider"] != upstream.provider.as_str()
        || parsed["model"] != upstream.model.as_str()
    {
        return None;
    }
    let signature = parsed.get("signature")?.as_str()?.to_string();
    let thinking = parsed
        .get("thinking")
        .and_then(Value::as_str)
        .unwrap_or(fallback_text)
        .to_string();
    Some((thinking, signature))
}

fn carried_responses_item(carrier: &str, upstream: &Upstream) -> Option<Value> {
    let payload = carrier.strip_prefix(REASONING_SIGNATURE_PREFIX)?;
    let parsed: Value = serde_json::from_str(payload).ok()?;
    if parsed["provider"] != upstream.provider.as_str()
        || parsed["model"] != upstream.model.as_str()
    {
        return None;
    }
    parsed.get("item").cloned()
}

#[derive(Debug)]
enum GeminiToolMode {
    Auto,
    None,
    Any(Vec<String>),
}

fn parse_tool_mode(request: &Map<String, Value>) -> Option<GeminiToolMode> {
    let fcc = request
        .get("toolConfig")
        .or_else(|| request.get("tool_config"))
        .and_then(|tc| {
            tc.get("functionCallingConfig")
                .or_else(|| tc.get("function_calling_config"))
        })?;
    let mode = fcc
        .get("mode")
        .and_then(Value::as_str)?
        .to_ascii_uppercase();
    let allowed: Vec<String> = fcc
        .get("allowedFunctionNames")
        .or_else(|| fcc.get("allowed_function_names"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    match mode.as_str() {
        "AUTO" | "VALIDATED" | "MODE_UNSPECIFIED" => Some(GeminiToolMode::Auto),
        "NONE" => Some(GeminiToolMode::None),
        "ANY" => Some(GeminiToolMode::Any(allowed)),
        _ => None,
    }
}

fn response_schema_of(gen_config: Option<&Value>) -> Option<Value> {
    let gc = gen_config?;
    let mime = gc
        .get("responseMimeType")
        .or_else(|| gc.get("response_mime_type"))
        .and_then(Value::as_str);
    if mime != Some("application/json") {
        return None;
    }
    gc.get("responseJsonSchema")
        .or_else(|| gc.get("response_json_schema"))
        .or_else(|| gc.get("responseSchema"))
        .or_else(|| gc.get("response_schema"))
        .cloned()
        .map(normalize_gemini_schema)
}

// ---------------------------------------------------------------------------
// 1. Gemini GenerateContent -> Anthropic Messages
// ---------------------------------------------------------------------------

pub fn gemini_to_anthropic(body: &[u8], upstream: &Upstream) -> Result<Translated, TranslateError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TranslateError::NotAnObject)?;
    let Some(request) = value.as_object() else {
        return Err(TranslateError::NotAnObject);
    };

    let mut dropped = Vec::new();
    let mut client_tools = ClientTools::default();

    let system: Vec<Value> = system_text_parts(request)
        .into_iter()
        .map(|text| json!({"type": "text", "text": text}))
        .collect();

    let mut tools = Vec::new();
    if let Some(raw_tools) = request.get("tools").and_then(Value::as_array) {
        for tool in raw_tools {
            if let Some(decls) = tool
                .get("functionDeclarations")
                .or_else(|| tool.get("function_declarations"))
                .and_then(Value::as_array)
            {
                for decl in decls {
                    if let Some(name) = decl.get("name").and_then(Value::as_str) {
                        let mut entry = Map::new();
                        entry.insert("name".into(), json!(name));
                        if let Some(desc) = decl
                            .get("description")
                            .and_then(Value::as_str)
                            .filter(|d| !d.is_empty())
                        {
                            entry.insert("description".into(), json!(desc));
                        }
                        entry.insert("input_schema".into(), decl_schema(decl));
                        tools.push(Value::Object(entry));
                    }
                }
            }
            if gemini::tool_has_google_search(tool)
                && !tools
                    .iter()
                    .any(|t| t.get("name") == Some(&json!(WEB_SEARCH)))
            {
                tools.push(json!({"type": ANTHROPIC_WEB_SEARCH_TYPE, "name": WEB_SEARCH}));
            }
            for unsupported in [
                "codeExecution",
                "code_execution",
                "urlContext",
                "url_context",
            ] {
                if tool.get(unsupported).is_some() {
                    note_once(unsupported, &mut dropped);
                }
            }
        }
    }

    let tool_mode = parse_tool_mode(request);
    if matches!(tool_mode, Some(GeminiToolMode::None)) {
        tools.clear();
    }

    let mut messages: Vec<Value> = Vec::new();
    let mut pending_calls: VecDeque<(String, String)> = VecDeque::new();

    if let Some(contents) = request.get("contents").and_then(Value::as_array) {
        for (turn_idx, turn) in contents.iter().enumerate() {
            let role = match turn.get("role").and_then(Value::as_str) {
                Some("model") => "assistant",
                _ => "user",
            };
            let Some(parts) = turn.get("parts").and_then(Value::as_array) else {
                continue;
            };
            let mut blocks: Vec<Value> = Vec::new();

            if role == "assistant" {
                let mut call_idx = 0usize;
                for part in parts {
                    let is_thought = part.get("thought").and_then(Value::as_bool) == Some(true);
                    let fallback_thought = if is_thought {
                        part.get("text").and_then(Value::as_str).unwrap_or("")
                    } else {
                        ""
                    };
                    let mut restored_any = false;
                    if let Some(sig) = part
                        .get("thoughtSignature")
                        .or_else(|| part.get("thought_signature"))
                        .and_then(Value::as_str)
                    {
                        for carrier in decode_signature_carriers(sig) {
                            if let Some((thinking, signature)) =
                                carried_anthropic_thinking(&carrier, fallback_thought, upstream)
                            {
                                insert_thinking_block(
                                    &mut blocks,
                                    json!({
                                        "type": "thinking",
                                        "thinking": thinking,
                                        "signature": signature,
                                    }),
                                );
                                restored_any = true;
                            }
                        }
                    }
                    if is_thought {
                        if !restored_any {
                            note_once("thought", &mut dropped);
                        }
                        continue;
                    }
                    if let Some(call) = part
                        .get("functionCall")
                        .or_else(|| part.get("function_call"))
                    {
                        let (name, id) =
                            resolve_call_id(call, turn_idx, call_idx, &mut pending_calls);
                        call_idx += 1;
                        let input = call
                            .get("args")
                            .filter(|v| v.is_object())
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": input,
                        }));
                        continue;
                    }
                    if let Some(text) = part
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                    {
                        blocks.push(json!({"type": "text", "text": text}));
                    }
                }
            } else {
                for part in parts {
                    if let Some(resp) = part
                        .get("functionResponse")
                        .or_else(|| part.get("function_response"))
                    {
                        let id = match_response_id(resp, &mut pending_calls);
                        let text = format_response_payload(resp.get("response"));
                        let mut result_blocks = Vec::new();
                        if !text.is_empty() {
                            result_blocks.push(json!({"type": "text", "text": text}));
                        }
                        if let Some(nested) = resp.get("parts").and_then(Value::as_array) {
                            for np in nested {
                                if let Some(b) = anthropic_media_block(np, &mut dropped) {
                                    result_blocks.push(b);
                                }
                            }
                        }
                        let content = if result_blocks.len() <= 1
                            && result_blocks.first().is_none_or(|b| b["type"] == "text")
                        {
                            Value::String(text)
                        } else {
                            Value::Array(result_blocks)
                        };
                        blocks.push(json!({
                            "type": "tool_result",
                            "tool_use_id": id,
                            "content": content,
                        }));
                        continue;
                    }
                    if let Some(media) = anthropic_media_block(part, &mut dropped) {
                        blocks.push(media);
                        continue;
                    }
                    if let Some(text) = part
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                    {
                        blocks.push(json!({"type": "text", "text": text}));
                    }
                }
            }

            if blocks.is_empty() {
                continue;
            }
            if let Some(last) = messages.last_mut() {
                if last.get("role").and_then(Value::as_str) == Some(role) {
                    if let Some(arr) = last.get_mut("content").and_then(Value::as_array_mut) {
                        for block in blocks {
                            if block.get("type").and_then(Value::as_str) == Some("thinking") {
                                insert_thinking_block(arr, block);
                            } else {
                                arr.push(block);
                            }
                        }
                        continue;
                    }
                }
            }
            messages.push(json!({"role": role, "content": blocks}));
        }
    }

    let gen_config = request
        .get("generationConfig")
        .or_else(|| request.get("generation_config"));
    let max_tokens = gen_config
        .and_then(|gc| {
            gc.get("maxOutputTokens")
                .or_else(|| gc.get("max_output_tokens"))
                .and_then(Value::as_u64)
        })
        .unwrap_or(DEFAULT_MAX_TOKENS);

    let mut out = Map::new();
    out.insert("model".into(), json!(upstream.model));
    out.insert("max_tokens".into(), json!(max_tokens));
    if !system.is_empty() {
        out.insert("system".into(), Value::Array(system));
    }
    out.insert("messages".into(), Value::Array(messages));
    if !tools.is_empty() {
        out.insert("tools".into(), Value::Array(tools));
        if let Some(mode) = tool_mode {
            match mode {
                GeminiToolMode::Auto => {
                    out.insert("tool_choice".into(), json!({"type": "auto"}));
                }
                GeminiToolMode::Any(allowed) if allowed.len() == 1 => {
                    out.insert(
                        "tool_choice".into(),
                        json!({"type": "tool", "name": allowed[0]}),
                    );
                }
                GeminiToolMode::Any(_) => {
                    out.insert("tool_choice".into(), json!({"type": "any"}));
                }
                GeminiToolMode::None => {}
            }
        }
    }
    out.insert("stream".into(), json!(true));

    let mut output_config = Map::new();
    let mut thinking_active = false;
    if let Some(effort) = gemini::effort_from_gemini(&value) {
        match effort.anthropic_label() {
            Some(label) => {
                out.insert("thinking".into(), json!({"type": "adaptive"}));
                output_config.insert("effort".into(), json!(label));
                thinking_active = true;
            }
            None => {
                out.insert("thinking".into(), json!({"type": "disabled"}));
            }
        }
    }
    if let Some(schema) = response_schema_of(gen_config) {
        output_config.insert(
            "format".into(),
            json!({"type": "json_schema", "schema": schema}),
        );
    }
    if !output_config.is_empty() {
        out.insert("output_config".into(), Value::Object(output_config));
    }

    if let Some(gc) = gen_config {
        if !thinking_active {
            if let Some(temp) = gc.get("temperature") {
                out.insert("temperature".into(), temp.clone());
            }
            if let Some(top_p) = gc.get("topP").or_else(|| gc.get("top_p")) {
                out.insert("top_p".into(), top_p.clone());
            }
        }
        if let Some(stops) = gc
            .get("stopSequences")
            .or_else(|| gc.get("stop_sequences"))
            .and_then(Value::as_array)
            .filter(|s| !s.is_empty())
        {
            out.insert("stop_sequences".into(), Value::Array(stops.clone()));
        }
    }

    mark_anthropic_cache_points(&mut out);

    Ok(Translated {
        body: serde_json::to_vec(&Value::Object(out)).unwrap_or_default(),
        stream: true,
        dropped,
        client_tools: std::mem::take(&mut client_tools),
    })
}

fn insert_thinking_block(blocks: &mut Vec<Value>, block: Value) {
    let pos = blocks
        .iter()
        .take_while(|b| b.get("type").and_then(Value::as_str) == Some("thinking"))
        .count();
    blocks.insert(pos, block);
}

fn anthropic_media_block(part: &Value, dropped: &mut Vec<String>) -> Option<Value> {
    let (mime, data) = inline_data_of(part)?;
    if is_supported_image_mime(mime) {
        Some(json!({
            "type": "image",
            "source": {"type": "base64", "media_type": mime, "data": data}
        }))
    } else if mime == "application/pdf" {
        Some(json!({
            "type": "document",
            "source": {"type": "base64", "media_type": mime, "data": data}
        }))
    } else {
        note_once(&format!("inlineData:{mime}"), dropped);
        None
    }
}

// ---------------------------------------------------------------------------
// 2. Gemini GenerateContent -> OpenAI Responses
// ---------------------------------------------------------------------------

pub fn gemini_to_responses(body: &[u8], upstream: &Upstream) -> Result<Translated, TranslateError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TranslateError::NotAnObject)?;
    let Some(request) = value.as_object() else {
        return Err(TranslateError::NotAnObject);
    };

    let mut dropped = Vec::new();
    let system = system_text_parts(request).join("\n\n");

    let mut tools = Vec::new();
    if let Some(raw_tools) = request.get("tools").and_then(Value::as_array) {
        for tool in raw_tools {
            if let Some(decls) = tool
                .get("functionDeclarations")
                .or_else(|| tool.get("function_declarations"))
                .and_then(Value::as_array)
            {
                for decl in decls {
                    if let Some(name) = decl.get("name").and_then(Value::as_str) {
                        tools.push(json!({
                            "type": "function",
                            "name": name,
                            "description": decl.get("description").and_then(Value::as_str).unwrap_or(""),
                            "parameters": decl_schema(decl),
                            "strict": false,
                        }));
                    }
                }
            }
            if gemini::tool_has_google_search(tool)
                && !tools
                    .iter()
                    .any(|t| t.get("type") == Some(&json!(WEB_SEARCH)))
            {
                tools.push(json!({"type": WEB_SEARCH}));
            }
        }
    }

    let mut input: Vec<Value> = Vec::new();
    input.extend(crate::translate::system_item(&system));
    let mut pending_calls: VecDeque<(String, String)> = VecDeque::new();

    if let Some(contents) = request.get("contents").and_then(Value::as_array) {
        for (turn_idx, turn) in contents.iter().enumerate() {
            let role = turn.get("role").and_then(Value::as_str).unwrap_or("user");
            let Some(parts) = turn.get("parts").and_then(Value::as_array) else {
                continue;
            };
            if role == "model" {
                let mut call_idx = 0usize;
                let mut reasoning_end = input.len();
                let mut assistant_parts: Vec<Value> = Vec::new();
                let flush_assistant = |input: &mut Vec<Value>, parts: &mut Vec<Value>| {
                    if !parts.is_empty() {
                        input.push(json!({
                            "role": "assistant",
                            "content": std::mem::take(parts),
                        }));
                    }
                };
                for part in parts {
                    let is_thought = part.get("thought").and_then(Value::as_bool) == Some(true);
                    let mut restored_any = false;
                    if let Some(sig) = part
                        .get("thoughtSignature")
                        .or_else(|| part.get("thought_signature"))
                        .and_then(Value::as_str)
                    {
                        for carrier in decode_signature_carriers(sig) {
                            if let Some(item) = carried_responses_item(&carrier, upstream) {
                                input.insert(reasoning_end, item);
                                reasoning_end += 1;
                                restored_any = true;
                            }
                        }
                    }
                    if is_thought {
                        if !restored_any {
                            note_once("thought", &mut dropped);
                        }
                        continue;
                    }
                    if let Some(call) = part
                        .get("functionCall")
                        .or_else(|| part.get("function_call"))
                    {
                        flush_assistant(&mut input, &mut assistant_parts);
                        let (name, id) =
                            resolve_call_id(call, turn_idx, call_idx, &mut pending_calls);
                        call_idx += 1;
                        let args = call
                            .get("args")
                            .filter(|v| v.is_object())
                            .map(|v| serde_json::to_string(v).unwrap_or_else(|_| "{}".into()))
                            .unwrap_or_else(|| "{}".into());
                        input.push(json!({
                            "type": "function_call",
                            "call_id": id,
                            "name": name,
                            "arguments": args,
                        }));
                        continue;
                    }
                    if let Some(text) = part
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                    {
                        assistant_parts.push(json!({"type": "output_text", "text": text}));
                    }
                }
                flush_assistant(&mut input, &mut assistant_parts);
            } else {
                let mut user_parts: Vec<Value> = Vec::new();
                let flush_user = |input: &mut Vec<Value>, parts: &mut Vec<Value>| {
                    if !parts.is_empty() {
                        input.push(json!({
                            "role": "user",
                            "content": std::mem::take(parts),
                        }));
                    }
                };
                for part in parts {
                    if let Some(resp) = part
                        .get("functionResponse")
                        .or_else(|| part.get("function_response"))
                    {
                        flush_user(&mut input, &mut user_parts);
                        let id = match_response_id(resp, &mut pending_calls);
                        let text = format_response_payload(resp.get("response"));
                        let mut media_items = Vec::new();
                        if let Some(nested) = resp.get("parts").and_then(Value::as_array) {
                            for np in nested {
                                if let Some(m) = responses_media_part(np, &mut dropped) {
                                    media_items.push(m);
                                }
                            }
                        }
                        let output = if media_items.is_empty() {
                            Value::String(text)
                        } else {
                            let mut combined = vec![json!({"type": "input_text", "text": text})];
                            combined.extend(media_items);
                            Value::Array(combined)
                        };
                        input.push(json!({
                            "type": "function_call_output",
                            "call_id": id,
                            "output": output,
                        }));
                        continue;
                    }
                    if let Some(media) = responses_media_part(part, &mut dropped) {
                        user_parts.push(media);
                        continue;
                    }
                    if let Some(text) = part
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                    {
                        user_parts.push(json!({"type": "input_text", "text": text}));
                    }
                }
                flush_user(&mut input, &mut user_parts);
            }
        }
    }

    let gen_config = request
        .get("generationConfig")
        .or_else(|| request.get("generation_config"));

    let mut out = Map::new();
    out.insert("model".into(), json!(upstream.model));
    out.insert("input".into(), Value::Array(input));
    out.insert("store".into(), json!(false));
    out.insert("stream".into(), json!(true));

    if !tools.is_empty() {
        out.insert("tools".into(), Value::Array(tools));
        if let Some(mode) = parse_tool_mode(request) {
            let choice = match mode {
                GeminiToolMode::Auto => json!("auto"),
                GeminiToolMode::None => json!("none"),
                GeminiToolMode::Any(allowed) if allowed.len() == 1 => {
                    json!({"type": "function", "name": allowed[0]})
                }
                GeminiToolMode::Any(_) => json!("required"),
            };
            out.insert("tool_choice".into(), choice);
        }
    }

    let effort = gemini::effort_from_gemini(&value);
    if let Some(effort) = effort {
        out.insert("reasoning".into(), json!({"effort": effort.openai_label()}));
    }
    if let Some(schema) = response_schema_of(gen_config) {
        out.insert(
            "text".into(),
            json!({
                "format": {
                    "type": "json_schema",
                    "name": "response",
                    "schema": schema,
                    "strict": false,
                }
            }),
        );
    }
    if let Some(gc) = gen_config {
        if let Some(max) = gc
            .get("maxOutputTokens")
            .or_else(|| gc.get("max_output_tokens"))
            .and_then(Value::as_u64)
        {
            out.insert("max_output_tokens".into(), json!(max));
        }
        // OpenAI Responses reasoning models reject `temperature` and `top_p`
        // unless reasoning is explicitly disabled (`effort: "none"`).
        if effort == Some(crate::translate::Effort::None) {
            if let Some(temp) = gc.get("temperature") {
                out.insert("temperature".into(), temp.clone());
            }
            if let Some(top_p) = gc.get("topP").or_else(|| gc.get("top_p")) {
                out.insert("top_p".into(), top_p.clone());
            }
        } else {
            if gc.get("temperature").is_some() {
                note_once("temperature", &mut dropped);
            }
            if gc.get("topP").is_some() || gc.get("top_p").is_some() {
                note_once("topP", &mut dropped);
            }
        }
    }

    Ok(Translated {
        body: serde_json::to_vec(&Value::Object(out)).unwrap_or_default(),
        stream: true,
        dropped,
        client_tools: ClientTools::default(),
    })
}

fn responses_media_part(part: &Value, dropped: &mut Vec<String>) -> Option<Value> {
    let (mime, data) = inline_data_of(part)?;
    if is_supported_image_mime(mime) {
        Some(json!({
            "type": "input_image",
            "image_url": format!("data:{mime};base64,{data}"),
        }))
    } else if mime == "application/pdf" {
        Some(json!({
            "type": "input_file",
            "filename": "document.pdf",
            "file_data": format!("data:application/pdf;base64,{data}"),
        }))
    } else {
        note_once(&format!("inlineData:{mime}"), dropped);
        None
    }
}

// ---------------------------------------------------------------------------
// 3. Gemini GenerateContent -> OpenAI Chat Completions
// ---------------------------------------------------------------------------

pub fn gemini_to_chat_completions(
    body: &[u8],
    upstream_model: &str,
) -> Result<Translated, TranslateError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TranslateError::NotAnObject)?;
    let Some(request) = value.as_object() else {
        return Err(TranslateError::NotAnObject);
    };

    let mut dropped = Vec::new();
    let mut messages: Vec<Value> = Vec::new();
    let system_text = system_text_parts(request).join("\n\n");
    if !system_text.is_empty() {
        messages.push(json!({"role": "system", "content": system_text}));
    }

    let mut tools = Vec::new();
    if let Some(raw_tools) = request.get("tools").and_then(Value::as_array) {
        for tool in raw_tools {
            if let Some(decls) = tool
                .get("functionDeclarations")
                .or_else(|| tool.get("function_declarations"))
                .and_then(Value::as_array)
            {
                for decl in decls {
                    if let Some(name) = decl.get("name").and_then(Value::as_str) {
                        tools.push(json!({
                            "type": "function",
                            "function": {
                                "name": name,
                                "description": decl.get("description").and_then(Value::as_str).unwrap_or(""),
                                "parameters": decl_schema(decl),
                            }
                        }));
                    }
                }
            }
            if gemini::tool_has_google_search(tool) {
                note_once("googleSearch", &mut dropped);
            }
        }
    }

    let mut pending_calls: VecDeque<(String, String)> = VecDeque::new();
    let target_is_gemini = is_gemini(upstream_model);

    if let Some(contents) = request.get("contents").and_then(Value::as_array) {
        for (turn_idx, turn) in contents.iter().enumerate() {
            let role = turn.get("role").and_then(Value::as_str).unwrap_or("user");
            let Some(parts) = turn.get("parts").and_then(Value::as_array) else {
                continue;
            };
            if role == "model" {
                let mut call_idx = 0usize;
                let mut reasoning = String::new();
                let mut text_buf = String::new();
                let mut tool_calls: Vec<Value> = Vec::new();
                let mut pending_sig: Option<String> = None;

                for part in parts {
                    if let Some(sig) = part
                        .get("thoughtSignature")
                        .or_else(|| part.get("thought_signature"))
                        .and_then(Value::as_str)
                        .filter(|s| decode_signature_carriers(s).is_empty())
                    {
                        pending_sig = Some(sig.to_string());
                    }
                    if part.get("thought").and_then(Value::as_bool) == Some(true) {
                        if let Some(t) = part.get("text").and_then(Value::as_str) {
                            reasoning.push_str(t);
                        }
                        continue;
                    }
                    if let Some(call) = part
                        .get("functionCall")
                        .or_else(|| part.get("function_call"))
                    {
                        let (name, id) =
                            resolve_call_id(call, turn_idx, call_idx, &mut pending_calls);
                        call_idx += 1;
                        let args = call
                            .get("args")
                            .filter(|v| v.is_object())
                            .map(|v| serde_json::to_string(v).unwrap_or_else(|_| "{}".into()))
                            .unwrap_or_else(|| "{}".into());
                        let mut entry = json!({
                            "id": id,
                            "type": "function",
                            "function": {"name": name, "arguments": args},
                        });
                        if target_is_gemini {
                            if let Some(sig) = pending_sig.take() {
                                entry["extra_content"] =
                                    json!({"google": {"thought_signature": sig}});
                            }
                        }
                        tool_calls.push(entry);
                        continue;
                    }
                    if let Some(t) = part.get("text").and_then(Value::as_str) {
                        text_buf.push_str(t);
                    }
                }

                if text_buf.is_empty() && reasoning.is_empty() && tool_calls.is_empty() {
                    continue;
                }
                let mut msg = Map::new();
                msg.insert("role".into(), json!("assistant"));
                msg.insert("content".into(), json!(text_buf));
                if !reasoning.is_empty() {
                    msg.insert("reasoning_content".into(), json!(reasoning));
                }
                if !tool_calls.is_empty() {
                    msg.insert("tool_calls".into(), Value::Array(tool_calls));
                }
                messages.push(Value::Object(msg));
            } else {
                let mut user_parts: Vec<Value> = Vec::new();
                let mut hoisted_attachments: Vec<Value> = Vec::new();
                let flush_user = |messages: &mut Vec<Value>, parts: &mut Vec<Value>| {
                    if parts.is_empty() {
                        return;
                    }
                    if parts.len() == 1 && parts[0].get("type") == Some(&json!("text")) {
                        let t = parts[0]["text"].as_str().unwrap_or("").to_string();
                        parts.clear();
                        messages.push(json!({"role": "user", "content": t}));
                    } else {
                        messages.push(json!({"role": "user", "content": std::mem::take(parts)}));
                    }
                };
                for part in parts {
                    if let Some(resp) = part
                        .get("functionResponse")
                        .or_else(|| part.get("function_response"))
                    {
                        flush_user(&mut messages, &mut user_parts);
                        let id = match_response_id(resp, &mut pending_calls);
                        let content = format_response_payload(resp.get("response"));
                        messages.push(json!({
                            "role": "tool",
                            "tool_call_id": id,
                            "content": content,
                        }));
                        if let Some(nested) = resp.get("parts").and_then(Value::as_array) {
                            for np in nested {
                                if let Some(att) = chat_media_part(np, &mut dropped) {
                                    hoisted_attachments.push(att);
                                }
                            }
                        }
                        continue;
                    }
                    if let Some(media) = chat_media_part(part, &mut dropped) {
                        user_parts.push(media);
                        continue;
                    }
                    if let Some(text) = part
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                    {
                        user_parts.push(json!({"type": "text", "text": text}));
                    }
                }
                if !hoisted_attachments.is_empty() {
                    user_parts.extend(hoisted_attachments);
                }
                flush_user(&mut messages, &mut user_parts);
            }
        }
    }

    if target_is_gemini {
        sign_gemini_turn(&mut messages);
    }

    let gen_config = request
        .get("generationConfig")
        .or_else(|| request.get("generation_config"));

    let mut out = Map::new();
    out.insert("model".into(), json!(upstream_model));
    out.insert("messages".into(), Value::Array(messages));
    out.insert("stream".into(), json!(true));
    out.insert("stream_options".into(), json!({"include_usage": true}));

    if !tools.is_empty() {
        out.insert("tools".into(), Value::Array(tools));
        if let Some(mode) = parse_tool_mode(request) {
            let choice = match mode {
                GeminiToolMode::Auto => json!("auto"),
                GeminiToolMode::None => json!("none"),
                GeminiToolMode::Any(allowed) if allowed.len() == 1 => {
                    json!({"type": "function", "function": {"name": allowed[0]}})
                }
                GeminiToolMode::Any(_) => json!("required"),
            };
            out.insert("tool_choice".into(), choice);
        }
    }

    if let Some(effort) = gemini::effort_from_gemini(&value) {
        out.insert("reasoning_effort".into(), json!(effort.openai_label()));
    }
    if let Some(schema) = response_schema_of(gen_config) {
        out.insert(
            "response_format".into(),
            json!({
                "type": "json_schema",
                "json_schema": {
                    "name": "response",
                    "schema": schema,
                    "strict": false,
                }
            }),
        );
    }
    if let Some(gc) = gen_config {
        if let Some(max) = gc
            .get("maxOutputTokens")
            .or_else(|| gc.get("max_output_tokens"))
            .and_then(Value::as_u64)
        {
            out.insert("max_tokens".into(), json!(max));
        }
        if let Some(temp) = gc.get("temperature") {
            out.insert("temperature".into(), temp.clone());
        }
        if let Some(top_p) = gc.get("topP").or_else(|| gc.get("top_p")) {
            out.insert("top_p".into(), top_p.clone());
        }
        if let Some(stops) = gc
            .get("stopSequences")
            .or_else(|| gc.get("stop_sequences"))
            .and_then(Value::as_array)
            .filter(|s| !s.is_empty())
        {
            out.insert("stop".into(), Value::Array(stops.clone()));
        }
    }

    Ok(Translated {
        body: serde_json::to_vec(&Value::Object(out)).unwrap_or_default(),
        stream: true,
        dropped,
        client_tools: ClientTools::default(),
    })
}

fn chat_media_part(part: &Value, dropped: &mut Vec<String>) -> Option<Value> {
    let (mime, data) = inline_data_of(part)?;
    if is_supported_image_mime(mime) {
        Some(json!({
            "type": "image_url",
            "image_url": {"url": format!("data:{mime};base64,{data}")}
        }))
    } else if mime == "application/pdf" {
        Some(json!({
            "type": "file",
            "file": {
                "filename": "document.pdf",
                "file_data": format!("data:application/pdf;base64,{data}"),
            }
        }))
    } else {
        note_once(&format!("inlineData:{mime}"), dropped);
        None
    }
}

// ---------------------------------------------------------------------------
// GeminiEncoder: Anthropic / Responses / Chat SSE -> Gemini SSE
// ---------------------------------------------------------------------------

enum AnthropicOpenBlock {
    Thinking {
        thinking: String,
        signature: String,
    },
    Text,
    Tool {
        id: String,
        name: String,
        args: String,
    },
    Other,
}

#[derive(Default)]
struct ChatPendingCall {
    id: String,
    name: String,
    args: String,
    signature: Option<String>,
}

pub struct GeminiEncoder {
    source: Wire,
    model: String,
    response_id: String,
    upstream: Upstream,
    finished: bool,
    failure: Option<StreamFailure>,
    finish_reason: Option<String>,
    // Inclusive prompt tokens & cached subset for Gemini `usageMetadata`.
    prompt_tokens: u64,
    cached_tokens: u64,
    candidates_tokens: u64,
    thoughts_tokens: u64,
    // Pending wrapped carrier lines (`tuneloop:anthropic:{...}` or
    // `tuneloop:reasoning:{...}`) to attach as base64 `thoughtSignature` onto
    // the next `functionCall` part (or the closing part when the turn has no
    // tool call), matching where `agy` and `gemini-cli` preserve signatures.
    pending_carriers: Vec<String>,
    // Anthropic reader state
    anth_blocks: BTreeMap<u64, AnthropicOpenBlock>,
    anth_input_disjoint: u64,
    anth_cache_read: u64,
    anth_cache_write: u64,
    anth_stopped: bool,
    // Responses reader state
    resp_calls: BTreeMap<u64, (String, String, String)>,
    // Chat reader state
    chat_calls: BTreeMap<u64, ChatPendingCall>,
    chat_last_slot: Option<u64>,
    chat_saw_finish: bool,
}

impl GeminiEncoder {
    pub fn new(source: Wire, model: &str, response_id: String, upstream: Upstream) -> Self {
        Self {
            source,
            model: model.to_string(),
            response_id,
            upstream,
            finished: false,
            failure: None,
            finish_reason: None,
            prompt_tokens: 0,
            cached_tokens: 0,
            candidates_tokens: 0,
            thoughts_tokens: 0,
            pending_carriers: Vec::new(),
            anth_blocks: BTreeMap::new(),
            anth_input_disjoint: 0,
            anth_cache_read: 0,
            anth_cache_write: 0,
            anth_stopped: false,
            resp_calls: BTreeMap::new(),
            chat_calls: BTreeMap::new(),
            chat_last_slot: None,
            chat_saw_finish: false,
        }
    }

    pub fn failure(&self) -> Option<&StreamFailure> {
        self.failure.as_ref()
    }

    pub fn push(&mut self, event: &Value) -> Vec<u8> {
        if self.finished {
            return Vec::new();
        }
        match self.source {
            Wire::AnthropicMessages => self.push_anthropic(event),
            Wire::OpenaiResponses => self.push_responses(event),
            Wire::OpenaiChatCompletions => self.push_chat(event),
            Wire::GeminiGenerateContent => Vec::new(),
        }
    }

    pub fn finish(&mut self) -> Vec<u8> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;

        let mut out = Vec::new();
        if self.source == Wire::OpenaiChatCompletions {
            let calls: Vec<Value> = std::mem::take(&mut self.chat_calls)
                .into_values()
                .filter(|c| !c.name.is_empty())
                .map(|c| {
                    let args: Value = serde_json::from_str(&c.args).unwrap_or_else(|_| json!({}));
                    let mut part = json!({
                        "functionCall": {
                            "id": if c.id.is_empty() { "call_0".to_string() } else { c.id },
                            "name": c.name,
                            "args": args,
                        }
                    });
                    if let Some(sig) = c.signature {
                        part["thoughtSignature"] = json!(sig);
                    }
                    part
                })
                .collect();
            if !calls.is_empty() {
                out.extend(self.chunk(calls, None, false));
            }
        }

        let completed_ok = match self.source {
            Wire::AnthropicMessages => self.anth_stopped && self.failure.is_none(),
            Wire::OpenaiResponses => self.finish_reason.is_some() && self.failure.is_none(),
            Wire::OpenaiChatCompletions => self.chat_saw_finish && self.failure.is_none(),
            Wire::GeminiGenerateContent => true,
        };

        if !completed_ok {
            if self.failure.is_none() {
                self.failure = Some(StreamFailure {
                    kind: "api_error",
                    message: "upstream connection lost before stream finished".to_string(),
                    error_kind: "upstream_stream_truncated",
                    status: 502,
                });
            }
            let failure = self.failure.as_ref().unwrap();
            let err = json!({
                "error": {
                    "code": failure.status,
                    "message": failure.message,
                    "status": "UNAVAILABLE",
                }
            });
            out.extend(Self::sse_data(&err));
            return out;
        }

        let reason = self
            .finish_reason
            .clone()
            .unwrap_or_else(|| "STOP".to_string());
        let closing_parts = match self.take_thought_signature() {
            Some(sig) => vec![json!({"text": "", "thoughtSignature": sig})],
            None => Vec::new(),
        };
        out.extend(self.chunk(closing_parts, Some(&reason), true));
        out
    }

    fn take_thought_signature(&mut self) -> Option<String> {
        if self.pending_carriers.is_empty() {
            return None;
        }
        let joined = std::mem::take(&mut self.pending_carriers).join("\n");
        Some(base64::engine::general_purpose::STANDARD.encode(joined))
    }

    fn push_anthropic(&mut self, event: &Value) -> Vec<u8> {
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return Vec::new();
        };
        match kind {
            "message_start" => {
                if let Some(msg) = event.get("message") {
                    if let Some(id) = msg.get("id").and_then(Value::as_str) {
                        self.response_id = id.to_string();
                    }
                    if let Some(usage) = msg.get("usage") {
                        self.absorb_anthropic_usage(usage);
                    }
                }
                Vec::new()
            }
            "content_block_start" => {
                let Some(idx) = event.get("index").and_then(Value::as_u64) else {
                    return Vec::new();
                };
                let Some(cb) = event.get("content_block") else {
                    return Vec::new();
                };
                match cb.get("type").and_then(Value::as_str) {
                    Some("thinking") => {
                        let initial = cb.get("thinking").and_then(Value::as_str).unwrap_or("");
                        let sig = cb
                            .get("signature")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        self.anth_blocks.insert(
                            idx,
                            AnthropicOpenBlock::Thinking {
                                thinking: initial.to_string(),
                                signature: sig,
                            },
                        );
                        if !initial.is_empty() {
                            return self.chunk(
                                vec![json!({"thought": true, "text": initial})],
                                None,
                                false,
                            );
                        }
                    }
                    Some("text") => {
                        let initial = cb.get("text").and_then(Value::as_str).unwrap_or("");
                        self.anth_blocks.insert(idx, AnthropicOpenBlock::Text);
                        if !initial.is_empty() {
                            return self.chunk(vec![json!({"text": initial})], None, false);
                        }
                    }
                    Some("tool_use") => {
                        let id = cb
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("call_0")
                            .to_string();
                        let name = cb
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let initial_args = cb
                            .get("input")
                            .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
                            .map(|v| serde_json::to_string(v).unwrap_or_default())
                            .unwrap_or_default();
                        self.anth_blocks.insert(
                            idx,
                            AnthropicOpenBlock::Tool {
                                id,
                                name,
                                args: initial_args,
                            },
                        );
                    }
                    _ => {
                        self.anth_blocks.insert(idx, AnthropicOpenBlock::Other);
                    }
                }
                Vec::new()
            }
            "content_block_delta" => {
                let Some(idx) = event.get("index").and_then(Value::as_u64) else {
                    return Vec::new();
                };
                let Some(delta) = event.get("delta") else {
                    return Vec::new();
                };
                match (
                    self.anth_blocks.get_mut(&idx),
                    delta.get("type").and_then(Value::as_str),
                ) {
                    (
                        Some(AnthropicOpenBlock::Thinking { thinking, .. }),
                        Some("thinking_delta"),
                    ) => {
                        let t = delta.get("thinking").and_then(Value::as_str).unwrap_or("");
                        if !t.is_empty() {
                            thinking.push_str(t);
                            return self.chunk(
                                vec![json!({"thought": true, "text": t})],
                                None,
                                false,
                            );
                        }
                    }
                    (
                        Some(AnthropicOpenBlock::Thinking { signature, .. }),
                        Some("signature_delta"),
                    ) => {
                        if let Some(s) = delta.get("signature").and_then(Value::as_str) {
                            signature.push_str(s);
                        }
                    }
                    (Some(AnthropicOpenBlock::Text), Some("text_delta")) => {
                        let t = delta.get("text").and_then(Value::as_str).unwrap_or("");
                        if !t.is_empty() {
                            return self.chunk(vec![json!({"text": t})], None, false);
                        }
                    }
                    (Some(AnthropicOpenBlock::Tool { args, .. }), Some("input_json_delta")) => {
                        if let Some(part) = delta.get("partial_json").and_then(Value::as_str) {
                            args.push_str(part);
                        }
                    }
                    _ => {}
                }
                Vec::new()
            }
            "content_block_stop" => {
                let Some(idx) = event.get("index").and_then(Value::as_u64) else {
                    return Vec::new();
                };
                match self.anth_blocks.remove(&idx) {
                    Some(AnthropicOpenBlock::Thinking {
                        thinking,
                        signature,
                    }) if !signature.is_empty() => {
                        let wrapped = format!(
                            "{ANTHROPIC_SIGNATURE_PREFIX}{}",
                            json!({
                                "provider": self.upstream.provider,
                                "model": self.upstream.model,
                                "thinking": thinking,
                                "signature": signature,
                            })
                        );
                        self.pending_carriers.push(wrapped);
                        Vec::new()
                    }
                    Some(AnthropicOpenBlock::Tool { id, name, args }) if !name.is_empty() => {
                        let parsed: Value =
                            serde_json::from_str(&args).unwrap_or_else(|_| json!({}));
                        let mut part =
                            json!({"functionCall": {"id": id, "name": name, "args": parsed}});
                        if let Some(sig) = self.take_thought_signature() {
                            part["thoughtSignature"] = json!(sig);
                        }
                        self.chunk(vec![part], None, false)
                    }
                    _ => Vec::new(),
                }
            }
            "message_delta" => {
                if let Some(reason) = event
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(Value::as_str)
                {
                    self.finish_reason = Some(
                        match reason {
                            "max_tokens" => "MAX_TOKENS",
                            "refusal" => "SAFETY",
                            _ => "STOP",
                        }
                        .to_string(),
                    );
                }
                if let Some(usage) = event.get("usage") {
                    self.absorb_anthropic_usage(usage);
                }
                Vec::new()
            }
            "message_stop" => {
                self.anth_stopped = true;
                self.finish()
            }
            "error" => {
                let msg = event
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("upstream stream error")
                    .to_string();
                let err_type = event
                    .get("error")
                    .and_then(|e| e.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("api_error");
                let status = match err_type {
                    "overloaded_error" => 529,
                    "rate_limit_error" => 429,
                    _ => 502,
                };
                self.failure = Some(StreamFailure {
                    kind: "api_error",
                    message: msg,
                    error_kind: "upstream_stream_error",
                    status,
                });
                self.finish()
            }
            _ => Vec::new(),
        }
    }

    fn absorb_anthropic_usage(&mut self, usage: &Value) {
        if let Some(v) = usage.get("input_tokens").and_then(Value::as_u64) {
            self.anth_input_disjoint = v;
        }
        if let Some(v) = usage.get("cache_read_input_tokens").and_then(Value::as_u64) {
            self.anth_cache_read = v;
        }
        if let Some(v) = usage
            .get("cache_creation_input_tokens")
            .and_then(Value::as_u64)
        {
            self.anth_cache_write = v;
        }
        if let Some(v) = usage.get("output_tokens").and_then(Value::as_u64) {
            self.candidates_tokens = v;
        }
        self.prompt_tokens =
            self.anth_input_disjoint + self.anth_cache_read + self.anth_cache_write;
        self.cached_tokens = self.anth_cache_read;
    }

    fn push_responses(&mut self, event: &Value) -> Vec<u8> {
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return Vec::new();
        };
        match kind {
            "response.created" | "response.in_progress" => {
                if let Some(id) = event
                    .get("response")
                    .and_then(|r| r.get("id"))
                    .and_then(Value::as_str)
                {
                    self.response_id = id.to_string();
                }
                Vec::new()
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                let d = event.get("delta").and_then(Value::as_str).unwrap_or("");
                if !d.is_empty() {
                    return self.chunk(vec![json!({"thought": true, "text": d})], None, false);
                }
                Vec::new()
            }
            "response.output_text.delta" => {
                let d = event.get("delta").and_then(Value::as_str).unwrap_or("");
                if !d.is_empty() {
                    return self.chunk(vec![json!({"text": d})], None, false);
                }
                Vec::new()
            }
            "response.output_item.added" => {
                if let (Some(idx), Some(item)) = (
                    event.get("output_index").and_then(Value::as_u64),
                    event.get("item"),
                ) {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        let id = item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(Value::as_str)
                            .unwrap_or("call_0")
                            .to_string();
                        let name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let args = item
                            .get("arguments")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        self.resp_calls.insert(idx, (id, name, args));
                    }
                }
                Vec::new()
            }
            "response.function_call_arguments.delta" => {
                if let (Some(idx), Some(d)) = (
                    event.get("output_index").and_then(Value::as_u64),
                    event.get("delta").and_then(Value::as_str),
                ) {
                    if let Some(entry) = self.resp_calls.get_mut(&idx) {
                        entry.2.push_str(d);
                    }
                }
                Vec::new()
            }
            "response.output_item.done" => {
                let Some(item) = event.get("item") else {
                    return Vec::new();
                };
                match item.get("type").and_then(Value::as_str) {
                    Some("reasoning") => {
                        let wrapped = format!(
                            "{REASONING_SIGNATURE_PREFIX}{}",
                            json!({
                                "provider": self.upstream.provider,
                                "model": self.upstream.model,
                                "item": item,
                            })
                        );
                        self.pending_carriers.push(wrapped);
                        Vec::new()
                    }
                    Some("function_call") => {
                        let idx = event.get("output_index").and_then(Value::as_u64);
                        let removed = idx.and_then(|i| self.resp_calls.remove(&i));
                        let id = item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| removed.as_ref().map(|r| r.0.clone()))
                            .unwrap_or_else(|| "call_0".to_string());
                        let name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .or_else(|| removed.as_ref().map(|r| r.1.clone()))
                            .unwrap_or_default();
                        let raw_args = item
                            .get("arguments")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| removed.map(|r| r.2))
                            .unwrap_or_default();
                        if name.is_empty() {
                            return Vec::new();
                        }
                        let args: Value =
                            serde_json::from_str(&raw_args).unwrap_or_else(|_| json!({}));
                        let mut part =
                            json!({"functionCall": {"id": id, "name": name, "args": args}});
                        if let Some(sig) = self.take_thought_signature() {
                            part["thoughtSignature"] = json!(sig);
                        }
                        self.chunk(vec![part], None, false)
                    }
                    _ => Vec::new(),
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(resp) = event.get("response") {
                    if let Some(usage) = resp.get("usage") {
                        self.prompt_tokens = usage
                            .get("input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        self.cached_tokens = usage
                            .pointer("/input_tokens_details/cached_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let out_total = usage
                            .get("output_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        self.thoughts_tokens = usage
                            .pointer("/output_tokens_details/reasoning_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        self.candidates_tokens = out_total.saturating_sub(self.thoughts_tokens);
                    }
                }
                self.finish_reason = Some(
                    if kind == "response.incomplete" {
                        "MAX_TOKENS"
                    } else {
                        "STOP"
                    }
                    .to_string(),
                );
                self.finish()
            }
            "response.failed" | "error" => {
                let msg = event
                    .pointer("/response/error/message")
                    .or_else(|| event.pointer("/error/message"))
                    .and_then(Value::as_str)
                    .unwrap_or("upstream responses error")
                    .to_string();
                self.failure = Some(StreamFailure {
                    kind: "api_error",
                    message: msg,
                    error_kind: "upstream_stream_error",
                    status: 502,
                });
                self.finish()
            }
            _ => Vec::new(),
        }
    }

    fn push_chat(&mut self, event: &Value) -> Vec<u8> {
        if let Some(err) = event.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("upstream chat error")
                .to_string();
            self.failure = Some(StreamFailure {
                kind: "api_error",
                message: msg,
                error_kind: "upstream_stream_error",
                status: 502,
            });
            return self.finish();
        }
        if let Some(id) = event.get("id").and_then(Value::as_str) {
            self.response_id = id.to_string();
        }
        if let Some(usage) = event.get("usage").filter(|u| !u.is_null()) {
            self.prompt_tokens = usage
                .get("prompt_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            self.cached_tokens = usage
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let total_out = crate::openai::chat_output_tokens(usage);
            self.thoughts_tokens = usage
                .pointer("/completion_tokens_details/reasoning_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            self.candidates_tokens = total_out.saturating_sub(self.thoughts_tokens);
        }

        let mut out = Vec::new();
        if let Some(choice) = event
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
        {
            if let Some(delta) = choice.get("delta") {
                if let Some(r) = delta
                    .get("reasoning_content")
                    .or_else(|| delta.get("reasoning"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    out.extend(self.chunk(vec![json!({"thought": true, "text": r})], None, false));
                }
                if let Some(t) = delta
                    .get("content")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    out.extend(self.chunk(vec![json!({"text": t})], None, false));
                }
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let slot = if let Some(index) = call.get("index").and_then(Value::as_u64) {
                            index
                        } else if let Some(id) = call
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                        {
                            match self.chat_calls.iter().find(|(_, c)| c.id == id) {
                                Some((slot, _)) => *slot,
                                None => self.chat_calls.keys().next_back().map_or(0, |max| max + 1),
                            }
                        } else {
                            self.chat_last_slot.unwrap_or(0)
                        };
                        self.chat_last_slot = Some(slot);
                        let entry = self.chat_calls.entry(slot).or_default();
                        if entry.id.is_empty() {
                            if let Some(id) = call
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|id| !id.is_empty())
                            {
                                entry.id = id.to_string();
                            }
                        }
                        if let Some(func) = call.get("function") {
                            if let Some(name) = func
                                .get("name")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                entry.name = name.to_string();
                            }
                            if let Some(args) = func.get("arguments").and_then(Value::as_str) {
                                entry.args.push_str(args);
                            }
                        }
                        if let Some(sig) = call
                            .pointer("/extra_content/google/thought_signature")
                            .and_then(Value::as_str)
                        {
                            entry.signature = Some(sig.to_string());
                        }
                    }
                }
            }
            if let Some(reason) = choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.chat_saw_finish = true;
                self.finish_reason = Some(
                    match reason {
                        "length" => "MAX_TOKENS",
                        "content_filter" => "SAFETY",
                        _ => "STOP",
                    }
                    .to_string(),
                );
            }
        }
        out
    }

    fn chunk(
        &self,
        parts: Vec<Value>,
        finish_reason: Option<&str>,
        include_usage: bool,
    ) -> Vec<u8> {
        let mut cand = Map::new();
        cand.insert("content".into(), json!({"role": "model", "parts": parts}));
        cand.insert("index".into(), json!(0));
        if let Some(fr) = finish_reason {
            cand.insert("finishReason".into(), json!(fr));
        }

        let mut obj = Map::new();
        obj.insert("candidates".into(), Value::Array(vec![Value::Object(cand)]));
        if include_usage {
            let total = self.prompt_tokens + self.candidates_tokens + self.thoughts_tokens;
            let mut usage = Map::new();
            usage.insert("promptTokenCount".into(), json!(self.prompt_tokens));
            if self.cached_tokens > 0 {
                usage.insert("cachedContentTokenCount".into(), json!(self.cached_tokens));
            }
            usage.insert("candidatesTokenCount".into(), json!(self.candidates_tokens));
            if self.thoughts_tokens > 0 {
                usage.insert("thoughtsTokenCount".into(), json!(self.thoughts_tokens));
            }
            usage.insert("totalTokenCount".into(), json!(total));
            obj.insert("usageMetadata".into(), Value::Object(usage));
        }
        obj.insert("modelVersion".into(), json!(self.model));
        obj.insert("responseId".into(), json!(self.response_id));
        Self::sse_data(&Value::Object(obj))
    }

    fn sse_data(payload: &Value) -> Vec<u8> {
        let mut out = b"data: ".to_vec();
        out.extend(serde_json::to_vec(payload).unwrap_or_default());
        out.extend_from_slice(b"\r\n\r\n");
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protojson_stringified_schema_integers_become_json_schema_integers() {
        let raw_schema = json!({
            "type": "OBJECT",
            "propertyOrdering": ["steps"],
            "properties": {
                "steps": {
                    "type": "ARRAY",
                    "maxItems": "12",
                    "min_items": "1",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "title": {
                                "type": "STRING",
                                "minLength": "1",
                                "max_length": "80",
                                "example": "Run unit tests"
                            }
                        },
                        "required": ["title"]
                    }
                }
            },
            "required": ["steps"]
        });
        let normalized = normalize_gemini_schema(raw_schema);
        assert_eq!(normalized["type"], json!("object"));
        assert!(normalized.get("propertyOrdering").is_none());
        assert_eq!(normalized["properties"]["steps"]["maxItems"], json!(12));
        assert_eq!(normalized["properties"]["steps"]["minItems"], json!(1));
        assert_eq!(
            normalized["properties"]["steps"]["items"]["properties"]["title"]["minLength"],
            json!(1)
        );
        assert_eq!(
            normalized["properties"]["steps"]["items"]["properties"]["title"]["maxLength"],
            json!(80)
        );
        assert_eq!(
            normalized["properties"]["steps"]["items"]["properties"]["title"]["examples"],
            json!(["Run unit tests"])
        );
    }

    #[test]
    fn a_system_instruction_leads_the_responses_input_as_a_developer_item() {
        let req = json!({
            "systemInstruction": {"parts": [{"text": "one"}, {"text": "two"}]},
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
        });
        let up = Upstream::new("openai", "gpt-6.2-sol");
        let translated = gemini_to_responses(&serde_json::to_vec(&req).unwrap(), &up).unwrap();
        let out: Value = serde_json::from_slice(&translated.body).unwrap();
        assert!(out.get("instructions").is_none());
        assert_eq!(
            out["input"][0],
            json!({"role": "developer", "content": [{"type": "input_text", "text": "one\n\ntwo"}]})
        );
        assert_eq!(out["input"][1]["role"], "user");
    }

    #[test]
    fn responses_translation_drops_temperature_when_reasoning_is_active() {
        let req = json!({
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
            "generationConfig": {"maxOutputTokens": 64, "temperature": 0.0}
        });
        let up = Upstream::new("openai", "gpt-5.6-luna");
        let translated = gemini_to_responses(&serde_json::to_vec(&req).unwrap(), &up).unwrap();
        let out: Value = serde_json::from_slice(&translated.body).unwrap();
        assert!(out.get("temperature").is_none());
        assert!(translated.dropped.contains(&"temperature".to_string()));
    }

    #[test]
    fn carried_signatures_ride_on_function_calls_in_base64_and_restore_thinking_text() {
        let up = Upstream::new("bedrock", "us.anthropic.claude-sonnet-4-6");
        let mut enc = GeminiEncoder::new(
            Wire::AnthropicMessages,
            "bedrock/claude-sonnet-4-6",
            "1".into(),
            up.clone(),
        );
        let mut sse = Vec::new();
        for ev in [
            json!({"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"First "}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"thought."}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"real_anth_sig"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Let me check /a."}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}),
            json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"Path\":\"/a\"}"}}),
            json!({"type":"content_block_stop","index":2}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":16}}),
            json!({"type":"message_stop"}),
        ] {
            sse.extend(enc.push(&ev));
        }
        sse.extend(enc.finish());
        let folded = crate::fold::gemini_response(&sse).expect("folded");
        let parts = folded["candidates"][0]["content"]["parts"]
            .as_array()
            .unwrap();
        let call_part = parts
            .iter()
            .find(|p| p.get("functionCall").is_some())
            .expect("functionCall part");
        let sig_b64 = call_part["thoughtSignature"]
            .as_str()
            .expect("signature attached to functionCall");
        // Must be valid standard base64 for Go's `google.golang.org/genai` (`agy`).
        assert!(base64::engine::general_purpose::STANDARD
            .decode(sig_b64)
            .is_ok());

        // Simulate `agy`'s Round 2 history when Claude emitted thinking -> text -> tool_use:
        // `thought` part dropped, `id` dropped, `[text, functionCall+thoughtSignature]` retained.
        let round2 = json!({
            "contents": [
                {"role": "user", "parts": [{"text": "read /a"}]},
                {"role": "model", "parts": [
                    {"text": "Let me check /a."},
                    {
                        "functionCall": {"name": "read_file", "args": {"Path": "/a"}},
                        "thoughtSignature": sig_b64
                    }
                ]},
                {"role": "user", "parts": [{
                    "functionResponse": {"name": "read_file", "response": {"output": "hi"}}
                }]}
            ]
        });
        let restored = gemini_to_anthropic(&serde_json::to_vec(&round2).unwrap(), &up).unwrap();
        let anth: Value = serde_json::from_slice(&restored.body).unwrap();
        let assistant_blocks = anth["messages"][1]["content"].as_array().unwrap();
        assert_eq!(
            assistant_blocks[0],
            json!({
                "type": "thinking",
                "thinking": "First thought.",
                "signature": "real_anth_sig"
            })
        );
        assert_eq!(
            assistant_blocks[1],
            json!({"type": "text", "text": "Let me check /a."})
        );
        assert_eq!(assistant_blocks[2]["type"], json!("tool_use"));
        assert_eq!(assistant_blocks[2]["name"], json!("read_file"));

        // Also verify a turn with no tool call (carrier on the closing empty text part)
        // restores `[thinking, text]` rather than `[text, thinking]`.
        let mut enc_final = GeminiEncoder::new(
            Wire::AnthropicMessages,
            "bedrock/claude-sonnet-4-6",
            "2".into(),
            up.clone(),
        );
        let mut sse_final = Vec::new();
        for ev in [
            json!({"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":15,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Final thought."}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"final_sig"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"All done."}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8}}),
            json!({"type":"message_stop"}),
        ] {
            sse_final.extend(enc_final.push(&ev));
        }
        sse_final.extend(enc_final.finish());
        let folded_final = crate::fold::gemini_response(&sse_final).expect("folded final");
        let closing_sig = folded_final["candidates"][0]["content"]["parts"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|p| p.get("thoughtSignature").and_then(Value::as_str))
            .expect("closing thoughtSignature");
        let turn2_history = json!({
            "contents": [
                {"role": "user", "parts": [{"text": "summarize"}]},
                {"role": "model", "parts": [
                    {"text": "All done."},
                    {"text": "", "thoughtSignature": closing_sig}
                ]},
                {"role": "user", "parts": [{"text": "thanks"}]}
            ]
        });
        let restored_final =
            gemini_to_anthropic(&serde_json::to_vec(&turn2_history).unwrap(), &up).unwrap();
        let anth_final: Value = serde_json::from_slice(&restored_final.body).unwrap();
        let final_blocks = anth_final["messages"][1]["content"].as_array().unwrap();
        assert_eq!(
            final_blocks,
            &vec![
                json!({"type": "thinking", "thinking": "Final thought.", "signature": "final_sig"}),
                json!({"type": "text", "text": "All done."}),
            ]
        );
    }

    #[test]
    fn carried_responses_reasoning_restores_before_preceding_text_and_call() {
        let up = Upstream::new("openai", "gpt-5.6-luna");
        let mut enc = GeminiEncoder::new(
            Wire::OpenaiResponses,
            "openai/gpt-5.6-luna",
            "1".into(),
            up.clone(),
        );
        let reasoning_item = json!({
            "type": "reasoning",
            "id": "rs_1",
            "summary": [],
            "encrypted_content": "enc_blob_1"
        });
        let mut sse = Vec::new();
        for ev in [
            json!({"type":"response.created","response":{"id":"resp_1"}}),
            json!({"type":"response.output_item.done","output_index":0,"item":reasoning_item}),
            json!({"type":"response.output_text.delta","delta":"Checking /a."}),
            json!({"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","call_id":"call_1","name":"read_file","arguments":"{\"Path\":\"/a\"}"}}),
            json!({"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":10,"output_tokens":12,"output_tokens_details":{"reasoning_tokens":5}}}}),
        ] {
            sse.extend(enc.push(&ev));
        }
        sse.extend(enc.finish());
        let folded = crate::fold::gemini_response(&sse).expect("folded");
        let sig_b64 = folded["candidates"][0]["content"]["parts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p.get("functionCall").is_some())
            .and_then(|p| p.get("thoughtSignature").and_then(Value::as_str))
            .expect("signature attached to functionCall");

        let round2 = json!({
            "contents": [
                {"role": "user", "parts": [{"text": "read /a"}]},
                {"role": "model", "parts": [
                    {"text": "Checking /a."},
                    {
                        "functionCall": {"name": "read_file", "args": {"Path": "/a"}},
                        "thoughtSignature": sig_b64
                    }
                ]},
                {"role": "user", "parts": [{
                    "functionResponse": {"name": "read_file", "response": {"output": "hi"}}
                }]}
            ]
        });
        let restored = gemini_to_responses(&serde_json::to_vec(&round2).unwrap(), &up).unwrap();
        let resp_req: Value = serde_json::from_slice(&restored.body).unwrap();
        let items = resp_req["input"].as_array().unwrap();
        assert_eq!(items[1], reasoning_item);
        assert_eq!(items[2]["role"], json!("assistant"));
        assert_eq!(items[2]["content"][0]["text"], json!("Checking /a."));
        assert_eq!(items[3]["type"], json!("function_call"));
        assert_eq!(items[3]["name"], json!("read_file"));
    }

    #[test]
    fn a_carried_signature_never_reaches_a_gemini_chat_upstream() {
        // agy writes a carrier back base64-encoded, not as raw `tuneloop:`
        // text. To Gemini it is a corrupted signature; the call in this turn
        // takes the stand-in instead.
        let carrier = base64::engine::general_purpose::STANDARD.encode(
            r#"tuneloop:anthropic:{"provider":"bedrock","model":"us.anthropic.claude-opus-5-5","signature":"EqQB","thinking":"plan"}"#,
        );
        let body = json!({
            "contents": [
                {"role": "user", "parts": [{"text": "read /a"}]},
                {"role": "model", "parts": [{
                    "functionCall": {"name": "read_file", "args": {"Path": "/a"}},
                    "thoughtSignature": carrier
                }]},
                {"role": "user", "parts": [{
                    "functionResponse": {"name": "read_file", "response": {"output": "hi"}}
                }]}
            ]
        });
        let translated =
            gemini_to_chat_completions(&serde_json::to_vec(&body).unwrap(), "gemini-4-neon")
                .unwrap();
        let out: Value = serde_json::from_slice(&translated.body).unwrap();
        let call = out["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|m| m.get("tool_calls"))
            .expect("the call is carried")[0]
            .clone();
        assert_eq!(
            call["extra_content"]["google"]["thought_signature"],
            json!("skip_thought_signature_validator")
        );
    }
}
