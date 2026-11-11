//! The Messages format, as items: a request's `messages` and a reply's
//! `content` are the same shape, so the reader and the decoder for this
//! format share one conversion.

use serde_json::Value;

use super::attachment::{self, Kind};
use super::model::ContentBlock;
use super::{Item, Role};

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
        "image" => Some(attached(Kind::Image, part)),
        "document" => Some(attached(Kind::Document, part)),
        _ => None,
    }
}

/// An image or a document block as its marker. Its bytes are in a `base64`
/// source, or a document's `text` one; a `url` or `file` source holds none.
fn attached(kind: Kind, part: &Value) -> ContentBlock {
    let source = part.get("source");
    let field = |key: &str| source.and_then(|s| s.get(key)).and_then(Value::as_str);
    let bytes = match field("type") {
        Some("base64") => field("data").and_then(attachment::base64),
        Some("text") => field("data").map(|text| text.as_bytes().to_vec()),
        _ => None,
    };
    attachment::marker(kind, field("media_type"), bytes.as_deref())
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use serde_json::json;

    use super::*;
    use crate::blob::digest_of;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n a screenshot";

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn an_image_the_developer_sent_is_a_marker_without_its_bytes() {
        let message = json!({"role": "user", "content": [
            {"type": "text", "text": "what's this error?\n\n[Image #1]"},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64(PNG)}},
        ]});
        let item = item(&message).unwrap();
        assert_eq!(
            item.blocks[1..],
            [ContentBlock::Image {
                media_type: Some("image/png".into()),
                sha256: Some(digest_of(PNG).as_str().into()),
            }]
        );
        let stored = serde_json::to_string(&item.blocks).unwrap();
        assert!(!stored.contains(&b64(PNG)), "{stored}");
        assert!(
            stored.contains(r#"{"type":"image","mediaType":"image/png","sha256":""#),
            "{stored}"
        );
    }
}
