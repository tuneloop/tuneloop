//! The Responses format, as items: a request's `input` and a reply's
//! `output` are lists of the same item types, so the reader and the decoder
//! for this format share one conversion.
//!
//! The format is finer-grained than Messages: one reply is several items --
//! reasoning, text, each tool call -- and one round of tool results is one
//! item per call. Items are grouped back into the messages they amount to, a
//! reply's into one assistant message and a round's results into one user
//! message, so a history and the replies placed in it line up message for
//! message, as they do on the other format.

use serde_json::Value;

use super::attachment::{self, Kind};
use super::model::ContentBlock;
use super::{Item, Role};
use crate::turn::codex_user_goal;

/// Provider-held state a request leans on, so its `input` is only what is
/// new. Neither is used by any client seen through the gateway, and either may
/// be; see docs/internal/session-analytics.md, E2.
#[derive(Debug, Clone, PartialEq)]
pub enum Continues {
    /// The reply with this id, and everything before it.
    Response(String),
    /// A conversation the provider keeps.
    Conversation(String),
}

/// A request's history, or `None` for a body that has none.
pub fn history(request: &Value) -> Option<Vec<Item>> {
    let mut items = Vec::new();
    if let Some(text) = request.get("instructions").and_then(Value::as_str) {
        items.push(context(text));
    }
    match request.get("input")? {
        Value::String(text) => items.push(Item {
            role: Role::User,
            blocks: vec![ContentBlock::Text { text: text.clone() }],
        }),
        Value::Array(input) => items.extend(grouped(input)),
        _ => return None,
    }
    Some(items)
}

pub fn continues(request: &Value) -> Option<Continues> {
    if let Some(id) = request.get("previous_response_id").and_then(Value::as_str) {
        return Some(Continues::Response(id.to_string()));
    }
    let conversation = request.get("conversation")?;
    conversation
        .as_str()
        .or_else(|| conversation.get("id").and_then(Value::as_str))
        .map(|id| Continues::Conversation(id.to_string()))
}

/// A reply's output items as the one assistant message they amount to.
pub fn reply(output: &[Value]) -> Option<Item> {
    let mut items = grouped(output).into_iter();
    let first = items.next()?;
    // Everything a reply produces is the assistant's; a second item could only
    // come from a shape this does not read, which is folded in, not dropped.
    Some(items.fold(first, |mut reply, more| {
        reply.blocks.extend(more.blocks);
        reply
    }))
}

/// Which side of the conversation an item is on, and what it carries.
enum Part {
    Assistant(Vec<ContentBlock>),
    /// One tool call's output.
    Result(ContentBlock),
    Message(Item),
}

fn grouped(items: &[Value]) -> Vec<Item> {
    let mut out: Vec<Item> = Vec::new();
    for part in items.iter().filter_map(part) {
        let last = out.last_mut();
        match (part, last) {
            (Part::Assistant(blocks), Some(last)) if last.role == Role::Assistant => {
                last.blocks.extend(blocks)
            }
            (Part::Assistant(blocks), _) => out.push(Item {
                role: Role::Assistant,
                blocks,
            }),
            (Part::Result(block), Some(last)) if is_results(last) => last.blocks.push(block),
            (Part::Result(block), _) => out.push(Item {
                role: Role::User,
                blocks: vec![block],
            }),
            (Part::Message(item), _) => out.push(item),
        }
    }
    out
}

fn is_results(item: &Item) -> bool {
    item.role == Role::User
        && !item.blocks.is_empty()
        && item
            .blocks
            .iter()
            .all(|b| matches!(b, ContentBlock::ToolResult { .. }))
}

