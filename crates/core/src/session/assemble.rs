//! Layer 3: one session, assembled from read requests and decoded replies.
//!
//! Format-neutral: everything here works on [`Item`]s, whichever client sent
//! the requests and whichever provider answered them.
//!
//! Every request re-sends the conversation so far, so the conversation is the
//! last request's history plus its reply. Two things make it more than that:
//!
//! - **The replies are the ground truth for the assistant side.** A client
//!   re-sends its own copy of each reply, which can differ from what the model
//!   produced. The reply also carries what the copy cannot: the model that
//!   served it, its usage and its cost. So the reply to request *k* is placed
//!   at the position request *k+1* puts its copy, and wins.
//! - **Each message is taken from the first request that carried it.** A
//!   client may rewrite history it re-sends -- Claude Code clears old tool
//!   results to save context -- and the first copy is what the model actually
//!   read at the time.
//!
//! Only the main thread is assembled here: the agent's own side calls are not
//! the conversation, and subagents are joined in a later slice
//! (docs/session-analytics.md, E2).

use std::collections::HashMap;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::claude_code::map_action;
use super::model::{
    AssistantMessage, ContentBlock, Event, Project, Raw, Session, SystemEvent, TokenUsage,
    ToolCall, ToolResult, UserMessage,
};
use super::{decode, read, Item, RebuildError, Role, Turn, PARSE_VERSION};
use crate::store::{RebuiltSession, SessionOutcome};
use crate::time::iso8601_of;

/// An item in the assembled history, with when it happened and, for a reply,
/// what the gateway recorded about serving it.
struct Placed {
    item: Item,
    at_ms: u64,
    served: Option<Served>,
}

struct Served {
    model: Option<String>,
    usage: TokenUsage,
    cost_usd: Option<f64>,
}

/// Rebuild one session from its turns, in the order they were received.
pub fn rebuild(source: &str, session_id: &str, turns: &[Turn]) -> Result<Session, RebuildError> {
    let mut rebuilder = Rebuilder::new(source, session_id);
    for turn in turns {
        rebuilder.push(turn)?;
    }
    rebuilder.finish().map(|(session, _)| session)
}

/// The rebuild, one turn at a time.
///
/// Every request re-sends the conversation so far, so a session's bodies add
/// up to the square of its length. Fed one turn at a time, a rebuild holds the
/// history once plus the body in hand, whatever the session's length.
pub struct Rebuilder {
    source: String,
    session_id: String,
    /// Each one unbroken history. A new one starts wherever the client
    /// stopped re-sending what came before.
    segments: Vec<Vec<Placed>>,
    hash: Sha256,
    /// The main thread's first request and last reply.
    span: Option<(u64, u64)>,
    /// Every turn's, side calls and subagents included.
    cost_usd: Option<f64>,
}

/// What a rebuild knows that the document does not carry.
pub struct Totals {
    pub started_ms: u64,
    pub ended_ms: u64,
    pub cost_usd: Option<f64>,
}

impl Rebuilder {
    pub fn new(source: &str, session_id: &str) -> Self {
        let mut hash = Sha256::new();
        hash.update(PARSE_VERSION.to_le_bytes());
        Self {
            source: source.to_string(),
            session_id: session_id.to_string(),
            segments: vec![Vec::new()],
            hash,
            span: None,
            cost_usd: None,
        }
    }

