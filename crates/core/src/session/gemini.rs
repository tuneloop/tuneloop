//! The Gemini `v1beta` (`GenerateContentRequest` / `GenerateContentResponse`)
//! format, as session [`Item`]s for request reading and reply decoding.

use std::collections::VecDeque;

use serde_json::{json, Value};

use super::attachment::{self, Kind};
use super::model::ContentBlock;
use super::{Item, Role};

/// Read a Gemini `GenerateContentRequest`'s `contents[]` into [`Item`]s.
pub fn history(request: &Value) -> Option<Vec<Item>> {
    let contents = request.get("contents")?.as_array()?;
    let conv_id = crate::gemini::antigravity_conversation_id(request);
    let is_subagent =
        crate::gemini::antigravity_subagent_parent_id(request, conv_id.as_deref()).is_some();

    let mut items = Vec::new();
    let mut pending_calls: VecDeque<(String, String)> = VecDeque::new();

    for (turn_idx, entry) in contents.iter().enumerate() {
        let role_str = entry.get("role").and_then(Value::as_str).unwrap_or("user");
        let Some(parts) = entry.get("parts").and_then(Value::as_array) else {
            continue;
        };

        if role_str == "model" {
            let blocks = model_blocks(parts, turn_idx, Some(&mut pending_calls));
            if !blocks.is_empty() {
                items.push(Item {
                    role: Role::Assistant,
                    blocks,
                });
            }
            continue;
        }

        // User-role entry: may hold `<CONTEXT_SUMMARY>`, `<USER_REQUEST>`,
        // `<SYSTEM_MESSAGE>`, `functionResponse`, and `inlineData`.
        let mut blocks = Vec::new();
        for part in parts {
            if let Some(resp) = part
                .get("functionResponse")
                .or_else(|| part.get("function_response"))
            {
                let tool_use_id = match_response_id(resp, &mut pending_calls);
                let payload = resp.get("response").cloned().unwrap_or(Value::Null);
                let is_error = payload
                    .as_object()
                    .and_then(|m| m.get("error"))
                    .is_some_and(|e| !e.is_null() && e != "");
                let content = extract_response_content(&payload);
                blocks.push(ContentBlock::ToolResult {
                    tool_use_id,
                    is_error,
                    content,
                });
                continue;
            }

            if let Some(inline) = part.get("inlineData").or_else(|| part.get("inline_data")) {
                blocks.push(inline_attachment(inline));
                continue;
            }

            if let Some(raw_text) = part.get("text").and_then(Value::as_str) {
                let trimmed = raw_text.trim();
                if trimmed.starts_with("<CONTEXT_SUMMARY>") {
                    if !blocks.is_empty() {
                        items.push(Item {
                            role: Role::User,
                            blocks: std::mem::take(&mut blocks),
                        });
                    }
                    items.push(Item {
                        role: Role::Context,
                        blocks: vec![ContentBlock::Text {
                            text: trimmed.to_string(),
                        }],
                    });
                    continue;
                }

                if turn_idx == 0 && is_subagent {
                    if let Some(briefing) = crate::gemini::unwrap_subagent_briefing(raw_text) {
                        blocks.push(ContentBlock::Text { text: briefing });
                        continue;
                    }
                }

                if let Some(unwrapped) = crate::gemini::unwrap_user_request(raw_text) {
                    if !unwrapped.is_empty() {
                        blocks.push(ContentBlock::Text { text: unwrapped });
                    }
                    continue;
                }

                if !raw_text.is_empty() {
                    blocks.push(ContentBlock::Text {
                        text: raw_text.to_string(),
                    });
                }
            }
        }

        if !blocks.is_empty() {
            items.push(Item {
                role: Role::User,
                blocks,
            });
        }
    }

    Some(items)
}

/// Number of `contents[]` entries in a stored Gemini request body, used as the
/// deterministic `turn_idx` for a reply whose `functionCall` omits `id`.
pub fn request_contents_len(request_body: &[u8]) -> usize {
    serde_json::from_slice::<Value>(request_body)
        .ok()
        .and_then(|v| v.get("contents").and_then(Value::as_array).map(Vec::len))
        .unwrap_or(0)
}

/// Convert a folded Gemini `GenerateContentResponse` into an assistant [`Item`].
pub fn reply_item(response: &Value, turn_idx: usize) -> Option<Item> {
    let parts = response
        .get("candidates")?
        .as_array()?
        .first()?
        .get("content")?
        .get("parts")?
        .as_array()?;
    let blocks = model_blocks(parts, turn_idx, None);
    Some(Item {
        role: Role::Assistant,
        blocks,
    })
}

fn model_blocks(
    parts: &[Value],
    turn_idx: usize,
    mut pending: Option<&mut VecDeque<(String, String)>>,
) -> Vec<ContentBlock> {
    let mut blocks = Vec::new();
    let mut call_idx = 0usize;

    for part in parts {
        if part.get("thought").and_then(Value::as_bool) == Some(true) {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    blocks.push(ContentBlock::Thinking {
                        text: text.to_string(),
                    });
                }
            }
            continue;
        }

        if let Some(call) = part
            .get("functionCall")
            .or_else(|| part.get("function_call"))
        {
            let name = call
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let id = call
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_{turn_idx}_{call_idx}"));
            call_idx += 1;
            if let Some(queue) = pending.as_deref_mut() {
                queue.push_back((name.clone(), id.clone()));
            }
            let input = call.get("args").cloned().unwrap_or_else(|| json!({}));
            blocks.push(ContentBlock::ToolUse { id, name, input });
            continue;
        }

        if let Some(text) = part.get("text").and_then(Value::as_str) {
            if !text.is_empty() {
                blocks.push(ContentBlock::Text {
                    text: text.to_string(),
                });
            }
        }
    }

    blocks
}

fn match_response_id(resp: &Value, pending: &mut VecDeque<(String, String)>) -> String {
    if let Some(explicit) = resp
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        if let Some(pos) = pending.iter().position(|(_, id)| id == explicit) {
            pending.remove(pos);
        }
        return explicit.to_string();
    }
    let name = resp.get("name").and_then(Value::as_str).unwrap_or("");
    if let Some(pos) = pending.iter().position(|(n, _)| n == name) {
        return pending.remove(pos).unwrap().1;
    }
    if let Some((_, id)) = pending.pop_front() {
        return id;
    }
    format!("call_{name}")
}

fn extract_response_content(payload: &Value) -> Value {
    if let Some(map) = payload.as_object() {
        if map.len() == 1 {
            if let Some(out) = map.get("output").or_else(|| map.get("result")) {
                if out.is_string() {
                    return out.clone();
                }
            }
        }
    }
    payload.clone()
}

fn inline_attachment(inline: &Value) -> ContentBlock {
    let mime = inline
        .get("mimeType")
        .or_else(|| inline.get("mime_type"))
        .and_then(Value::as_str);
    let data = inline.get("data").and_then(Value::as_str);
    let bytes = data.and_then(attachment::base64);
    let kind = if mime.is_some_and(|m| m.starts_with("image/")) {
        Kind::Image
    } else {
        Kind::Document
    };
    attachment::marker(kind, mime, bytes.as_deref())
}
