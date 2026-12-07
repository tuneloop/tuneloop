//! Layer 2: a stored request, read into the conversation it carries.
//!
//! Capture stores a request as the client sent it, after remedies and before
//! any translation (`migrations/025_remedies_applied.sql`), so there is one
//! reader per client format, whoever the provider was.

use serde_json::Value;

use super::responses::{self, Continues};
use super::{gemini, messages, Item, RebuildError, Turn};
use crate::config::Wire;

pub struct Request {
    /// The conversation so far, as the client sent it -- or, when
    /// `continues` is set, only what is new since the state it names.
    pub history: Vec<Item>,
    pub continues: Option<Continues>,
    /// The agent's own call rather than the conversation, read from the body.
    ///
    /// The stored tag is not enough: rows captured before the turn reader
    /// recognised a side call's tool loop tag it as the main thread's
    /// continuation, and a request refused before it was read has no tag.
    pub side_call: bool,
}

pub fn request(turn: &Turn) -> Result<Request, RebuildError> {
    let wire = match turn.client() {
        Some(
            wire @ (Wire::AnthropicMessages | Wire::OpenaiResponses | Wire::GeminiGenerateContent),
        ) => wire,
        _ => {
            return Err(RebuildError::UnsupportedRequest {
                inbound: turn.inbound_protocol.clone(),
            })
        }
    };
    let body: Value =
        serde_json::from_slice(&turn.request_body).map_err(|_| RebuildError::BadRequestBody)?;
    let (history, continues) = match wire {
        Wire::OpenaiResponses => (responses::history(&body), responses::continues(&body)),
        Wire::GeminiGenerateContent => (gemini::history(&body), None),
        _ => (messages::history(&body), None),
    };
    // Codex says in its metadata header which thread a request is on, and
    // the turn reader reads it there.
    let header = |name: &str| turn.request_headers.get(name).and_then(Value::as_str);
    let side_call = matches!(
        crate::turn::read_of(wire, header, &body).turn,
        crate::turn::Turn::Harness(prompt) if prompt.is_side_call()
    );
    Ok(Request {
        history: history.ok_or(RebuildError::BadRequestBody)?,
        continues,
        side_call,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::model::ContentBlock;
    use crate::session::Role;
    use bytes::Bytes;
    use serde_json::{json, Value};

    fn codex(body: Value) -> Turn {
        Turn {
            inbound_protocol: "openai_responses".into(),
            request_body: Bytes::from(body.to_string()),
            ..Default::default()
        }
    }

    /// One reply is several items and one round of results is one per call;
    /// grouped back, a Responses history reads message for message like a
    /// Messages one. What Codex injects in the user's role is context.
    #[test]
    fn a_responses_history_is_grouped_into_the_messages_it_amounts_to() {
        let request = request(&codex(json!({"model": "gpt-6.1-sol", "store": false, "input": [
            {"type": "additional_tools", "tools": []},
            {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "You are Codex."}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>"}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "fix the build"}]},
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "look first"}], "encrypted_content": "x"},
            {"type": "custom_tool_call", "call_id": "c1", "name": "exec", "input": "await tools.exec_command({cmd: 'ls'})"},
            {"type": "function_call", "call_id": "c2", "name": "read", "namespace": "mcp__files", "arguments": "{\"path\":\"a.rs\"}"},
            {"type": "custom_tool_call_output", "call_id": "c1", "output": "ok"},
            {"type": "function_call_output", "call_id": "c2", "output": "fn a() {}"},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Fixed."}]}
        ]})))
        .unwrap();

        let roles: Vec<Role> = request.history.iter().map(|i| i.role).collect();
        assert_eq!(
            roles,
            [
                Role::Context,
                Role::Context,
                Role::User,
                Role::Assistant,
                Role::User,
                Role::Assistant
            ]
        );
        assert_eq!(
            request.history[3].blocks,
            [
                ContentBlock::Thinking {
                    text: "look first".into()
                },
                ContentBlock::ToolUse {
                    id: "c1".into(),
                    name: "exec".into(),
                    input: json!("await tools.exec_command({cmd: 'ls'})")
                },
                ContentBlock::ToolUse {
                    id: "c2".into(),
                    name: "mcp__files__read".into(),
                    input: json!({"path": "a.rs"})
                },
            ]
        );
        assert_eq!(
            request.history[4].blocks.len(),
            2,
            "one message for the round"
        );
        assert_eq!(request.continues, None);
    }

    /// `/goal` sends no message of its own. Codex says what the developer did
    /// in a `user_goal` block -- at a session's start, ahead of everything
    /// else -- and follows it with its continuation prompt, which nobody typed.
    #[test]
    fn a_codex_goal_is_what_the_developer_asked() {
        let message = |text: &str| json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]});
        let request = request(&codex(json!({"model": "gpt-6.1-sol", "input": [
            message("<codex_internal_context source=\"user_goal\">\nUser set the goal: \"fix the flaky writer test\"\nUser set goal status: \"active\".\n</codex_internal_context>"),
            {"type": "additional_tools", "tools": []},
            {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "You are Codex."}]},
            message("<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>"),
            message("<codex_internal_context source=\"goal\">\nContinue working toward the active thread goal.\n\n<objective>\nfix the flaky writer test\n</objective>\n</codex_internal_context>"),
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Done."}]},
            message("<codex_internal_context source=\"user_goal\">\nUser cleared the goal.\n</codex_internal_context>"),
        ]})))
        .unwrap();

        let asked: Vec<&[ContentBlock]> = request
            .history
            .iter()
            .filter(|item| item.role == Role::User)
            .map(|item| item.blocks.as_slice())
            .collect();
        let text = |text: &str| vec![ContentBlock::Text { text: text.into() }];
        assert_eq!(
            asked,
            [
                text("User set the goal: \"fix the flaky writer test\"\nUser set goal status: \"active\"."),
                text("User cleared the goal."),
            ]
        );
    }

    /// Rows from before the format names settled record `anthropic` for a
    /// request to `/v1/responses`. The path is what the gateway routed on.
    #[test]
    fn the_path_says_what_format_a_request_is_in() {
        let mut turn = codex(json!({"model": "gpt-6.1-sol", "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}
        ]}));
        turn.inbound_protocol = "anthropic".into();
        turn.path = "/v1/responses".into();
        let request = request(&turn).unwrap();
        assert_eq!(request.history.len(), 1);
        assert_eq!(request.history[0].role, Role::User);
    }

    #[test]
    fn a_chained_request_says_what_it_continues() {
        let after = request(&codex(
            json!({"previous_response_id": "resp_9", "input": []}),
        ))
        .unwrap();
        assert_eq!(after.continues, Some(Continues::Response("resp_9".into())));
        let kept = request(&codex(
            json!({"conversation": {"id": "conv_1"}, "input": []}),
        ))
        .unwrap();
        assert_eq!(
            kept.continues,
            Some(Continues::Conversation("conv_1".into()))
        );
    }
}
