//! The Messages format, as items: a request's `messages` and a reply's
//! `content` are the same shape, so the reader and the decoder for this
//! format share one conversion.

use serde_json::Value;

use super::model::ContentBlock;
use super::{Item, Role};

/// The format's names, on either side. `anthropic` is the spelling on rows
/// captured before the rename to `anthropic_messages`.
const SPELLINGS: &[&str] = &["anthropic", "anthropic_messages"];

pub fn is_messages(name: &str) -> bool {
    SPELLINGS.contains(&name)
}

/// A request's history, or `None` for a body that has none.
///
/// `system`-role entries are left out. Claude Code adds notes to what it sends
/// (the `mid-conversation-system` beta), and a note in one request need not be
/// in the next; a note is not a turn, and counted as one it would shift every
/// position assembly aligns by.
pub fn history(request: &Value) -> Option<Vec<Item>> {
    let messages = request.get("messages")?.as_array()?;
    Some(messages.iter().filter_map(item).collect())
}

/// One message as an item. `None` for a role that is not a turn, or a shape
/// this does not read.
pub fn item(message: &Value) -> Option<Item> {
    let role = match message.get("role")?.as_str()? {
        "user" => Role::User,
        "assistant" => Role::Assistant,
        _ => return None,
    };
    let blocks = match message.get("content")? {
        Value::String(text) => vec![ContentBlock::Text { text: text.clone() }],
        Value::Array(parts) => parts.iter().filter_map(block).collect(),
        _ => return None,
    };
    Some(Item { role, blocks })
}

fn block(part: &Value) -> Option<ContentBlock> {
    let text = |key: &str| {
        part.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    match part.get("type")?.as_str()? {
        "text" => Some(ContentBlock::Text { text: text("text") }),
        "thinking" => Some(ContentBlock::Thinking {
            text: text("thinking"),
        }),
        "tool_use" => Some(ContentBlock::ToolUse {
            id: part.get("id")?.as_str()?.to_string(),
            name: text("name"),
            input: part.get("input").cloned().unwrap_or(Value::Null),
        }),
        "tool_result" => Some(ContentBlock::ToolResult {
            tool_use_id: part.get("tool_use_id")?.as_str()?.to_string(),
            is_error: part
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            content: part.get("content").cloned().unwrap_or(Value::Null),
        }),
        _ => None,
    }
}
