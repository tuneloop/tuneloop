//! An imported session's turns, as its document declares them
//! (docs/internal/local-session-import.md, "Turns are named, not requests").
//!
//! A session the control plane imported from a transcript has no request rows,
//! so only its document says where its turns open: each message the developer
//! sent carries its turn's id (`requestId`, the id of the turn's first such
//! message) and whose turn it is (`turnKind`). `router labels` classifies each
//! such turn with the classifier captured turns are labelled with, and reads
//! it the same way: [`conversation`] lays the turn out as the request that
//! opened it would have carried it, in the Messages format, and
//! [`crate::classify::extract`] reads that. So a label means the same thing on
//! either path, and the extraction's rules stay in one place.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{json, Value};

use super::model::{ContentBlock, Event};

/// A turn an imported document declares: the message that opens it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opener {
    /// The turn's id: its first message's, as the harness named it. Unique
    /// within its session only, since pi's, OpenCode's and Codex's ids need
    /// not be unique beyond it.
    pub request_id: String,
    /// `user` or `subagent`, as `requests.turn_kind` names them.
    pub kind: String,
    /// The subagent whose thread it is on; `None` on the main thread.
    pub agent_id: Option<String>,
}

/// What of a stored document this reads: its events. The rest is for the
/// readers downstream, and is not parsed here.
#[derive(Deserialize)]
struct Document {
    events: Vec<Event>,
}

/// A stored document's events: `session_blobs.gz`, ungzipped and read.
pub fn events_of(gz: &[u8]) -> Result<Vec<Event>, serde_json::Error> {
    let document: Document = serde_json::from_reader(flate2::read::GzDecoder::new(gz))?;
    Ok(document.events)
}

/// The kinds a turn opens with, as `requests.turn_kind` names them.
const OPENS: [&str; 2] = ["user", "subagent"];

/// Where a thread's history begins again: the request after it carries a
/// compaction's summary, or nothing, in place of what came before.
const RESTARTS: [&str; 3] = ["compact_boundary", "history_break", "history_gap"];

/// Every turn the document declares, in order, once each: a user message
/// naming its turn and the kind it opens. The messages the developer sent
/// before the agent answered are one turn, named by and opened at the first.
pub fn openers(events: &[Event]) -> Vec<Opener> {
    let mut seen = HashSet::new();
    events
        .iter()
        .filter_map(|event| {
            let Event::User(message) = event else {
                return None;
            };
            let (id, kind) = (message.request_id.as_ref()?, message.turn_kind.as_ref()?);
            (OPENS.contains(&kind.as_str()) && seen.insert(id.clone())).then(|| Opener {
                request_id: id.clone(),
                kind: kind.clone(),
                agent_id: message.agent_id.clone(),
            })
        })
        .collect()
}

/// The conversation as the request that opened `opener`'s turn carried it, as
/// a Messages body: what [`crate::classify::extract`] reads a captured opener
/// from.
///
/// - **Its own thread:** the main thread's events, or that subagent's, as
///   each thread's requests carry only its own.
/// - **From the last restart before it** ([`RESTARTS`]): after a compaction
///   the next request carries the summary, not what it summarised.
/// - **Without what a rewind left** (`abandoned`): that branch is not the
///   history the turn after it followed. A turn on such a branch keeps its
///   own messages, since its captured row would be labelled too.
/// - **Through the turn's last message:** what the developer sent before the
///   agent answered went out in the request that was answered.
///
/// No system events. Messages extraction reads a `system` message only as an
/// `@`-mention's expansion, which a transcript's document doesn't keep.
pub fn conversation(events: &[Event], opener: &Opener) -> Value {
    let on_thread = |event: &Event| agent_of(event) == opener.agent_id.as_deref();
    let in_turn = |event: &Event| match event {
        Event::User(message) => message.request_id.as_deref() == Some(&opener.request_id),
        _ => false,
    };
    let Some(last) = events
        .iter()
        .rposition(|event| on_thread(event) && in_turn(event))
    else {
        return json!({ "messages": [] });
    };
    let mut messages = Vec::new();
    for event in events[..=last].iter().filter(|event| on_thread(event)) {
        if abandoned(event) && !in_turn(event) {
            continue;
        }
        match event {
            Event::System(mark) => {
                if mark
                    .subtype
                    .as_deref()
                    .is_some_and(|subtype| RESTARTS.contains(&subtype))
                {
                    messages.clear();
                }
            }
            Event::User(message) => {
                messages.push(json!({ "role": "user", "content": content(&message.blocks) }));
            }
            Event::Assistant(message) => {
                messages.push(json!({ "role": "assistant", "content": content(&message.blocks) }));
            }
        }
    }
    json!({ "messages": messages })
}