fn part(item: &Value) -> Option<Part> {
    let text = |key: &str| {
        item.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let call = |name: String, input: Value| {
        Some(Part::Assistant(vec![ContentBlock::ToolUse {
            id: text("call_id"),
            name,
            input,
        }]))
    };
    match item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
    {
        "message" => message(item),
        "reasoning" => {
            let summary = item
                .get("summary")
                .and_then(Value::as_array)
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(|p| p.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            Some(Part::Assistant(vec![ContentBlock::Thinking {
                text: summary,
            }]))
        }
        "function_call" => {
            // An MCP tool arrives as a bare name in an `mcp__<server>`
            // namespace; Claude Code's `mcp__<server>__<tool>` is the name both
            // harnesses then share, as enterprise rebuilds it.
            let name = match item.get("namespace").and_then(Value::as_str) {
                Some(namespace) if namespace.starts_with("mcp__") => {
                    format!("{namespace}__{}", text("name"))
                }
                _ => text("name"),
            };
            let arguments = item.get("arguments").cloned().unwrap_or(Value::Null);
            let input = match &arguments {
                Value::String(raw) => {
                    serde_json::from_str(raw).unwrap_or_else(|_| serde_json::json!({ "_raw": raw }))
                }
                _ => arguments,
            };
            call(name, input)
        }
        "custom_tool_call" => call(
            text("name"),
            item.get("input").cloned().unwrap_or(Value::Null),
        ),
        "tool_search_call" => call(
            "tool_search".to_string(),
            item.get("arguments").cloned().unwrap_or(Value::Null),
        ),
        "function_call_output" | "custom_tool_call_output" | "tool_search_output" => {
            Some(Part::Result(ContentBlock::ToolResult {
                tool_use_id: text("call_id"),
                is_error: false,
                content: item
                    .get("output")
                    .or_else(|| item.get("tools"))
                    .cloned()
                    .unwrap_or(Value::Null),
            }))
        }
        // `additional_tools` declares tools; anything else is not read yet.
        _ => None,
    }
}

fn message(item: &Value) -> Option<Part> {
    let text = match item.get("content")? {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let block = |text: &str| ContentBlock::Text {
        text: text.to_string(),
    };
    // The images and files it carries, after its text, in the order sent.
    let attached: Vec<ContentBlock> = match item.get("content") {
        Some(Value::Array(parts)) => parts.iter().filter_map(attached).collect(),
        _ => Vec::new(),
    };
    let user = |text: &str| {
        Some(Part::Message(Item {
            role: Role::User,
            blocks: std::iter::once(block(text))
                .chain(attached.iter().cloned())
                .collect(),
        }))
    };
    match item.get("role")?.as_str()? {
        "assistant" => Some(Part::Assistant(vec![block(&text)])),
        "user" => match codex_user_goal(&text) {
            // `/goal` sends no message of its own: what the developer did is
            // in the block Codex declares it in.
            Some(goal) => user(goal),
            None if !injected(&text) => user(&text),
            // What the agent injects in the user's role: the environment,
            // AGENTS.md, a skill's body, its own goal instructions.
            None => Some(Part::Message(context(&text))),
        },
        // `developer` and `system` messages.
        _ => Some(Part::Message(context(&text))),
    }
}

/// An `input_image` or `input_file` part as its marker. Its bytes are in a
/// `data:` URL (`image_url`, `file_data`); a URL or a `file_id` holds none.
fn attached(part: &Value) -> Option<ContentBlock> {
    let (kind, url) = match part.get("type")?.as_str()? {
        "input_image" => (Kind::Image, part.get("image_url")),
        "input_file" => (Kind::Document, part.get("file_data")),
        _ => return None,
    };
    let held = url.and_then(Value::as_str).and_then(attachment::data_url);
    Some(match held {
        Some((media_type, bytes)) => attachment::marker(kind, media_type, Some(&bytes)),
        None => attachment::marker(kind, None, None),
    })
}

fn context(text: &str) -> Item {
    Item {
        role: Role::Context,
        blocks: vec![ContentBlock::Text {
            text: text.to_string(),
        }],
    }
}

/// Text Codex puts in the user's role that nobody typed. Enterprise tells
/// these apart by Codex's echo of each real prompt, which is in the transcript
/// and not on the wire; what the wire has is their shape: a tagged envelope
/// (`<environment_context>`, `<user_instructions>`, `<skill>`,
/// `<subagent_notification>`) or the AGENTS.md heading.
fn injected(text: &str) -> bool {
    let text = text.trim();
    if text.starts_with("# AGENTS.md instructions") {
        return true;
    }
    let Some(tag) = text.strip_prefix('<') else {
        return false;
    };
    let name: String = tag
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    !name.is_empty() && text.ends_with(&format!("</{name}>"))
}

/// What a reply amounts to: its id, the model it names, and its items.
pub struct Folded {
    pub id: Option<String>,
    pub model: Option<String>,
    pub output: Vec<Value>,
}

/// A reply as one body: the `response` object a non-streamed request gets.
pub fn body(response: &Value) -> Option<Folded> {
    if response.get("object").and_then(Value::as_str) != Some("response") {
        return None;
    }
    Some(Folded {
        id: response
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string),
        model: response
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string),
        output: response.get("output")?.as_array()?.clone(),
    })
}

/// The reply a stream amounts to: the items it finished, in order, provided
/// the stream ended in an answer. `None` for a stream that failed or stopped.
///
/// The items are read from each `response.output_item.done`, not from the
/// closing event: OpenAI's own stream repeats them there, and the gateway's
/// encoder, which a translated reply comes through, closes with none.
pub fn folded(sse: &[u8]) -> Option<Folded> {
    let mut id = None;
    let mut model = None;
    let mut items: Vec<(u64, Value)> = Vec::new();
    let mut ended = false;
    for line in sse.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(payload) = line.strip_prefix(b"data:") else {
            continue;
        };
        let Ok(event) = serde_json::from_slice::<Value>(payload.trim_ascii()) else {
            continue;
        };
        match event.get("type").and_then(Value::as_str) {
            Some("response.created") | Some("response.in_progress") => {
                id = id.or_else(|| response_id(&event));
            }
            Some("response.output_item.done") => {
                let index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(items.len() as u64);
                if let Some(item) = event.get("item") {
                    items.push((index, item.clone()));
                }
            }
            Some("response.completed") | Some("response.incomplete") => {
                id = id.or_else(|| response_id(&event));
                model = event
                    .get("response")
                    .and_then(|r| r.get("model"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                ended = true;
            }
            Some("response.failed") | Some("error") => return None,
            _ => {}
        }
    }
    items.sort_by_key(|(index, _)| *index);
    ended.then(|| Folded {
        id,
        model,
        output: items.into_iter().map(|(_, item)| item).collect(),
    })
}

fn response_id(event: &Value) -> Option<String> {
    event
        .get("response")?
        .get("id")?
        .as_str()
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use serde_json::json;

    use super::*;
    use crate::blob::digest_of;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n a screenshot";
    const PDF: &[u8] = b"%PDF-1.7 a spec";

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn an_image_or_a_file_the_developer_sent_is_a_marker_without_its_bytes() {
        let request = json!({"input": [{"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": "what's happening here?\n\n[Image #1]"},
            {"type": "input_image", "image_url": format!("data:image/png;base64,{}", b64(PNG))},
            {"type": "input_file", "filename": "spec.pdf", "file_data": format!("data:application/pdf;base64,{}", b64(PDF))},
            {"type": "input_image", "image_url": "https://example.com/a.png"},
        ]}]});
        let items = history(&request).unwrap();
        assert_eq!(
            items[0].blocks,
            [
                ContentBlock::Text {
                    text: "what's happening here?\n\n[Image #1]".into()
                },
                ContentBlock::Image {
                    media_type: Some("image/png".into()),
                    sha256: Some(digest_of(PNG).as_str().into()),
                },
                ContentBlock::Document {
                    media_type: Some("application/pdf".into()),
                    sha256: Some(digest_of(PDF).as_str().into()),
                },
                ContentBlock::Image {
                    media_type: None,
                    sha256: None,
                },
            ]
        );
        let stored = serde_json::to_string(&items[0].blocks).unwrap();
        assert!(
            !stored.contains(&b64(PNG)) && !stored.contains(&b64(PDF)),
            "{stored}"
        );
    }
}