    /// The next turn. A turn whose tags put it off the main thread is counted
    /// and not read, so its bodies may be left empty.
    pub fn push(&mut self, turn: &Turn) -> Result<(), RebuildError> {
        if let Some(cost) = turn.cost_usd {
            *self.cost_usd.get_or_insert(0.0) += cost;
        }
        if !turn.is_main_thread() {
            return Ok(());
        }

        let request = read::request(turn)?;
        let end = turn.received_at_ms + turn.duration_ms;
        self.span = Some(match self.span {
            None => (turn.received_at_ms, end),
            Some((start, last)) => (start.min(turn.received_at_ms), last.max(end)),
        });
        for blob in [&turn.request_blob, &turn.response_blob] {
            self.hash.update(blob.as_deref().unwrap_or("").as_bytes());
            self.hash.update(b"\0");
        }
        if request.side_call {
            return Ok(());
        }
        // Nothing answered, nothing moved forward: whatever this sent, the
        // request that is answered sends again.
        let Some(reply) = decode::reply(turn)? else {
            return Ok(());
        };

        let sent = &request.history;
        let history = self.segments.last_mut().expect("never empty");
        // The same history sent again, one short of where it had got to: the
        // client did not keep the last reply, and this request replaces it.
        if sent.len() + 1 == history.len()
            && history.last().is_some_and(|placed| placed.served.is_some())
        {
            history.pop();
        }
        if sent.len() < history.len() || !same_roles(history, sent) {
            self.segments.push(Vec::new());
        }

        let history = self.segments.last_mut().expect("never empty");
        for item in &sent[history.len()..] {
            history.push(Placed {
                item: item.clone(),
                at_ms: turn.received_at_ms,
                served: None,
            });
        }
        history.push(Placed {
            item: reply.item,
            at_ms: end,
            served: Some(Served {
                model: reply.model,
                usage: turn.usage,
                cost_usd: turn.cost_usd,
            }),
        });
        Ok(())
    }

    pub fn finish(self) -> Result<(Session, Totals), RebuildError> {
        let Some((started_ms, ended_ms)) = self.span else {
            return Err(RebuildError::Empty);
        };

        let mut events = Vec::new();
        for (n, segment) in self.segments.iter().enumerate() {
            if n > 0 {
                events.push(Event::System(SystemEvent {
                    ts: segment.first().map(|placed| iso8601_of(placed.at_ms)),
                    is_sidechain: false,
                    subtype: Some("history_break".into()),
                    text: None,
                }));
            }
            events.extend(segment.iter().map(event_of));
        }
        if !events.iter().any(|e| matches!(e, Event::Assistant(_))) {
            return Err(RebuildError::NeverAnswered);
        }

        let mut models: Vec<String> = Vec::new();
        let mut tokens = TokenUsage::default();
        for event in &events {
            if let Event::Assistant(reply) = event {
                tokens.add(&reply.usage);
                if let Some(model) = &reply.model {
                    if !models.contains(model) {
                        models.push(model.clone());
                    }
                }
            }
        }

        let session = Session {
            id: format!("{}:{}", self.source, self.session_id),
            session_id: self.session_id.clone(),
            provider: provider_of(&self.source).to_string(),
            source: self.source,
            project: Project::default(),
            started_at: Some(iso8601_of(started_ms)),
            ended_at: Some(iso8601_of(ended_ms)),
            models,
            tokens,
            tool_calls: tool_calls(&events),
            events,
            raw: Raw {
                path: "gateway".into(),
                content_hash: hex::encode(self.hash.finalize()),
            },
        };
        let totals = Totals {
            started_ms,
            ended_ms,
            cost_usd: self.cost_usd,
        };
        Ok((session, totals))
    }

    /// The rebuild as it is stored: the summary the list reads, and the
    /// document gzipped. A rebuild that fails here would fail the same way
    /// every time, so it is a refusal rather than a failure to retry.
    pub fn outcome(self) -> SessionOutcome {
        let (session, totals) = match self.finish() {
            Ok(done) => done,
            Err(error) => return SessionOutcome::Refused(error.to_string()),
        };
        let at = |ms: u64| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms);

        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        // Into memory: nothing to fail but allocation.
        serde_json::to_writer(&mut gz, &session).expect("a session serializes");
        let gz = gz.finish().expect("gzip into memory");

        SessionOutcome::Rebuilt(RebuiltSession {
            provider: session.provider.clone(),
            started_at: Some(at(totals.started_ms)),
            ended_at: Some(at(totals.ended_ms)),
            n_tool_calls: session.tool_calls.len() as i32,
            models: session.models.clone(),
            tokens: session.tokens,
            cost_usd: totals.cost_usd,
            content_hash: session.raw.content_hash.clone(),
            gz,
        })
    }
}

/// The vendor family enterprise slices by.
fn provider_of(source: &str) -> &'static str {
    match source {
        "claude-code" => "anthropic",
        "codex" => "openai",
        _ => "unknown",
    }
}

/// Whether a request re-sends the history so far, role for role. A compaction
/// can keep the count and change everything, so the count alone is not enough.
fn same_roles(history: &[Placed], sent: &[Item]) -> bool {
    history
        .iter()
        .zip(sent)
        .all(|(placed, item)| placed.item.role == item.role)
}