fn agent_of(event: &Event) -> Option<&str> {
    match event {
        Event::User(message) => message.agent_id.as_deref(),
        Event::Assistant(message) => message.agent_id.as_deref(),
        Event::System(mark) => mark.agent_id.as_deref(),
    }
}

fn abandoned(event: &Event) -> bool {
    match event {
        Event::User(message) => message.abandoned,
        Event::Assistant(message) => message.abandoned,
        Event::System(mark) => mark.abandoned,
    }
}

/// A message's blocks as the Messages format spells them: the inverse of the
/// rebuild's reading (`messages::item`). An image or a file goes without its
/// bytes, which the document doesn't keep.
fn content(blocks: &[ContentBlock]) -> Vec<Value> {
    blocks
        .iter()
        .map(|block| match block {
            ContentBlock::Text { text } => json!({ "type": "text", "text": text }),
            ContentBlock::Thinking { text } => json!({ "type": "thinking", "thinking": text }),
            ContentBlock::ToolUse { id, name, input } => {
                json!({ "type": "tool_use", "id": id, "name": name, "input": input })
            }
            ContentBlock::ToolResult {
                tool_use_id,
                is_error,
                content,
            } => json!({
                "type": "tool_result",
                "tool_use_id": tool_use_id,
                "is_error": is_error,
                "content": content,
            }),
            ContentBlock::Image { .. } => json!({ "type": "image" }),
            ContentBlock::Document { .. } => json!({ "type": "document" }),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::classify::extract;
    use crate::config::Wire;
    use crate::session::model::{
        AssistantMessage, ContentBlock, SystemEvent, TokenUsage, UserMessage,
    };
    use serde_json::json;

    fn text(text: &str) -> ContentBlock {
        ContentBlock::Text {
            text: text.to_string(),
        }
    }

    /// A message the developer sent, opening turn `turn` of `kind` when it
    /// names one, as the import marks it (`markOpeners`).
    fn sent(agent: Option<&str>, turn: Option<(&str, &str)>, blocks: Vec<ContentBlock>) -> Event {
        Event::User(UserMessage {
            uuid: None,
            parent_uuid: None,
            ts: None,
            is_sidechain: agent.is_some(),
            agent_id: agent.map(str::to_string),
            abandoned: false,
            request_id: turn.map(|(id, _)| id.to_string()),
            turn_kind: turn.map(|(_, kind)| kind.to_string()),
            text: String::new(),
            blocks,
        })
    }

    fn reply(agent: Option<&str>, blocks: Vec<ContentBlock>) -> Event {
        Event::Assistant(AssistantMessage {
            uuid: None,
            parent_uuid: None,
            ts: None,
            is_sidechain: agent.is_some(),
            agent_id: agent.map(str::to_string),
            abandoned: false,
            model: None,
            request_id: None,
            blocks,
            usage: TokenUsage::default(),
            cost_usd: None,
        })
    }

    fn mark(subtype: &str) -> Event {
        Event::System(SystemEvent {
            logical_parent_uuid: None,
            uuid: None,
            parent_uuid: None,
            ts: None,
            is_sidechain: false,
            agent_id: None,
            abandoned: false,
            subtype: Some(subtype.to_string()),
            text: None,
        })
    }

    fn abandoned(mut event: Event) -> Event {
        match &mut event {
            Event::User(m) => m.abandoned = true,
            Event::Assistant(m) => m.abandoned = true,
            Event::System(s) => s.abandoned = true,
        }
        event
    }

    fn opener(id: &str, kind: &str, agent: Option<&str>) -> Opener {
        Opener {
            request_id: id.to_string(),
            kind: kind.to_string(),
            agent_id: agent.map(str::to_string),
        }
    }

    /// What the extraction reads of each user message's asks, oldest first.
    fn asks(body: &Value) -> Vec<String> {
        extract(Wire::AnthropicMessages, |_| None, body)
            .map(|context| context.turns.into_iter().map(|t| t.user_text).collect())
            .unwrap_or_default()
    }

    /// The rebuild never writes `turnKind`: a captured turn's kind is its
    /// row's. So a captured document is the bytes it was before the field.
    #[test]
    fn a_captured_message_is_written_without_a_turn_kind() {
        let captured = sent(None, None, vec![text("fix the login bug")]);
        let written = serde_json::to_value(&captured).unwrap();
        assert_eq!(
            written,
            json!({"kind": "user", "isSidechain": false, "text": "", "blocks": [
                {"type": "text", "text": "fix the login bug"}
            ]})
        );
    }

    /// An import's message says whose turn it opens, and keeps saying so.
    #[test]
    fn an_imports_turn_kind_is_read_and_written_back() {
        let read: Event = serde_json::from_value(json!({
            "kind": "user", "isSidechain": false, "requestId": "u1", "turnKind": "user",
            "text": "fix it", "blocks": [{"type": "text", "text": "fix it"}]
        }))
        .unwrap();
        let Event::User(message) = &read else {
            panic!("a user message")
        };
        assert_eq!(message.turn_kind.as_deref(), Some("user"));
        assert_eq!(serde_json::to_value(&read).unwrap()["turnKind"], "user");
    }

    /// One opener per turn, in order, and only what opens one: a message
    /// naming a turn and its kind. The second message of a turn the
    /// developer sent twice to goes with the first; a captured document's
    /// `requestId` alone (no `turnKind`) opens nothing here.
    #[test]
    fn each_declared_turn_opens_once_at_its_first_message() {
        let events = vec![
            sent(None, Some(("u1", "user")), vec![text("fix the login bug")]),
            sent(None, Some(("u1", "user")), vec![text("and the logout one")]),
            reply(None, vec![text("on it")]),
            sent(
                Some("a1"),
                Some(("b1", "subagent")),
                vec![text("find the bug")],
            ),
            Event::User(UserMessage {
                request_id: Some("req_captured".into()),
                ..match sent(None, None, vec![text("captured")]) {
                    Event::User(m) => m,
                    _ => unreachable!(),
                }
            }),
            sent(None, Some(("u2", "user")), vec![text("now a test")]),
        ];
        assert_eq!(
            openers(&events),
            [
                opener("u1", "user", None),
                opener("b1", "subagent", Some("a1")),
                opener("u2", "user", None),
            ]
        );
    }

    /// An imported turn is read as the captured request that opened it was:
    /// the conversation before it on its thread, in the Messages format, so
    /// the one extraction reads both the same.
    #[test]
    fn an_imported_turn_reads_as_the_captured_request_that_opened_it() {
        let captured = json!({"model": "m", "messages": [
            {"role": "user", "content": [
                {"type": "text", "text": "<system-reminder>be brief</system-reminder>"},
                {"type": "text", "text": "fix the login bug"}
            ]},
            {"role": "assistant", "content": [
                {"type": "thinking", "thinking": "hmm"},
                {"type": "text", "text": "Looking."},
                {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}
            ]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "login.rs"}
            ]},
            {"role": "assistant", "content": [{"type": "text", "text": "Fixed it."}]},
            {"role": "user", "content": [{"type": "text", "text": "now add a test"}]}
        ]});
        let events = vec![
            sent(
                None,
                Some(("u1", "user")),
                vec![
                    text("<system-reminder>be brief</system-reminder>"),
                    text("fix the login bug"),
                ],
            ),
            reply(
                None,
                vec![
                    ContentBlock::Thinking { text: "hmm".into() },
                    text("Looking."),
                    ContentBlock::ToolUse {
                        id: "t1".into(),
                        name: "Bash".into(),
                        input: json!({"command": "ls"}),
                    },
                ],
            ),
            sent(
                None,
                None,
                vec![ContentBlock::ToolResult {
                    tool_use_id: "t1".into(),
                    is_error: false,
                    content: json!("login.rs"),
                }],
            ),
            reply(None, vec![text("Fixed it.")]),
            sent(None, Some(("u2", "user")), vec![text("now add a test")]),
            reply(None, vec![text("Added.")]),
        ];
        let read = conversation(&events, &opener("u2", "user", None));
        assert_eq!(
            extract(Wire::AnthropicMessages, |_| None, &read),
            extract(Wire::AnthropicMessages, |_| None, &captured),
        );
        assert!(extract(Wire::AnthropicMessages, |_| None, &read).is_some());
    }

    /// A turn the developer sent two messages to before the agent answered
    /// went out in the one request that was answered, so it is read through
    /// both; what came after it is not there yet.
    #[test]
    fn a_turn_is_read_through_its_last_message() {
        let events = vec![
            sent(None, Some(("u1", "user")), vec![text("fix the login bug")]),
            sent(None, Some(("u1", "user")), vec![text("and the logout one")]),
            reply(None, vec![text("on it")]),
            sent(None, Some(("u2", "user")), vec![text("now a test")]),
        ];
        assert_eq!(
            asks(&conversation(&events, &opener("u1", "user", None))),
            ["fix the login bug", "and the logout one"]
        );
    }

    /// A subagent's turn is read on its own thread, as its requests carried
    /// it, and the main thread's without any subagent's.
    #[test]
    fn each_turn_is_read_on_its_own_thread() {
        let events = vec![
            sent(None, Some(("u1", "user")), vec![text("fix the login bug")]),
            reply(None, vec![text("spawning")]),
            sent(
                Some("a1"),
                Some(("b1", "subagent")),
                vec![text("find the bug")],
            ),
            reply(Some("a1"), vec![text("found it")]),
            sent(None, Some(("u2", "user")), vec![text("now a test")]),
        ];
        assert_eq!(
            asks(&conversation(
                &events,
                &opener("b1", "subagent", Some("a1"))
            )),
            ["find the bug"]
        );
        assert_eq!(
            asks(&conversation(&events, &opener("u2", "user", None))),
            ["fix the login bug", "now a test"]
        );
    }

    /// After a compaction the next request carries the summary, not what it
    /// summarised, and a rewind's abandoned branch is not the history the
    /// turn after it followed.
    #[test]
    fn a_turn_is_read_from_its_last_compaction_without_what_a_rewind_left() {
        let events = vec![
            sent(None, Some(("u1", "user")), vec![text("fix the login bug")]),
            reply(None, vec![text("done")]),
            mark("compact_boundary"),
            sent(None, None, vec![text("Summary: the login bug was fixed.")]),
            sent(None, Some(("u2", "user")), vec![text("now a test")]),
            reply(None, vec![text("added")]),
            abandoned(sent(None, Some(("u3", "user")), vec![text("delete it")])),
            abandoned(reply(None, vec![text("deleted")])),
            mark("history_branch"),
            sent(None, Some(("u4", "user")), vec![text("run it")]),
        ];
        assert_eq!(
            asks(&conversation(&events, &opener("u4", "user", None))),
            ["Summary: the login bug was fixed.", "now a test", "run it"]
        );
        // A turn on the branch a rewind left is still read, as its captured
        // row would be.
        assert_eq!(
            asks(&conversation(&events, &opener("u3", "user", None))),
            [
                "Summary: the login bug was fixed.",
                "now a test",
                "delete it"
            ]
        );
    }

    /// The stored document, gzipped as `session_blobs` keeps it.
    #[test]
    fn a_stored_documents_events_are_read() {
        use std::io::Write;
        let document = json!({
            "id": "claude-code:s1", "sessionId": "s1", "source": "claude-code",
            "events": [{"kind": "user", "isSidechain": false, "requestId": "u1",
                        "turnKind": "user", "text": "hi", "blocks": []}]
        });
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(document.to_string().as_bytes()).unwrap();
        let events = events_of(&gz.finish().unwrap()).unwrap();
        assert_eq!(openers(&events), [opener("u1", "user", None)]);
    }
}