fn event_of(placed: &Placed) -> Event {
    let ts = Some(iso8601_of(placed.at_ms));
    let blocks = placed.item.blocks.clone();
    match placed.item.role {
        Role::User => {
            let text = blocks
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            Event::User(UserMessage {
                ts,
                is_sidechain: false,
                agent_id: None,
                text,
                blocks,
            })
        }
        Role::Assistant => {
            let served = placed.served.as_ref();
            Event::Assistant(AssistantMessage {
                ts,
                is_sidechain: false,
                agent_id: None,
                model: served.and_then(|s| s.model.clone()),
                blocks,
                usage: served.map(|s| s.usage).unwrap_or_default(),
                cost_usd: served.and_then(|s| s.cost_usd),
            })
        }
    }
}

/// Every `tool_use`, joined to its `tool_result` and classified. A call with
/// no result reads as succeeded, as it does in enterprise's adapter.
fn tool_calls(events: &[Event]) -> Vec<ToolCall> {
    let mut results: HashMap<&str, (bool, &Value)> = HashMap::new();
    for event in events {
        if let Event::User(message) = event {
            for block in &message.blocks {
                if let ContentBlock::ToolResult {
                    tool_use_id,
                    is_error,
                    content,
                } = block
                {
                    results.insert(tool_use_id, (*is_error, content));
                }
            }
        }
    }

    let mut calls = Vec::new();
    for event in events {
        let Event::Assistant(message) = event else {
            continue;
        };
        for block in &message.blocks {
            let ContentBlock::ToolUse { id, name, input } = block else {
                continue;
            };
            let mapped = map_action(name, input);
            let result = results.get(id.as_str());
            let is_error = result.is_some_and(|(is_error, _)| *is_error);
            calls.push(ToolCall {
                id: id.clone(),
                name: mapped.name.unwrap_or_else(|| name.clone()),
                action: mapped.action,
                input: input.clone(),
                target: mapped.target,
                result: ToolResult {
                    ok: !is_error,
                    is_error,
                    raw: result.map(|(_, content)| (*content).clone()),
                },
                is_sidechain: false,
                ts: message.ts.clone(),
            });
        }
    }
    calls
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::model::{
        AssistantMessage, CanonicalAction, ContentBlock, Event, SystemEvent, UserMessage,
    };
    use crate::session::{RebuildError, Turn};
    use bytes::Bytes;
    use serde_json::{json, Value};

    const T0: u64 = 1_793_000_000_000;

    fn turn(at: u64, messages: Value, response: &str) -> Turn {
        Turn {
            received_at_ms: T0 + at,
            duration_ms: 500,
            status: 200,
            inbound_protocol: "anthropic_messages".into(),
            wire: "anthropic_messages".into(),
            transport: "http".into(),
            turn_kind: Some("user".into()),
            model_upstream: "claude-opus-5".into(),
            usage: TokenUsage {
                input: 100,
                output: 20,
                cache_read: 1000,
                cache_create_5m: 0,
                cache_create_1h: 50,
            },
            cost_usd: Some(0.01),
            request_blob: Some(format!("req{at}")),
            response_blob: Some(format!("resp{at}")),
            request_body: Bytes::from(
                json!({"model": "claude-opus-5", "messages": messages}).to_string(),
            ),
            response_body: Bytes::from(response.to_string()),
            ..Default::default()
        }
    }

    /// A non-streamed reply: one Messages JSON body.
    fn reply(content: Value) -> String {
        json!({
            "id": "msg_1", "type": "message", "role": "assistant",
            "model": "claude-opus-5", "content": content,
            "stop_reason": "end_turn", "usage": {"input_tokens": 100, "output_tokens": 20}
        })
        .to_string()
    }

    /// A streamed reply carrying one text block.
    fn streamed(text: &str) -> String {
        let event = |name: &str, data: Value| format!("event: {name}\ndata: {data}\n\n");
        [
            event("message_start", json!({"type": "message_start", "message": {"id": "msg_2", "type": "message", "role": "assistant", "model": "claude-opus-5", "content": [], "usage": {"input_tokens": 1, "output_tokens": 1}}})),
            event("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
            event("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}})),
            event("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
            event("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            event("message_stop", json!({"type": "message_stop"})),
        ]
        .concat()
    }

    fn ask() -> Value {
        json!({"role": "user", "content": "fix the bug"})
    }

    /// The first reply as the client re-sends it: its own copy, no thinking.
    fn reading_copy() -> Value {
        json!({"role": "assistant", "content": [
            {"type": "text", "text": "Reading."},
            {"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "src/a.rs"}}
        ]})
    }

    fn tool_result() -> Value {
        json!({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "tu_1", "content": "fn a() {}"}
        ]})
    }

    /// Two requests: a question answered with a tool call, then the tool's
    /// result answered with a streamed reply.
    fn two_turns() -> Vec<Turn> {
        vec![
            turn(
                0,
                json!([ask()]),
                &reply(json!([
                    {"type": "thinking", "thinking": "look first", "signature": "sig"},
                    {"type": "text", "text": "Reading."},
                    {"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "src/a.rs"}}
                ])),
            ),
            turn(
                2_000,
                json!([ask(), reading_copy(), tool_result()]),
                &streamed("Fixed."),
            ),
        ]
    }

    fn kinds(session: &Session) -> Vec<&'static str> {
        session
            .events
            .iter()
            .map(|e| match e {
                Event::User(_) => "user",
                Event::Assistant(_) => "assistant",
                Event::System(_) => "system",
            })
            .collect()
    }

    fn assistant(session: &Session, n: usize) -> &AssistantMessage {
        session
            .events
            .iter()
            .filter_map(|e| match e {
                Event::Assistant(a) => Some(a),
                _ => None,
            })
            .nth(n)
            .expect("an assistant message")
    }

    fn user(session: &Session, n: usize) -> &UserMessage {
        session
            .events
            .iter()
            .filter_map(|e| match e {
                Event::User(u) => Some(u),
                _ => None,
            })
            .nth(n)
            .expect("a user message")
    }

    #[test]
    fn a_conversation_is_its_requests_plus_every_reply() {
        let session = rebuild("claude-code", "s1", &two_turns()).unwrap();

        assert_eq!(session.id, "claude-code:s1");
        assert_eq!(session.source, "claude-code");
        assert_eq!(session.provider, "anthropic");
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(user(&session, 0).text, "fix the bug");

        // The reply, not the client's copy of it: the thinking is there.
        let first = assistant(&session, 0);
        assert_eq!(
            first.blocks[0],
            ContentBlock::Thinking {
                text: "look first".into()
            }
        );
        assert_eq!(first.model.as_deref(), Some("claude-opus-5"));
        assert_eq!(first.usage.cache_create_1h, 50);
        assert_eq!(first.cost_usd, Some(0.01));
        // The reply's time is when it finished.
        assert_eq!(first.ts.as_deref(), Some("2026-10-26T07:33:20.500Z"));

        assert_eq!(
            user(&session, 1).blocks,
            [ContentBlock::ToolResult {
                tool_use_id: "tu_1".into(),
                is_error: false,
                content: json!("fn a() {}"),
            }]
        );
        assert_eq!(
            assistant(&session, 1).blocks,
            [ContentBlock::Text {
                text: "Fixed.".into()
            }]
        );

        assert_eq!(session.models, ["claude-opus-5"]);
        assert_eq!(session.tokens.input, 200);
        assert_eq!(session.tokens.cache_read, 2000);
        assert_eq!(
            session.started_at.as_deref(),
            Some("2026-10-26T07:33:20.000Z")
        );
        assert_eq!(
            session.ended_at.as_deref(),
            Some("2026-10-26T07:33:22.500Z")
        );
    }

    #[test]
    fn a_tool_call_is_joined_to_its_result_and_classified() {
        let session = rebuild("claude-code", "s1", &two_turns()).unwrap();
        assert_eq!(session.tool_calls.len(), 1);
        let call = &session.tool_calls[0];
        assert_eq!(call.id, "tu_1");
        assert_eq!(call.name, "Read");
        assert_eq!(call.action, CanonicalAction::FileRead);
        assert_eq!(call.target.paths, Some(vec!["src/a.rs".to_string()]));
        assert!(call.result.ok);
        assert_eq!(call.result.raw, Some(json!("fn a() {}")));
    }

    /// The first copy of a message is what the model read. Claude Code later
    /// clears old tool results in what it re-sends.
    #[test]
    fn a_message_is_taken_from_the_first_request_that_carried_it() {
        let mut turns = two_turns();
        let cleared = json!({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "tu_1", "content": "[Old tool result content cleared]"}
        ]});
        let reply_copy =
            json!({"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]});
        turns.push(turn(
            4_000,
            json!([ask(), reading_copy(), cleared, reply_copy, {"role": "user", "content": "thanks"}]),
            &reply(json!([{"type": "text", "text": "Welcome."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "assistant"
            ]
        );
        let ContentBlock::ToolResult { content, .. } = &user(&session, 1).blocks[0] else {
            panic!("a tool result");
        };
        assert_eq!(content, &json!("fn a() {}"));
    }

    #[test]
    fn side_calls_and_subagents_are_not_the_main_thread() {
        let mut turns = two_turns();
        let mut title = turn(
            1_000,
            json!([{"role": "user", "content": "Generate a title"}]),
            &reply(json!([{"type": "text", "text": "Bug fix"}])),
        );
        title.turn_kind = Some("harness".into());
        let mut subagent = turn(
            1_500,
            json!([{"role": "user", "content": "search the repo"}]),
            &reply(json!([{"type": "text", "text": "found it"}])),
        );
        subagent.agent_id = Some("agent_1".into());
        subagent.turn_kind = Some("subagent".into());
        turns.insert(1, title);
        turns.insert(2, subagent);

        assert!(!turns[1].is_main_thread());
        assert!(!turns[2].is_main_thread());
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(
            session.tokens.input, 200,
            "side calls are not the session's tokens"
        );
    }

    /// A suggestion that runs a tool continues in a second call, and rows
    /// captured before the turn reader knew better tag that call as the main
    /// thread's continuation. Read from its body, it is the suggestion's.
    #[test]
    fn a_side_threads_tool_loop_is_not_the_main_thread() {
        let mut turns = two_turns();
        let history = json!([ask(), reading_copy(), tool_result(), {"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]}]);
        let suggest = json!({"role": "user", "content": [{"type": "text", "text": "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]"}]});
        let mut suggestion = turn(
            3_000,
            json!([history[0], history[1], history[2], history[3], suggest]),
            &reply(
                json!([{"type": "tool_use", "id": "tu_s", "name": "Bash", "input": {"command": "echo"}}]),
            ),
        );
        suggestion.turn_kind = Some("harness".into());
        let looped = turn(
            3_500,
            json!([history[0], history[1], history[2], history[3], suggest,
                   {"role": "assistant", "content": [{"type": "tool_use", "id": "tu_s", "name": "Bash", "input": {"command": "echo"}}]},
                   {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_s", "content": "No tools needed"}]}]),
            &reply(json!([{"type": "text", "text": "run the tests"}])),
        );
        turns.push(suggestion);
        turns.push(looped);
        assert_eq!(
            turns[3].turn_kind.as_deref(),
            Some("user"),
            "tagged as the main thread"
        );

        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(session.tool_calls.len(), 1);
    }

    /// A request the model never answered moved nothing forward: whatever it
    /// sent, the request that is answered sends again. Claude Code's quota
    /// probe refused with a 429 is the case seen: untagged, and not the
    /// developer's first message.
    #[test]
    fn a_request_that_got_no_reply_places_nothing() {
        let mut probe = turn(
            0,
            json!([{"role": "user", "content": "quota"}]),
            r#"{"type":"error"}"#,
        );
        probe.status = 429;
        probe.turn_kind = None;
        let mut turns = two_turns();
        for turn in &mut turns {
            turn.received_at_ms += 10_000;
        }
        turns.insert(0, probe);
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(user(&session, 0).text, "fix the bug");
    }

    /// Claude Code adds `system`-role notes to the conversation it sends, and
    /// a note in one request need not be in the next. A note is not a turn:
    /// counted as one, it shifts every position after it and reads as the
    /// history breaking.
    #[test]
    fn a_system_note_is_not_a_turn() {
        let mut turns = two_turns();
        turns[0].request_body = Bytes::from(
            json!({"model": "claude-opus-5", "messages": [ask(), {"role": "system", "content": "a note"}]})
                .to_string(),
        );
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
    }

    /// A side call is not the conversation, so a reply this build cannot
    /// decode yet on one is no reason to refuse the session.
    #[test]
    fn a_side_call_on_a_reply_not_yet_decoded_does_not_block_the_session() {
        let mut turns = two_turns();
        let suggest = json!({"role": "user", "content": [{"type": "text", "text": "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]"}]});
        let mut looped = turn(
            3_500,
            json!([ask(), reading_copy(), tool_result(),
                   {"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]}, suggest,
                   {"role": "assistant", "content": [{"type": "tool_use", "id": "tu_s", "name": "Bash", "input": {"command": "echo"}}]},
                   {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_s", "content": "ok"}]}]),
            "\u{0}\u{0}",
        );
        looped.transport = "bedrock".into();
        turns.push(looped);
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
    }

    /// A request sent again with the same history means the client did not
    /// keep the first reply -- a stream that broke, retried. The retry's reply
    /// is the one the conversation continued from.
    #[test]
    fn a_reply_the_client_discarded_is_replaced_by_the_retry() {
        let turns = vec![
            turn(
                0,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "first try"}])),
            ),
            turn(
                1_000,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "second try"}])),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant"]);
        assert_eq!(
            assistant(&session, 0).blocks,
            [ContentBlock::Text {
                text: "second try".into()
            }]
        );
    }

    #[test]
    fn a_failed_request_adds_no_reply() {
        let mut failed = turn(
            0,
            json!([ask()]),
            r#"{"type":"error","error":{"type":"overloaded_error"}}"#,
        );
        failed.status = 529;
        let retried = turn(
            1_000,
            json!([ask()]),
            &reply(json!([{"type": "text", "text": "ok"}])),
        );
        let session = rebuild("claude-code", "s1", &[failed, retried]).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant"]);
    }

    /// A history that gets shorter is a compaction, a `/clear` or a rewind.
    /// Stitching those is a later slice; until then the break is marked, so
    /// nothing reads two conversations as one.
    #[test]
    fn a_history_that_shrinks_is_marked_as_a_break() {
        let mut turns = two_turns();
        turns.push(turn(
            4_000,
            json!([{"role": "user", "content": "Summary of the conversation so far"}]),
            &reply(json!([{"type": "text", "text": "Continuing."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "system",
                "user",
                "assistant"
            ]
        );
        let Event::System(SystemEvent { subtype, .. }) = &session.events[4] else {
            panic!("a system event");
        };
        assert_eq!(subtype.as_deref(), Some("history_break"));
    }

    #[test]
    fn a_wire_not_yet_decoded_is_refused() {
        let mut turns = two_turns();
        turns[1].wire = "openai_responses".into();
        assert!(matches!(
            rebuild("claude-code", "s1", &turns),
            Err(RebuildError::UnsupportedReply { .. })
        ));
        let mut bedrock = two_turns();
        bedrock[0].transport = "bedrock".into();
        assert!(matches!(
            rebuild("claude-code", "s1", &bedrock),
            Err(RebuildError::UnsupportedReply { .. })
        ));
        // And a client format with no reader yet is refused before any reply
        // is looked at.
        let mut responses = two_turns();
        responses[0].inbound_protocol = "openai_responses".into();
        assert_eq!(
            rebuild("claude-code", "s1", &responses),
            Err(RebuildError::UnsupportedRequest {
                inbound: "openai_responses".into()
            })
        );
    }

    /// Rows captured before September's rename spell the Messages wire
    /// `anthropic`.
    #[test]
    fn the_older_spelling_of_the_messages_wire_is_read() {
        let mut turns = two_turns();
        for turn in &mut turns {
            turn.wire = "anthropic".into();
        }
        assert!(rebuild("claude-code", "s1", &turns).is_ok());
    }

    /// Requests that never got an answer -- a key refused, a provider down --
    /// are no conversation. Enterprise drops such a session too.
    #[test]
    fn a_session_the_model_never_answered_is_not_rebuilt() {
        let mut refused = turn(0, json!([ask()]), r#"{"type":"error"}"#);
        refused.status = 401;
        assert_eq!(
            rebuild("claude-code", "s1", &[refused.clone(), refused]),
            Err(RebuildError::NeverAnswered)
        );
    }

    /// The hash is over what was read, so an unchanged session is recognised
    /// and a changed one is not.
    #[test]
    fn the_content_hash_follows_the_requests_read() {
        let a = rebuild("claude-code", "s1", &two_turns()).unwrap();
        let b = rebuild("claude-code", "s1", &two_turns()).unwrap();
        assert!(!a.raw.content_hash.is_empty());
        assert_eq!(a.raw.content_hash, b.raw.content_hash);
        let mut changed = two_turns();
        changed[1].response_blob = Some("other".into());
        let c = rebuild("claude-code", "s1", &changed).unwrap();
        assert_ne!(a.raw.content_hash, c.raw.content_hash);
    }

    fn rebuilt(outcome: crate::store::SessionOutcome) -> crate::store::RebuiltSession {
        match outcome {
            crate::store::SessionOutcome::Rebuilt(rebuilt) => rebuilt,
            other => panic!("expected a rebuild, got {other:?}"),
        }
    }

    /// What is stored: the summary the list reads, and the document gzipped.
    #[test]
    fn a_rebuild_is_stored_as_a_summary_and_a_document() {
        let outcome = rebuilt(crate::session::outcome_of(
            "claude-code",
            "s1",
            &two_turns(),
        ));
        assert_eq!(outcome.provider, "anthropic");
        assert_eq!(outcome.n_tool_calls, 1);
        assert_eq!(outcome.models, ["claude-opus-5"]);
        assert_eq!(outcome.tokens.input, 200);
        let at = |ms: u64| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms);
        assert_eq!(outcome.started_at, Some(at(T0)));
        assert_eq!(outcome.ended_at, Some(at(T0 + 2_500)));

        let mut json = String::new();
        std::io::Read::read_to_string(
            &mut flate2::read::GzDecoder::new(&outcome.gz[..]),
            &mut json,
        )
        .expect("gzip");
        let doc: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(doc["id"], "claude-code:s1");
        assert_eq!(doc["raw"]["contentHash"], outcome.content_hash.as_str());
    }

    /// The session's cost is everything spent in it, side calls included --
    /// what the gateway recorded, not what the conversation alone would cost.
    #[test]
    fn a_sessions_cost_includes_its_side_calls() {
        let mut turns = two_turns();
        let mut title = turn(1_000, json!([{"role": "user", "content": "title"}]), "{}");
        title.turn_kind = Some("harness".into());
        title.cost_usd = Some(0.25);
        turns.push(title);
        let outcome = rebuilt(crate::session::outcome_of("claude-code", "s1", &turns));
        let cost = outcome.cost_usd.expect("costed");
        assert!((cost - 0.27).abs() < 1e-9, "{cost}");

        let mut uncosted = two_turns();
        for turn in &mut uncosted {
            turn.cost_usd = None;
        }
        let outcome = rebuilt(crate::session::outcome_of("claude-code", "s1", &uncosted));
        assert_eq!(outcome.cost_usd, None, "no cost is not a cost of zero");
    }

    #[test]
    fn a_rebuild_that_cannot_succeed_is_refused_with_its_reason() {
        let mut turns = two_turns();
        turns[0].transport = "bedrock".into();
        match crate::session::outcome_of("claude-code", "s1", &turns) {
            crate::store::SessionOutcome::Refused(reason) => {
                assert!(reason.contains("bedrock"), "{reason}")
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    /// The document is read by code written against `model.ts`. These are its
    /// spellings, and a serde attribute that drifted would break every reader
    /// without failing anything here.
    #[test]
    fn the_document_is_spelled_the_way_its_readers_expect() {
        let session = rebuild("claude-code", "s1", &two_turns()).unwrap();
        let doc = serde_json::to_value(&session).unwrap();
        assert_eq!(doc["sessionId"], "s1");
        assert_eq!(doc["events"][0]["kind"], "user");
        assert_eq!(doc["events"][0]["isSidechain"], false);
        assert_eq!(doc["events"][1]["usage"]["cacheCreate1h"], 50);
        assert_eq!(doc["events"][1]["costUsd"], 0.01);
        assert_eq!(doc["events"][1]["blocks"][2]["type"], "tool_use");
        assert_eq!(doc["events"][2]["blocks"][0]["toolUseId"], "tu_1");
        assert_eq!(doc["toolCalls"][0]["action"], "file_read");
        assert_eq!(doc["toolCalls"][0]["result"]["isError"], false);
        assert_eq!(doc["raw"]["contentHash"], session.raw.content_hash.as_str());
    }
}
